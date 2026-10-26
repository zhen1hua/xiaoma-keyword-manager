// CDP 最终验证：filter:import 自动注册新库 + 两级面板 + 0异常
const PAGE_WS = 'ws://127.0.0.1:9222/devtools/page/C8A6112BE5D63BFB6D63EF13EE4A707E';
const ws = new WebSocket(PAGE_WS);
let id = 0;
const pending = new Map();
function send(method, params = {}) {
  return new Promise((res, rej) => {
    const mid = ++id;
    const timer = setTimeout(() => { pending.delete(mid); rej(new Error('超时: ' + method)); }, 30000);
    pending.set(mid, { res, rej, timer });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
}
ws.onmessage = e => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id); pending.delete(m.id);
    clearTimeout(p.timer);
    m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
  }
};
async function evalJs(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('JS异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
}
ws.onopen = async () => {
  const errors = [];
  try {
    await send('Runtime.enable');
    await evalJs(`window.__p6Errors = []; window.addEventListener('error', e => __p6Errors.push(e.message)); window.addEventListener('unhandledrejection', e => __p6Errors.push('unhandled: ' + (e.reason && e.reason.message || e.reason))); 'ok'`);
    const api = (action, params) => evalJs(`window.electronAPI.invoke(${JSON.stringify(action)}, ${JSON.stringify(params)})`);

    // 1. 导入到新库"验证库" → 应自动注册
    const imp = await api('filter:import', { files: [{ filename: 'v.csv', content: 'word\n验证词A\n验证词B\n验证词C' }], library: '验证库', category: 'custom' });
    console.log('1. 导入验证库: added=' + imp.added);
    const st1 = await api('filter:libs:status', {});
    const hasLib = st1.libraries.some(l => l.name === '验证库');
    console.log('   filter:libs:status 包含验证库:', hasLib);
    if (!hasLib) errors.push('filter:import 未自动注册新库');

    // 2. 刷新前端状态 + 两级面板渲染
    await evalJs(`refreshFilterLibStatus()`);
    await evalJs(`toggleFilterLibPanel('wf')`);
    const panel = await evalJs(`JSON.stringify({
      visible: document.getElementById('wfFilterLibPanel').style.display,
      libGroups: [...document.querySelectorAll('#wfFilterLibOpts input[data-lib-group]')].map(i => i.dataset.libGroup),
      catBoxes: [...document.querySelectorAll('#wfFilterLibOpts input[data-lib]')].map(i => i.dataset.lib + '|' + i.value),
      display: document.getElementById('wfFilterLibDisplay').textContent
    })`);
    console.log('2. 两级面板 =', panel);
    const pn = JSON.parse(panel);
    if (!pn.libGroups.includes('验证库')) errors.push('面板未显示验证库');
    if (!pn.catBoxes.some(c => c === '验证库|custom')) errors.push('面板未显示验证库类目');

    // 3. 类目级 toggle（取消验证库|custom）
    await evalJs(`(async () => { const cb = document.querySelector('#wfFilterLibOpts input[data-lib="验证库"]'); cb.checked = false; await onFilterCatToggle(cb); })()`);
    const st2 = await api('filter:libs:status', {});
    const disabledOk = st2.disabledCats.includes('验证库|custom');
    console.log('3. 类目级toggle: disabledCats =', JSON.stringify(st2.disabledCats));
    if (!disabledOk) errors.push('类目级toggle未生效');

    // 4. 词库级 toggle（重新启用验证库）
    await evalJs(`(async () => { const cb = document.querySelector('#wfFilterLibOpts input[data-lib-group="验证库"]'); cb.checked = true; await onFilterLibGroupToggle(cb); })()`);
    const st3 = await api('filter:libs:status', {});
    console.log('4. 词库级toggle: disabledCats =', JSON.stringify(st3.disabledCats));
    if (st3.disabledCats.some(c => c.startsWith('验证库|'))) errors.push('词库级toggle未恢复');

    // 5. 清理验证库
    await api('filter:cat:delete', { library: '验证库', name: 'custom' });
    await api('filter:library:delete', { name: '验证库' });
    const st4 = await api('filter:libs:status', {});
    console.log('5. 清理后库列表:', st4.libraries.map(l => l.name).join(', '));
    if (st4.libraries.some(l => l.name === '验证库')) errors.push('验证库未清理');

    // 6. 控制台异常
    const errs = await evalJs(`(window.__p6Errors || []).slice(-5)`);
    console.log('6. 控制台异常:', errs.length ? errs : '无');
    if (errs.length) errors.push('控制台异常: ' + errs.join('; '));
  } catch (e) { errors.push('中断: ' + e.message); }
  console.log(errors.length ? `\n=== ${errors.length} 个问题 ===\n` + errors.join('\n') : '\n=== 最终验证全部通过 ===');
  ws.close();
  process.exit(errors.length ? 1 : 0);
};
ws.onerror = e => { console.error('WS 连接失败:', e.message); process.exit(2); };
setTimeout(() => { console.error('全局超时'); process.exit(3); }, 90000);