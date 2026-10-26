// P6 端到端验证：已入库词被过滤词命中→转移→恢复→豁免 全流程
const http = require('http');
function getPageWsUrl() {
  return new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:9222/json', (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        const pages = JSON.parse(data).filter(t => t.type === 'page');
        if (!pages.length) return reject(new Error('无页面'));
        resolve(pages[0].webSocketDebuggerUrl);
      });
    }).on('error', reject);
  });
}
(async () => {
  const ws = new WebSocket(await getPageWsUrl());
  let msgId = 0; const pending = new Map(); const exceptions = [];
  ws.onopen = () => {
    ws.send(JSON.stringify({ id: ++msgId, method: 'Runtime.enable' }));
    setTimeout(run, 1500);
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails.text);
  };
  const send = (m, p = {}) => new Promise(res => { const id = ++msgId; pending.set(id, res); ws.send(JSON.stringify({ id, method: m, params: p })); });
  const evalJs = async (e) => { const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description?.slice(0, 300)); return r.result?.result?.value; };
  const api = (action, params) => evalJs(`window.electronAPI.invoke(${JSON.stringify(action)}, ${JSON.stringify(params)})`);

  async function run() {
    const results = []; const check = (n, c) => results.push(`${c ? '✓' : '✗'} ${n}`);
    const TEST_KW = 'p6e2etest词XYZ';
    const TEST_FW = 'p6e2etest';
    try {
      // 1. 导入测试词到暂存
      const imp = await api('import', { files: [{ filename: 't.csv', content: '关键词\n' + TEST_KW }] });
      check('导入暂存成功', imp && imp.imported >= 1);
      // 2. 入库到通用库
      const prom = await api('keywords:promote', { library: '通用库', category: '' });
      check('入库成功', prom && prom.promoted >= 1);
      // 3. 确认词在 keywords 中
      const kwBefore = await evalJs(`(async () => (await window.electronAPI.invoke("keywords:list", { keyword: "${TEST_KW}", limit: 10 })).rows.length)()`);
      check('入库后词在 keywords 中', kwBefore >= 1);
      // 4. 添加过滤词（触发 recompute → 转移）
      const fadd = await api('filter:add', { words: TEST_FW, library: '通用词库', category: 'custom' });
      check('添加过滤词成功', fadd && fadd.added >= 1);
      // 5. 词应已转移到 excluded_keywords
      const kwAfter = await evalJs(`(async () => (await window.electronAPI.invoke("keywords:list", { keyword: "${TEST_KW}", limit: 10 })).rows.length)()`);
      check('需求1: 命中后词从 keywords 转移（不在 keywords）', kwAfter === 0);
      const exList = await evalJs(`(async () => await window.electronAPI.invoke("excluded:list", { keyword: "${TEST_KW}", limit: 10 }))()`);
      check('需求2: 词出现在被过滤词表', exList && exList.total >= 1 && exList.rows.some(r => r.keyword === TEST_KW));
      const exId = exList.rows.find(r => r.keyword === TEST_KW)?.id;
      // 6. 恢复该词
      const restore = await api('excluded:restore', { ids: [exId] });
      check('需求2: 恢复成功', restore && restore.restored === 1);
      // 7. 词回到 keywords
      const kwRestored = await evalJs(`(async () => (await window.electronAPI.invoke("keywords:list", { keyword: "${TEST_KW}", limit: 10 })).rows.length)()`);
      check('需求2: 恢复后词回到 keywords', kwRestored >= 1);
      // 8. 豁免验证：再次触发 recompute（添加无关过滤词），恢复的词不应被转移
      await api('filter:add', { words: 'p6noopword', library: '通用词库', category: 'custom' });
      const kwFinal = await evalJs(`(async () => (await window.electronAPI.invoke("keywords:list", { keyword: "${TEST_KW}", limit: 10 })).rows.length)()`);
      check('需求2: 豁免生效（recompute 后词仍在 keywords）', kwFinal >= 1);
      // 9. 清理：删除测试词、测试过滤词
      const kwRows = await evalJs(`(async () => (await window.electronAPI.invoke("keywords:list", { keyword: "${TEST_KW}", limit: 10 })).rows)()`);
      if (kwRows.length) await api('keywords:delete', { ids: kwRows.map(r => r.id) });
      const fwRows = await evalJs(`(async () => (await window.electronAPI.invoke("filter:list", { library: "通用词库", category: "custom" })).rows)()`);
      const fwIds = fwRows.filter(r => r.word_lower === TEST_FW || r.word_lower === 'p6noopword').map(r => r.id);
      if (fwIds.length) await api('filter:delete', { ids: fwIds });
      const stgRows = await evalJs(`(async () => (await window.electronAPI.invoke("staging:list", { keyword: "${TEST_KW}", limit: 10, excluded: "1" })).rows)()`);
      if (stgRows.length) await api('staging:delete', { ids: stgRows.map(r => r.id) });
      check('测试数据已清理', true);
      check('0 JS 异常', exceptions.length === 0);

      console.log('\n===== P6 端到端验证结果 =====');
      results.forEach(r => console.log(r));
      const passed = results.filter(r => r.startsWith('✓')).length;
      console.log(`\n总计: ${passed}/${results.length} 通过`);
      if (exceptions.length) exceptions.forEach(e => console.log('[exception]', e));
      process.exit(passed === results.length ? 0 : 1);
    } catch (e) {
      console.error('[E2E] 出错:', e.message);
      results.forEach(r => console.log(r));
      process.exit(1);
    }
  }
})();