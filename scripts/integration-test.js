// 集成测试（含验收测试）：模拟用户完整业务流程
// 用法：node scripts/integration-test.js
// 流程：导入CSV → 过滤筛选 → 入库(含重复提示) → 效果回填 → 删除→回收站→恢复 → 导出 → 清理
// 验收范围：v1.4.0 13项改动的端到端验证
const http = require('http');

async function discoverTarget() {
  return new Promise((res, rej) => {
    http.get('http://127.0.0.1:9222/json', (r) => {
      let data = '';
      r.on('data', c => data += c);
      r.on('end', () => {
        try {
          const targets = JSON.parse(data);
          const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
          if (page) res(page.webSocketDebuggerUrl);
          else rej(new Error('未找到page类型target'));
        } catch (e) { rej(e); }
      });
    }).on('error', rej);
  });
}

let ws, msgId = 0;
const pending = new Map();
const exceptions = [];

function connect(url) {
  return new Promise((res, rej) => {
    ws = new WebSocket(url);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        exceptions.push(`${d.text} ${d.exception?.description || ''}`);
      }
    };
    ws.onopen = res;
    ws.onerror = rej;
  });
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evalJS(expression, awaitPromise = false) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, timeout: 60000 });
  if (r.exceptionDetails) {
    return { __error: r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || '') };
  }
  return r.result.value;
}

async function api(action, params = {}) {
  return evalJS(`window.electronAPI.invoke(${JSON.stringify(action)}, ${JSON.stringify(params)})`, true);
}

const results = [];
function record(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name} | ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 通用列映射（CSV所有列必须出现在mapping中，不需要的列设为空字符串忽略）
const COL_MAP = (extra = {}) => Object.assign({
  "关键词": "keyword", "竞争度": "competition", "搜索指数": "search_index",
  "市场出价": "bid", "展现量": "", "点击量": ""
}, extra);

// 通用导入参数（ignoreUnmapped 跳过未映射列检查）
function importParams(filename, content, library) {
  return { files: [{ filename, content }], library, column_mapping: COL_MAP(), ignoreUnmapped: true };
}

const TEST_LIB = '集成测试库';
const TEST_CAT = '集成测试类目';

async function main() {
  const CDP_URL = await discoverTarget();
  console.log('CDP目标:', CDP_URL);
  await connect(CDP_URL);
  await send('Runtime.enable');
  await sleep(1000);

  // Mock saveExport
  await evalJS(`(() => {
    window.__integrationSavedFiles = [];
    window.electronAPI.saveExport = async function(data) {
      window.__integrationSavedFiles.push({ name: data.defaultName, csv: data.csv });
      return { ok: true, filePath: 'mocked/integration_test.csv' };
    };
    return true;
  })()`);

  console.log('\n===== 阶段0：环境清理 =====');
  // 清理上轮测试残留：过滤词、回收站、staging、测试词库
  await api('filter:clearLibrary', { library: '通用词库', category: TEST_CAT });
  await api('keywords:clearLibrary', { library: TEST_LIB });
  const trashResidue = await api('trash:list', { page: 1, limit: 500, library: TEST_LIB });
  const trashResIds = trashResidue?.rows?.map(row => row.id) || [];
  if (trashResIds.length > 0) await api('trash:delete', { ids: trashResIds });
  await api('staging:clear', {});
  await api('effect:clear');
  await sleep(1000); // 等待AC自动机重建
  console.log('环境清理完成');

  console.log('\n===== 阶段1：导入CSV =====');
  await testImport();

  console.log('\n===== 阶段2：过滤筛选 =====');
  await testFiltering();

  console.log('\n===== 阶段3：入库（含重复提示）=====');
  await testPromote();

  console.log('\n===== 阶段4：效果回填（新字段）=====');
  await testEffect();

  console.log('\n===== 阶段5：删除→回收站→恢复 =====');
  await testTrashCycle();

  console.log('\n===== 阶段6：导出 =====');
  await testExport();

  console.log('\n===== 阶段7：图表验收 =====');
  await testChartsAcceptance();

  console.log('\n===== 阶段8：清理 =====');
  await cleanup();

  // 汇总
  const failed = results.filter(r => !r.pass);
  console.log('\n========== 集成测试汇总 ==========');
  console.log(`总计: ${results.length} 项, 通过: ${results.length - failed.length}, 失败: ${failed.length}`);
  if (exceptions.length) console.log('JS异常:', exceptions.join('\n'));
  if (failed.length) {
    console.log('失败项:', failed.map(f => f.name).join(', '));
    process.exit(1);
  }
  ws.close();
  process.exit(0);
}

