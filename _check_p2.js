// CDP 验证：P2 全部功能
const WS_URL = 'ws://127.0.0.1:9222/devtools/page/06F533D1F443483F7B89A3A4B76C083D';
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
  console.log('=== P2 验证 ===');
  console.log('1. 初始化异常数:', exceptions.length);
  exceptions.forEach(x => console.log('   ' + x));

  // P2-12: staging:list 返回 exists_in_keywords
  let r = await evalJS(`(async function(){
    const r = await window.electronAPI.invoke('staging:list', { page: 1, limit: 5 });
    const hasField = r.rows.length ? r.rows.every(x => 'exists_in_keywords' in x) : true;
    return hasField ? '✓ exists_in_keywords 字段已返回' : '✗ 缺少 exists_in_keywords';
  })()`);
  console.log('2. P2-12 暂存重复标记:', r.result.result.value);

  // P2-12: WORK_CELL 渲染 dup-mark
  r = await evalJS(`(function(){
    const html = WORK_CELL.keyword({ keyword: '测试', exists_in_keywords: 1 });
    return html.includes('dup-mark') && html.includes('已入库') ? '✓ 重复标记渲染' : '✗ 无标记: ' + html;
  })()`);
  console.log('3. P2-12 重复标记渲染:', r.result.result.value);

  // P2-10: dedupCheck API
  r = await evalJS(`(async function(){
    try {
      const r = await window.electronAPI.invoke('keywords:dedupCheck');
      return r && typeof r.dupWordCount === 'number' && Array.isArray(r.rows) ? '✓ dupWordCount=' + r.dupWordCount : '✗ ' + JSON.stringify(r).substring(0,80);
    } catch(e) { return '✗ 异常: ' + e.message; }
  })()`);
  console.log('4. P2-10 跨库去重检测:', r.result.result.value);

  // P2-10: 弹窗开关
  r = await evalJS(`(async function(){
    openDedupCheck();
    await new Promise(r => setTimeout(r, 100));
    const v1 = document.getElementById('dedupMask').classList.contains('show');
    closeDedupCheck();
    const v2 = !document.getElementById('dedupMask').classList.contains('show');
    return v1 && v2 ? '✓ 弹窗开关正常' : '✗ v1=' + v1 + ' v2=' + v2;
  })()`);
  console.log('5. P2-10 去重弹窗:', r.result.result.value);

  // P2-11: compareLibs API（用不存在的库，期望报错或空）
  r = await evalJS(`(async function(){
    try {
      const r = await window.electronAPI.invoke('keywords:compareLibs', { libA: '通用库', libB: '通用库' });
      return '✗ 相同库应报错';
    } catch(e) { return e.message.includes('不同') ? '✓ 相同库正确报错' : '✗ ' + e.message; }
  })()`);
  console.log('6. P2-11 库间对比校验:', r.result.result.value);

  // P2-11: 弹窗开关 + 下拉填充
  r = await evalJS(`(async function(){
    openCompareLibs();
    await new Promise(r => setTimeout(r, 100));
    const v1 = document.getElementById('compareMask').classList.contains('show');
    const optCount = document.getElementById('cmpLibA').options.length;
    closeCompareLibs();
    const v2 = !document.getElementById('compareMask').classList.contains('show');
    return v1 && v2 && optCount > 0 ? '✓ 弹窗正常，词库选项=' + optCount : '✗ v1=' + v1 + ' v2=' + v2 + ' opts=' + optCount;
  })()`);
  console.log('7. P2-11 对比弹窗:', r.result.result.value);

  // P2-13: columns:addCustom API（测试后清理，避免污染）
  r = await evalJS(`(async function(){
    try {
      const r = await window.electronAPI.invoke('columns:addCustom', { name: '__P2测试列__' });
      const ok = r && r.ok && r.field;
      // 清理：从 imported_columns 和 custom_fields 移除测试字段
      const cols = JSON.parse((await window.electronAPI.invoke('settings:get', { key: 'imported_columns', def: '[]' })).value || '[]');
      const cleanedCols = cols.filter(c => c.field !== r.field);
      await window.electronAPI.invoke('settings:set', { key: 'imported_columns', value: JSON.stringify(cleanedCols) });
      const cf = JSON.parse((await window.electronAPI.invoke('settings:get', { key: 'custom_fields', def: '[]' })).value || '[]');
      const cleanedCf = cf.filter(f => f !== r.field);
      await window.electronAPI.invoke('settings:set', { key: 'custom_fields', value: JSON.stringify(cleanedCf) });
      return ok ? '✓ field=' + r.field + '（已清理）' : '✗ ' + JSON.stringify(r).substring(0,80);
    } catch(e) { return '✗ 异常: ' + e.message; }
  })()`);
  console.log('8. P2-13 新增业务列:', r.result.result.value);

  // P2-13: keywords:setField API（不存在的 id）
  r = await evalJS(`(async function(){
    try {
      const r = await window.electronAPI.invoke('keywords:setField', { ids: [999999999], field: 'note', value: 'x' });
      return r && r.ok ? '✓ 无异常' : '✗ ' + JSON.stringify(r);
    } catch(e) { return '✗ 异常: ' + e.message; }
  })()`);
  console.log('9. P2-13 批量改字段值:', r.result.result.value);

  // P2-13: 批量改值弹窗
  r = await evalJS(`(async function(){
    const fns = ['openSetField','closeSetField','confirmSetField','addBizColumn'].every(f => typeof window[f] === 'function');
    const btns = [...document.querySelectorAll('button')].filter(b => b.textContent.includes('批量改字段值')).length;
    const mask = !!document.getElementById('setFieldMask');
    return fns && btns === 1 && mask ? '✓ 函数+按钮+弹窗齐全' : '✗ fns=' + fns + ' btns=' + btns + ' mask=' + mask;
  })()`);
  console.log('10. P2-13 批量改值UI:', r.result.result.value);

  // 列设置弹窗含新增业务列按钮
  r = await evalJS(`(async function(){
    toggleColPop('kw');
    await new Promise(r => setTimeout(r, 100));
    const pop = document.getElementById('kwColPop');
    const hasBtn = pop.innerHTML.includes('新增业务列');
    toggleColPop('kw');
    return hasBtn ? '✓ 列设置含新增业务列按钮' : '✗ 未找到按钮';
  })()`);
  console.log('11. P2-13 列设置入口:', r.result.result.value);

  console.log('=== P2 验证完成，异常数:', exceptions.length, '===');
  ws.close();
  process.exit(0);
};
ws.onerror = (e) => { console.log('WebSocket错误:', e.message); process.exit(1); };