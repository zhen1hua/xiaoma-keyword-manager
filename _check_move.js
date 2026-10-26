// 综合验证：过滤词库分页器+迁移选中/整库+主题切换 + 0异常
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
  let msgId = 0; const pending = new Map(); const exceptions = [];
  ws.onopen = () => {
    ws.send(JSON.stringify({ id: ++msgId, method: 'Runtime.enable' }));
    setTimeout(run, 1500);
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails.text);
  };
  const send = (m, p = {}) => new Promise(res => { const id = ++msgId; pending.set(id, res); ws.send(JSON.stringify({ id, method: m, params: p })); });
  const evalJs = async (e) => { const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description?.slice(0, 400)); return r.result?.result?.value; };
  const api = (action, params) => evalJs(`window.electronAPI.invoke(${JSON.stringify(action)}, ${JSON.stringify(params)})`);

  async function run() {
    const results = []; const check = (n, c) => results.push(`${c ? '✓' : '✗'} ${n}`);
    const T1 = 'movetest词A', T2 = 'movetest词B';
    const LIB = '通用词库', LIB2 = '行业词库';
    try {
      // ===== A. 过滤词库分页器 =====
      // 清理+准备：加3条词到某类目
      const clr = await api('filter:list', { library: LIB, category: 'movetestP', pageSize: 500 });
      if (clr.rows.length) await api('filter:delete', { ids: clr.rows.map(r => r.id) });
      await api('filter:add', { words: T1 + ',' + T2, library: LIB, category: 'movetestP' });
      await evalJs(`switchTab('filter'); curFilterLibrary='通用词库'; curFilterCat='movetestP'; loadFilters(); 1`);
      await new Promise(r => setTimeout(r, 800));
      const pagerA = await evalJs(`(() => {
        const p = document.getElementById('filterPager');
        const hasPager = !!p;
        const hasSelect = !!p.querySelector('select');
        const firstOpt = p.querySelector('select option')?.textContent;
        const autoSelected = p.querySelector('select option[selected]')?.textContent;
        const info = p.querySelector('.info')?.textContent;
        return JSON.stringify({hasPager, hasSelect, firstOpt, autoSelected, info});
      })()`);
      const pa = JSON.parse(pagerA);
      check('过滤词库有独立分页器容器', pa.hasPager === true);
      check('分页器有每页条数下拉框', pa.hasSelect === true);
      check('每页条数首项为"自动适应"', pa.firstOpt === '自动适应');
      check('默认自动适应选中', pa.autoSelected === '自动适应');
      check('分页信息含"共2条"', /共\s*2\s*条/.test(pa.info || ''));
      // 切换每页条数
      await evalJs(`onPageSizeChange('filter', '20'); 1`);
      await new Promise(r => setTimeout(r, 600));
      const psAfter = await evalJs(`pageSettings.filter`);
      check('切换每页条数为20生效', psAfter === '20');
      await evalJs(`onPageSizeChange('filter', 'auto'); 1`);

      // ===== B. 迁移：有勾选迁选中 =====
      // 勾选第一条
      const moveSel = await evalJs(`(async () => {
        const cb = document.querySelector('.wcheck-filter');
        if (!cb) return 'nocb';
        cb.checked = true;
        showMoveDialog('filter');
        await new Promise(r => setTimeout(r, 600));
        const tip = document.getElementById('moveDialogTip').textContent;
        const src = document.getElementById('moveSrcLib').textContent;
        const hasSelected = tip.includes('选中的 1 条');
        cancelMoveDialog();
        cb.checked = false;
        return hasSelected + '|' + src;
      })()`);
      check('有勾选时弹窗显示"选中的1条"', moveSel !== 'nocb' && moveSel.startsWith('true'));
      // API层：ids迁移
      const lr = await api('filter:list', { library: LIB, category: 'movetestP', pageSize: 500 });
      const id1 = lr.rows.find(r => r.word === T1)?.id;
      const mvIds = await api('filter:move', { ids: [id1], library: LIB, category: 'movetestP2' });
      check('filter:move ids模式迁移成功', mvIds && mvIds.ok && mvIds.moved === 1);
      const l2 = await api('filter:list', { library: LIB, category: 'movetestP2', pageSize: 500 });
      check('选中词已到movetestP2', l2.rows.some(r => r.word === T1));
      const l3 = await api('filter:list', { library: LIB, category: 'movetestP', pageSize: 500 });
      check('原类目只剩1条', l3.rows.length === 1);
      // ids模式：全部已在目标类目报错
      const id2 = l3.rows[0]?.id;
      const mvDup = await api('filter:move', { ids: [id2], library: LIB, category: 'movetestP' });
      check('ids模式同目标类目返回error', mvDup && mvDup.ok === false);

      // ===== C. 迁移：无勾选整库/类目对倒 =====
      const moveNoSel = await evalJs(`(async () => {
        document.querySelectorAll('.wcheck-filter').forEach(c => c.checked = false);
        showMoveDialog('filter');
        await new Promise(r => setTimeout(r, 600));
        const tip = document.getElementById('moveDialogTip').textContent;
        const isLibMode = !tip.includes('选中的');
        cancelMoveDialog();
        return isLibMode;
      })()`);
      check('无勾选时弹窗为整库/类目模式', moveNoSel === true);
      // 类目对倒迁移
      const mvCat = await api('filter:move', { fromLibrary: LIB, fromCategory: 'movetestP2', library: LIB, category: 'movetestP' });
      check('类目对倒迁移成功', mvCat && mvCat.ok && mvCat.moved === 1);

      // ===== D. 主题切换 =====
      const themes = ['blue', 'orange', 'green', 'gray', 'brown'];
      let allThemesOk = true; let themeDetails = [];
      for (const t of themes) {
        const r = await evalJs(`(async () => {
          applyTheme('${t}');
          await new Promise(r => setTimeout(r, 100));
          const body = document.body.dataset.theme;
          const headerBg = getComputedStyle(document.querySelector('.header')).backgroundImage;
          const btnBg = getComputedStyle(document.querySelector('.btn-primary')).backgroundColor;
          const selVal = document.getElementById('themeSel').value;
          return body + '|' + (headerBg ? 'grad' : 'nograd') + '|' + btnBg + '|' + selVal;
        })()`);
        const [b, g, btn, sel] = r.split('|');
        const ok = b === t && g === 'grad' && sel === t;
        if (!ok) allThemesOk = false;
        themeDetails.push(`${t}:${ok ? 'ok' : 'FAIL'}`);
      }
      check('5套主题切换均生效(body/渐变/下拉)', allThemesOk === true);
      // 持久化
      await evalJs(`applyTheme('green'); 1`);
      const stored = await evalJs(`localStorage.getItem('app_theme')`);
      check('主题持久化到localStorage', stored === 'green');
      // 变量一致性：btn-primary颜色随主题变
      await evalJs(`applyTheme('blue'); 1`);
      const btnBlue = await evalJs(`getComputedStyle(document.querySelector('.btn-primary')).backgroundColor`);
      await evalJs(`applyTheme('orange'); 1`);
      const btnOrange = await evalJs(`getComputedStyle(document.querySelector('.btn-primary')).backgroundColor`);
      check('主按钮颜色随主题变化(蓝≠橙)', btnBlue !== btnOrange);
      // 恢复默认
      await evalJs(`applyTheme('blue'); 1`);

      // ===== E. 无CSS硬编码主色残留（抽样检查CSS变量生效） =====
      const noHardcode = await evalJs(`(() => {
        const btn = getComputedStyle(document.querySelector('.btn-outline')).color;
        return btn !== 'rgb(255, 110, 0)';
      })()`);
      check('btn-outline颜色已变量化(非硬编码橙)', noHardcode === true);

      // 清理
      for (const cat of ['movetestP', 'movetestP2']) {
        const lr2 = await api('filter:list', { library: LIB, category: cat, pageSize: 500 });
        if (lr2.rows.length) await api('filter:delete', { ids: lr2.rows.map(r => r.id) });
      }
      results.push('✓ 测试数据已清理');
    } catch (e) {
      results.push('✗ 异常: ' + e.message);
    }
    results.push(`${exceptions.length === 0 ? '✓' : '✗'} 前端0异常 (${exceptions.length}条)`);
    if (exceptions.length) results.push('  异常列表: ' + exceptions.join(' | ').slice(0, 500));
    console.log(results.join('\n'));
    process.exit(results.some(r => r.startsWith('✗')) ? 1 : 0);
  }
})();