// ===== 阶段1：导入CSV =====
async function testImport() {
  const csv = '关键词,展现量,点击量,竞争度,搜索指数,市场出价\r\n'
    + '集成测试连衣裙女,5000,200,800,12000,2.5\r\n'
    + '集成测试半身裙女,3000,150,600,8000,1.8\r\n'
    + '集成测试衬衫女,2000,80,400,5000,1.2\r\n'
    + '集成测试外套女,4000,180,700,10000,2.0\r\n'
    + '集成测试针织衫,1500,60,300,4000,1.0\r\n';

  let r = await api('import', importParams('integration_test.csv', csv, TEST_LIB));
  record('1.1 导入CSV到staging', r && !r.__error && r.ok === true, r);

  r = await api('staging:list', { page: 1, limit: 100, keyword: '集成测试' });
  record('1.2 staging中有5条测试词', r && !r.__error && r.rows?.length === 5, `找到${r?.rows?.length}条`);
}

// ===== 阶段2：过滤筛选 =====
async function testFiltering() {
  // 添加一个过滤词，验证排除逻辑
  let r = await api('filter:add', { words: '集成测试衬衫', library: '通用词库', category: '集成测试类目' });
  record('2.1 添加过滤词', r && !r.__error && r.added === 1, r);

  // 等待AC自动机重建
  await sleep(1500);

  // staging 中"集成测试衬衫女"应被标记排除
  r = await api('staging:list', { page: 1, limit: 100, keyword: '集成测试衬衫', excluded: '1' });
  record('2.2 过滤词命中排除', r && !r.__error && r.rows?.length >= 1, `排除${r?.rows?.length}条`);

  // 未排除的词
  r = await api('staging:list', { page: 1, limit: 100, keyword: '集成测试', excluded: '0' });
  record('2.3 未排除词正常', r && !r.__error && r.rows?.length >= 4, `保留${r?.rows?.length}条`);

  // 清理过滤词
  await api('filter:clearLibrary', { library: '通用词库', category: '集成测试类目' });
  await sleep(500);
}

// ===== 阶段3：入库（含重复提示）=====
async function testPromote() {
  // 3.1 首次入库
  const stg = await api('staging:list', { page: 1, limit: 100, keyword: '集成测试', excluded: '0' });
  const stgIds = stg?.rows?.map(row => row.id) || [];
  record('3.1 获取未排除staging词', stgIds.length >= 4, `获取${stgIds.length}条`);

  if (stgIds.length === 0) {
    record('3.2 首次入库成功', false, 'staging中无测试词');
    record('3.3 词库中有入库词', false, '前置条件失败');
    record('3.4 重复入库弹确认', false, '前置条件失败');
    record('3.5 覆盖入库', false, '前置条件失败');
    return;
  }

  let r = await api('keywords:promote', { library: TEST_LIB, category: TEST_CAT, filtered: false, ids: stgIds, force: true });
  record('3.2 首次入库成功', r && !r.__error && r.ok === true && r.promoted >= 4, `promoted=${r?.promoted}`);

  // 3.2 验证词库
  r = await api('keywords:list', { page: 1, limit: 100, library: TEST_LIB, category: TEST_CAT });
  record('3.3 词库中有入库词', r && !r.__error && r.rows?.length >= 4, `词库${r?.rows?.length}条`);

  // 3.4 重复入库测试：staging记录保留（有意设计），直接对已入库的staging词再次promote（不force）→ needConfirm
  r = await api('keywords:promote', { library: TEST_LIB, category: TEST_CAT, filtered: false, ids: stgIds });
  record('3.4 重复入库弹确认', r && !r.__error && r.needConfirm === true, `needConfirm=${r?.needConfirm}, duplicates=${r?.duplicates}`);

  // 3.5 overwrite → 覆盖入库
  r = await api('keywords:promote', { library: TEST_LIB, category: TEST_CAT, filtered: false, ids: stgIds, overwrite: true });
  record('3.5 覆盖入库', r && !r.__error && r.ok === true, `promoted=${r?.promoted}`);
}

// ===== 阶段4：效果回填（新字段）=====
async function testEffect() {
  const effCsv = '关键词,展现量,点击量,点击率,花费,平均点击花费,千次展现花费,成交笔数,成交金额,投入产出比,收藏宝贝数,加购宝贝数\r\n'
    + '集成测试连衣裙女,10000,500,5.0,250,0.50,25.0,10,1000,4.0,30,20\r\n'
    + '集成测试半身裙女,8000,300,3.75,150,0.50,18.75,6,600,4.0,20,10\r\n';

  let r = await api('effect:import', { files: [{ filename: 'integration_effect.csv', content: effCsv }] });
  record('4.1 效果回填导入', r && !r.__error && r.ok === true && r.total === 2 && r.matched === 2, r);

  // 验证新字段
  r = await api('effect:list', { page: 1, limit: 50 });
  const row = r?.rows?.find(x => x.keyword === '集成测试连衣裙女');
  record('4.2 效果数据已匹配', !!row && row.keyword_id > 0, `keyword_id=${row?.keyword_id}`);
  if (row) {
    record('4.3 新字段click_rate', typeof row.click_rate === 'number' && row.click_rate === 5.0, `click_rate=${row.click_rate}`);
    record('4.4 新字段cpm', typeof row.cpm === 'number' && row.cpm === 25.0, `cpm=${row.cpm}`);
    record('4.5 新字段fav', typeof row.fav === 'number' && row.fav === 30, `fav=${row.fav}`);
    record('4.6 新字段cart', typeof row.cart === 'number' && row.cart === 20, `cart=${row.cart}`);
  }
}

