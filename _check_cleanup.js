// 清理迁移测试残留：测试关键词 + 测试词库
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
    // 删除测试关键词
    const kw = await evalJs(`window.electronAPI.invoke("keywords:list", ${JSON.stringify({ keyword: 'movetest关键词C', limit: 50 })})`);
    const ids = (kw.rows || []).map(r => r.id);
    if (ids.length) await evalJs(`window.electronAPI.invoke("keywords:delete", ${JSON.stringify({ ids })})`);
    console.log('删除测试关键词:', ids.length, '条');
    // 删除测试词库
    for (const l of ['movetest源库2', 'movetest目标库2']) {
      try { const r = await evalJs(`window.electronAPI.invoke("library:delete", ${JSON.stringify({ name: l })})`); console.log('删除词库', l, ':', JSON.stringify(r)); } catch (e) { console.log('删除词库', l, '失败:', e.message); }
    }
    process.exit(0);
  }, 1000);
})();