// 单元测试：v1.4.0 新功能后端 API 逐项验证
// 用法：node scripts/unit-test.js
// 测试范围：回收站CRUD / 入库重复提示 / 图表新数据 / 效果数据新字段 / 过滤词keep_file_cat导入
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
  "市场出价": "bid", "展现量": "", "点击量": "", "点击率": "", "花费": "",
  "平均点击花费": "", "千次展现花费": "", "成交笔数": "", "成交金额": "",
  "投入产出比": "", "收藏宝贝数": "", "加购宝贝数": ""
}, extra);

// 通用导入参数（ignoreUnmapped 跳过未映射列检查）
function importParams(filename, content, library) {
  return { files: [{ filename, content }], library, column_mapping: COL_MAP(), ignoreUnmapped: true };
}

// ===== 测试用词库/类目（测试后清理）=====
const TEST_LIB = '单元测试库';
const TEST_CAT = '单元测试类目';

async function main() {
  const CDP_URL = await discoverTarget();
  console.log('CDP目标:', CDP_URL);
  await connect(CDP_URL);
  await send('Runtime.enable');
  await sleep(1000);

  // ===== 模块1：回收站 CRUD =====
  console.log('\n===== 模块1：回收站 CRUD =====');
  await testTrash();

  // ===== 模块2：入库重复提示 =====
  console.log('\n===== 模块2：入库重复提示 =====');
  await testPromoteDuplicate();

  // ===== 模块3：图表新数据 =====
  console.log('\n===== 模块3：图表新数据 =====');
  await testCharts();

  // ===== 模块4：效果数据新字段 =====
  console.log('\n===== 模块4：效果数据新字段 =====');
  await testEffectNewFields();

  // ===== 模块5：过滤词 keep_file_cat 导入 =====
  console.log('\n===== 模块5：过滤词 keep_file_cat 导入 =====');
  await testFilterKeepFileCat();

  // 汇总
  const failed = results.filter(r => !r.pass);
  console.log('\n========== 单元测试汇总 ==========');
  console.log(`总计: ${results.length} 项, 通过: ${results.length - failed.length}, 失败: ${failed.length}`);
  if (failed.length) {
    console.log('失败项:', failed.map(f => f.name).join(', '));
    process.exit(1);
  }
  ws.close();
  process.exit(0);
}

