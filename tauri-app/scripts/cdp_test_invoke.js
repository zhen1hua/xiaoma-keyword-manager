// CDP 测试脚本：通过 invoke 测试 Rust 侧 API 响应
const http = require('http');

function getPages() {
  return new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:9223/json', (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve(JSON.parse(data)));
    }).on('error', reject);
  });
}

async function main() {
  const pages = await getPages();
  const page = pages.find(p => p.type === 'page');
  if (!page) { console.log('No page found'); process.exit(1); }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });

  function send(method, params = {}) {
    return new Promise((resolve) => {
      const msgId = ++id;
      pending.set(msgId, resolve);
      ws.send(JSON.stringify({ id: msgId, method, params }));
    });
  }

  function evalJS(expression) {
    return send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  }

  ws.addEventListener('open', async () => {
    await send('Runtime.enable');

    // 测试1：直接调用 __TAURI__.core.invoke
    console.log('--- Test 1: direct invoke app_info ---');
    const t1 = Date.now();
    const r1 = await evalJS(`(async () => {
      try {
        const r = await window.__TAURI__.core.invoke('app_info');
        return JSON.stringify({ ok: true, data: r, ms: ${Date.now()} });
      } catch(e) { return JSON.stringify({ ok: false, err: String(e) }); }
    })()`);
    console.log('app_info result:', r1.result?.result?.value, `(${Date.now() - t1}ms)`);

    // 测试2：通过 electronAPI shim 调用
    console.log('--- Test 2: electronAPI.invoke settings:get ---');
    const t2 = Date.now();
    const r2 = await evalJS(`(async () => {
      try {
        const r = await window.electronAPI.invoke('settings:get', { key: 'lan_port', def: '3456' });
        return JSON.stringify({ ok: true, data: r });
      } catch(e) { return JSON.stringify({ ok: false, err: String(e) }); }
    })()`);
    console.log('settings:get result:', r2.result?.result?.value, `(${Date.now() - t2}ms)`);

    // 测试3：调用可能耗时的 API（stats:get）
    console.log('--- Test 3: stats:get ---');
    const t3 = Date.now();
    const r3 = await evalJS(`(async () => {
      try {
        const r = await window.electronAPI.invoke('stats:get', {});
        return JSON.stringify({ ok: true, data: r });
      } catch(e) { return JSON.stringify({ ok: false, err: String(e) }); }
    })()`);
    console.log('stats:get result:', r3.result?.result?.value?.slice(0, 300), `(${Date.now() - t3}ms)`);

    // 测试4：检查 UI 状态（侧栏词库列表是否加载）
    console.log('--- Test 4: UI state ---');
    const r4 = await evalJS(`(function(){
      const sideLibs = document.querySelectorAll('.side-sub').length;
      const stagingRows = document.querySelectorAll('#workBody tr').length;
      const statEl = document.getElementById('totalStaging');
      return JSON.stringify({ sideSubs: sideLibs, stagingRows: stagingRows, totalStaging: statEl ? statEl.textContent : 'missing' });
    })()`);
    console.log('UI state:', r4.result?.result?.value);

    ws.close();
    process.exit(0);
  });

  ws.addEventListener('error', (e) => { console.error('WS error:', e.message); process.exit(1); });
}

main().catch(e => { console.error(e); process.exit(1); });