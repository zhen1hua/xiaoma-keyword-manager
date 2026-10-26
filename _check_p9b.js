// P9 验证：向导每次弹出 + 导入过文件按上次配置预填
const http = require('http');
const fs = require('fs');
function getPageWsUrl() { return new Promise((resolve, reject) => { http.get('http://127.0.0.1:9222/json', (res) => { let data = ''; res.on('data', c => data += c); res.on('end', () => { const pages = JSON.parse(data).filter(t => t.type === 'page'); if (!pages.length) return reject(new Error('无页面')); resolve(pages[0].webSocketDebuggerUrl); }); }).on('error', reject); }); }
(async () => {
  const ws = new WebSocket(await getPageWsUrl());
  let msgId = 0; const pending = new Map();
  const exceptions = []; const consoleErrors = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails.text || 'exception');
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') consoleErrors.push(msg.params.args.map(a => a.value || a.description || '').join(' '));
  };
  const send = (m, p = {}) => new Promise(res => { const id = ++msgId; pending.set(id, res); ws.send(JSON.stringify({ id, method: m, params: p })); });
  const evalJs = async (e) => {
    const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text + ': ' + (r.result.exceptionDetails.exception?.description || '').slice(0, 200));
    return r.result?.result?.value;
  };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let pass = 0, fail = 0;
  const check = (name, cond) => { if (cond) { pass++; console.log('✅', name); } else { fail++; console.log('❌', name); } };

  const b64 = fs.readFileSync('data/p9_test_b64.txt', 'utf8').trim();
  const fileData = [{ filename: 'p9_test.xlsx', excel: b64 }];

  ws.onopen = () => setTimeout(async () => {
    try {
      await send('Runtime.enable');
      await send('Page.enable');
      await send('Page.reload', { ignoreCache: true });
      await sleep(2500);

      // ===== 0. 清理旧配置 =====
      const cfg0 = await evalJs(`window.electronAPI.invoke('settings:get', { key: 'import_file_configs', def: '{}' })`);
      const cfg0Obj = JSON.parse(cfg0.value || '{}');
      delete cfg0Obj['p9_test.xlsx'];
      await evalJs(`window.electronAPI.invoke('settings:set', { key: 'import_file_configs', value: ${JSON.stringify(JSON.stringify(cfg0Obj))} })`);

      // ===== 1. 首次预览：无历史配置 =====
      console.log('\n--- 1. 首次预览无lastConfig ---');
      const pv1 = await evalJs(`window.electronAPI.invoke('import:preview', ${JSON.stringify({ files: fileData })})`);
      check('首次预览lastConfig为null', pv1.lastConfig === null);
      check('表头3列', pv1.headers.length === 3);

      // ===== 2. 首次导入（p9列B忽略） =====
      console.log('\n--- 2. 首次导入 ---');
      const r1 = await evalJs(`window.electronAPI.invoke('import', ${JSON.stringify({ files: fileData, column_mapping: { '关键词': 'keyword', 'p9列A': '__new__' }, source_platform: 'p9来源', ignoreUnmapped: true })})`);
      check('首次导入成功', r1.ok === true);
      check('导入10条', r1.imported === 10);

      // ===== 3. 配置已保存 =====
      console.log('\n--- 3. 配置已保存 ---');
      const cfg = await evalJs(`window.electronAPI.invoke('settings:get', { key: 'import_file_configs', def: '{}' })`);
      const cfgObj = JSON.parse(cfg.value || '{}');
      check('配置含p9_test.xlsx', !!cfgObj['p9_test.xlsx']);
      check('p9列B记为__ignore__', cfgObj['p9_test.xlsx'] && cfgObj['p9_test.xlsx'].column_mapping['p9列B'] === '__ignore__');
      check('来源已保存', cfgObj['p9_test.xlsx'] && cfgObj['p9_test.xlsx'].source_platform === 'p9来源');
      console.log('  保存的映射:', JSON.stringify(cfgObj['p9_test.xlsx'] && cfgObj['p9_test.xlsx'].column_mapping));

      // ===== 4. 再次预览：返回lastConfig =====
      console.log('\n--- 4. 再次预览返回lastConfig ---');
      const pv2 = await evalJs(`window.electronAPI.invoke('import:preview', ${JSON.stringify({ files: fileData })})`);
      check('lastConfig非null', pv2.lastConfig !== null);
      check('lastConfig.filename正确', pv2.lastConfig && pv2.lastConfig.filename === 'p9_test.xlsx');
      check('lastConfig含p9列B=__ignore__', pv2.lastConfig && pv2.lastConfig.column_mapping['p9列B'] === '__ignore__');
      check('lastConfig含source_platform', pv2.lastConfig && pv2.lastConfig.source_platform === 'p9来源');

      // ===== 5. 前端向导预填验证 =====
      console.log('\n--- 5. 向导预填验证 ---');
      // 模拟 handleFiles 设置向导数据并打开
      await evalJs(`wizFileData = ${JSON.stringify(fileData)}; wizModelId = null; wizPreviewData = ${JSON.stringify(pv2).replace(/</g, '\\u003c')}; showImportWizard();`);
      await sleep(400);
      check('向导已打开', await evalJs(`document.getElementById('importWizardMask').classList.contains('show')`));
      check('文件区显示预填提示', await evalJs(`document.getElementById('wizFiles').textContent.includes('已按上次导入')`));
      // 映射行预填
      const ddData = await evalJs(`[...document.querySelectorAll('.wiz-field-dd')].map(dd => ({ header: dd.dataset.header, value: dd.dataset.value }))`);
      console.log('  映射行:', JSON.stringify(ddData));
      const kwDd = ddData.find(d => d.header === '关键词');
      const aDd = ddData.find(d => d.header === 'p9列A');
      const bDd = ddData.find(d => d.header === 'p9列B');
      check('关键词预填keyword', kwDd && kwDd.value === 'keyword');
      check('p9列A预填实际字段(非__new__)', aDd && aDd.value && aDd.value !== '__new__' && aDd.value !== '');
      check('p9列B预填__ignore__', bDd && bDd.value === '__ignore__');
      check('p9列B行置灰(wiz-ignored)', await evalJs(`document.querySelector('.wiz-map-row[data-header=p9列B]').classList.contains('wiz-ignored')`));
      // 来源预填
      const srcVal = await evalJs(`document.getElementById('wizSourceSel').value`);
      const srcInputVal = await evalJs(`document.getElementById('wizSourceInput').style.display !== 'none' ? document.getElementById('wizSourceInput').value : null`);
      check('来源预填p9来源', srcVal === 'p9来源' || srcInputVal === 'p9来源');
      console.log('  来源下拉值:', srcVal, '输入框值:', srcInputVal);

      // ===== 6. handleFiles 每次弹向导 =====
      console.log('\n--- 6. 每次弹向导 ---');
      const hfSrc = await evalJs('handleFiles.toString()');
      check('handleFiles无跳过向导逻辑', !hfSrc.includes('跳过向导') && !hfSrc.includes('hasNew'));
      check('handleFiles总是showImportWizard', hfSrc.includes('showImportWizard()'));

      console.log(`\n===== 结果: ${pass} 通过, ${fail} 失败 =====`);
      console.log(`Runtime异常: ${exceptions.length}, Console错误: ${consoleErrors.length}`);
      if (exceptions.length) console.log('异常详情:', JSON.stringify(exceptions.slice(0, 3)));
      if (consoleErrors.length) console.log('Console错误:', JSON.stringify(consoleErrors.slice(0, 3)));
    } catch (e) {
      console.log('脚本异常:', e.message);
    }
    process.exit(fail > 0 || exceptions.length > 0 ? 1 : 0);
  }, 1000);
})();