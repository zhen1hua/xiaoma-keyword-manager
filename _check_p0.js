// CDP 验证：P0 前端功能（readFileSmart 编码识别）
const WS_URL = 'ws://127.0.0.1:9222/devtools/page/873B713F399AFD7CCFBE4EA9EFE256DC';
const ws = new WebSocket(WS_URL);
let id = 0;
const pending = new Map();
const exceptions = [];
function send(method, params) {
  return new Promise((resolve) => {
    const msgId = ++id;
    pending.set(msgId, resolve);
    ws.send(JSON.stringify({ id: msgId, method, params }));
  });
}
function evalJS(expr) {
  return send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
}
ws.onmessage = (e) => {
  const msg = JSON.parse(e.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
  if (msg.method === 'Runtime.exceptionThrown') {
    const d = msg.params.exceptionDetails;
    exceptions.push((d.exception && d.exception.description ? d.exception.description.split('\n')[0] : d.text));
  }
};
ws.onopen = async () => {
  await send('Runtime.enable');
  await send('Page.reload');
  await new Promise(r => setTimeout(r, 2500));
  console.log('=== P0 前端验证 ===');
  console.log('1. 初始化异常数:', exceptions.length);
  exceptions.forEach(x => console.log('   ' + x));

  // 2. readFileSmart 三种编码
  const r = await evalJS(`(async () => {
    const results = {};
    results.fnExists = typeof readFileSmart === 'function';
    // GBK 编码 "关键词"（淘宝导出 CSV 典型编码）
    const gbk = new File([new Uint8Array([0xB9,0xD8,0xBC,0xFC,0xB4,0xCA])], 't.csv');
    results.gbk = await readFileSmart(gbk);
    // UTF-8 BOM + "关键词"
    const bom = new File([new Uint8Array([0xEF,0xBB,0xBF,0xE5,0x85,0xB3,0xE9,0x94,0xAE,0xE8,0xAF,0x8D])], 't.csv');
    results.bom = await readFileSmart(bom);
    // 纯 UTF-8 "关键词"
    const utf8 = new File([new Uint8Array([0xE5,0x85,0xB3,0xE9,0x94,0xAE,0xE8,0xAF,0x8D])], 't.csv');
    results.utf8 = await readFileSmart(utf8);
    return JSON.stringify(results);
  })()`);
  const v = JSON.parse(r.result.result.value);
  console.log('2. readFileSmart 存在:', v.fnExists ? '✓' : '✗');
  console.log('3. GBK 解码:', v.gbk === '关键词' ? '✓ 正确解码' : '✗ 得到: ' + JSON.stringify(v.gbk));
  console.log('4. UTF-8 BOM 解码:', v.bom === '关键词' ? '✓ 正确解码且无BOM残留' : '✗ 得到: ' + JSON.stringify(v.bom));
  console.log('5. 纯 UTF-8 解码:', v.utf8 === '关键词' ? '✓' : '✗ 得到: ' + JSON.stringify(v.utf8));

  console.log('=== 验证完成 ===');
  ws.close();
  process.exit(0);
};
ws.onerror = (e) => { console.log('WebSocket错误:', e.message); process.exit(1); };