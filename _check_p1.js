// CDP 验证：P1 功能（复制选中词 / 导出选中行 / 筛选方案保存）
const WS_URL = 'ws://127.0.0.1:9222/devtools/page/B4DE7C11730A447341B09C87DC65A3D8';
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
  console.log('=== P1 验证 ===');
  console.log('1. 初始化异常数:', exceptions.length);
  exceptions.forEach(x => console.log('   ' + x));

  // P1-7 复制选中词
  let r = await evalJS(`(function(){
    const fns = ['copySelectedKwords','getSelectedKwIds'].map(f => f + ':' + (typeof window[f] === 'function'));
    const btns = document.querySelectorAll('button');
    const copyBtns = [...btns].filter(b => b.textContent.includes('复制选中词')).length;
    return JSON.stringify({ fns, copyBtns });
  })()`);
  let v = JSON.parse(r.result.result.value);
  console.log('2. 复制函数存在:', v.fns.join(', '));
  console.log('3. 复制按钮数量(期望2):', v.copyBtns === 2 ? '✓' : '✗ 得到 ' + v.copyBtns);

  // renderDynRow 输出含 data-kw
  r = await evalJS(`(function(){
    const html = renderDynRow({id:1, keyword:'测试词X'}, [{key:'keyword'}], {keyword: r => '<td>'+r.keyword+'</td>'}, 'work-check');
    return html.includes('data-kw="测试词X"') ? '✓ data-kw 已注入' : '✗ 缺少 data-kw: ' + html.substring(0,120);
  })()`);
  console.log('4. 行渲染 data-kw:', r.result.result.value);

  // 无选中时复制提示
  r = await evalJS(`(async function(){
    document.querySelectorAll('.work-check').forEach(c => c.checked = false);
    await copySelectedKwords('work-check');
    const t = document.getElementById('toast');
    return t && t.textContent ? t.textContent : '(无toast)';
  })()`);
  console.log('5. 无选中复制提示:', r.result.result.value.includes('请先勾选') ? '✓ ' + r.result.result.value : '✗ ' + r.result.result.value);

  // P1-8 导出选中
  r = await evalJS(`(function(){
    const btns = [...document.querySelectorAll('button')].filter(b => b.textContent.includes('导出选中')).length;
    const fnSrc = exportCSV.toString();
    return JSON.stringify({ btns, hasIdsParam: fnSrc.includes('ids'), hasPendingIds: typeof pendingExportIds !== 'undefined' });
  })()`);
  v = JSON.parse(r.result.result.value);
  console.log('6. 导出选中按钮(期望1):', v.btns === 1 ? '✓' : '✗ 得到 ' + v.btns);
  console.log('7. exportCSV 支持 ids:', v.hasIdsParam && v.hasPendingIds ? '✓' : '✗');

  // 后端 export ids 支持（用不存在的 id，期望 count=0 不报错）
  r = await evalJS(`(async function(){
    try {
      const r = await window.electronAPI.invoke('export', { ids: [999999999] });
      return r && r.count === 0 ? '✓ count=0 无异常' : '结果: ' + JSON.stringify(r).substring(0,80);
    } catch(e) { return '✗ 异常: ' + e.message; }
  })()`);
  console.log('8. 后端 export ids:', r.result.result.value);

  // P1-5 筛选方案
  r = await evalJS(`(function(){
    const wfSel = !!document.getElementById('wfPlanSel');
    const kfSel = !!document.getElementById('kfPlanSel');
    const fns = ['saveFilterPlan','applyFilterPlan','delFilterPlan','refreshFilterPlans','collectFilterState','applyFilterState'].map(f => f + ':' + (typeof window[f] === 'function'));
    return JSON.stringify({ wfSel, kfSel, fns });
  })()`);
  v = JSON.parse(r.result.result.value);
  console.log('9. 方案下拉存在:', v.wfSel && v.kfSel ? '✓ wf+kf' : '✗');
  console.log('10. 方案函数存在:', v.fns.every(x => x.endsWith(':function')) ? '✓' : '✗ ' + v.fns.join(','));

  // 方案保存→读取→应用→删除 全流程
  r = await evalJS(`(async function(){
    // 设定筛选状态
    document.getElementById('wfKeyword').value = '方案测试词';
    document.getElementById('wfBidMax').value = '9.9';
    saveBaseFilterState('wf');
    // 保存方案
    const plan = collectFilterState('wf');
    plan.name = '__P1测试方案__';
    const plans = (filterPlansCache || []).filter(p => p.name !== '__P1测试方案__');
    plans.push(plan);
    await window.electronAPI.invoke('settings:set', { key: 'saved_filter_plans', value: JSON.stringify(plans) });
    filterPlansCache = plans;
    // 读回验证
    const r2 = await window.electronAPI.invoke('settings:get', { key: 'saved_filter_plans', def: '[]' });
    const saved = JSON.parse(r2.value);
    const found = saved.find(p => p.name === '__P1测试方案__');
    const saveOk = found && found.base.keyword === '方案测试词' && found.base.bidMax === '9.9';
    // 改变状态后应用方案
    document.getElementById('wfKeyword').value = '被覆盖的值';
    applyFilterState('wf', found);
    const applyOk = document.getElementById('wfKeyword').value === '方案测试词' && document.getElementById('wfBidMax').value === '9.9';
    // 清理：删除测试方案
    const cleaned = saved.filter(p => p.name !== '__P1测试方案__');
    await window.electronAPI.invoke('settings:set', { key: 'saved_filter_plans', value: JSON.stringify(cleaned) });
    filterPlansCache = cleaned;
    document.getElementById('wfKeyword').value = '';
    document.getElementById('wfBidMax').value = '';
    saveBaseFilterState('wf');
    return (saveOk ? '✓ 保存' : '✗ 保存') + ' / ' + (applyOk ? '✓ 应用还原' : '✗ 应用还原');
  })()`);
  console.log('11. 方案保存/应用:', r.result.result.value);

  console.log('=== 验证完成，异常数:', exceptions.length, '===');
  ws.close();
  process.exit(0);
};
ws.onerror = (e) => { console.log('WebSocket错误:', e.message); process.exit(1); };