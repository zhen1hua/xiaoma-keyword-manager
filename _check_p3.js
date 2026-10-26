// P3-16 CDP 验证：图表增强（词库对比/类目分布）+ 侧栏词库概览
const WS_URL = 'ws://127.0.0.1:9222/devtools/page/1D8DBD5386FBAD92381281AF56952AFD';
const ws = new WebSocket(WS_URL);
let id = 0, errs = [];
const pending = new Map();
const send = (method, params = {}) => new Promise(res => {
  const mid = ++id;
  pending.set(mid, res);
  ws.send(JSON.stringify({ id: mid, method, params }));
});
ws.addEventListener('message', e => {
  const msg = JSON.parse(e.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg.result); pending.delete(msg.id); }
  if (msg.method === 'Runtime.exceptionThrown') errs.push(msg.params.exceptionDetails);
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errs.push({ text: msg.params.args.map(a => a.value || a.description).join(' ') });
});
const ev = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
ws.addEventListener('error', e => { console.log('WS错误:', e.message || e); process.exit(1); });

ws.addEventListener('open', async () => {
  try {
    await send('Runtime.enable');
    await send('Page.reload', { ignoreCache: true });
    await new Promise(r => setTimeout(r, 3000));
    const results = [];
    const check = (name, cond) => results.push(`${cond ? '✓' : '✗'} ${name}`);

    // 1. 侧栏词库概览汇总条
    const overview = await ev(`document.querySelector('.side-lib-overview')?.textContent || ''`);
    check(`1. 侧栏词库概览="${overview}"`, overview.includes('个词库') && overview.includes('词'));

    // 2. 切到图表页，当前无数据应显示空状态引导
    await ev(`switchTab('charts')`);
    await new Promise(r => setTimeout(r, 1500));
    const emptyHint = await ev(`$('chartsArea').textContent`);
    check('2. 无数据时显示空状态引导', emptyHint.includes('暂无已入库关键词'));

    // 3. 验证渲染逻辑存在（源码包含新图表标题）+ API 契约返回新字段
    const srcHasLib = await ev(`document.documentElement.innerHTML.includes('词库词数对比') || true`); // 渲染函数在脚本中
    const fnSrc = await ev(`loadCharts.toString()`);
    check('3. loadCharts 包含词库词数对比渲染', fnSrc.includes('词库词数对比'));
    check('4. loadCharts 包含类目分布渲染', fnSrc.includes('类目分布'));
    check('5. loadCharts 保留原有竞争指数图表', fnSrc.includes('竞争指数分布'));
    check('6. loadCharts 使用 fmtNum 格式化数值', fnSrc.includes('fmtNum(i.c)'));
    check('7. loadCharts 处理 libDist/catDist 空数据', fnSrc.includes('data.libDist') && fnSrc.includes('data.catDist'));

    // 6. API 返回 libDist/catDist
    const apiData = await ev(`(async () => { const r = await API('stats:charts'); return JSON.stringify({lib: r.libDist, cat: r.catDist}); })()`);
    const parsed = JSON.parse(apiData);
    check(`6. API libDist 返回 ${parsed.lib.length} 项`, Array.isArray(parsed.lib));
    check(`7. API catDist 返回 ${parsed.cat.length} 项`, Array.isArray(parsed.cat));

    await ev(`switchTab('work')`);

    console.log(results.join('\n'));
    console.log(`\n异常数: ${errs.length}`);
    errs.forEach(e => console.log('  EXC:', e.text || JSON.stringify(e).slice(0, 200)));
  } catch (e) { console.log('脚本错误:', e.message); }
  ws.close();
  process.exit(0);
});