// ===== 模块1：回收站 CRUD =====
async function testTrash() {
  // 1.1 准备：导入测试词到 staging，入库到测试词库
  const csv = '关键词,展现量,点击量,竞争度,搜索指数\r\n单测甲A,1000,50,800,12000\r\n单测甲B,2000,80,600,8000\r\n';
  let r = await api('import', importParams('unit_trash.csv', csv, TEST_LIB));
  record('1.1 导入测试词到staging', r && !r.__error && r.ok === true, r);

  // 取 staging 中的测试词 id
  const stg = await api('staging:list', { page: 1, limit: 100, keyword: '单测甲' });
  const stgIds = stg?.rows?.map(row => row.id) || [];
  record('1.2 staging中找到测试词', stgIds.length >= 2, `找到${stgIds.length}条`);

  // 入库
  if (stgIds.length === 0) {
    record('1.3 测试词入库', false, 'staging中无测试词，跳过入库');
  } else {
    r = await api('keywords:promote', { library: TEST_LIB, category: TEST_CAT, filtered: false, ids: stgIds, force: true });
    record('1.3 测试词入库', r && !r.__error && r.ok === true && r.promoted >= 2, `promoted=${r?.promoted}`);
  }

  // 1.4 删除关键词 → 应进入回收站
  const kwList = await api('keywords:list', { page: 1, limit: 100, library: TEST_LIB, category: TEST_CAT });
  const kwIds = kwList?.rows?.map(row => row.id) || [];
  record('1.4 词库中找到测试词', kwIds.length >= 2, `找到${kwIds.length}条`);

  r = await api('keywords:delete', { ids: kwIds });
  record('1.5 删除关键词', r && !r.__error && r.ok === true, r);

  // 1.6 回收站中应有刚删除的词
  r = await api('trash:list', { page: 1, limit: 100, library: TEST_LIB });
  const trashRows = r?.rows || [];
  const trashIds = trashRows.map(row => row.id);
  record('1.6 回收站中有删除的词', r && !r.__error && trashRows.length >= 2, `回收站${trashRows.length}条`);

  // 1.7 回收站搜索
  r = await api('trash:list', { page: 1, limit: 100, keyword: '单测甲A' });
  record('1.7 回收站关键词搜索', r && !r.__error && r.rows?.length === 1, `搜索结果${r?.rows?.length}条`);

  // 1.8 恢复一条
  if (trashIds.length > 0) {
    r = await api('trash:restore', { ids: [trashIds[0]] });
    record('1.8 恢复关键词', r && !r.__error && r.ok === true && r.restored === 1, `restored=${r?.restored}`);

    // 验证恢复后词库中存在
    const kwAfter = await api('keywords:list', { page: 1, limit: 100, library: TEST_LIB, category: TEST_CAT });
    const hasRestored = kwAfter?.rows?.some(row => row.keyword === '单测甲A');
    record('1.9 恢复后词库中存在', hasRestored === true, `词库中${kwAfter?.rows?.length}条`);
  }

  // 1.10 彻底删除剩余回收站项
  const trashRemain = await api('trash:list', { page: 1, limit: 100, library: TEST_LIB });
  const remainIds = trashRemain?.rows?.map(row => row.id) || [];
  if (remainIds.length > 0) {
    r = await api('trash:delete', { ids: remainIds });
    record('1.10 彻底删除回收站项', r && !r.__error && r.ok === true, r);
  }

  // 1.11 清空测试词库（也测试 clearLibrary → 回收站路径）
  r = await api('keywords:clearLibrary', { library: TEST_LIB, category: TEST_CAT });
  record('1.11 清空测试类目', r && !r.__error && r.ok === true, r);

  // 清理回收站残留
  const trashLeft = await api('trash:list', { page: 1, limit: 100, library: TEST_LIB });
  const leftIds = trashLeft?.rows?.map(row => row.id) || [];
  if (leftIds.length > 0) {
    await api('trash:delete', { ids: leftIds });
  }
  // 清空 staging 测试数据
  await api('staging:clear', {});
}

