// CDP 精确诊断：绕过 shim 直接测 api_invoke，检查前端并发状态
const http = require('http');

function getPages() {
  return new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:9223/json', (res) => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => resolve(JSON.parse(d)));
    }).on('error', reject);
  });
}

async function main() {
  const pages = await getPages();
  const page = pages.find(p => p.type === 'page');
  if (!page) { console.log('No page'); process.exit(1); }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  });
  function send(method, params = {}) {
    return new Promise((resolve) => {
      const mid = ++id; pending.set(mid, resolve);
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
  }
  function evalJS(expr) {
    return send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  }

  ws.addEventListener('open', async () => {
    await send('Runtime.enable');

    // A. 直接 invoke api_invoke（绕过 shim）
    console.log('--- A: direct invoke api_invoke app:info ---');
    const tA = Date.now();
    const rA = await evalJS(`(async () => {
      try { const r = await window.__TAURI__.core.invoke('api_invoke', { action: 'app:info', params: {} }); return JSON.stringify({ ok: true, data: r }); }
      catch(e) { return JSON.stringify({ ok: false, err: String(e) }); }
    })()`);
    console.log('A result:', rA.result?.result?.value, `(${Date.now() - tA}ms)`);

    // B. 直接 invoke api_invoke settings:get
    console.log('--- B: direct invoke api_invoke settings:get ---');
    const tB = Date.now();
    const rB = await evalJS(`(async () => {
      try { const r = await window.__TAURI__.core.invoke('api_invoke', { action: 'settings:get', params: { key: 'lan_port', def: '3456' } }); return JSON.stringify({ ok: true, data: r }); }
      catch(e) { return JSON.stringify({ ok: false, err: String(e) }); }
    })()`);
    console.log('B result:', rB.result?.result?.value, `(${Date.now() - tB}ms)`);

    // C. 检查前端是否有 pending 的 fetch/invoke（通过 monkey-patch 计数）
    console.log('--- C: check pending invoke count ---');
    const rC = await evalJS(`(function(){
      // 检查页面上是否有 loading 状态
      const loaders = document.querySelectorAll('.loading, .spinner, [data-loading]');
      // 检查 toast 容器
      const toasts = document.querySelectorAll('.toast').length;
      return JSON.stringify({ loaders: loaders.length, toasts, readyState: document.readyState });
    })()`);
    console.log('C result:', rC.result?.result?.value);

    ws.close(); process.exit(0);
  });
  ws.addEventListener('error', (e) => { console.error('WS error:', e.message); process.exit(1); });
}
main().catch(e => { console.error(e); process.exit(1); });