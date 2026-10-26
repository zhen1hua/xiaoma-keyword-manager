// P12 验证：表头管理面板 + 数据列增删改 + autoAdd开关
const http = require('http');
function getPageWsUrl() { return new Promise((resolve, reject) => { http.get('http://127.0.0.1:9222/json', (res) => { let data = ''; res.on('data', c => data += c); res.on('end', () => { const pages = JSON.parse(data).filter(t => t.type === 'page'); if (!pages.length) return reject(new Error('无页面')); resolve(pages[0].webSocketDebuggerUrl); }); }).on('error', reject); }); }
function dbApi(fn) { const db = new (require('node:sqlite').DatabaseSync)('data/keywords.db'); try { return fn(db); } finally { db.close(); } }
function tableHasCol(table, col) { return dbApi(db => db.prepare(`SELECT COUNT(*) c FROM pragma_table_info(?) WHERE name=?`).get(table, col).c > 0); }
function getSetting(key, def) { return dbApi(db => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(key); return r ? r.value : def; }); }
function getCustomFields() { try { return JSON.parse(getSetting('custom_fields', '[]')); } catch { return []; } }
function getImportedCols() { try { return JSON.parse(getSetting('imported_columns', '[]')); } catch { return []; } }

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
    const origAutoAdd = getSetting('auto_add_import_column', '1');
    let testField = null;
    try {
      await send('Runtime.enable');
      await send('Page.enable');
      await send('Page.reload', { ignoreCache: true });
      await sleep(2500);

      // ===== 1. 后端：autoAdd开关 =====
      console.log('\n--- 1. autoAdd开关 ---');
      const s1 = await invoke('columns:getSettings', {});
      check('getSettings返回autoAdd布尔值', typeof s1.autoAdd === 'boolean');
      const s2 = await invoke('columns:setSettings', { autoAdd: false });
      check('setSettings关闭autoAdd', s2.autoAdd === false);
      check('settings持久化autoAdd=0', getSetting('auto_add_import_column', '1') === '0');
      const s3 = await invoke('columns:setSettings', { autoAdd: true });
      check('setSettings开启autoAdd', s3.autoAdd === true);

      // ===== 2. 后端：import:preview受autoAdd控制 =====
      console.log('\n--- 2. import:preview受autoAdd控制 ---');
      // 构造简单CSV：一个未识别列
      const csvContent = 'p12未识别列\nval1\nval2\n';
      await invoke('columns:setSettings', { autoAdd: false });
      const pv1 = await invoke('import:preview', { files: [{ filename: 'p12_test.csv', content: csvContent }] });
      check('autoAdd=false时返回autoAdd=false', pv1.autoAdd === false);
      check('autoAdd=false时未识别列type=ignore', pv1.matches['p12未识别列'] && pv1.matches['p12未识别列'].type === 'ignore');
      await invoke('columns:setSettings', { autoAdd: true });
      const pv2 = await invoke('import:preview', { files: [{ filename: 'p12_test.csv', content: csvContent }] });
      check('autoAdd=true时返回autoAdd=true', pv2.autoAdd === true);
      check('autoAdd=true时未识别列type=new', pv2.matches['p12未识别列'] && pv2.matches['p12未识别列'].type === 'new');

      // ===== 3. 后端：新增+彻底删除数据列 =====
      console.log('\n--- 3. 新增+彻底删除数据列 ---');
      const r1 = await invoke('columns:addCustom', { name: 'p12测试删除列' });
      check('addCustom创建成功', r1.ok === true && r1.field);
      testField = r1.field;
      check('imported_columns含新列', getImportedCols().some(c => c.field === testField));
      check('custom_fields含新字段', getCustomFields().includes(testField));
      check('staging表有该列', tableHasCol('staging', testField));
      check('keywords表有该列', tableHasCol('keywords', testField));
      const r2 = await invoke('columns:delete', { field: testField });
      check('delete返回ok', r2.ok === true);
      check('delete返回dropped含三表', Array.isArray(r2.dropped) && r2.dropped.length >= 2);
      check('imported_columns已移除', !getImportedCols().some(c => c.field === testField));
      check('custom_fields已移除', !getCustomFields().includes(testField));
      check('staging表列已删除', !tableHasCol('staging', testField));
      check('keywords表列已删除', !tableHasCol('keywords', testField));
      testField = null;

      // 系统字段不允许删除
      let sysErr = null;
      try { await invoke('columns:delete', { field: 'keyword' }); } catch (e) { sysErr = e.message; }
      check('删除keyword被拒', sysErr !== null && sysErr.includes('不允许删除'));
      let sysErr2 = null;
      try { await invoke('columns:delete', { field: 'competition' }); } catch (e) { sysErr2 = e.message; }
      check('删除competition被拒', sysErr2 !== null && sysErr2.includes('不允许删除'));

      // ===== 4. 前端：表头管理面板 =====
      console.log('\n--- 4. 前端表头管理面板 ---');
      await evalJs(`switchTab('headers-mgr')`);
      await sleep(800);
      check('tab-headers-mgr面板激活', await evalJs(`document.getElementById('tab-headers-mgr').classList.contains('active')`));
      check('侧边栏有表头管理标签', await evalJs(`[...document.querySelectorAll('.side-sub')].some(el => el.dataset.tab === 'headers-mgr' && el.textContent.includes('表头管理'))`));
      check('mgrAutoAdd开关存在', await evalJs(`document.getElementById('mgrAutoAdd') !== null`));
      check('mgrAutoAdd状态=开', await evalJs(`document.getElementById('mgrAutoAdd').checked === true`));
      check('mgrColList已渲染', await evalJs(`document.getElementById('mgrColList').children.length > 0`));
      const tblInfo = await evalJs(`(() => {
        const tbl = document.querySelector('#mgrColList table');
        if (!tbl) return { hasTable: false };
        const rows = [...tbl.querySelectorAll('tbody tr')];
        const hasKeyword = rows.some(r => r.textContent.includes('关键词'));
        const hasCompetition = rows.some(r => r.textContent.includes('竞争指数'));
        const hasDeleteBtns = tbl.querySelectorAll('button[onclick*="mgrDeleteColumn"]').length;
        return { hasTable: true, rowCount: rows.length, hasKeyword, hasCompetition, hasDeleteBtns };
      })()`);
      check('面板含表格', tblInfo.hasTable);
      check('系统字段含关键词', tblInfo.hasKeyword);
      check('系统字段含竞争指数', tblInfo.hasCompetition);
      console.log('  系统字段行数:', tblInfo.rowCount, '删除按钮数:', tblInfo.hasDeleteBtns);

      // ===== 5. 前端：autoAdd开关切换 =====
      console.log('\n--- 5. 前端autoAdd开关切换 ---');
      await evalJs(`(() => { const chk = document.getElementById('mgrAutoAdd'); chk.checked = false; chk.dispatchEvent(new Event('change')); })()`);
      await sleep(500);
      check('前端关闭autoAdd后settings=0', getSetting('auto_add_import_column', '1') === '0');
      await evalJs(`(() => { const chk = document.getElementById('mgrAutoAdd'); chk.checked = true; chk.dispatchEvent(new Event('change')); })()`);
      await sleep(500);
      check('前端开启autoAdd后settings=1', getSetting('auto_add_import_column', '1') === '1');

      // ===== 6. 前端：新增数据列 =====
      console.log('\n--- 6. 前端新增数据列 ---');
      await evalJs(`mgrAddColumn()`);
      await sleep(300);
      await evalJs(`(() => { const inp = document.getElementById('inputDialogInput'); if (inp) { inp.value = 'p12前端测试列'; const btn = document.querySelector('#inputDialogMask .btn-primary'); if (btn) btn.click(); } })()`);
      await sleep(800);
      check('前端新增列出现在面板', await evalJs(`(() => { const tbl = document.querySelector('#mgrColList table'); return tbl && tbl.textContent.includes('p12前端测试列'); })()`));
      const p12field = getImportedCols().find(c => c.title === 'p12前端测试列');
      check('imported_columns含p12前端测试列', !!p12field);
      testField = p12field ? p12field.field : null;

      // ===== 7. 前端：改筛选类型 =====
      console.log('\n--- 7. 前端改筛选类型 ---');
      if (testField) {
        const typeBefore = (getImportedCols().find(c => c.field === testField) || {}).type;
        check('新列默认类型=text', typeBefore === 'text');
        await evalJs(`(() => {
          const sel = [...document.querySelectorAll('#mgrColList select')].find(s => s.onchange && s.getAttribute('onchange').includes('${testField}'));
          if (sel) { sel.value = 'range'; sel.dispatchEvent(new Event('change')); }
        })()`);
        await sleep(500);
        const typeAfter = (getImportedCols().find(c => c.field === testField) || {}).type;
        check('类型已改为range', typeAfter === 'range');
      }

      // ===== 8. 前端：重命名 =====
      console.log('\n--- 8. 前端重命名 ---');
      if (testField) {
        await evalJs(`mgrRenameField('${testField}')`);
        await sleep(300);
        await evalJs(`(() => { const inp = document.getElementById('inputDialogInput'); if (inp) { inp.value = 'p12改名列'; const btn = document.querySelector('#inputDialogMask .btn-primary'); if (btn) btn.click(); } })()`);
        await sleep(600);
        check('重命名生效', (getImportedCols().find(c => c.field === testField) || {}).title === 'p12改名列');
      }

      // ===== 9. 前端：删除数据列 =====
      console.log('\n--- 9. 前端删除数据列 ---');
      if (testField) {
        check('删除前列存在于表', tableHasCol('staging', testField));
        // 覆盖confirm
        await evalJs(`window.confirm = () => true`);
        await evalJs(`mgrDeleteColumn('${testField}', 'p12改名列')`);
        await sleep(800);
        check('删除后imported_columns无该列', !getImportedCols().some(c => c.field === testField));
        check('删除后staging表无该列', !tableHasCol('staging', testField));
        check('删除后keywords表无该列', !tableHasCol('keywords', testField));
        check('删除后面板无该列', await evalJs(`!document.querySelector('#mgrColList').textContent.includes('p12改名列')`));
        testField = null;
      }

      // ===== 10. 前端：buildWizMapRow处理ignore =====
      console.log('\n--- 10. 向导ignore默认值 ---');
      await invoke('columns:setSettings', { autoAdd: false });
      const pv3 = await invoke('import:preview', { files: [{ filename: 'p12_test.csv', content: csvContent }] });
      await evalJs(`wizFileData = [{ filename: 'p12_test.csv', content: ${JSON.stringify(csvContent)} }]; wizModelId = null; wizPreviewData = ${JSON.stringify(pv3).replace(/</g, '\\u003c')}; showImportWizard();`);
      await sleep(400);
      const ddVal = await evalJs(`(() => {
        const row = document.querySelector('.wiz-map-row[data-header="p12未识别列"]');
        if (!row) return null;
        const dd = row.querySelector('.wiz-field-dd');
        return dd ? dd.dataset.value : null;
      })()`);
      check('autoAdd=false时未识别列默认__ignore__', ddVal === '__ignore__');
      check('向导行有置灰样式', await evalJs(`(() => { const row = document.querySelector('.wiz-map-row[data-header="p12未识别列"]'); return row && row.classList.contains('wiz-ignored'); })()`));
      await evalJs(`cancelImportWizard()`);
      await invoke('columns:setSettings', { autoAdd: true });

      console.log(`\n===== 结果: ${pass} 通过, ${fail} 失败 =====`);
      console.log(`Runtime异常: ${exceptions.length}, Console错误: ${consoleErrors.length}`);
      if (exceptions.length) console.log('异常详情:', JSON.stringify(exceptions.slice(0, 3)));
      if (consoleErrors.length) console.log('Console错误:', JSON.stringify(consoleErrors.slice(0, 3)));
    } catch (e) {
      console.log('脚本异常:', e.message);
      fail++;
    } finally {
      // 清理
      try { setSettingDb('auto_add_import_column', origAutoAdd); } catch {}
      if (testField) { try { dbApi(db => { for (const t of ['staging','keywords','excluded_keywords']) { try { db.exec('ALTER TABLE ' + t + ' DROP COLUMN ' + testField); } catch {} } }); } catch {} }
      try {
        dbApi(db => {
          const cols = JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get('imported_columns').value || '[]');
          const filtered = cols.filter(c => !(c.title || '').startsWith('p12'));
          db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('imported_columns', JSON.stringify(filtered));
          const custom = JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get('custom_fields').value || '[]');
          const titles = JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get('custom_field_titles').value || '{}');
          for (const f of [...custom]) { if ((titles[f] || '').startsWith('p12')) { const i = custom.indexOf(f); if (i >= 0) custom.splice(i, 1); delete titles[f]; } }
          db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('custom_fields', JSON.stringify(custom));
          db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('custom_field_titles', JSON.stringify(titles));
        });
        console.log('清理: p12测试数据已移除');
      } catch (e) { console.log('清理失败:', e.message); }
      process.exit(fail > 0 || exceptions.length > 0 ? 1 : 0);
    }
  }, 1000);
  function setSettingDb(key, val) { dbApi(db => db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, val)); }
})();