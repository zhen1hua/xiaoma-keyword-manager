// E2E全流程测试：模拟人工操作（导入→向导筛选→词库管理→过滤词库→导出）
// 用法：node scripts/e2e-test.js
let CDP_URL = ''; // 动态获取

async function discoverTarget() {
  const http = require('http');
  return new Promise((res, rej) => {
    http.get('http://127.0.0.1:9222/json', (r) => {
      let data = '';
      r.on('data', c => data += c);
      r.on('end', () => {
        try {
          const targets = JSON.parse(data);
          const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
          if (page) res(page.webSocketDebuggerUrl);
          else rej(new Error('未找到page类型target'));
        } catch (e) { rej(e); }
      });
    }).on('error', rej);
  });
}

// ===== CDP 连接与工具函数 =====
let ws, msgId = 0;
const pending = new Map();
const exceptions = [];

function connect() {
  return new Promise((res, rej) => {
    ws = new WebSocket(CDP_URL);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        exceptions.push(`${d.text} ${d.exception?.description || ''}`);
      }
    };
    ws.onopen = res;
    ws.onerror = rej;
  });
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evalJS(expression, awaitPromise = false) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, timeout: 60000 });
  if (r.exceptionDetails) {
    const err = r.exceptionDetails.exception?.description || r.exceptionDetails.text;
    throw new Error(`JS错误: ${err}`);
  }
  return r.result.value;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 模拟点击按钮（通过onclick属性或直接调用函数）
async function click(selector) {
  return evalJS(`(() => { const el = document.querySelector('${selector}'); if (el) { el.click(); return true; } return false; })()`);
}

// 模拟输入框填写
async function type(selector, value) {
  return evalJS(`(() => { const el = document.querySelector('${selector}'); if (!el) return false; el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', {bubbles:true})); el.dispatchEvent(new Event('change', {bubbles:true})); return true; })()`);
}

// 填写输入框并触发input事件（不触发change，用于实时筛选）
async function typeInput(selector, value) {
  return evalJS(`(() => { const el = document.querySelector('${selector}'); if (!el) return false; el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', {bubbles:true})); return true; })()`);
}

// 等待元素出现
async function waitFor(selector, timeout = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const found = await evalJS(`!!document.querySelector('${selector}')`);
    if (found) return true;
    await sleep(200);
  }
  return false;
}

// 等待弹窗显示
async function waitForMask(maskId, timeout = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
  const shown = await evalJS(`document.getElementById('${maskId}')?.classList.contains('show')`);
    if (shown) return true;
    await sleep(200);
  }
  return false;
}

// 等待弹窗关闭
async function waitForMaskClose(maskId, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
  const shown = await evalJS(`document.getElementById('${maskId}')?.classList.contains('show')`);
    if (!shown) return true;
    await sleep(200);
  }
  return false;
}

// 在自定义输入弹窗中输入文字并确认
async function inputDialogConfirm(text) {
  await type('#inputDialogInput', text);
  await evalJS(`confirmInputDialog()`);
  await sleep(300);
}

// 在自定义确认弹窗中点击确定
async function confirmOk() {
  await evalJS(`resolveConfirm(true)`);
  await sleep(300);
}

// 在自定义确认弹窗中点击取消
async function confirmCancel() {
  await evalJS(`resolveConfirm(false)`);
  await sleep(300);
}

// ===== 测试结果记录 =====
const results = [];
function record(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name} | ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}

// 获取toast文本（仅当正在显示时）
async function getLastToast() {
  return evalJS(`(() => { const t = document.getElementById('toast'); return (t && t.classList.contains('show')) ? t.textContent : ''; })()`);
}

// 等待toast出现并获取
async function waitForToast(timeout = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const t = await getLastToast();
    if (t) return t;
    await sleep(200);
  }
  return '';
}

