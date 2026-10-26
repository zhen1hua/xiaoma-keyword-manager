// 清理p9测试数据（通过应用API，避免DB冲突）
const http = require('http');
function getPageWsUrl() { return new Promise((resolve, reject) => { http.get('http://127.0.0.1:9222/json', (res) => { let data = ''; res.on('data', c => data += c); res.on('end', () => { const pages = JSON.parse(data).filter(t => t.type === 'page'); if (!pages.length) return reject(new Error('无页面')); resolve(pages[0].webSocketDebuggerUrl); }); }).on('error', reject); }); }
(async () => {
  const ws = new WebSocket(await getPageWsUrl());
  let msgId = 0; const pending = new Map();
  ws.onmessage = (ev) => { const msg = JSON.parse(ev.data); if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } };
  const send = (m, p = {}) => new Promise(res => { const id = ++msgId; pending.set(id, res); ws.send(JSON.stringify({ id, method: m, params: p })); });
  const evalJs = async (e) => { const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); return r.result?.result?.value; };
  ws.onopen = () => setTimeout(async () => {
    // 清理 staging 测试词
    const stg = await evalJs(`window.electronAPI.invoke('staging:list', {page:1, limit:500})`);
    const p9ids = (stg.rows || []).filter(r => r.keyword && r.keyword.startsWith('p9词')).map(r => r.id);
    if (p9ids.length) {
      await evalJs(`window.electronAPI.invoke('staging:delete', { ids: ${JSON.stringify(p9ids)} })`);
      console.log('删除staging测试词:', p9ids.length, '条');
    } else console.log('staging无p9测试词');
    // 清理测试批次
    const batches = await evalJs(`window.electronAPI.invoke('batches:list')`);
    const p9batch = (batches.batches || []).filter(b => b.file_name === 'p9_test.xlsx');
    for (const b of p9batch) {
      await evalJs(`window.electronAPI.invoke('batches:delete', { id: ${b.id} })`);
      console.log('删除测试批次:', b.id);
    }
    // 清理 import_file_configs
    const cfg = await evalJs(`window.electronAPI.invoke('settings:get', { key: 'import_file_configs', def: '{}' })`);
    const cfgObj = JSON.parse(cfg.value || '{}');
    delete cfgObj['p9_test.xlsx'];
    await evalJs(`window.electronAPI.invoke('settings:set', { key: 'import_file_configs', value: ${JSON.stringify(JSON.stringify(cfgObj))} })`);
    console.log('已清理 import_file_configs');
    // 清理来源 p9来源
    const sources = await evalJs(`window.electronAPI.invoke('settings:get', { key: 'import_sources', def: '[]' })`);
    const srcArr = JSON.parse(sources.value || '[]');
    const newSrc = srcArr.filter(s => s !== 'p9来源');
    if (newSrc.length !== srcArr.length) {
      await evalJs(`window.electronAPI.invoke('settings:set', { key: 'import_sources', value: ${JSON.stringify(JSON.stringify(newSrc))} })`);
      console.log('已清理来源 p9来源');
    }
    console.log('清理完成（自定义字段p9liea保留在表中，不影响功能）');
    process.exit(0);
  }, 1000);
})();