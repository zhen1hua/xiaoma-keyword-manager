// P13 验证：表头管理重构——核心字段/数据列划分+表面删除+恢复+搜索下拉
const http = require('http');
function getPageWsUrl() { return new Promise((resolve, reject) => { http.get('http://127.0.0.1:9222/json', (res) => { let data = ''; res.on('data', c => data += c); res.on('end', () => { const pages = JSON.parse(data).filter(t => t.type === 'page'); if (!pages.length) return reject(new Error('无页面')); resolve(pages[0].webSocketDebuggerUrl); }); }).on('error', reject); }); }
function dbApi(fn) { const db = new (require('node:sqlite').DatabaseSync)('data/keywords.db'); try { return fn(db); } finally { db.close(); } }
function tableHasCol(table, col) { return dbApi(db => db.prepare(`SELECT COUNT(*) c FROM pragma_table_info(?) WHERE name=?`).get(table, col).c > 0); }
function getSetting(key, def) { return dbApi(db => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(key); return r ? r.value : def; }); }
function getHidden() { try { return JSON.parse(getSetting('hidden_columns', '[]')); } catch { return []; } }
function getCustomFields() { try { return JSON.parse(getSetting('custom_fields', '[]')); } catch { return []; } }
function getImportedCols() { try { return JSON.parse(getSetting('imported_columns', '[]')); } catch { return []; } }
function colDataEmpty(table, col) { return dbApi(db => db.prepare(`SELECT COUNT(*) c FROM ${table} WHERE "${col}" IS NOT NULL AND "${col}" != ''`).get().c === 0); }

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
    let testField = null;
    try {
      await send('Runtime.enable');
      await send('Page.enable');
      await send('Page.reload', { ignoreCache: true });
      await sleep(2500);

      // ===== 1. 后端：表面删除（保留映射/表列，清空数据） =====
      console.log('\n--- 1. 表面删除 ---');
      const r1 = await invoke('columns:addCustom', { name: 'p13表面删除测试' });
      check('创建测试列', r1.ok === true && r1.field);
      testField = r1.field;
      // 写入测试数据
      dbApi(db => db.prepare(`INSERT INTO staging (keyword, keyword_lower, "${testField}") VALUES ('p13kw1', 'p13kw1', 'data1'), ('p13kw2', 'p13kw2', 'data2')`).run());
      check('写入测试数据', dbApi(db => db.prepare(`SELECT COUNT(*) c FROM staging WHERE "${testField}" != ''`).get().c === 2));
      const r2 = await invoke('columns:delete', { field: testField });
      check('delete返回ok', r2.ok === true);
      check('delete返回cleared含三表', Array.isArray(r2.cleared) && r2.cleared.length >= 2);
      check('hidden_columns含该列', getHidden().includes(testField));
      check('数据已清空(staging)', colDataEmpty('staging', testField));
      check('表列保留(staging)', tableHasCol('staging', testField));
      check('表列保留(keywords)', tableHasCol('keywords', testField));
      check('映射保留(custom_fields)', getCustomFields().includes(testField));
      check('imported_columns已移除', !getImportedCols().some(c => c.field === testField));

      // 核心系统字段不可删
      let coreErr = null;
      try { await invoke('columns:delete', { field: 'keyword' }); } catch (e) { coreErr = e.message; }
      check('删除keyword被拒', coreErr !== null && coreErr.includes('不允许删除'));
      let coreErr2 = null;
      try { await invoke('columns:delete', { field: 'category' }); } catch (e) { coreErr2 = e.message; }
      check('删除category被拒', coreErr2 !== null && coreErr2.includes('不允许删除'));

      // ===== 2. 后端：恢复隐藏列 =====
      console.log('\n--- 2. 恢复隐藏列 ---');
      const r3 = await invoke('columns:restore', { field: testField });
      check('restore返回ok', r3.ok === true);
      check('hidden_columns已移除', !getHidden().includes(testField));
      check('imported_columns已恢复', getImportedCols().some(c => c.field === testField));
      check('恢复后标题正确', (getImportedCols().find(c => c.field === testField) || {}).title === 'p13表面删除测试');
      // 清理测试列
      await invoke('columns:delete', { field: testField });
      testField = null;

      // ===== 3. 后端：删除标准数据字段（competition） =====
      console.log('\n--- 3. 删除标准数据字段 ---');
      const r4 = await invoke('columns:delete', { field: 'note' });
      check('删除note（标准数据字段）ok', r4.ok === true);
      check('note在hidden_columns', getHidden().includes('note'));
      check('note表列保留', tableHasCol('keywords', 'note'));
      const r5 = await invoke('columns:restore', { field: 'note' });
      check('恢复note ok', r5.ok === true);
      check('note不在hidden', !getHidden().includes('note'));
      check('note在imported_columns', getImportedCols().some(c => c.field === 'note'));

      // ===== 4. 后端：重新导入隐藏列自动恢复（mergeImportColumns） =====
      console.log('\n--- 4. 重新导入自动恢复 ---');
      const r6 = await invoke('columns:addCustom', { name: 'p13重导入测试' });
      testField = r6.field;
      await invoke('columns:delete', { field: testField });
      check('删除后hidden含该列', getHidden().includes(testField));
      // 模拟重新导入：import API 会调 mergeImportColumns
      // 直接用 import:preview + import 测试
      const csvContent = `关键词,${'p13重导入测试'}\np13kw3,val3`;
      const pv = await invoke('import:preview', { files: [{ filename: 'p13_test.csv', content: csvContent }] });
      check('preview匹配到已有字段', pv.matches['p13重导入测试'] && pv.matches['p13重导入测试'].field === testField);
      const imp = await invoke('import', { files: [{ filename: 'p13_test.csv', content: csvContent }], column_mapping: { '关键词': 'keyword', 'p13重导入测试': testField }, source_platform: '', ignoreUnmapped: true });
      check('导入成功', imp.ok === true);
      check('重导入后hidden已移除', !getHidden().includes(testField));
      check('重导入后imported_columns含该列', getImportedCols().some(c => c.field === testField));

      // ===== 5. 前端：表头管理面板划分 =====
      console.log('\n--- 5. 面板划分 ---');
      await evalJs(`switchTab('headers-mgr')`);
      await sleep(800);
      check('面板激活', await evalJs(`document.getElementById('tab-headers-mgr').classList.contains('active')`));
      const panelInfo = await evalJs(`(() => {
        const tbl = document.querySelector('#mgrColList table');
        if (!tbl) return null;
        const text = tbl.textContent;
        const rows = [...tbl.querySelectorAll('tbody tr')];
        // 核心字段区
        const hasKeyword = text.includes('关键词') && text.includes('核心字段');
        const hasLibrary = text.includes('词库');
        const hasCategory = text.includes('类目');
        const hasCreatedAt = text.includes('入库时间');
        // 数据列区
        const hasCompetition = text.includes('竞争指数');
        const hasSearchIndex = text.includes('月均搜索指数');
        const hasBid = text.includes('市场出价');
        const hasNote = text.includes('备注');
        const hasDeleteBtns = tbl.querySelectorAll('button[onclick*="mgrDeleteColumn"]').length;
        const hasRestoreBtns = tbl.querySelectorAll('button[onclick*="mgrRestoreColumn"]').length;
        const hasHiddenSection = text.includes('已隐藏列');
        return { hasKeyword, hasLibrary, hasCategory, hasCreatedAt, hasCompetition, hasSearchIndex, hasBid, hasNote, hasDeleteBtns, hasRestoreBtns, hasHiddenSection, rowCount: rows.length };
      })()`);
      check('核心字段含关键词', panelInfo && panelInfo.hasKeyword);
      check('核心字段含词库', panelInfo && panelInfo.hasLibrary);
      check('核心字段含类目', panelInfo && panelInfo.hasCategory);
      check('核心字段含入库时间', panelInfo && panelInfo.hasCreatedAt);
      check('数据列含竞争指数', panelInfo && panelInfo.hasCompetition);
      check('数据列含月均搜索指数', panelInfo && panelInfo.hasSearchIndex);
      check('数据列含市场出价', panelInfo && panelInfo.hasBid);
      check('数据列含备注', panelInfo && panelInfo.hasNote);
      check('数据列有删除按钮', panelInfo && panelInfo.hasDeleteBtns > 0);
      console.log('  删除按钮数:', panelInfo && panelInfo.hasDeleteBtns, '恢复按钮数:', panelInfo && panelInfo.hasRestoreBtns);

      // ===== 6. 前端：搜索下拉 =====
      console.log('\n--- 6. 搜索下拉 ---');
      check('mgrNewColInput存在', await evalJs(`document.getElementById('mgrNewColInput') !== null`));
      check('mgrSuggestBox存在', await evalJs(`document.getElementById('mgrSuggestBox') !== null`));
      await evalJs(`mgrSearchSuggest(document.getElementById('mgrNewColInput'))`);
      await sleep(200);
      const suggestInfo = await evalJs(`(() => {
        const box = document.getElementById('mgrSuggestBox');
        const items = box.querySelectorAll('.mgr-suggest-item');
        return { display: box.style.display, count: items.length, texts: [...items].map(i => i.dataset.title) };
      })()`);
      check('聚焦后下拉显示', suggestInfo.display !== 'none');
      check('列出字段建议', suggestInfo.count > 0);
      console.log('  建议:', JSON.stringify(suggestInfo.texts.slice(0, 6)));
      // 输入"竞争"过滤
      await evalJs(`(() => { const inp = document.getElementById('mgrNewColInput'); inp.value = '竞争'; inp.dispatchEvent(new Event('input')); })()`);
      await sleep(200);
      const searchInfo = await evalJs(`(() => {
        const box = document.getElementById('mgrSuggestBox');
        const items = [...box.querySelectorAll('.mgr-suggest-item')];
        return { count: items.length, texts: items.map(i => i.dataset.title), hasNew: items.some(i => i.dataset.field === '__new__') };
      })()`);
      check('输入"竞争"过滤出建议', searchInfo.count > 0);
      check('建议含竞争指数', searchInfo.texts.includes('竞争指数'));
      // 输入全新名称 → 显示新建提示
      await evalJs(`(() => { const inp = document.getElementById('mgrNewColInput'); inp.value = 'p13全新列zzz'; inp.dispatchEvent(new Event('input')); })()`);
      await sleep(200);
      const newInfo = await evalJs(`(() => {
        const box = document.getElementById('mgrSuggestBox');
        const items = [...box.querySelectorAll('.mgr-suggest-item')];
        return { count: items.length, hasNew: items.some(i => i.dataset.field === '__new__'), newText: (items.find(i => i.dataset.field === '__new__') || {}).dataset };
      })()`);
      check('全新名称显示新建提示', newInfo.hasNew === true);
      // 点击新建
      await evalJs(`(() => {
        const box = document.getElementById('mgrSuggestBox');
        const item = box.querySelector('.mgr-suggest-new');
        if (item) item.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      })()`);
      await sleep(800);
      check('新建列出现在面板', await evalJs(`(() => { const tbl = document.querySelector('#mgrColList table'); return tbl && tbl.textContent.includes('p13全新列zzz'); })()`));
      const newField = getImportedCols().find(c => c.title === 'p13全新列zzz');
      check('imported_columns含新列', !!newField);
      testField = newField ? newField.field : testField;

      // ===== 7. 前端：表面删除+恢复 =====
      console.log('\n--- 7. 前端表面删除+恢复 ---');
      if (testField) {
        await evalJs(`window.confirm = () => true`);
        await evalJs(`mgrDeleteColumn('${testField}', 'p13全新列zzz')`);
        await sleep(800);
        check('删除后hidden含该列', getHidden().includes(testField));
        check('删除后imported_columns无该列', !getImportedCols().some(c => c.field === testField));
        check('删除后面板显示已隐藏区', await evalJs(`document.querySelector('#mgrColList').textContent.includes('已隐藏列')`));
        check('删除后面板有恢复按钮', await evalJs(`document.querySelectorAll('button[onclick*="mgrRestoreColumn"]').length > 0`));
        check('删除后表列保留', tableHasCol('staging', testField));
        // 恢复
        await evalJs(`mgrRestoreColumn('${testField}', 'p13全新列zzz')`);
        await sleep(800);
        check('恢复后hidden无该列', !getHidden().includes(testField));
        check('恢复后imported_columns含该列', getImportedCols().some(c => c.field === testField));
        const restoreInfo = await evalJs(`(() => {
          const tbl = document.querySelector('#mgrColList table');
          const rows = [...tbl.querySelectorAll('tbody tr')];
          const row = rows.find(r => r.textContent.includes('${testField}'));
          if (!row) return { found: false };
          return { found: true, hasDelete: !!row.querySelector('button[onclick*="mgrDeleteColumn"]'), hasRestore: !!row.querySelector('button[onclick*="mgrRestoreColumn"]') };
        })()`);
        check('恢复后该列在数据列区', restoreInfo.found && restoreInfo.hasDelete && !restoreInfo.hasRestore);
      }

      // ===== 8. 前端：列设置/筛选指标过滤hidden =====
      console.log('\n--- 8. hidden过滤 ---');
      if (testField) {
        await evalJs(`window.confirm = () => true`);
        await evalJs(`mgrDeleteColumn('${testField}', 'p13全新列zzz')`);
        await sleep(600);
        await evalJs(`switchTab('work')`);
        await sleep(500);
        // 列设置弹窗不含隐藏列
        const colPopInfo = await evalJs(`(() => {
          renderColPop('work');
          const pop = document.getElementById('workColPop');
          return pop ? pop.textContent : '';
        })()`);
        check('列设置不含隐藏列', !colPopInfo.includes('p13全新列zzz'));
        // 筛选指标不含隐藏列
        const metricsInfo = await evalJs(`JSON.stringify(getAvailableMetrics().map(m => m.title))`);
        check('筛选指标不含隐藏列', !metricsInfo.includes('p13全新列zzz'));
        // 恢复
        await evalJs(`switchTab('headers-mgr')`);
        await sleep(300);
        await evalJs(`mgrRestoreColumn('${testField}', 'p13全新列zzz')`);
        await sleep(600);
      }

      console.log(`\n===== 结果: ${pass} 通过, ${fail} 失败 =====`);
      console.log(`Runtime异常: ${exceptions.length}, Console错误: ${consoleErrors.length}`);
      if (exceptions.length) console.log('异常详情:', JSON.stringify(exceptions.slice(0, 3)));
      if (consoleErrors.length) console.log('Console错误:', JSON.stringify(consoleErrors.slice(0, 3)));
    } catch (e) {
      console.log('脚本异常:', e.message);
      fail++;
    } finally {
      // 清理
      try {
        dbApi(db => {
          // 删除p13测试staging数据
          db.prepare(`DELETE FROM staging WHERE keyword LIKE 'p13%'`).run();
          // 清理hidden（容错：setting 可能不存在）
          const hiddenRow = db.prepare('SELECT value FROM settings WHERE key=?').get('hidden_columns');
          if (hiddenRow) {
            const hidden = JSON.parse(hiddenRow.value || '[]');
            const hiddenLeft = hidden.filter(f => !String(f).startsWith('p13') && f !== 'note');
            db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('hidden_columns', JSON.stringify(hiddenLeft));
          }
          // 清理imported_columns
          const colsRow = db.prepare('SELECT value FROM settings WHERE key=?').get('imported_columns');
          if (colsRow) {
            const cols = JSON.parse(colsRow.value || '[]');
            const colsLeft = cols.filter(c => !(c.title || '').startsWith('p13') && c.field !== 'note');
            db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('imported_columns', JSON.stringify(colsLeft));
          }
          // 清理custom_fields/custom_field_titles + DROP COLUMN
          const customRow = db.prepare('SELECT value FROM settings WHERE key=?').get('custom_fields');
          const titlesRow = db.prepare('SELECT value FROM settings WHERE key=?').get('custom_field_titles');
          const custom = customRow ? JSON.parse(customRow.value || '[]') : [];
          const titles = titlesRow ? JSON.parse(titlesRow.value || '{}') : {};
          const toDrop = [];
          for (const f of [...custom]) {
            if ((titles[f] || '').startsWith('p13')) { toDrop.push(f); custom.splice(custom.indexOf(f), 1); delete titles[f]; }
          }
          db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('custom_fields', JSON.stringify(custom));
          db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('custom_field_titles', JSON.stringify(titles));
          for (const f of toDrop) {
            for (const t of ['staging', 'keywords', 'excluded_keywords']) {
              try { db.exec('ALTER TABLE ' + t + ' DROP COLUMN ' + f); } catch {}
            }
          }
          console.log('清理: p13测试数据已移除, 删列:', toDrop.join(', ') || '无');
        });
      } catch (e) { console.log('清理失败:', e.message); }
      process.exit(fail > 0 || exceptions.length > 0 ? 1 : 0);
    }
  }, 1000);
})();