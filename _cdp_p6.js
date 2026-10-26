// CDP 验证 + 性能实测：AC自动机+Worker架构（26.7万过滤词）
const PAGE_WS = 'ws://127.0.0.1:9222/devtools/page/5B9516FE4E1FE3BED01D0DDCA5E2EC3B';
const ws = new WebSocket(PAGE_WS);
let id = 0;
const pending = new Map();
function send(method, params = {}) {
  return new Promise((res, rej) => {
    const mid = ++id;
    const timer = setTimeout(() => { pending.delete(mid); rej(new Error('超时: ' + method)); }, 60000);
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

    // 0. 等引擎构建完成（最多等15秒）
    console.log('--- 等待AC引擎构建（26.7万词） ---');
    let engineOk = false;
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 500));
      try {
        const st = await api('filter:libs:status', {});
        if (st.libraries && st.libraries.length) { engineOk = true; console.log('引擎就绪（' + (i * 0.5) + 's）'); break; }
      } catch {}
    }
    if (!engineOk) errors.push('引擎未就绪');

    // 1. 性能实测：toggle 类目（不重建引擎，应毫秒级）
    console.log('--- 性能实测 ---');
    let t = Date.now();
    const rc1 = await api('filter:cats:toggle', { library: '通用词库', category: 'query', enabled: false });
    console.log(`1. toggle禁用query类目: ${Date.now() - t}ms (excluded=${rc1.excluded}, transferred=${rc1.transferred})`);
    t = Date.now();
    const rc2 = await api('filter:cats:toggle', { library: '通用词库', category: 'query', enabled: true });
    console.log(`2. toggle启用query类目: ${Date.now() - t}ms (excluded=${rc2.excluded})`);
    if (Date.now() - t > 3000) errors.push('toggle耗时过长');

    // 3. filter:list 分页验证
    t = Date.now();
    const fl = await api('filter:list', { library: '通用词库', category: 'info', page: 1, pageSize: 200 });
    console.log(`3. filter:list分页: ${Date.now() - t}ms (rows=${fl.rows.length}, total=${fl.total}, page=${fl.page})`);
    if (fl.rows.length > 200) errors.push('分页未生效');
    if (Date.now() - t > 2000) errors.push('filter:list耗时过长');

    // 4. catsOnly 模式
    t = Date.now();
    const co = await api('filter:list', { library: '通用词库', catsOnly: true });
    console.log(`4. catsOnly: ${Date.now() - t}ms (cats=${co.cats.length}, rows=${co.rows.length}, total=${co.total})`);
    if (co.rows.length !== 0) errors.push('catsOnly仍返回rows');
    if (Date.now() - t > 1000) errors.push('catsOnly耗时过长');

    // 5. filter:library:list（GROUP BY 优化）
    t = Date.now();
    const ll = await api('filter:library:list', {});
    console.log(`5. filter:library:list: ${Date.now() - t}ms (libs=${ll.libraries.length}, counts=${JSON.stringify(ll.counts)})`);
    if (Date.now() - t > 1000) errors.push('library:list耗时过长');

    // 6. 两级面板功能（类目toggle）
    await evalJs(`refreshFilterLibStatus()`);
    await evalJs(`toggleFilterLibPanel('wf')`);
    const panel = await evalJs(`JSON.stringify({
      visible: document.getElementById('wfFilterLibPanel').style.display,
      libGroups: document.querySelectorAll('#wfFilterLibOpts input[data-lib-group]').length,
      catBoxes: document.querySelectorAll('#wfFilterLibOpts input[data-lib]').length,
      display: document.getElementById('wfFilterLibDisplay').textContent
    })`);
    console.log('6. 两级面板 =', panel);
    const pn = JSON.parse(panel);
    if (pn.visible !== 'block' || pn.libGroups < 1) errors.push('面板异常');

    // 7. 前端过滤词库页面分页渲染
    t = Date.now();
    await evalJs(`switchTab('filter'); switchFilterLibrary('通用词库'); filterPage = 1; loadFilters()`);
    const flRender = await evalJs(`JSON.stringify({
      catTabs: document.querySelectorAll('#filterCatTabs .cat-tab').length,
      wordItems: document.querySelectorAll('#filterList .word-item').length,
      pager: !!document.querySelector('#filterList input[type=number]'),
      count: document.getElementById('filterCount').textContent
    })`);
    console.log(`7. 过滤词页面渲染: ${Date.now() - t}ms =`, flRender);
    const fr = JSON.parse(flRender);
    if (fr.wordItems === 0) errors.push('词列表为空');

    // 8. 导入性能（5000词到测试库）
    t = Date.now();
    const words = Array.from({ length: 5000 }, (_, i) => 'arch测试词' + i);
    const imp = await api('filter:import', { files: [{ filename: 'arch.csv', content: 'word\n' + words.join('\n') }], library: '架构测试库', category: 'custom' });
    console.log(`8. 导入5000词(含引擎重建): ${Date.now() - t}ms (added=${imp.added})`);
    if (Date.now() - t > 15000) errors.push('导入+重建耗时过长');

    // 9. 清理测试库
    await api('filter:cat:delete', { library: '架构测试库', name: 'custom' });
    await api('filter:library:delete', { name: '架构测试库' });
    console.log('9. 清理测试库: OK');

    // 10. 控制台异常
    const errs = await evalJs(`(window.__p6Errors || []).slice(-10)`);
    console.log('10. 控制台异常:', errs.length ? errs : '无');
    if (errs.length) errors.push('控制台异常: ' + errs.join('; '));
  } catch (e) { errors.push('中断: ' + e.message); }
  console.log(errors.length ? `\n=== ${errors.length} 个问题 ===\n` + errors.join('\n') : '\n=== 全部通过 ===');
  ws.close();
  process.exit(errors.length ? 1 : 0);
};
ws.onerror = e => { console.error('WS 连接失败:', e.message); process.exit(2); };
setTimeout(() => { console.error('全局超时'); process.exit(3); }, 120000);