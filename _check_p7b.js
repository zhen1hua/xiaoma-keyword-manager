// 快速查过滤词库和被过滤词数据量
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
    // 过滤词库各库类目词数
    const libs = await evalJs(`window.electronAPI.invoke('filter:libs:status').then(r=>r.libraries)`);
    console.log('过滤词库列表:', JSON.stringify(libs));
    // 查通用词库各类目词数
    const cats = await evalJs(`window.electronAPI.invoke('filter:list', {library:'通用词库', catsOnly:true})`);
    console.log('通用词库类目:', JSON.stringify(cats.cats));
    // 被过滤词数据量
    const ex = await evalJs(`window.electronAPI.invoke('excluded:list', {page:1, limit:5})`);
    console.log('被过滤词总数:', ex.total, '样例:', JSON.stringify(ex.rows.slice(0,2)));
    // 已入库词库列表
    const klibs = await evalJs(`window.electronAPI.invoke('library:list')`);
    console.log('已入库词库:', JSON.stringify(klibs.libraries), '类目:', JSON.stringify(klibs.categories));
    process.exit(0);
  }, 1000);
})();