// ===== 主测试流程 =====
async function main() {
  CDP_URL = await discoverTarget();
  console.log('CDP目标:', CDP_URL);
  await connect();
  await send('Runtime.enable');
  await sleep(2000); // 等待页面完全加载

  // Mock saveExport：避免原生保存对话框阻塞测试，捕获CSV内容供验证
  await evalJS(`(() => {
    window.__e2eSavedFiles = [];
    window.electronAPI.saveExport = async function(data) {
      window.__e2eSavedFiles.push({ name: data.defaultName, csv: data.csv, rows: data.csv.split('\\n').length });
      return { ok: true, filePath: 'mocked/e2e_test.csv' };
    };
    return true;
  })()`);

  console.log('===== 阶段1：导入流程 =====');
  await testImport();

  console.log('\n===== 阶段2：向导筛选 =====');
  await testWizard();

  console.log('\n===== 阶段3：词库管理 =====');
  await testKeywords();

  console.log('\n===== 阶段4：过滤词库 =====');
  await testFilterWords();

  console.log('\n===== 阶段5：导出 =====');
  await testExport();

  // 汇总
  const failed = results.filter(r => !r.pass);
  console.log('\n========== E2E全流程测试汇总 ==========');
  console.log(`总计: ${results.length} 项, 通过: ${results.length - failed.length}, 失败: ${failed.length}`);
  if (exceptions.length) console.log('JS异常:', exceptions.join('\n'));
  if (failed.length) {
    console.log('失败项:', failed.map(f => f.name).join(', '));
    process.exit(1);
  }
  ws.close();
  process.exit(0);
}

// ===== 阶段1：导入流程 =====
async function testImport() {
  // 构造测试CSV（模拟用户上传的直通车关键词报表）
  const csvContent = '关键词,展现量,点击量,花费,竞争度,搜索指数,市场出价\r\n'
    + '冬季羽绒服女,5000,200,100,800,12000,2.5\r\n'
    + '羽绒服男加厚,3000,150,75,600,8000,1.8\r\n'
    + '棉服女短款,2000,80,40,400,5000,1.2\r\n'
    + '大衣女中长款,4000,180,90,700,10000,2.0\r\n'
    + '毛衣女宽松,1500,60,30,300,4000,1.0\r\n'
    + '卫衣女连帽,2500,100,50,500,6000,1.5\r\n'
    + '打底裤女加绒,3500,160,80,650,9000,2.2\r\n'
    + '雪地靴女,6000,250,125,900,15000,3.0\r\n'
    + '围巾女冬季,1000,40,20,200,3000,0.8\r\n'
    + '手套男冬季,800,30,15,150,2000,0.5\r\n'
    + '帽子女针织,1200,50,25,250,3500,0.9\r\n'
    + '皮衣女短款,2800,110,55,550,7000,1.6\r\n';

  // 模拟文件上传：在浏览器中创建File对象并调用handleFiles
  const wizardShown = await evalJS(`(async () => {
    const csv = ${JSON.stringify(csvContent)};
    const file = new File([csv], 'e2e_test_keywords.csv', { type: 'text/csv' });
    await handleFiles([file]);
    return document.getElementById('importWizardMask')?.classList.contains('show') || false;
  })()`, true);

  record('1.1 导入向导弹出', wizardShown === true, wizardShown);

  // 验证向导内容：文件信息、列映射
  const wizFiles = await evalJS(`document.getElementById('wizFiles')?.textContent || ''`);
  record('1.2 向导显示文件信息', wizFiles.includes('e2e_test_keywords.csv'), wizFiles.slice(0, 80));

  const mapRows = await evalJS(`document.querySelectorAll('#wizMappingRows .wiz-map-row, #wizMappingRows select').length`);
  record('1.3 向导列映射行存在', mapRows > 0, `映射元素数=${mapRows}`);

  // 点击"开始导入"按钮确认导入
  const btnFound = await evalJS(`(() => {
    const btns = document.querySelectorAll('#importWizardMask button');
    for (const b of btns) {
      if (b.textContent.includes('导入') || b.textContent.includes('确认') || b.textContent.includes('开始')) {
        b.click(); return b.textContent;
      }
    }
    return null;
  })()`);
  await sleep(2000); // 等待导入完成

  const wizardClosed = await evalJS(`!document.getElementById('importWizardMask')?.classList.contains('show')`);
  record('1.4 确认导入后向导关闭', wizardClosed === true, `点击按钮: ${btnFound}`);

  // 验证暂存区数据
  const stagingTotal = await evalJS(`document.getElementById('wStatTotal')?.textContent || '0'`);
  record('1.5 暂存区有导入数据', parseInt(stagingTotal) >= 12, `暂存总数=${stagingTotal}（原243151+12新导入）`);

  // 验证表格有行
  const workRows = await evalJS(`document.querySelectorAll('#workBody tr').length`);
  record('1.6 工作台表格渲染', workRows > 0, `表格行数=${workRows}`);
}

