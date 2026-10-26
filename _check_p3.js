// P3-15 CDP 验证：千分位 / 记住词库标签页 / 列宽拖拽
const WS_URL = 'ws://127.0.0.1:9222/devtools/page/FBA45B588A5591C1F55E4057437F9DC0';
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
const ev = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true })).result.value;
ws.addEventListener('error', e => { console.log('WS错误:', e.message || e); process.exit(1); });

ws.addEventListener('open', async () => {
  try {
    await send('Runtime.enable');
    await send('Page.reload', { ignoreCache: true });
    await new Promise(r => setTimeout(r, 3000));
    const results = [];
    const check = (name, cond) => results.push(`${cond ? '✓' : '✗'} ${name}`);

    check('1. fmtNum(12345)="12,345"', await ev(`fmtNum(12345) === "12,345"`));
    const hStat = await ev(`$('hStatKw').textContent`);
    check(`2. 顶部统计="${hStat}"`, await ev(`$('hStatKw').textContent === fmtNum($('hStatKw').textContent.replace(/,/g,''))`));

    // 列宽拖拽
    check('3. getColWidths 函数存在', await ev(`typeof getColWidths === 'function'`));
    check('4. startColResize 函数存在', await ev(`typeof startColResize === 'function'`));
    const hasHandle = await ev(`!!document.querySelector('#workHead .col-rs')`);
    check('5. 表头含拖拽手柄 .col-rs', hasHandle);
    const hasDataCol = await ev(`!!document.querySelector('#workHead th[data-col]')`);
    check('6. 表头 th 带 data-col 属性', hasDataCol);

    // 模拟设置列宽并保存
    await ev(`(() => {
      const widths = getColWidths('work');
      widths['keyword'] = 200;
      localStorage.setItem('kwf_colw_work', JSON.stringify(widths));
      return true;
    })()`);
    await ev(`renderWorkHead()`);
    const wApplied = await ev(`(() => {
      const th = document.querySelector('#workHead th[data-col="keyword"]');
      return th && th.style.width === '200px';
    })()`);
    check('7. 保存列宽后渲染生效 width=200px', wApplied);

    // 清理测试数据
    await ev(`localStorage.removeItem('kwf_colw_work'); renderWorkHead();`);

    // 记住词库与标签页
    await ev(`switchTab('keywords')`);
    check('8. kw_last_tab=keywords', await ev(`localStorage.getItem('kw_last_tab') === 'keywords'`));
    await send('Page.reload', { ignoreCache: true });
    await new Promise(r => setTimeout(r, 3000));
    check(`9. reload后恢复标签页 curTab="${await ev('curTab')}"`, await ev(`curTab === 'keywords'`));
    check(`10. reload后恢复词库="${await ev('curKwLibrary')}"`, await ev(`curKwLibrary === '通用库'`));
    await ev(`switchTab('work')`);

    console.log(results.join('\n'));
    console.log(`\n异常数: ${errs.length}`);
    errs.forEach(e => console.log('  EXC:', e.text || JSON.stringify(e).slice(0, 200)));
  } catch (e) { console.log('脚本错误:', e.message); }
  ws.close();
  process.exit(0);
});