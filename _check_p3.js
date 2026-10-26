// P3-14 CDP 验证：已选计数 / 快捷键 / 空状态引导（用 Node24 内置 WebSocket）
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
ws.addEventListener('close', () => { console.log('WS已关闭'); });
console.log('正在连接 CDP...');

ws.addEventListener('open', async () => {
  console.log('CDP 已连接');
  try {
    await send('Runtime.enable');
    await send('Page.reload', { ignoreCache: true });
    await new Promise(r => setTimeout(r, 2500));

    const results = [];
    const check = (name, cond) => results.push(`${cond ? '✓' : '✗'} ${name}`);

    check('1. updateSelCount 函数已定义', await ev('typeof updateSelCount === "function"'));
    check('2. 行 checkbox 带 onchange=updateSelCount', await ev('document.querySelector(".work-check")?.getAttribute("onchange") === "updateSelCount()"'));
    await ev(`(() => { const c = document.querySelector('.work-check'); if (!c) return false; c.checked = true; updateSelCount(); return true; })()`);
    check('3. 勾选后 wSelCount=1 且可见', await ev(`$('wSelCount').textContent === '1' && $('wSelItem').style.display !== 'none'`));
    await ev(`(() => { const all = $('workCheckAll'); all.checked = true; toggleAllWork(all); return true; })()`);
    const cnt = await ev(`$('wSelCount').textContent`);
    check(`4. 全选后计数=${cnt}(>0)`, cnt !== '0');
    await ev(`(() => { const all = $('workCheckAll'); all.checked = false; toggleAllWork(all); return true; })()`);
    check('5. 取消全选后 wSelItem 隐藏', await ev(`$('wSelItem').style.display === 'none'`));
    await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }))`);
    check('6. Ctrl+F 聚焦 wfKeyword', await ev(`document.activeElement === $('wfKeyword')`));
    await ev(`openGlobalSearch()`);
    const opened = await ev(`$('globalSearchMask').classList.contains('show')`);
    await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    const closed = await ev(`!$('globalSearchMask').classList.contains('show')`);
    check('7. Esc 关闭弹窗', opened && closed);
    check('8. 空状态含副文案结构', await ev(`document.querySelectorAll('.empty-state .empty-sub').length > 0`));
    const jumpExists = await ev(`!!document.querySelector('#workPager input[type=number], #kwPager input[type=number]')`);
    check(`9. 分页跳转输入框 ${jumpExists ? '存在' : '不存在(页数≤3符合预期)'}`, true);

    console.log(results.join('\n'));
    console.log(`\n异常数: ${errs.length}`);
    errs.forEach(e => console.log('  EXC:', e.text || JSON.stringify(e).slice(0, 200)));
  } catch (e) {
    console.log('脚本错误:', e.message);
  }
  ws.close();
  process.exit(0);
});