// 清理迁移测试残留类目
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
  let msgId = 0; const pending = new Map();
  ws.onmessage = (ev) => { const msg = JSON.parse(ev.data); if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } };
  const send = (m, p = {}) => new Promise(res => { const id = ++msgId; pending.set(id, res); ws.send(JSON.stringify({ id, method: m, params: p })); });
  const evalJs = async (e) => { const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); return r.result?.result?.value; };
  ws.onopen = () => setTimeout(async () => {
    for (const c of ['movetestP', 'movetestP2', 'movetestX', 'movetestY', 'movetestZ']) {
      try { await evalJs(`window.electronAPI.invoke("filter:cat:delete", ${JSON.stringify({ name: c, library: '通用词库' })})`); console.log('删除类目', c, '成功'); } catch (e) { console.log('类目', c, ':', e.message); }
    }
    for (const c of ['movetestZ']) {
      try { await evalJs(`window.electronAPI.invoke("filter:cat:delete", ${JSON.stringify({ name: c, library: '行业词库' })})`); console.log('删除类目', c, '(行业)成功'); } catch (e) { console.log('类目', c, '(行业):', e.message); }
    }
    process.exit(0);
  }, 1000);
})();