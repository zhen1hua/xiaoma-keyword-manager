// 调试被过滤词搜索+分页
const http = require('http');
function getPageWsUrl() { return new Promise((resolve, reject) => { http.get('http://127.0.0.1:9222/json', (res) => { let data = ''; res.on('data', c => data += c); res.on('end', () => { const pages = JSON.parse(data).filter(t => t.type === 'page'); if (!pages.length) return reject(new Error('无页面')); resolve(pages[0].webSocketDebuggerUrl); }); }).on('error', reject); }); }
(async () => {
  const ws = new WebSocket(await getPageWsUrl());
  let msgId = 0; const pending = new Map();
  ws.onmessage = (ev) => { const msg = JSON.parse(ev.data); if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } };
  const send = (m, p = {}) => new Promise(res => { const id = ++msgId; pending.set(id, res); ws.send(JSON.stringify({ id, method: m, params: p })); });
  const evalJs = async (e) => { const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); return r.result?.result?.value; };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  ws.onopen = () => setTimeout(async () => {
    // 直接调 API 验证搜索
    const r1 = await evalJs(`window.electronAPI.invoke('excluded:list', {page:1, limit:20, keyword:'denim'})`);
    console.log('API搜索denim结果 total:', r1.total, 'rows:', r1.rows.length);
    const r2 = await evalJs(`window.electronAPI.invoke('excluded:list', {page:1, limit:20, keyword:'denim', library:'通用库'})`);
    console.log('API搜索denim+通用库 total:', r2.total);
    const r3 = await evalJs(`window.electronAPI.invoke('excluded:list', {page:1, limit:5})`);
    console.log('API limit=5 实际pageSize:', r3.pageSize, 'total:', r3.total);
    // 前端搜索测试
    await evalJs(`switchTab('excluded')`);
    await sleep(800);
    await evalJs(`document.getElementById('exKwSearch').value='denim'; debounceExKwSearch()`);
    await sleep(1000);
    console.log('前端搜索后 exKwTotalHead:', await evalJs(`document.getElementById('exKwTotalHead').textContent`));
    console.log('exKwSearch值:', await evalJs(`document.getElementById('exKwSearch').value`));
    console.log('exKwLibSel值:', await evalJs(`document.getElementById('exKwLibSel').value`));
    process.exit(0);
  }, 1000);
})();