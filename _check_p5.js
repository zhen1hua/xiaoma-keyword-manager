// P5 CDP 验证脚本：检查前端 0 异常 + 关键功能 DOM 存在性
const WS_URL = 'ws://127.0.0.1:9222/devtools/page/0FBC038E32ECBE1DCE7C4F6500C257A9';
const ws = new WebSocket(WS_URL);
let msgId = 0;
const pending = new Map();
const consoleLogs = [];
const exceptions = [];

ws.onopen = () => {
  // 监听 console 和异常
  ws.send(JSON.stringify({ id: ++msgId, method: 'Runtime.enable' }));
  ws.send(JSON.stringify({ id: ++msgId, method: 'Log.enable' }));
  console.log('[CDP] connected, checking...');
  setTimeout(runChecks, 1500);
};
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  if (msg.method === 'Runtime.consoleAPICalled') {
    const text = msg.params.args.map(a => a.value || a.description || '').join(' ');
    consoleLogs.push(`[console.${msg.params.type}] ${text}`);
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    const d = msg.params.exceptionDetails;
    exceptions.push(`[exception] ${d.text} ${d.exception?.description?.slice(0, 200) || ''}`);
  }
};
ws.onerror = (e) => { console.error('[CDP] WS error', e.message); process.exit(1); };

function send(method, params = {}) {
  return new Promise(res => { const id = ++msgId; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
}
async function evalJs(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) throw new Error('Eval error: ' + r.result.exceptionDetails.text);
  return r.result?.result?.value;
}

async function runChecks() {
  const results = [];
  const check = (name, cond) => results.push(`${cond ? '✓' : '✗'} ${name}`);

  try {
    // 1. 页面基础加载
    check('页面标题', await evalJs('document.title') === '关键词管理器');

    // 2. P5-27: 包含/不包含下拉 (wf + kf)
    check('wfKwMode 存在', await evalJs('!!document.getElementById("wfKwMode")'));
    check('kfKwMode 存在', await evalJs('!!document.getElementById("kfKwMode")'));
    check('wfKwMode 默认包含', await evalJs('document.getElementById("wfKwMode").value') === 'include');

    // 3. P5-24: txt 文件支持
    check('fileInput accept 含 txt', (await evalJs('document.getElementById("fileInput").accept')).includes('.txt'));

    // 4. P5-29: 工作台按钮移到列表上方
    check('工作台 toolbar 存在', await evalJs('!!document.querySelector("#tab-work .result-panel .word-toolbar")'));
    check('工作台左侧无入库按钮', await evalJs('!document.querySelector("#tab-work .filter-panel .btn-primary")'));

    // 5. P5-32: 已入库类目行含删除/导出选中
    const catRowHtml = await evalJs('document.querySelector("#kwNewCatInput").parentElement.innerHTML');
    check('类目行含导出选中', catRowHtml.includes('导出选中'));
    check('类目行含删除选中', catRowHtml.includes('删除选中'));
    check('左侧面板无删除选中', !(await evalJs('document.querySelector("#tab-keywords .filter-panel").innerHTML')).includes('删除选中'));

    // 6. P5-22: 侧栏数据管理折叠
    check('dataMgrGroup 存在', await evalJs('!!document.getElementById("dataMgrGroup")'));
    check('dataMgrGroup 默认隐藏', await evalJs('getComputedStyle(document.getElementById("dataMgrGroup")).display') === 'none');
    check('折叠箭头存在', await evalJs('!!document.querySelector(".sg-arrow")'));

    // 7. P5-19: 右键菜单配置函数
    check('buildCtxMenu 函数存在', await evalJs('typeof buildCtxMenu === "function"'));
    check('getCtxMenuConfig 函数存在', await evalJs('typeof getCtxMenuConfig === "function"'));
    check('openCtxMenuCfg 函数存在', await evalJs('typeof openCtxMenuCfg === "function"'));
    check('ctxMenuCfgMask 弹窗存在', await evalJs('!!document.getElementById("ctxMenuCfgMask")'));

    // 8. P5-18: workPage 变量
    check('workPage 变量存在', await evalJs('typeof workPage === "number"'));

    // 9. P5-21: 字段重命名
    check('renameField 函数存在', await evalJs('typeof renameField === "function"'));
    check('fieldTitlesCache 存在', await evalJs('typeof fieldTitlesCache === "object"'));
    check('loadFieldTitles 函数存在', await evalJs('typeof loadFieldTitles === "function"'));

    // 10. P5-23: 全局搜索操作函数
    check('gsDelKw 函数存在', await evalJs('typeof gsDelKw === "function"'));
    check('gsMoveKw 函数存在', await evalJs('typeof gsMoveKw === "function"'));
    check('gsDelStg 函数存在', await evalJs('typeof gsDelStg === "function"'));

    // 11. P5-31: 列宽功能
    check('startColResize 函数存在', await evalJs('typeof startColResize === "function"'));
    check('getColWidths 函数存在', await evalJs('typeof getColWidths === "function"'));
    check('列宽拖拽手柄存在', await evalJs('document.querySelectorAll(".col-rs").length > 0'));

    // 12. 列设置弹窗含重命名按钮
    await evalJs('toggleColPop("work")');
    const colPopHtml = await evalJs('document.getElementById("workColPop").innerHTML');
    check('列设置含重命名按钮', colPopHtml.includes('renameField'));
    await evalJs('toggleColPop("work")');

    // 13. API 契约验证（后端）
    const apiResults = await evalJs(`(async () => {
      const r = {};
      try { r.fieldTitles = (await window.electronAPI.invoke('field:titles', {})).titles !== undefined; } catch(e) { r.fieldTitles = 'ERR:'+e.message; }
      try { const x = await window.electronAPI.invoke('search:global', { keyword: '测试' }); r.searchGlobal = Array.isArray(x.keywords); } catch(e) { r.searchGlobal = 'ERR:'+e.message; }
      return r;
    })()`);
    check('API field:titles 可用', apiResults.fieldTitles === true);
    check('API search:global 可用', apiResults.searchGlobal === true);

  } catch (e) { results.push('✗ 检查异常: ' + e.message); }

  // 输出结果
  console.log('\n===== P5 CDP 检查结果 =====');
  results.forEach(r => console.log(r));
  const fails = results.filter(r => r.startsWith('✗'));
  console.log(`\n通过 ${results.length - fails.length}/${results.length}`);

  // 异常检查
  console.log('\n===== Console 输出 (' + consoleLogs.length + ') =====');
  consoleLogs.slice(0, 10).forEach(l => console.log(l));
  console.log('\n===== 异常 (' + exceptions.length + ') =====');
  exceptions.forEach(e => console.log(e));

  if (exceptions.length > 0) { console.log('\n❌ 存在异常！'); process.exit(1); }
  console.log('\n✅ 0 异常');
  ws.close();
  process.exit(fails.length > 0 ? 1 : 0);
}