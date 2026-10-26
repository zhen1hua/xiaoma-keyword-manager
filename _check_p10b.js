// P10 验证：导入向导数据预览（前5行）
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

  const b64 = fs.readFileSync('data/p10_test_b64.txt', 'utf8').trim();
  const fileData = [{ filename: 'p10_test.xlsx', excel: b64 }];

  ws.onopen = () => setTimeout(async () => {
    try {
      await send('Runtime.enable');
      await send('Page.enable');
      await send('Page.reload', { ignoreCache: true });
      await sleep(2500);

      // ===== 1. API层：preview返回sampleRows =====
      console.log('\n--- 1. API层sampleRows ---');
      const pv = await evalJs(`window.electronAPI.invoke('import:preview', ${JSON.stringify({ files: fileData })})`);
      check('preview返回files数组', Array.isArray(pv.files) && pv.files.length === 1);
      check('files[0]含sampleRows', Array.isArray(pv.files[0].sampleRows));
      check('sampleRows长度=5(前5行)', pv.files[0].sampleRows.length === 5);
      check('sampleRows[0]含关键词', pv.files[0].sampleRows[0]['关键词'] === 'p10词1');
      check('sampleRows[0]含指标A', pv.files[0].sampleRows[0]['指标A'] === '10');
      check('sampleRows[0]含长文本', typeof pv.files[0].sampleRows[0]['长文本列'] === 'string' && pv.files[0].sampleRows[0]['长文本列'].length > 40);
      check('sampleRows[4]第5行=p10词5', pv.files[0].sampleRows[4]['关键词'] === 'p10词5');
      check('rowCount=12', pv.files[0].rowCount === 12);

      // ===== 2. 前端向导预览区域 =====
      console.log('\n--- 2. 向导预览区域 ---');
      await evalJs(`wizFileData = ${JSON.stringify(fileData)}; wizModelId = null; wizPreviewData = ${JSON.stringify(pv).replace(/</g, '\\u003c')}; showImportWizard();`);
      await sleep(400);
      check('向导已打开', await evalJs(`document.getElementById('importWizardMask').classList.contains('show')`));
      check('预览切换按钮存在', await evalJs(`document.getElementById('wizPreviewArrow') !== null`));
      check('预览容器存在', await evalJs(`document.getElementById('wizPreviewBox') !== null`));
      check('默认收起(display:none)', await evalJs(`document.getElementById('wizPreviewBox').style.display === 'none'`));
      check('箭头默认▸', await evalJs(`document.getElementById('wizPreviewArrow').textContent === '▸'`));

      // ===== 3. 展开预览 =====
      console.log('\n--- 3. 展开预览 ---');
      await evalJs(`toggleWizPreview()`);
      await sleep(200);
      check('展开后display非none', await evalJs(`document.getElementById('wizPreviewBox').style.display !== 'none'`));
      check('箭头变▾', await evalJs(`document.getElementById('wizPreviewArrow').textContent === '▾'`));
      // 表格内容
      const tblInfo = await evalJs(`(() => {
        const box = document.getElementById('wizPreviewBox');
        const table = box.querySelector('table');
        if (!table) return { hasTable: false };
        const ths = [...table.querySelectorAll('th')].map(th => th.textContent);
        const firstRow = [...table.querySelectorAll('tbody tr')].map(tr => [...tr.querySelectorAll('td')].map(td => td.textContent));
        const firstRowTitle = [...table.querySelectorAll('tbody tr:first-child td')].map(td => td.title);
        const rowCount = table.querySelectorAll('tbody tr').length;
        return { hasTable: true, ths, firstRow, firstRowTitle, rowCount };
      })()`);
      check('预览表格存在', tblInfo.hasTable);
      check('表头4列', tblInfo.ths && tblInfo.ths.length === 4);
      check('表头含关键词', tblInfo.ths && tblInfo.ths.includes('关键词'));
      check('表头含长文本列', tblInfo.ths && tblInfo.ths.includes('长文本列'));
      check('预览5行数据', tblInfo.rowCount === 5);
      check('第1行关键词=p10词1', tblInfo.firstRow && tblInfo.firstRow[0] && tblInfo.firstRow[0][0] === 'p10词1');
      check('长文本截断含省略号', tblInfo.firstRow && tblInfo.firstRow[0] && tblInfo.firstRow[0][3].endsWith('…'));
      check('长文本title含完整内容', tblInfo.firstRowTitle && tblInfo.firstRowTitle[3].length > 40);
      console.log('  表头:', JSON.stringify(tblInfo.ths));
      console.log('  第1行:', JSON.stringify(tblInfo.firstRow && tblInfo.firstRow[0]));

      // ===== 4. 收起预览 =====
      console.log('\n--- 4. 收起预览 ---');
      await evalJs(`toggleWizPreview()`);
      await sleep(200);
      check('再次点击收起', await evalJs(`document.getElementById('wizPreviewBox').style.display === 'none'`));
      check('箭头恢复▸', await evalJs(`document.getElementById('wizPreviewArrow').textContent === '▸'`));

      // ===== 5. 多文件预览 =====
      console.log('\n--- 5. 多文件预览 ---');
      const fileData2 = [{ filename: 'p10_test.xlsx', excel: b64 }, { filename: 'p10_test2.xlsx', excel: b64 }];
      const pv2 = await evalJs(`window.electronAPI.invoke('import:preview', ${JSON.stringify({ files: fileData2 })})`);
      check('多文件preview返回2个file', pv2.files.length === 2);
      check('两文件均有sampleRows', Array.isArray(pv2.files[0].sampleRows) && Array.isArray(pv2.files[1].sampleRows));
      await evalJs(`wizFileData = ${JSON.stringify(fileData2)}; wizModelId = null; wizPreviewData = ${JSON.stringify(pv2).replace(/</g, '\\u003c')}; showImportWizard();`);
      await sleep(400);
      await evalJs(`toggleWizPreview()`);
      await sleep(200);
      const multiInfo = await evalJs(`(() => {
        const box = document.getElementById('wizPreviewBox');
        const tables = box.querySelectorAll('table');
        const labels = [...box.querySelectorAll('div')].filter(d => d.textContent.includes('p10_test')).map(d => d.textContent);
        return { tableCount: tables.length, labels };
      })()`);
      check('多文件显示2个表格', multiInfo.tableCount === 2);
      check('多文件显示文件名标签', multiInfo.labels.length >= 2);
      console.log('  文件标签:', JSON.stringify(multiInfo.labels));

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