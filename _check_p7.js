// P7 验证：过滤词库分页修复 + 跳转按钮 + 被过滤词侧边栏面板
const http = require('http');
function getPageWsUrl() {
  return new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:9222/json', (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        const pages = JSON.parse(data).filter(t => t.type === 'page');
        if (!pages.length) return reject(new Error('无页面'));
        resolve(pages[0].webSocketDebuggerUrl);
      });
    }).on('error', reject);
  });
}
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
  const clickBtn = (sel, text) => evalJs(`[...document.querySelectorAll('${sel} button')].forEach(b=>{if(b.textContent==='${text}'&&!b.disabled)b.click()})`);

  ws.onopen = () => setTimeout(async () => {
    try {
      await send('Runtime.enable');
      await send('Page.enable');
      await send('Page.reload', { ignoreCache: true });
      await sleep(2500);

      // ===== 1. 过滤词库分页修复 =====
      console.log('\n--- 1. 过滤词库分页修复 ---');
      check('loadFilters 接收 page 参数', await evalJs('loadFilters.length') === 1);
      // 切到 query 类目(25条)，pageSize=20 → 2页
      await evalJs(`switchTab('filter'); curFilterLibrary='通用词库'; curFilterCat='query'; pageSettings.filter='20'; loadFilters(1);`);
      await sleep(800);
      check('过滤词库初始在第1页', await evalJs('filterPage') === 1);
      check('分页器已渲染(第1/2页)', await evalJs(`document.getElementById('filterPager').textContent.includes('第 1 / 2 页')`));
      // 点击下一页
      await clickBtn('#filterPager', '下一页');
      await sleep(700);
      check('点击下一页 filterPage 变为2', await evalJs('filterPage') === 2);
      check('第2页分页器显示正确', await evalJs(`document.getElementById('filterPager').textContent.includes('第 2 / 2 页')`));
      // 点击上一页回去
      await clickBtn('#filterPager', '上一页');
      await sleep(600);
      check('点击上一页回到第1页', await evalJs('filterPage') === 1);

      // ===== 2. 跳转按钮 =====
      console.log('\n--- 2. 页码跳转按钮 ---');
      // 用 brand 类目(267396条，pages>3 显示跳转输入框)
      await evalJs(`curFilterCat='brand'; loadFilters(1)`);
      await sleep(800);
      check('过滤词库分页器有跳转按钮', await evalJs(`[...document.querySelectorAll('#filterPager button')].some(b=>b.textContent==='跳转')`));
      // 输入页码点跳转
      await evalJs(`(function(){const inp=document.querySelector('#filterPager input[type=number]'); if(inp){inp.value='2'; inp.nextElementSibling.click()}})()`);
      await sleep(700);
      check('跳转按钮跳到第2页', await evalJs('filterPage') === 2);
      // 回车跳转
      await evalJs(`(function(){const inp=document.querySelector('#filterPager input[type=number]'); if(inp){inp.value='1'; inp.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))}})()`);
      await sleep(700);
      check('回车跳转回第1页', await evalJs('filterPage') === 1);
      // 已入库/暂存区：验证 renderPager 函数含跳转按钮逻辑（不依赖数据量）
      check('renderPager 函数含跳转按钮逻辑', await evalJs(`renderPager.toString().includes('跳转')`));
      check('renderPager 回车触发跳转按钮', await evalJs(`renderPager.toString().includes('nextElementSibling.click')`));
      // 已入库关键词分页器渲染正常
      await evalJs(`switchTab('keywords'); pageSettings.keywords='20'; loadKeywords(1)`);
      await sleep(800);
      check('已入库分页器渲染正常', await evalJs(`document.getElementById('kwPager').textContent.includes('第')`));
      // 暂存区分页器渲染正常
      await evalJs(`switchTab('work'); pageSettings.work='20'; loadStaging(1)`);
      await sleep(600);
      check('暂存区分页器渲染正常', await evalJs(`document.getElementById('workPager').textContent.includes('第')`));

      // ===== 3. 被过滤词侧边栏面板 =====
      console.log('\n--- 3. 被过滤词侧边栏面板 ---');
      check('侧边栏有"被过滤词"一级菜单', await evalJs(`document.querySelectorAll('.side-item[data-tab=excluded]').length`) === 1);
      check('tab-excluded 面板存在', await evalJs(`document.querySelectorAll('#tab-excluded').length`) === 1);
      check('被过滤词弹窗已删除', await evalJs(`document.querySelectorAll('#excludedKwMask').length`) === 0);
      // 切换到被过滤词
      await evalJs(`switchTab('excluded')`);
      await sleep(800);
      check('tab-excluded 激活', await evalJs(`document.getElementById('tab-excluded').classList.contains('active')`));
      check('侧边栏菜单项激活', await evalJs(`document.querySelector('.side-item[data-tab=excluded]').classList.contains('active')`));
      check('关键词搜索框存在', await evalJs(`!!document.getElementById('exKwSearch')`));
      check('词库下拉存在', await evalJs(`!!document.getElementById('exKwLibSel')`));
      check('类目下拉存在', await evalJs(`!!document.getElementById('exKwCatSel')`));
      const libOpts = await evalJs(`document.getElementById('exKwLibSel').options.length`);
      check('词库下拉有选项(全部词库+通用库+女装)', libOpts >= 3);
      check('恢复选中按钮存在', await evalJs(`[...document.querySelectorAll('#tab-excluded .btn-primary')].some(b=>b.textContent.includes('恢复'))`));
      check('删除选中按钮存在', await evalJs(`[...document.querySelectorAll('#tab-excluded .btn-danger')].some(b=>b.textContent.includes('删除'))`));
      check('被过滤词分页器有每页条数下拉', await evalJs(`document.querySelector('#exKwPager select') !== null`));
      // 数据加载
      const exTotal = await evalJs(`document.getElementById('exKwTotalHead').textContent`);
      check('被过滤词总数已显示(20条)', exTotal === '20');
      // 词库筛选
      await evalJs(`document.getElementById('exKwLibSel').value='通用库'; document.getElementById('exKwLibSel').onchange()`);
      await sleep(700);
      check('选词库后类目下拉刷新', await evalJs(`document.getElementById('exKwCatSel').options.length >= 1`));
      check('词库筛选后总数仍20(全在通用库)', await evalJs(`document.getElementById('exKwTotalHead').textContent`) === '20');
      // 关键词搜索筛选
      await evalJs(`document.getElementById('exKwSearch').value='denim'; debounceExKwSearch()`);
      await sleep(1200);
      const searchTotal = await evalJs(`document.getElementById('exKwTotalHead').textContent`);
      check('关键词搜索筛选生效(denim)', parseInt(searchTotal) < 20);
      // 重置
      await evalJs(`resetExKwFilters()`);
      await sleep(600);
      check('重置筛选后词库下拉=全部', await evalJs(`document.getElementById('exKwLibSel').value === ''`));
      check('重置后总数恢复20', await evalJs(`document.getElementById('exKwTotalHead').textContent`) === '20');
      // 被过滤词分页测试(20条, pageSize=10 → 2页)
      await evalJs(`pageSettings.excluded='10'; loadExcludedKw(1)`);
      await sleep(600);
      check('被过滤词分页器渲染(第1/2页)', await evalJs(`document.getElementById('exKwPager').textContent.includes('第 1 / 2 页')`));
      await clickBtn('#exKwPager', '下一页');
      await sleep(600);
      check('被过滤词下一页生效', await evalJs('exKwPage') === 2);
      await clickBtn('#exKwPager', '上一页');
      await sleep(500);
      check('被过滤词上一页生效', await evalJs('exKwPage') === 1);

      // ===== 4. 入口与异常 =====
      console.log('\n--- 4. 入口与异常 ---');
      check('kExcludedItem onclick=switchTab', await evalJs(`document.getElementById('kExcludedItem').getAttribute('onclick').includes("switchTab('excluded')")`));
      // 恢复 pageSettings
      await evalJs(`pageSettings.filter='auto'; pageSettings.keywords='auto'; pageSettings.work='auto'; pageSettings.excluded='auto'`);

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