// ===== 阶段2：向导筛选 =====
async function testWizard() {
  // 重置向导状态（避免记忆恢复到其他步骤）
  await evalJS(`wizardState.active = false;`);
  // 点击"向导筛选"按钮
  await evalJS(`toggleWizard()`);
  // toggleWizard内部会restoreWizardMemory覆盖step，需在之后强制重置到步骤1
  await evalJS(`wizardState.step = 1; renderWizardStep(); renderWizardStepbar();`);
  await sleep(500);

  const wizardCardVisible = await evalJS(`document.getElementById('wfWizardCard')?.style.display !== 'none'`);
  record('2.1 向导面板显示', wizardCardVisible === true, wizardCardVisible);

  // 步骤1：去重
  const step1Title = await evalJS(`document.querySelector('#wfWizardStepCard .wz-title')?.textContent || ''`);
  record('2.2 步骤1-去重', step1Title.includes('去重'), step1Title);

  // 点击"下一步"到步骤2
  await evalJS(`wizardGoStep(2)`);
  await sleep(1000); // 等待过滤分类加载

  const step2Title = await evalJS(`document.querySelector('#wfWizardStepCard .wz-title')?.textContent || ''`);
  record('2.3 步骤2-过滤词库', step2Title.includes('过滤词库'), step2Title);

  // 验证过滤词库分类有内容
  const filterCats = await evalJS(`document.querySelectorAll('#wfWizardStepCard .wz-cat-item, #wfWizardStepCard [class*="cat"]').length`);
  record('2.4 步骤2-过滤分类列表', filterCats > 0, `分类元素数=${filterCats}`);

  // 到步骤3：词根
  await evalJS(`wizardGoStep(3)`);
  await sleep(500);
  const step3Title = await evalJS(`document.querySelector('#wfWizardStepCard .wz-title')?.textContent || ''`);
  record('2.5 步骤3-词根', step3Title.includes('词根'), step3Title);

  // 填写排除词根
  const hasExcludeInput = await evalJS(`!!document.getElementById('wzExcludeRoots')`);
  if (hasExcludeInput) {
    await type('#wzExcludeRoots', '男');
    await sleep(300);
  }
  record('2.6 步骤3-填写排除词根', hasExcludeInput, `排除词根输入框存在=${hasExcludeInput}`);

  // 到步骤4：指标
  await evalJS(`wizardGoStep(4)`);
  await sleep(500);
  const step4Title = await evalJS(`document.querySelector('#wfWizardStepCard .wz-title')?.textContent || ''`);
  record('2.7 步骤4-指标', step4Title.includes('指标'), step4Title);

  // 到步骤5：精挑
  await evalJS(`wizardGoStep(5)`);
  await sleep(500);
  const step5Title = await evalJS(`document.querySelector('#wfWizardStepCard .wz-title')?.textContent || ''`);
  record('2.8 步骤5-精挑', step5Title.includes('精挑'), step5Title);

  // 到步骤6：入库
  await evalJS(`wizardGoStep(6)`);
  await sleep(500);
  const step6Title = await evalJS(`document.querySelector('#wfWizardStepCard .wz-title')?.textContent || ''`);
  record('2.9 步骤6-入库', step6Title.includes('入库'), step6Title);

  // 退出向导
  await evalJS(`toggleWizard()`);
  await sleep(300);
  const wizardClosed = await evalJS(`document.getElementById('wfWizardCard')?.style.display === 'none'`);
  record('2.10 退出向导', wizardClosed === true, wizardClosed);
}

