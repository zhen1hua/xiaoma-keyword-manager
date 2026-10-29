// 写操作冒烟测试：effect:import / effect:list / keywords:promote / filter:add+delete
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

async function main() {
  const CDP_URL = await discoverTarget();
  console.log('CDP目标:', CDP_URL);
  const ws = new WebSocket(CDP_URL);
  let msgId = 0;
  const pending = new Map();

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++msgId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evalJS(expression, awaitPromise = false) {
    const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, timeout: 60000 });
    if (r.exceptionDetails) return { __error: r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || '') };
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

  // ===== 1. effect:import（本次重写重点：接收files、服务端解析、COL_MAP映射）=====
  const csv = '关键词,展现量,点击量,花费,平均点击花费,成交笔数,成交金额,投入产出比\r\n女牛仔裤,1000,50,25.5,0.51,3,300,11.76\r\n牛仔裤,2000,80,40.0,0.50,5,500,12.5\r\n不存在的词xyz,100,1,0.5,0.5,0,0,0\r\n';
  let r = await api('effect:import', { files: [{ filename: 'test_effect.csv', content: csv }] });
  record('effect:import 导入效果数据', r && !r.__error && r.ok === true && r.total === 3 && r.matched === 2 && r.unmatched === 1, r);

  // ===== 2. effect:stats（验证 total/matched 字段）=====
  r = await api('effect:stats');
  record('effect:stats 导入后统计', r && !r.__error && r.total === 3 && r.matched === 2, r);

  // ===== 3. effect:list（验证 JOIN keywords、matched_only 过滤）=====
  r = await api('effect:list', { page: 1, limit: 10 });
  record('effect:list 全部列表', r && !r.__error && r.total === 3 && r.rows.length === 3, `total=${r?.total}, rows=${r?.rows?.length}`);

  r = await api('effect:list', { page: 1, limit: 10, matched_only: true });
  record('effect:list 仅已匹配', r && !r.__error && r.total === 2 && r.rows.every(row => row.keyword_id > 0), `total=${r?.total}`);

  // 验证 JOIN 字段（search_index 来自 keywords 表）
  r = await api('effect:list', { page: 1, limit: 10, matched_only: true });
  const hasJoinField = r?.rows?.some(row => row.search_index !== undefined || row.bid !== undefined);
  record('effect:list JOIN keywords 字段', hasJoinField === true, `search_index/bid 存在=${hasJoinField}`);

  // ===== 4. keywords:promote（验证 promote_sql 参数化）=====
  // 先取 staging 中未排除的几条
  const stg = await api('staging:list', { page: 1, limit: 3 });
  const stgIds = stg?.rows?.map(row => row.id) || [];
  const kwBefore = await api('keywords:list', { page: 1, limit: 1 });
  const totalBefore = kwBefore?.total || 0;
  r = await api('keywords:promote', { library: '通用库', category: '冒烟测试', filtered: false, ids: stgIds });
  const kwAfter = await api('keywords:list', { page: 1, limit: 1 });
  record('keywords:promote 推广入库', r && !r.__error && r.ok === true && r.promoted > 0, `promoted=${r?.promoted}, skipped=${r?.skipped}, 总数${totalBefore}→${kwAfter?.total}`);

  // ===== 5. filter:add + filter:delete（验证AC自动机dirty重建）=====
  r = await api('filter:add', { words: '冒烟测试过滤词', library: '通用词库', category: '冒烟测试' });
  record('filter:add 添加过滤词', r && !r.__error && r.added === 1, r);

  r = await api('filter:delete', { library: '通用词库', category: '冒烟测试' });
  record('filter:delete 删除过滤词', r && !r.__error, r);

  // ===== 6. effect:clear（清理测试数据）=====
  r = await api('effect:clear');
  record('effect:clear 清理效果数据', r && !r.__error && r.ok === true, r);

  // 汇总
  const failed = results.filter(r => !r.pass);
  console.log('\n========== 写操作测试汇总 ==========');
  console.log(`总计: ${results.length} 项, 通过: ${results.length - failed.length}, 失败: ${failed.length}`);
  if (failed.length) {
    console.log('失败项:', failed.map(f => f.name).join(', '));
    process.exit(1);
  }
  ws.close();
  process.exit(0);
}

main().catch(e => { console.error('测试脚本异常:', e.message); process.exit(2); });