// ===== 模块2：入库重复提示 =====
async function testPromoteDuplicate() {
  const csv = '关键词,展现量,竞争度,搜索指数\r\n重复测试词X,500,300,5000\r\n';
  let r = await api('import', importParams('unit_dup.csv', csv, TEST_LIB));
  record('2.1 导入重复测试词', r && !r.__error && r.ok === true, r);

  const stg = await api('staging:list', { page: 1, limit: 10, keyword: '重复测试词X' });
  const stgIds = stg?.rows?.map(row => row.id) || [];
  record('2.2 staging找到测试词', stgIds.length === 1, `找到${stgIds.length}条`);

  // 2.3 第一次入库（无重复，force 跳过预检）
  if (stgIds.length === 0) {
    record('2.3 首次入库', false, 'staging中无测试词');
    record('2.5 重复入库返回needConfirm', false, '前置条件失败');
    record('2.6 覆盖入库', false, '前置条件失败');
    record('2.7 force跳过确认', false, '前置条件失败');
    return;
  }
  r = await api('keywords:promote', { library: TEST_LIB, category: TEST_CAT, filtered: false, ids: stgIds, force: true });
  record('2.3 首次入库', r && !r.__error && r.ok === true && r.promoted === 1, `promoted=${r?.promoted}`);

  // 2.4 重新导入同一词
  r = await api('import', importParams('unit_dup2.csv', csv, TEST_LIB));
  const stg2 = await api('staging:list', { page: 1, limit: 10, keyword: '重复测试词X' });
  const stgIds2 = stg2?.rows?.filter(row => !stgIds.includes(row.id)).map(row => row.id) || [];

  // 2.5 再次入库（不 force）→ 应返回 needConfirm
  r = await api('keywords:promote', { library: TEST_LIB, category: TEST_CAT, filtered: false, ids: stgIds2 });
  record('2.5 重复入库返回needConfirm', r && !r.__error && r.needConfirm === true && r.duplicates === 1, `needConfirm=${r?.needConfirm}, duplicates=${r?.duplicates}`);

  // 2.6 overwrite=true → 覆盖入库
  r = await api('keywords:promote', { library: TEST_LIB, category: TEST_CAT, filtered: false, ids: stgIds2, overwrite: true });
  record('2.6 覆盖入库', r && !r.__error && r.ok === true && r.promoted >= 1, `promoted=${r?.promoted}`);

  // 2.7 force=true → 跳过确认直接入库（跳过重复）
  r = await api('import', importParams('unit_dup3.csv', csv, TEST_LIB));
  const stg3 = await api('staging:list', { page: 1, limit: 10, keyword: '重复测试词X' });
  const stgIds3 = stg3?.rows?.filter(row => !stgIds.includes(row.id) && !stgIds2.includes(row.id)).map(row => row.id) || [];
  r = await api('keywords:promote', { library: TEST_LIB, category: TEST_CAT, filtered: false, ids: stgIds3, force: true });
  record('2.7 force跳过确认', r && !r.__error && r.ok === true, `promoted=${r?.promoted}, skipped=${r?.skipped}`);

  // 清理
  await api('keywords:clearLibrary', { library: TEST_LIB, category: TEST_CAT });
  const trashLeft = await api('trash:list', { page: 1, limit: 100, library: TEST_LIB });
  const leftIds = trashLeft?.rows?.map(row => row.id) || [];
  if (leftIds.length > 0) await api('trash:delete', { ids: leftIds });
  await api('staging:clear', {});
}

// ===== 模块3：图表新数据 =====
async function testCharts() {
  let r = await api('stats:charts');
  record('3.1 stats:charts 返回', r && !r.__error, r?.__error || 'ok');

  // 3.2 lenDist 长度分布
  const lenDist = r?.lenDist;
  record('3.2 lenDist 是数组', Array.isArray(lenDist), `类型=${typeof lenDist}`);
  if (Array.isArray(lenDist)) {
    const validNames = lenDist.every(item => typeof item.name === 'string' && typeof item.c === 'number');
    record('3.3 lenDist 数据结构', validNames, JSON.stringify(lenDist));
  }

  // 3.4 roiTop ROI TOP10
  const roiTop = r?.roiTop;
  record('3.4 roiTop 是数组', Array.isArray(roiTop), `类型=${typeof roiTop}`);
  if (Array.isArray(roiTop)) {
    record('3.5 roiTop 最多10条', roiTop.length <= 10, `条数=${roiTop.length}`);
  }

  // 3.6 impTop 展现 TOP10
  const impTop = r?.impTop;
  record('3.6 impTop 是数组', Array.isArray(impTop), `类型=${typeof impTop}`);
  if (Array.isArray(impTop)) {
    record('3.7 impTop 最多10条', impTop.length <= 10, `条数=${impTop.length}`);
  }

  // 3.8 原有图表数据仍存在
  record('3.8 原有图表数据保留', Array.isArray(r?.compDist) && Array.isArray(r?.libDist) && Array.isArray(r?.catDist), `compDist=${Array.isArray(r?.compDist)}, libDist=${Array.isArray(r?.libDist)}`);
}