// ===== 阶段3：词库管理（建词库/建分类/删分类/增删改查） =====
async function testKeywords() {
  // 切换到已入库关键词标签
  await evalJS(`switchTab('keywords')`);
  await sleep(1000);

  const kwTabActive = await evalJS(`document.getElementById('tab-keywords')?.classList.contains('active')`);
  record('3.1 切换到已入库关键词', kwTabActive === true, kwTabActive);

  // 新建词库（通过自定义输入弹窗）
  await evalJS(`addKwLibrary()`);
  await sleep(500);
  const inputMaskShown = await waitForMask('inputDialogMask');
  if (inputMaskShown) {
    await inputDialogConfirm('E2E测试词库');
    await sleep(1000);
  }
  const libs = await evalJS(`(async () => { return await window.electronAPI.invoke('library:list'); })()`, true);
  const hasTestLib = libs?.libraries?.includes('E2E测试词库');
  record('3.2 新建词库', hasTestLib === true, `词库列表=${libs?.libraries?.join(',')}`);

  // 切换到新词库
  await evalJS(`switchKwLibrary('E2E测试词库')`);
  await sleep(500);

  // 新建类目
  await type('#kwNewCatInput', '冬季女装');
  await evalJS(`addKwCat()`, true);
  await sleep(1000);

  const libs2 = await evalJS(`(async () => { return await window.electronAPI.invoke('library:list'); })()`, true);
  const hasTestCat = libs2?.categories?.['E2E测试词库']?.includes('冬季女装');
  record('3.3 新建类目', hasTestCat === true, `类目=${JSON.stringify(libs2?.categories?.['E2E测试词库'])}`);

  // 删除类目（类目下无关键词时应可直接删）
  await evalJS(`delKwCat('冬季女装')`);
  await sleep(500);
  const delCatConfirm = await waitForMask('confirmMask', 3000);
  if (delCatConfirm) await confirmOk();
  await sleep(1500);

  const libs3 = await evalJS(`(async () => { return await window.electronAPI.invoke('library:list'); })()`, true);
  const catDeleted = !libs3?.categories?.['E2E测试词库']?.includes('冬季女装');
  record('3.4 删除类目', catDeleted === true, `剩余类目=${JSON.stringify(libs3?.categories?.['E2E测试词库'])}`);

  // 重新建类目用于入库测试
  await type('#kwNewCatInput', '冬季女装');
  await evalJS(`addKwCat()`, true);
  await sleep(1000);

  // 切到工作台选中关键词入库
  await evalJS(`switchTab('work')`);
  await sleep(500);

  const checkedCount = await evalJS(`(() => {
    const cbs = document.querySelectorAll('#workBody input[type=checkbox]');
    let cnt = 0;
    for (let i = 0; i < Math.min(3, cbs.length); i++) { cbs[i].checked = true; cbs[i].dispatchEvent(new Event('change', {bubbles:true})); cnt++; }
    return cnt;
  })()`);
  record('3.5 工作台选中关键词', checkedCount > 0, `选中${checkedCount}条`);

  // 入库选中到新词库（通过promoteLibMask弹窗）
  if (checkedCount > 0) {
    await evalJS(`promoteSelected()`, true);
    await sleep(500);
    const promoteMaskShown = await waitForMask('promoteLibMask', 3000);
    if (promoteMaskShown) {
      // 选择词库并触发onPromoteLibChange
      await evalJS(`(() => { const sel = document.getElementById('promoteLibSel'); if (sel) { sel.value = 'E2E测试词库'; onPromoteLibChange(); } })()`);
      await sleep(300);
      // 填写新类目
      await type('#promoteNewCatInput', '冬季女装');
      // 确认入库（awaitPromise等待入库完成）
      const promoteResult = await evalJS(`(async () => {
        try { await confirmPromoteLib(); return 'ok'; } catch(e) { return 'error:' + e.message; }
      })()`, true);
      await sleep(2000); // 等待AC自动机重建+loadStaging
    }
  }

  // 切回关键词标签验证入库结果
  await evalJS(`switchTab('keywords')`);
  await sleep(1000);
  await evalJS(`switchKwLibrary('E2E测试词库')`);
  await sleep(500);
  await evalJS(`switchKwCat('冬季女装')`);
  await sleep(1000);
  const kwRows = await evalJS(`document.querySelectorAll('#kwBody tr').length`);
  record('3.6 关键词入库', kwRows > 0, `关键词表格行数=${kwRows}`);

  // 删除选中的关键词（增删改查-删）
  const kwChecked = await evalJS(`(() => {
    const cbs = document.querySelectorAll('#kwBody input[type=checkbox]');
    let cnt = 0;
    for (let i = 0; i < Math.min(1, cbs.length); i++) { cbs[i].checked = true; cbs[i].dispatchEvent(new Event('change', {bubbles:true})); cnt++; }
    return cnt;
  })()`);
  if (kwChecked > 0) {
    await evalJS(`deleteKeywords()`);
    await sleep(500);
    const delConfirm = await waitForMask('confirmMask', 3000);
    if (delConfirm) await confirmOk();
    await sleep(1000);
  }
  const kwRowsAfterDel = await evalJS(`document.querySelectorAll('#kwBody tr').length`);
  record('3.7 删除关键词', kwRowsAfterDel < kwRows, `删除前=${kwRows}, 删除后=${kwRowsAfterDel}`);

  // 清空本库并删除词库
  await evalJS(`clearCurrentKwLib()`);
  await sleep(500);
  // clearCurrentKwLib有二次确认，需处理两个confirm弹窗
  const clearConfirm1 = await waitForMask('confirmMask', 3000);
  if (clearConfirm1) await confirmOk();
  await sleep(500);
  const clearConfirm2 = await waitForMask('confirmMask', 3000);
  if (clearConfirm2) await confirmOk();
  await sleep(2000); // 等待清空完成

  await evalJS(`delKwLibrary('E2E测试词库')`);
  await sleep(500);
  const delLibConfirm = await waitForMask('confirmMask', 3000);
  if (delLibConfirm) await confirmOk();
  await sleep(1500);

  const libsFinal = await evalJS(`(async () => { return await window.electronAPI.invoke('library:list'); })()`, true);
  const testLibDeleted = !libsFinal?.libraries?.includes('E2E测试词库');
  record('3.8 删除词库', testLibDeleted === true, `最终词库=${libsFinal?.libraries?.join(',')}`);
}

