// P11 验证：新建字段实时搜索 + 中文名唯一性
const http = require('http');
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
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text + ': ' + (r.result.exceptionDetails.exception?.description || '').slice(0, 300));
    return r.result?.result?.value;
  };
  const invoke = async (action, params) => evalJs(`window.electronAPI.invoke(${JSON.stringify(action)}, ${JSON.stringify(params)})`);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let pass = 0, fail = 0;
  const check = (name, cond) => { if (cond) { pass++; console.log('✅', name); } else { fail++; console.log('❌', name); } };

  ws.onopen = () => setTimeout(async () => {
    let testField = null; // 记录测试创建的自定义字段名
    try {
      await send('Runtime.enable');
      await send('Page.enable');
      await send('Page.reload', { ignoreCache: true });
      await sleep(2500);

      // ===== 1. 后端唯一性：STD标题复用 =====
      console.log('\n--- 1. 后端STD标题复用 ---');
      const r1 = await invoke('fields:addCustom', { name: '竞争指数' });
      check('STD标题"竞争指数"返回reused', r1.reused === true);
      check('复用字段=competition', r1.field === 'competition');
      const r1b = await invoke('fields:addCustom', { name: '关键词' });
      check('STD标题"关键词"返回reused', r1b.reused === true && r1b.field === 'keyword');

      // ===== 2. 后端新建+重复检测 =====
      console.log('\n--- 2. 后端新建+重复检测 ---');
      const r2 = await invoke('fields:addCustom', { name: 'p11唯一测试字段' });
      check('新字段创建成功', r2.ok === true && r2.existed === false);
      check('新字段有field名', typeof r2.field === 'string' && r2.field.length > 0);
      testField = r2.field;
      const r3 = await invoke('fields:addCustom', { name: 'p11唯一测试字段' });
      check('重复中文名返回reused', r3.reused === true);
      check('复用同一field', r3.field === testField);

      // ===== 3. 后端field:rename唯一性 =====
      console.log('\n--- 3. field:rename唯一性 ---');
      let renameErr = null;
      try { await invoke('field:rename', { field: testField, title: '竞争指数' }); } catch (e) { renameErr = e.message; }
      check('rename为已有STD标题被拒', renameErr !== null && renameErr.includes('不可重复'));
      const r4 = await invoke('field:rename', { field: testField, title: 'p11改名后字段' });
      check('rename为不重名标题成功', r4.ok === true);
      const r5 = await invoke('fields:addCustom', { name: 'p11改名后字段' });
      check('改名后重名检测生效', r5.reused === true && r5.field === testField);

      // ===== 4. 前端搜索下拉 =====
      console.log('\n--- 4. 前端搜索下拉 ---');
      await evalJs(`switchTab('headers')`);
      await sleep(600);
      // 确保有模板：如果没有就建一个
      const hasModel = await evalJs(`modelsCache.length > 0`);
      if (!hasModel) {
        await evalJs(`newModel()`);
        await sleep(400);
        // 处理输入弹窗
        await evalJs(`(() => { const inp = document.querySelector('#inputDialog input'); if (inp) { inp.value = 'p11测试模板'; const btn = document.querySelector('#inputDialog .btn-primary'); if (btn) btn.click(); } })()`);
        await sleep(600);
      } else {
        await evalJs(`selectModel(${await evalJs('modelsCache[0].id')})`);
        await sleep(300);
      }
      check('模板面板已渲染', await evalJs(`document.getElementById('modelEditPanel') !== null`));
      check('newFieldTitle输入框存在', await evalJs(`document.getElementById('newFieldTitle') !== null`));
      check('fieldSuggestBox存在', await evalJs(`document.getElementById('fieldSuggestBox') !== null`));
      check('下拉默认隐藏', await evalJs(`document.getElementById('fieldSuggestBox').style.display === 'none'`));

      // 聚焦输入框 → 显示建议（直接调用避免CDP focus/blur干扰）
      await evalJs(`searchFieldSuggest(document.getElementById('newFieldTitle'))`);
      await sleep(200);
      const focusInfo = await evalJs(`(() => {
        const box = document.getElementById('fieldSuggestBox');
        const items = box.querySelectorAll('.field-suggest-item');
        return { display: box.style.display, count: items.length, texts: [...items].map(i => i.dataset.title) };
      })()`);
      check('聚焦后下拉显示', focusInfo.display !== 'none');
      check('列出可用字段建议', focusInfo.count > 0);
      console.log('  聚焦建议:', JSON.stringify(focusInfo.texts.slice(0, 5)));

      // 输入"竞争" → 过滤
      await evalJs(`(() => { const inp = document.getElementById('newFieldTitle'); inp.value = '竞争'; inp.dispatchEvent(new Event('input')); })()`);
      await sleep(200);
      const searchInfo = await evalJs(`(() => {
        const box = document.getElementById('fieldSuggestBox');
        const items = box.querySelectorAll('.field-suggest-item');
        return { display: box.style.display, count: items.length, texts: [...items].map(i => i.dataset.title) };
      })()`);
      check('输入"竞争"过滤出建议', searchInfo.count > 0);
      check('建议含"竞争指数"', searchInfo.texts.includes('竞争指数'));
      console.log('  搜索建议:', JSON.stringify(searchInfo.texts));

      // 点击建议项 → 加入模板
      const colCountBefore = await evalJs(`(modelsCache.find(x => x.id === curModelId) || {columns:[]}).columns.length`);
      await evalJs(`(() => {
        const box = document.getElementById('fieldSuggestBox');
        const item = [...box.querySelectorAll('.field-suggest-item')].find(i => i.dataset.title === '竞争指数');
        if (item) item.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      })()`);
      await sleep(300);
      const colCountAfter = await evalJs(`(modelsCache.find(x => x.id === curModelId) || {columns:[]}).columns.length`);
      check('点击建议后模板列数+1', colCountAfter === colCountBefore + 1);
      check('模板含竞争指数列', await evalJs(`(modelsCache.find(x => x.id === curModelId)).columns.some(c => c.field === 'competition')`));
      check('选取后输入框清空', await evalJs(`document.getElementById('newFieldTitle').value === ''`));

      // 输入不存在的 → 下拉隐藏
      await evalJs(`(() => { const inp = document.getElementById('newFieldTitle'); inp.value = 'zzz不存在xyz'; inp.dispatchEvent(new Event('input')); })()`);
      await sleep(200);
      check('无匹配时下拉隐藏', await evalJs(`document.getElementById('fieldSuggestBox').style.display === 'none'`));

      // ===== 5. 前端唯一性预检查 =====
      console.log('\n--- 5. 前端唯一性预检查 ---');
      // 找一个不在模板中的STD字段测试
      const testStdField = await evalJs(`(() => {
        const m = modelsCache.find(x => x.id === curModelId);
        const inModel = new Set(m.columns.map(c => c.field));
        const candidates = [{field:'note',title:'备注'},{field:'tags',title:'推荐标签'},{field:'bid',title:'市场出价'},{field:'source_type',title:'来源类型'},{field:'source_file',title:'来源文件'}];
        return candidates.find(c => !inModel.has(c.field)) || null;
      })()`);
      if (testStdField) {
        const colCountB5 = await evalJs(`(modelsCache.find(x => x.id === curModelId) || {columns:[]}).columns.length`);
        await evalJs(`(() => { const inp = document.getElementById('newFieldTitle'); inp.value = ${JSON.stringify(testStdField.title)}; })()`);
        await evalJs(`addCustomFieldToModel()`);
        await sleep(500);
        const colCountA5 = await evalJs(`(modelsCache.find(x => x.id === curModelId) || {columns:[]}).columns.length`);
        check(`"${testStdField.title}"点新建→加入模板不创建`, colCountA5 === colCountB5 + 1);
        check(`模板含${testStdField.title}列`, await evalJs(`(modelsCache.find(x => x.id === curModelId)).columns.some(c => c.field === ${JSON.stringify(testStdField.field)})`));
        // 再次点新建 → 提示已在模板中，列数不变
        await evalJs(`(() => { const inp = document.getElementById('newFieldTitle'); inp.value = ${JSON.stringify(testStdField.title)}; })()`);
        await evalJs(`addCustomFieldToModel()`);
        await sleep(300);
        const colCountA5b = await evalJs(`(modelsCache.find(x => x.id === curModelId) || {columns:[]}).columns.length`);
        check('重复点新建列数不变', colCountA5b === colCountA5);
      } else {
        console.log('  (所有候选STD字段已在模板中，跳过预检查测试)');
      }

      // 输入全新名称点新建 → 正常创建
      await evalJs(`(() => { const inp = document.getElementById('newFieldTitle'); inp.value = 'p11前端新建字段'; })()`);
      await evalJs(`addCustomFieldToModel()`);
      await sleep(600);
      check('全新名称创建成功加入模板', await evalJs(`(modelsCache.find(x => x.id === curModelId)).columns.some(c => c.title === 'p11前端新建字段')`));
      check('加入customFieldsCache', await evalJs(`customFieldsCache.some(f => f.title === 'p11前端新建字段')`));

      console.log(`\n===== 结果: ${pass} 通过, ${fail} 失败 =====`);
      console.log(`Runtime异常: ${exceptions.length}, Console错误: ${consoleErrors.length}`);
      if (exceptions.length) console.log('异常详情:', JSON.stringify(exceptions.slice(0, 3)));
      if (consoleErrors.length) console.log('Console错误:', JSON.stringify(consoleErrors.slice(0, 3)));
    } catch (e) {
      console.log('脚本异常:', e.message);
      fail++;
    } finally {
      // 清理：恢复模板（不保存测试改动）、清理测试自定义字段 settings
      try {
        const m = await evalJs(`modelsCache.find(x => x.name === 'p11测试模板')`);
        if (m) { await invoke('model:delete', { id: m.id }); console.log('清理: p11测试模板已删除'); }
      } catch {}
      try {
        const db = new (require('node:sqlite').DatabaseSync)('data/keywords.db');
        const titles = JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get('custom_field_titles').value || '{}');
        const custom = JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get('custom_fields').value || '[]');
        for (const f of Object.keys(titles)) {
          if (titles[f] && titles[f].startsWith('p11')) { delete titles[f]; const i = custom.indexOf(f); if (i >= 0) custom.splice(i, 1); }
        }
        db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('custom_field_titles', JSON.stringify(titles));
        db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('custom_fields', JSON.stringify(custom));
        db.close();
        console.log('清理: p11测试字段已从settings移除');
      } catch (e) { console.log('清理失败:', e.message); }
      process.exit(fail > 0 || exceptions.length > 0 ? 1 : 0);
    }
  }, 1000);
})();