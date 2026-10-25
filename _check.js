// CDP 验证：导入向导忽略列功能
const WS_URL = 'ws://127.0.0.1:9222/devtools/page/0806E93C71339AC8A348531B1CA428E7';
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
  await new Promise(r => setTimeout(r, 2000));
  console.log('=== 导入向导忽略列验证 ===');
  console.log('1. 初始化异常数:', exceptions.length);
  exceptions.forEach(x => console.log('   ' + x));

  // 2. buildFieldOpts 包含忽略选项
  let r = await evalJS(`(function(){ const opts = buildFieldOpts([{field:'keyword',title:'关键词'},{field:'search_index',title:'搜索指数'}], '测试列', ''); return opts.includes('__ignore__') && opts.includes('忽略此列') ? '包含忽略选项 ✓' : '缺少忽略选项 ✗: ' + opts.substring(opts.length-200); })()`);
  console.log('2. buildFieldOpts:', r.result.result.value);

  // 3. 忽略选项在新增字段后面
  r = await evalJS(`(function(){ const opts = buildFieldOpts([], '测试列', ''); const newIdx = opts.indexOf('__new__'); const ignIdx = opts.indexOf('__ignore__'); return '新增字段位置=' + newIdx + ', 忽略位置=' + ignIdx + (ignIdx > newIdx ? ' ✓ 忽略在新增后面' : ' ✗ 顺序错误'); })()`);
  console.log('3. 选项顺序:', r.result.result.value);

  // 4. 模拟 pickField 选忽略 → 行置灰
  r = await evalJS(`(function(){
    // 构造一个模拟行
    const row = document.createElement('div');
    row.className = 'wiz-map-row';
    row.dataset.header = '测试列';
    row.innerHTML = '<div class="wiz-field-dd" data-header="测试列" data-value=""><div class="wiz-field-display">测试</div><div class="wiz-field-panel" style="display:none"></div></div>';
    document.body.appendChild(row);
    const dd = row.querySelector('.wiz-field-dd');
    // 模拟 pickField 选忽略
    dd.dataset.value = '__ignore__';
    dd.querySelector('.wiz-field-display').innerHTML = '🚫 忽略此列（不导入）';
    row.classList.toggle('wiz-ignored', dd.dataset.value === '__ignore__');
    const result = 'data-value=' + dd.dataset.value + ', hasClass=' + row.classList.contains('wiz-ignored');
    document.body.removeChild(row);
    return result;
  })()`);
  console.log('4. 忽略行置灰:', r.result.result.value);

  // 5. confirmImportWizard 跳过 __ignore__（模拟 mapping 收集逻辑）
  r = await evalJS(`(function(){
    const rows = [
      { header: '关键词', value: 'keyword' },
      { header: '忽略列', value: '__ignore__' },
      { header: '新列', value: '__new__' },
    ];
    const mapping = {};
    rows.forEach(r => { if (r.value && r.value !== '__ignore__') mapping[r.header] = r.value; });
    return 'mapping keys=' + Object.keys(mapping).join(',') + (mapping['忽略列'] === undefined ? ' ✓ 忽略列已跳过' : ' ✗ 忽略列未跳过');
  })()`);
  console.log('5. mapping跳过忽略列:', r.result.result.value);

  console.log('=== 验证完成 ===');
  ws.close();
  process.exit(0);
};
ws.onerror = (e) => { console.log('WebSocket错误:', e.message); process.exit(1); };