// ===== 阶段4：过滤词库操作 =====
async function testFilterWords() {
  // 切换到过滤词库标签
  await evalJS(`switchTab('filter')`);
  await sleep(1000);

  const filterTabActive = await evalJS(`document.getElementById('tab-filter')?.classList.contains('active')`);
  record('4.1 切换到过滤词库', filterTabActive === true, filterTabActive);

  // 新建类目（awaitPromise确保API完成+curFilterCat已设置）
  await type('#newCatInput', 'E2E测试类目');
  await evalJS(`addFilterCat()`, true);
  await sleep(1500); // 等待loadFilters完成

  // 验证curFilterCat已切换到新类目
  const curCat = await evalJS(`curFilterCat`);
  // 验证类目创建（addFilterCat会自动切换到新类目）
  const catTabs = await evalJS(`document.getElementById('filterCatTabs')?.textContent || ''`);
  record('4.2 新建过滤类目', catTabs.includes('E2E测试类目') && curCat === 'E2E测试类目', `curFilterCat=${curCat}, 类目tabs含E2E=${catTabs.includes('E2E测试类目')}`);

  // 添加过滤词（awaitPromise确保API完成）
  await type('#filterInput', '测试过滤词A,测试过滤词B,测试过滤词C');
  const addResult = await evalJS(`(async () => {
    try {
      const words = document.getElementById('filterInput').value.split(/[,，\\n]/).map(s => s.trim()).filter(Boolean);
      if (!words.length) return 'no-words';
      if (!curFilterCat) return 'no-cat';
      const r = await API('filter:add', { words, category: curFilterCat, library: curFilterLibrary });
      document.getElementById('filterInput').value = '';
      loadStats(); loadFilters(); loadStaging();
      return 'added:' + r.added + ',dup:' + r.duplicates;
    } catch(e) { return 'error:' + e.message; }
  })()`, true);
  await sleep(2000); // 等待AC自动机重建+staging重算+loadFilters

  // 验证过滤词添加
  const filterListText = await evalJS(`document.getElementById('filterList')?.textContent || ''`);
  record('4.3 添加过滤词', filterListText.includes('测试过滤词A'), `添加结果=${addResult}, 列表=${filterListText.slice(0, 100)}`);

  // 导出过滤词
  const exportOk = await evalJS(`(async () => {
    try { await exportWords(); return 'ok'; } catch(e) { return e.message; }
  })()`, true);
  record('4.4 导出过滤词', exportOk === 'ok', exportOk);

  // 删除单个过滤词（点击词旁的✕）
  const delResult = await evalJS(`(() => {
    const delBtn = document.querySelector('#filterList .word-item .del');
    if (delBtn) { delBtn.click(); return true; }
    return false;
  })()`);
  await sleep(4000); // 等待AC重建+recompute_excluded（24万staging行较慢）
  const filterListAfter1 = await evalJS(`document.getElementById('filterList')?.textContent || ''`);
  const remaining1 = (filterListAfter1.match(/测试过滤词/g) || []).length;
  record('4.5 删除单个过滤词', remaining1 < 3, `点击删除=${delResult}, 删除后剩余=${remaining1}/3`);

  // 批量选中删除
  const selectedCount = await evalJS(`(() => {
    const cbs = document.querySelectorAll('.wcheck-filter');
    let cnt = 0;
    for (const cb of cbs) { cb.checked = true; cnt++; }
    updateWordSelCount('filter');
    return cnt;
  })()`);
  if (selectedCount > 0) {
    await evalJS(`delSelectedWords('filter')`);
    await sleep(500);
    const confirmShown = await waitForMask('confirmMask', 3000);
    if (confirmShown) await confirmOk();
    await sleep(4000); // 等待AC重建+recompute_excluded
  }
  const filterListAfter2 = await evalJS(`document.getElementById('filterList')?.textContent || ''`);
  const remaining2 = (filterListAfter2.match(/测试过滤词/g) || []).length;
  record('4.6 批量删除过滤词', remaining2 === 0, `批量删除后剩余=${remaining2}`);

  // 删除类目（点击类目标签上的✕）
  const delCatClicked = await evalJS(`(() => {
    const tabs = document.querySelectorAll('#filterCatTabs .cat-tab');
    for (const t of tabs) {
      if (t.textContent.includes('E2E测试类目')) {
        const delBtn = t.querySelector('.cat-del');
        if (delBtn) { delBtn.click(); return true; }
      }
    }
    return false;
  })()`);
  await sleep(500);
  const delCatConfirm = await waitForMask('confirmMask', 3000);
  if (delCatConfirm) await confirmOk();
  await sleep(4000); // 等待AC重建+recompute_excluded

  const catTabsAfter = await evalJS(`document.getElementById('filterCatTabs')?.textContent || ''`);
  record('4.7 删除过滤类目', !catTabsAfter.includes('E2E测试类目'), `类目列表=${catTabsAfter.slice(0, 80)}`);

  // 新增过滤词库（通过输入弹窗）
  await evalJS(`addFilterLibrary()`);
  await sleep(500);
  const libInputShown = await waitForMask('inputDialogMask', 3000);
  if (libInputShown) {
    await inputDialogConfirm('E2E测试过滤库');
    await sleep(2000); // 等待API调用+refreshFilterLibraries完成
  }
  // 重试检查（异步回调可能延迟）
  let hasTestFilterLib = false;
  let filterLibStatus = null;
  for (let retry = 0; retry < 3; retry++) {
    filterLibStatus = await evalJS(`(async () => { return await window.electronAPI.invoke('filter:library:list'); })()`, true);
    hasTestFilterLib = (filterLibStatus?.libraries || []).includes('E2E测试过滤库');
    if (hasTestFilterLib) break;
    await sleep(1000);
  }
  record('4.8 新增过滤词库', hasTestFilterLib === true, `过滤词库=${filterLibStatus?.libraries?.join(',')}`);

  // 删除过滤词库
  if (hasTestFilterLib) {
    await evalJS(`delFilterLibrary('E2E测试过滤库')`);
    await sleep(500);
    const delLibConfirm = await waitForMask('confirmMask', 3000);
    if (delLibConfirm) await confirmOk();
    await sleep(2000);
  }
  // 重试检查
  let testFilterLibDeleted = false;
  let filterLibStatus2 = null;
  for (let retry = 0; retry < 3; retry++) {
    filterLibStatus2 = await evalJS(`(async () => { return await window.electronAPI.invoke('filter:library:list'); })()`, true);
    testFilterLibDeleted = !(filterLibStatus2?.libraries || []).includes('E2E测试过滤库');
    if (testFilterLibDeleted) break;
    await sleep(1000);
  }
  record('4.9 删除过滤词库', testFilterLibDeleted === true, `剩余过滤词库=${filterLibStatus2?.libraries?.join(',')}`);
}

