// CDP 验证：P1-6 批量备注/标签 + P1-9 全局搜索
const WS_URL = 'ws://127.0.0.1:9222/devtools/page/121F5B69FD009E47E6FB5B810F36515F';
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
  await new Promise(r => setTimeout(r, 3000));
  console.log('=== P1-6 / P1-9 验证 ===');
  console.log('1. 初始化异常数:', exceptions.length);
  exceptions.forEach(x => console.log('   ' + x));

  // P1-6 批量备注/标签
  let r = await evalJS(`(function(){
    const fns = ['batchNote','batchTag'].map(f => typeof window[f]);
    const btns = ['批量备注','批量打标签'].map(t => [...document.querySelectorAll('button')].filter(b => b.textContent.includes(t)).length);
    return JSON.stringify({ fns, btns });
  })()`);
  let v = JSON.parse(r.result.result.value);
  console.log('2. 批量函数存在:', v.fns[0] === 'function' && v.fns[1] === 'function' ? '✓' : '✗ ' + v.fns);
  console.log('3. 批量按钮存在:', v.btns[0] === 1 && v.btns[1] === 1 ? '✓' : '✗ ' + v.btns);

  // 后端 keywords:tag（不存在的 id，期望不报错）
  r = await evalJS(`(async function(){
    try {
      const r = await window.electronAPI.invoke('keywords:tag', { ids: [999999999], tags: '测试标签', mode: 'add' });
      return r && r.ok && r.count === 0 ? '✓ count=0 无异常' : '结果: ' + JSON.stringify(r);
    } catch(e) { return '✗ 异常: ' + e.message; }
  })()`);
  console.log('4. 后端 keywords:tag:', r.result.result.value);

  // 后端 keywords:note 批量（不存在的 id）
  r = await evalJS(`(async function(){
    try {
      const r = await window.electronAPI.invoke('keywords:note', { ids: [999999999], note: 'x' });
      return r && r.ok ? '✓ 无异常' : '结果: ' + JSON.stringify(r);
    } catch(e) { return '✗ 异常: ' + e.message; }
  })()`);
  console.log('5. 后端 keywords:note 批量:', r.result.result.value);

  // P1-9 全局搜索
  r = await evalJS(`(function(){
    const entry = [...document.querySelectorAll('.side-sub')].filter(s => s.textContent.includes('全局搜索')).length;
    const mask = !!document.getElementById('globalSearchMask');
    const input = !!document.getElementById('gsInput');
    const fns = ['openGlobalSearch','closeGlobalSearch','doGlobalSearch','debounceGlobalSearch'].map(f => typeof window[f]);
    return JSON.stringify({ entry, mask, input, fns });
  })()`);
  v = JSON.parse(r.result.result.value);
  console.log('6. 全局搜索入口:', v.entry === 1 ? '✓' : '✗');
  console.log('7. 搜索弹窗结构:', v.mask && v.input ? '✓' : '✗');
  console.log('8. 搜索函数存在:', v.fns.every(f => f === 'function') ? '✓' : '✗ ' + v.fns.join(','));

  // 后端 search:global（搜不存在的词）
  r = await evalJS(`(async function(){
    try {
      const r = await window.electronAPI.invoke('search:global', { keyword: 'ZZZ不存在的词ZZZ' });
      return r && r.keywords.length === 0 && r.staging.length === 0 ? '✓ 空结果无异常' : '结果: ' + JSON.stringify(r).substring(0,80);
    } catch(e) { return '✗ 异常: ' + e.message; }
  })()`);
  console.log('9. 后端 search:global:', r.result.result.value);

  // 打开弹窗验证交互
  r = await evalJS(`(async function(){
    openGlobalSearch();
    await new Promise(r => setTimeout(r, 150));
    const visible = document.getElementById('globalSearchMask').classList.contains('show');
    closeGlobalSearch();
    const closed = !document.getElementById('globalSearchMask').classList.contains('show');
    return visible && closed ? '✓ 弹窗开关正常' : '✗ visible=' + visible + ' closed=' + closed;
  })()`);
  console.log('10. 搜索弹窗开关:', r.result.result.value);

  console.log('=== 验证完成，异常数:', exceptions.length, '===');
  ws.close();
  process.exit(0);
};
ws.onerror = (e) => { console.log('WebSocket错误:', e.message); process.exit(1); };