// ===== 阶段5：删除→回收站→恢复 =====
async function testTrashCycle() {
  // 5.1 删除一条词
  let r = await api('keywords:list', { page: 1, limit: 100, library: TEST_LIB, category: TEST_CAT });
  const allIds = r?.rows?.map(row => row.id) || [];
  const delId = allIds[0];
  const delKeyword = r?.rows?.[0]?.keyword;

  r = await api('keywords:delete', { ids: [delId] });
  record('5.1 删除关键词', r && !r.__error && r.ok === true, r);

  // 5.2 回收站中存在
  r = await api('trash:list', { page: 1, limit: 100, library: TEST_LIB });
  const trashRow = r?.rows?.find(row => row.keyword === delKeyword);
  record('5.2 回收站中有删除词', !!trashRow, `找到: ${trashRow?.keyword || '无'}`);

  // 5.3 从回收站恢复
  if (trashRow) {
    r = await api('trash:restore', { ids: [trashRow.id] });
    record('5.3 回收站恢复', r && !r.__error && r.restored === 1, `restored=${r?.restored}`);

    // 5.4 恢复后词库中存在
    r = await api('keywords:list', { page: 1, limit: 100, library: TEST_LIB, category: TEST_CAT });
    const hasRestored = r?.rows?.some(row => row.keyword === delKeyword);
    record('5.4 恢复后词库中存在', hasRestored === true, delKeyword);
  }

  // 5.5 回收站已清空该词
  r = await api('trash:list', { page: 1, limit: 100, library: TEST_LIB });
  const stillInTrash = r?.rows?.some(row => row.keyword === delKeyword);
  record('5.5 恢复后回收站无该词', stillInTrash === false, stillInTrash ? '仍在回收站' : '已移出');
}

// ===== 阶段6：导出 =====
async function testExport() {
  // 6.1 导出关键词库（直接调用后端 export API）
  const r = await api('export', { library: TEST_LIB, category: TEST_CAT });
  record('6.1 调用导出函数', r && !r.__error && typeof r.csv === 'string', r?.__error || `count=${r?.count}`);

  // 6.2 验证导出内容
  const csv = r?.csv || '';
  record('6.2 导出产生数据', csv.length > 0, `csv长度=${csv.length}`);
  if (csv.length > 0) {
    record('6.3 导出CSV含表头', csv.includes('关键词'), csv.slice(0, 100));
    record('6.4 导出CSV含数据', csv.split('\r\n').length > 2, `行数=${csv.split('\r\n').length}`);
  }
}

// ===== 阶段7：图表验收 =====
async function testChartsAcceptance() {
  let r = await api('stats:charts');
  record('7.1 图表接口正常', r && !r.__error, r?.__error || 'ok');

  // 长度分布
  const lenDist = r?.lenDist;
  record('7.2 长度分布图数据', Array.isArray(lenDist) && lenDist.length >= 1, `分组数=${lenDist?.length}`);

  // ROI TOP10（有效果数据时应非空）
  const roiTop = r?.roiTop;
  record('7.3 ROI TOP榜数据', Array.isArray(roiTop), `条数=${roiTop?.length}`);
  if (Array.isArray(roiTop) && roiTop.length > 0) {
    const hasKeyword = roiTop.every(item => typeof item.name === 'string');
    record('7.4 ROI TOP含关键词', hasKeyword, JSON.stringify(roiTop[0]));
  }

  // 展现 TOP10
  const impTop = r?.impTop;
  record('7.5 展现TOP榜数据', Array.isArray(impTop), `条数=${impTop?.length}`);
}

// ===== 阶段8：清理 =====
async function cleanup() {
  // 清理效果数据
  await api('effect:clear');
  // 清空测试词库
  await api('keywords:clearLibrary', { library: TEST_LIB });
  // 清理回收站
  const trash = await api('trash:list', { page: 1, limit: 500, library: TEST_LIB });
  const trashIds = trash?.rows?.map(row => row.id) || [];
  if (trashIds.length > 0) await api('trash:delete', { ids: trashIds });
  // 清理staging
  await api('staging:clear', {});
  // 删除测试词库
  await evalJS(`window.electronAPI.invoke('library:delete', ${JSON.stringify({ library: TEST_LIB })})`, true);
  record('8.1 清理测试数据', true, '完成');
}

main().catch(e => { console.error('测试脚本异常:', e.message); process.exit(2); });