// ===== 阶段5：导出 =====
async function testExport() {
  // 切换到已入库关键词，重置到有数据的词库（女装库有516关键词）
  await evalJS(`switchTab('keywords')`);
  await evalJS(`switchKwLibrary('女装')`);
  await sleep(1500);

  // 验证关键词数量
  const kwCount = await evalJS(`(async () => { return (await API('keywords:list', { limit: 1, library: '女装' })).total; })()`, true);

  // 调试：记录当前状态
  const dbgState1 = await evalJS(`({ curKwLibrary, curKwCat, wizardActive: wizardState.active, mockOk: window.electronAPI.saveExport.toString().includes('__e2eSavedFiles'), savedFiles: window.__e2eSavedFiles.length })`);
  console.log('  [调试] 5.1前置状态:', JSON.stringify(dbgState1));

  // 记录mock前已保存的文件数
  const savedBefore = await evalJS(`window.__e2eSavedFiles.length`);

  // 导出关键词（无选中=导出当前类目全部）
  await evalJS(`exportKeywordsSmart()`);
  await sleep(1500);

  // 检查是否弹出模板选择弹窗
  const modelPickShown = await evalJS(`document.getElementById('modelPickMask')?.classList.contains('show')`);

  // 调试：记录弹窗状态
  const dbgState2 = await evalJS(`({ pickedModelId, pendingExportType, modelCount: document.querySelectorAll('#modelPickList label').length })`);
  console.log('  [调试] 5.1弹窗状态:', JSON.stringify(dbgState2));

  if (modelPickShown) {
    // 选择默认模板并确认（awaitPromise等待整个导出链完成）
    const confirmResult = await evalJS(`(async () => {
      try { await confirmModelPick(); return 'ok'; } catch(e) { return 'error:' + e.message; }
    })()`, true);
    console.log('  [调试] 5.1 confirmModelPick:', confirmResult);
    await sleep(2000);
  }

  const savedAfterKw = await evalJS(`window.__e2eSavedFiles.length`);
  const kwExported = savedAfterKw > savedBefore;
  const kwExportDetail = await evalJS(`window.__e2eSavedFiles[window.__e2eSavedFiles.length-1]`);
  console.log('  [调试] 5.1 savedBefore=' + savedBefore + ' savedAfter=' + savedAfterKw);
  record('5.1 导出关键词', kwExported, `女装库关键词数=${kwCount}, 模板弹窗=${modelPickShown}, 新文件=${kwExported}, 详情=${kwExportDetail?.name || '无'}`);

  // 切到工作台导出保留词
  await evalJS(`switchTab('work')`);
  await sleep(500);

  // 调试：记录工作台状态
  const dbgState3 = await evalJS(`({ wizardActive: wizardState.active, wfExcluded: document.getElementById('wfExcluded')?.value, wfKeyword: document.getElementById('wfKeyword')?.value })`);
  console.log('  [调试] 5.2前置状态:', JSON.stringify(dbgState3));

  const savedBefore2 = await evalJS(`window.__e2eSavedFiles.length`);
  await evalJS(`openModelPick('staging')`, true);
  await sleep(1500);

  const modelPickShown2 = await evalJS(`document.getElementById('modelPickMask')?.classList.contains('show')`);

  // 调试：记录弹窗状态
  const dbgState4 = await evalJS(`({ pickedModelId, pendingExportType })`);
  console.log('  [调试] 5.2弹窗状态:', JSON.stringify(dbgState4));

  if (modelPickShown2) {
    const confirmResult2 = await evalJS(`(async () => {
      try { await confirmModelPick(); return 'ok'; } catch(e) { return 'error:' + e.message; }
    })()`, true);
    console.log('  [调试] 5.2 confirmModelPick:', confirmResult2);
    await sleep(2000);
  }

  const savedAfterStg = await evalJS(`window.__e2eSavedFiles.length`);
  const stgExported = savedAfterStg > savedBefore2;
  const stgExportDetail = await evalJS(`window.__e2eSavedFiles[window.__e2eSavedFiles.length-1]`);
  console.log('  [调试] 5.2 savedBefore2=' + savedBefore2 + ' savedAfter2=' + savedAfterStg);
  record('5.2 导出暂存保留词', stgExported, `模板弹窗=${modelPickShown2}, 文件=${stgExportDetail?.name}, 行数=${stgExportDetail?.rows}`);

  // 编辑关键词备注（增删改查-改）
  await evalJS(`switchTab('keywords')`);
  await sleep(1000);
  const noteResult = await evalJS(`(async () => {
    try {
      const r = await window.electronAPI.invoke('keywords:list', { limit: 1 });
      if (!r.rows || !r.rows.length) return 'no-rows';
      const id = r.rows[0].id;
      await window.electronAPI.invoke('keywords:note', { id, note: 'E2E测试备注' });
      const r2 = await window.electronAPI.invoke('keywords:list', { limit: 1 });
      return r2.rows[0].note === 'E2E测试备注' ? 'ok' : 'mismatch:' + r2.rows[0].note;
    } catch(e) { return 'error:' + e.message; }
  })()`, true);
  record('5.3 编辑关键词备注', noteResult === 'ok', noteResult);

  // 验证无JS异常
  record('5.4 全程无JS异常', exceptions.length === 0, exceptions.length ? exceptions.join('; ') : '0个异常');
}

// 各阶段测试函数在后续文件中定义（通过 require 或直接内联）
// 这里先导出工具函数供后续使用
module.exports = { connect, send, evalJS, sleep, click, type, typeInput, waitFor, waitForMask, waitForMaskClose, inputDialogConfirm, confirmOk, confirmCancel, record, getLastToast, waitForToast, results, exceptions, CDP_URL };

// 如果直接运行则执行main
if (require.main === module) {
  main().catch(e => { console.error('测试脚本异常:', e.message, e.stack); process.exit(2); });
}