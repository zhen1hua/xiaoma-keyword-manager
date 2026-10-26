// P4-17 CDP 验证：效果数据回填
const WS_URL = 'ws://127.0.0.1:9222/devtools/page/16D53CC23FCF54EE89086B5325B3691E';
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

    // 1. 前端函数存在
    check('1. handleEffectFiles 函数存在', await ev(`typeof handleEffectFiles === 'function'`));
    check('2. loadEffect 函数存在', await ev(`typeof loadEffect === 'function'`));

    // 3. 侧栏含效果数据菜单
    check('3. 侧栏含效果数据菜单', await ev(`!!document.querySelector('[data-tab="effect"]')`));

    // 4. API 导入测试 CSV（模拟直通车报表）
    const testCsv = '关键词,展现量,点击量,花费,成交笔数,成交金额,投入产出比\n测试效果词A,1000,50,25.5,3,150,5.88\n测试效果词B,500,20,10,1,30,3.00\n,,,0,0,0,0\n';
    const imp = await ev(`API('effect:import', { files: [{ filename: 'test.csv', content: ${JSON.stringify(testCsv)} }] })`);
    console.log('DEBUG import:', JSON.stringify(imp));
    check(`4. 导入 total=${imp.total}`, imp.total === 2);
    check(`5. 未匹配 unmatched=${imp.unmatched}`, imp.unmatched === 2);
    check(`6. 空词跳过 skippedNoKw=${imp.skippedNoKw}`, imp.skippedNoKw === 1);

    // 7. effect:list
    const list = await ev(`API('effect:list', { page: 1, limit: 50 })`);
    check(`7. 列表 total=${list.total}, rows=${list.rows.length}`, list.total === 2 && list.rows.length === 2);
    const rowA = list.rows.find(r => r.keyword === '测试效果词A');
    check(`8. 数据正确 imp=${rowA.impressions} clicks=${rowA.clicks} cost=${rowA.cost} roi=${rowA.roi}`, rowA.impressions === 1000 && rowA.clicks === 50 && rowA.cost === 25.5 && rowA.roi === 5.88);

    // 9. effect:stats
    const stats = await ev(`API('effect:stats')`);
    console.log('DEBUG stats:', JSON.stringify(stats));
    check(`9. 汇总 impressions=${stats.impressions} clicks=${stats.clicks}`, stats.impressions === 1500 && stats.clicks === 70);

    // 10. 前端渲染效果标签页
    await ev(`switchTab('effect')`);
    await new Promise(r => setTimeout(r, 1500));
    const effBodyHtml = await ev(`$('effectBody').innerHTML`);
    check('10. 前端表格渲染含测试词', effBodyHtml.includes('测试效果词A'));
    const effStatsHtml = await ev(`$('effectStats').innerHTML`);
    check('11. 汇总统计条渲染', effStatsHtml.includes('共') && effStatsHtml.includes('匹配'));

    // 12. 清空
    const cleared = await ev(`API('effect:clear')`);
    check('12. 清空效果数据', cleared.ok === true);
    const afterClear = await ev(`API('effect:list', { page: 1 })`);
    check(`13. 清空后 total=${afterClear.total}`, afterClear.total === 0);

    await ev(`switchTab('work')`);

    console.log(results.join('\n'));
    console.log(`\n异常数: ${errs.length}`);
    errs.forEach(e => console.log('  EXC:', e.text || JSON.stringify(e).slice(0, 200)));
  } catch (e) { console.log('脚本错误:', e.message); }
  ws.close();
  process.exit(0);
});