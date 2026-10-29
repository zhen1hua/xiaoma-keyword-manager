// 清理测试副作用数据（误入库的全量staging词、回收站残留）
const http = require('http');

async function discoverTarget() {
  return new Promise((res, rej) => {
    http.get('http://127.0.0.1:9222/json', (r) => {
      let data = '';
      r.on('data', c => data += c);
      r.on('end', () => {
        const targets = JSON.parse(data);
        const page = targets.find(t => t.type === 'page');
        page ? res(page.webSocketDebuggerUrl) : rej(new Error('no target'));
      });
    }).on('error', rej);
  });
}

let ws, msgId = 0;
const pending = new Map();

async function main() {
  const url = await discoverTarget();
  ws = new WebSocket(url);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg.result); pending.delete(msg.id); }
  };
  await new Promise(r => ws.onopen = r);

  function send(method, params = {}) {
    return new Promise(resolve => {
      const id = ++msgId;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async function api(action, params = {}) {
    const r = await send('Runtime.evaluate', {
      expression: `window.electronAPI.invoke(${JSON.stringify(action)}, ${JSON.stringify(params)})`,
      awaitPromise: true, returnByValue: true
    });
    return r.result?.value;
  }

  // 检查并清理测试词库
  let r = await api('library:list');
  console.log('当前词库:', r?.libraries);

  for (const lib of ['单元测试库', '集成测试库']) {
    if (r?.libraries?.includes(lib)) {
      const kw = await api('keywords:list', { page: 1, limit: 1, library: lib });
      console.log(`${lib}: ${kw?.total} 条`);
      await api('keywords:clearLibrary', { library: lib });
      await api('library:delete', { library: lib });
      console.log(`${lib} 已清理`);
    }
  }

  // 清空回收站（分批删除）
  let deleted = 0;
  while (true) {
    r = await api('trash:list', { page: 1, limit: 500 });
    const ids = r?.rows?.map(x => x.id) || [];
    if (ids.length === 0) break;
    await api('trash:delete', { ids });
    deleted += ids.length;
    if (deleted % 10000 === 0) console.log(`已删除 ${deleted} 条...`);
  }
  console.log(`回收站共清理: ${deleted} 条`);

  // 验证正常词库不受影响
  r = await api('keywords:list', { page: 1, limit: 1 });
  console.log('词库关键词总数:', r?.total);

  ws.close();
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });