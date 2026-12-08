// CDP 诊断脚本：通过内置 WebSocket 连接 WebView2 调试端口，检查前端状态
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
  console.log('Page:', page.url);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const events = [];

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    } else if (msg.method === 'Runtime.consoleAPICalled') {
      events.push('[console] ' + msg.params.type + ' ' + (msg.params.args || []).map(a => a.value || a.description || '').join(' '));
    } else if (msg.method === 'Runtime.exceptionThrown') {
      events.push('[EXCEPTION] ' + JSON.stringify(msg.params.exceptionDetails).slice(0, 500));
    } else if (msg.method === 'Log.entryAdded') {
      events.push('[log] ' + msg.params.entry.level + ' ' + msg.params.entry.text);
    }
  });

  function send(method, params = {}) {
    return new Promise((resolve) => {
      const msgId = ++id;
      pending.set(msgId, resolve);
      ws.send(JSON.stringify({ id: msgId, method, params }));
    });
  }

  ws.addEventListener('open', async () => {
    await send('Runtime.enable');
    await send('Log.enable');

    const checks = [
      ['typeof window.electronAPI', 'electronAPI'],
      ['typeof window.__TAURI__', '__TAURI__'],
      ['typeof (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke)', 'invoke'],
      ['document.readyState', 'readyState'],
      ['document.body ? document.body.innerHTML.length : -1', 'bodyHTML len'],
      ['typeof window.IS_ELECTRON !== "undefined" ? window.IS_ELECTRON : "undefined"', 'IS_ELECTRON'],
    ];
    for (const [expr, name] of checks) {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
      const val = r.result?.result?.value;
      const err = r.result?.exceptionDetails;
      console.log(`${name}:`, JSON.stringify(val), err ? ' ERR: ' + JSON.stringify(err).slice(0, 200) : '');
    }

    // electronAPI 方法列表
    const r = await send('Runtime.evaluate', {
      expression: `(function(){ try { return Object.keys(window.electronAPI || {}).join(','); } catch(e) { return 'err: ' + e.message; } })()`,
      returnByValue: true
    });
    console.log('electronAPI keys:', r.result?.result?.value);

    // 打印捕获的事件
    if (events.length) {
      console.log('--- events ---');
      events.forEach(e => console.log(e));
    } else {
      console.log('(no console events captured)');
    }

    ws.close();
    process.exit(0);
  });

  ws.addEventListener('error', (e) => { console.error('WS error:', e.message); process.exit(1); });
}

main().catch(e => { console.error(e); process.exit(1); });