// ===== 模块4：效果数据新字段 =====
async function testEffectNewFields() {
  // 先入库一个测试词以确保 matched
  const csv = '关键词,展现量,竞争度,搜索指数\r\n效果测试词Y,800,400,6000\r\n';
  let r = await api('import', importParams('unit_eff.csv', csv, TEST_LIB));
  const stg = await api('staging:list', { page: 1, limit: 10, keyword: '效果测试词Y' });
  const stgIds = stg?.rows?.map(row => row.id) || [];
  await api('keywords:promote', { library: TEST_LIB, category: TEST_CAT, filtered: false, ids: stgIds, force: true });

  // 4.1 导入含新字段的效果数据
  const effCsv = '关键词,展现量,点击量,点击率,花费,平均点击花费,千次展现花费,成交笔数,成交金额,投入产出比,收藏宝贝数,加购宝贝数\r\n'
    + '效果测试词Y,1000,50,5.0,25.5,0.51,25.5,3,300,11.76,15,8\r\n'
    + '不匹配词ZZZ,100,1,1.0,0.5,0.5,5.0,0,0,0,0,0\r\n';
  r = await api('effect:import', { files: [{ filename: 'unit_effect.csv', content: effCsv }] });
  record('4.1 effect:import 含新字段', r && !r.__error && r.ok === true && r.total === 2 && r.matched === 1, r);

  // 4.2 验证新字段已存储
  r = await api('effect:list', { page: 1, limit: 50 });
  const row = r?.rows?.find(x => x.keyword === '效果测试词Y');
  record('4.2 effect:list 找到测试词', !!row, `rows=${r?.rows?.length}, 找到=${!!row}`);
  if (row) {
    record('4.3 click_rate 已存储', typeof row.click_rate === 'number' && row.click_rate === 5.0, `click_rate=${row.click_rate}`);
    record('4.4 cpm 已存储', typeof row.cpm === 'number' && row.cpm === 25.5, `cpm=${row.cpm}`);
    record('4.5 fav 已存储', typeof row.fav === 'number' && row.fav === 15, `fav=${row.fav}`);
    record('4.6 cart 已存储', typeof row.cart === 'number' && row.cart === 8, `cart=${row.cart}`);
  }

  // 4.3 清理
  await api('effect:clear');
  await api('keywords:clearLibrary', { library: TEST_LIB, category: TEST_CAT });
  const trashLeft = await api('trash:list', { page: 1, limit: 100, library: TEST_LIB });
  const leftIds = trashLeft?.rows?.map(row => row.id) || [];
  if (leftIds.length > 0) await api('trash:delete', { ids: leftIds });
  await api('staging:clear', {});
}

// ===== 模块5：过滤词 keep_file_cat 导入 =====
async function testFilterKeepFileCat() {
  // 5.1 导入带"类目"列的过滤词文件（不指定 category → keep_file_cat 模式）
  const filterCsv = '过滤词,类目\r\nkeepfile测试词1,keepfile类目A\r\nkeepfile测试词2,keepfile类目B\r\n';
  let r = await api('filter:import', { files: [{ filename: 'unit_filter.csv', content: filterCsv }], library: '通用词库' });
  record('5.1 filter:import keep_file_cat', r && !r.__error && r.ok === true, r);

  // 5.2 验证类目自动分类
  r = await api('filter:list', { page: 1, limit: 100, keyword: 'keepfile测试词', library: '通用词库' });
  const rows = r?.rows || [];
  record('5.2 过滤词已导入', rows.length >= 2, `找到${rows.length}条`);
  if (rows.length >= 2) {
    const catA = rows.some(row => row.category === 'keepfile类目A');
    const catB = rows.some(row => row.category === 'keepfile类目B');
    record('5.3 类目按文件列自动分类', catA && catB, `catA=${catA}, catB=${catB}`);
  }

  // 5.4 清理：删除测试过滤词
  for (const cat of ['keepfile类目A', 'keepfile类目B']) {
    r = await api('filter:delete', { library: '通用词库', category: cat });
    record(`5.4 清理${cat}`, r && !r.__error, r?.__error || 'ok');
  }
  // 清理 filter_categories 中的测试类目
  await evalJS(`window.electronAPI.invoke('filter:delCategory', ${JSON.stringify({ library: '通用词库', category: 'keepfile类目A' })})`, true);
  await evalJS(`window.electronAPI.invoke('filter:delCategory', ${JSON.stringify({ library: '通用词库', category: 'keepfile类目B' })})`, true);
}

main().catch(e => { console.error('测试脚本异常:', e.message); process.exit(2); });