// P6 CDP 验证脚本：检查前端 0 异常 + P6 六项需求 DOM/API 存在性
const http = require('http');

function getPageWsUrl() {
  return new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:9222/json', (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const pages = JSON.parse(data).filter(t => t.type === 'page');
          if (!pages.length) return reject(new Error('无页面'));
          resolve(pages[0].webSocketDebuggerUrl);
        } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

(async () => {
  const WS_URL = await getPageWsUrl();
  console.log('[CDP] page WS:', WS_URL);
  const ws = new WebSocket(WS_URL);
  let msgId = 0;
  const pending = new Map();
  const exceptions = [];

  ws.onopen = () => {
    ws.send(JSON.stringify({ id: ++msgId, method: 'Runtime.enable' }));
    ws.send(JSON.stringify({ id: ++msgId, method: 'Log.enable' }));
    console.log('[CDP] connected, checking...');
    setTimeout(runChecks, 2000);
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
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
    if (r.result?.exceptionDetails) throw new Error('Eval error: ' + r.result.exceptionDetails.text + ' :: ' + (r.result.exceptionDetails.exception?.description || '').slice(0, 200));
    return r.result?.result?.value;
  }

  async function runChecks() {
    const results = [];
    const check = (name, cond) => results.push(`${cond ? '✓' : '✗'} ${name}`);
    try {
      // 0. 基础
      check('页面标题', await evalJs('document.title') === '关键词管理器');

      // 需求6: 过滤词库多选下拉（wf + kf 面板）
      check('需求6 wfFilterLibDisplay 存在', await evalJs('!!document.getElementById("wfFilterLibDisplay")'));
      check('需求6 kfFilterLibDisplay 存在', await evalJs('!!document.getElementById("kfFilterLibDisplay")'));
      check('需求6 wfFilterLibPanel 存在', await evalJs('!!document.getElementById("wfFilterLibPanel")'));
      check('需求6 kfFilterLibPanel 存在', await evalJs('!!document.getElementById("kfFilterLibPanel")'));
      check('需求6 filterLibs 已加载', await evalJs('typeof filterLibs !== "undefined" && Array.isArray(filterLibs) && filterLibs.length > 0'));
      check('需求6 disabledFilterLibs 已加载', await evalJs('typeof disabledFilterLibs !== "undefined" && Array.isArray(disabledFilterLibs)'));
      check('需求6 wf 显示文本非空', await evalJs('document.getElementById("wfFilterLibDisplay").textContent.length > 0'));

      // 需求2: 被过滤词入口 + modal
      check('需求2 kExcludedItem 存在', await evalJs('!!document.getElementById("kExcludedItem")'));
      check('需求2 excludedKwMask 存在', await evalJs('!!document.getElementById("excludedKwMask")'));
      check('需求2 exKwBody 存在', await evalJs('!!document.getElementById("exKwBody")'));
      check('需求2 openExcludedKw 函数存在', await evalJs('typeof window.openExcludedKw === "function"'));

      // 需求3: STD_FIELDS 含 library/category
      check('需求3 STD_FIELDS 含词库', await evalJs('typeof STD_FIELDS !== "undefined" && STD_FIELDS.some(f => f.field === "library")'));
      check('需求3 STD_FIELDS 含类目', await evalJs('typeof STD_FIELDS !== "undefined" && STD_FIELDS.some(f => f.field === "category")'));

      // 需求4: 过滤词导入
      check('需求4 filterImportInput 存在', await evalJs('!!document.getElementById("filterImportInput")'));
      check('需求4 导入按钮存在', await evalJs('document.querySelector("#tab-filter .word-toolbar").innerHTML.includes("pickFilterImportFile")'));
      check('需求4 filterImportMask 存在', await evalJs('!!document.getElementById("filterImportMask")'));

      // 需求5: 导出按钮更名
      const exportBtnText = await evalJs('(function(){ const btns = document.querySelector("#kwNewCatInput").parentElement.querySelectorAll("button"); for (const b of btns) { if (b.getAttribute("onclick") && b.getAttribute("onclick").indexOf("exportKeywordsSmart") >= 0) return b.textContent.trim(); } return ""; })()');
      check('需求5 按钮文字为"导出"', exportBtnText === '导出');
      check('需求5 exportKeywordsSmart 函数存在', await evalJs('typeof exportKeywordsSmart === "function"'));

      // API 验证
      const stats = await evalJs('window.electronAPI.invoke("stats")');
      check('API stats 含 excluded_keywords', stats && typeof stats.excluded_keywords === 'number');

      const exList = await evalJs('window.electronAPI.invoke("excluded:list", { page: 1, limit: 10 })');
      check('API excluded:list 正常', exList && Array.isArray(exList.rows) && typeof exList.total === 'number');

      // filter:libs:toggle 切换测试（切换后恢复原状）
      const beforeDisabled = await evalJs('window.electronAPI.invoke("settings:get", { key: "disabled_filter_libs", def: "[]" })');
      const toggleRes = await evalJs('window.electronAPI.invoke("filter:libs:toggle", { library: "通用词库", enabled: false })');
      check('API filter:libs:toggle 取消勾选', toggleRes && toggleRes.disabled && toggleRes.disabled.includes('通用词库'));
      const restoreRes = await evalJs('window.electronAPI.invoke("filter:libs:toggle", { library: "通用词库", enabled: true })');
      check('API filter:libs:toggle 恢复勾选', restoreRes && !restoreRes.disabled.includes('通用词库'));

      // filter:importPreview 测试（单列 txt 内容）
      const previewRes = await evalJs('window.electronAPI.invoke("filter:importPreview", { files: [{ filename: "test.txt", content: "测试词A\\n测试词B\\n测试词C" }] })');
      check('API filter:importPreview 正常', previewRes && previewRes.files && previewRes.files[0] && previewRes.files[0].rowCount === 3);
      check('API filter:importPreview 单列识别', previewRes && previewRes.files[0] && previewRes.files[0].singleCol === true);

      // filter:import 实际导入测试（导入到通用词库 custom 类目，测试后删除）
      const importRes = await evalJs('window.electronAPI.invoke("filter:import", { files: [{ filename: "test.txt", content: "p6testimportA\\np6testimportB" }], library: "通用词库", category: "custom" })');
      check('API filter:import 导入成功', importRes && importRes.added === 2);
      // 清理测试数据
      const delRes = await evalJs('(async () => { const r = await window.electronAPI.invoke("filter:list", { library: "通用词库", category: "custom" }); const ids = r.rows.filter(x => x.word_lower.startsWith("p6testimport")).map(x => x.id); if (ids.length) await window.electronAPI.invoke("filter:delete", { ids }); return ids.length; })()');
      check('API 测试数据清理', delRes === 2);

      // 异常检查
      check('0 JS 异常', exceptions.length === 0);

      console.log('\n===== P6 CDP 验证结果 =====');
      results.forEach(r => console.log(r));
      const passed = results.filter(r => r.startsWith('✓')).length;
      console.log(`\n总计: ${passed}/${results.length} 通过`);
      if (exceptions.length) { console.log('\n异常详情:'); exceptions.forEach(e => console.log(e)); }
      process.exit(passed === results.length && exceptions.length === 0 ? 0 : 1);
    } catch (e) {
      console.error('[CDP] 检查出错:', e.message);
      results.forEach(r => console.log(r));
      process.exit(1);
    }
  }
})();