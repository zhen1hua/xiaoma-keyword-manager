// 类目级迁移端到端验证：同库类目间/跨库/整库 + 类目必填 + 中文名显示 + 入库强制类目 + 0异常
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
    const T1 = 'movetest词A', T2 = 'movetest词B', T3 = 'movetest词C', T4 = 'movetest关键词D';
    const LIB = '通用词库', LIB2 = '行业词库';
    try {
      // 清理旧测试数据
      for (const cat of ['movetestX', 'movetestY', 'movetestZ']) {
        const lr = await api('filter:list', { library: LIB, category: cat, pageSize: 500 });
        if (lr.rows.length) await api('filter:delete', { ids: lr.rows.map(r => r.id) });
      }
      // 清理旧测试关键词
      const oldKw = await api('keywords:list', { keyword: T4, limit: 50 });
      if (oldKw.rows.length) await api('keywords:delete', { ids: oldKw.rows.map(r => r.id) });
      // 1. 源库加词到两个类目
      await api('filter:add', { words: T1 + ',' + T2, library: LIB, category: 'movetestX' });
      await api('filter:add', { words: T3, library: LIB, category: 'movetestY' });
      const lx = await api('filter:list', { library: LIB, category: 'movetestX', pageSize: 500 });
      check('源类目movetestX有2词', lx.rows.length === 2);

      // 2. 同库类目间迁移：movetestX → movetestY（核心需求）
      const mv1 = await api('filter:move', { fromLibrary: LIB, fromCategory: 'movetestX', library: LIB, category: 'movetestY' });
      check('同库类目间迁移成功', mv1 && mv1.ok && mv1.moved === 2);
      const ly = await api('filter:list', { library: LIB, category: 'movetestY', pageSize: 500 });
      check('目标类目movetestY有3词', ly.rows.length === 3);
      const lx2 = await api('filter:list', { library: LIB, category: 'movetestX', pageSize: 500 });
      check('源类目movetestX已清空', lx2.rows.length === 0);

      // 3. 跨库迁移：movetestY → 行业词库·movetestZ
      const mv2 = await api('filter:move', { fromLibrary: LIB, fromCategory: 'movetestY', library: LIB2, category: 'movetestZ' });
      check('跨库迁移成功', mv2 && mv2.ok && mv2.moved === 3);
      const lz = await api('filter:list', { library: LIB2, category: 'movetestZ', pageSize: 500 });
      check('行业词库movetestZ有3词', lz.rows.length === 3);

      // 4. 整库迁移：行业词库movetestZ → 通用词库movetestX（fromCategory空=整库）
      const mv3 = await api('filter:move', { fromLibrary: LIB2, fromCategory: 'movetestZ', library: LIB, category: 'movetestX' });
      check('迁回movetestX成功', mv3 && mv3.ok && mv3.moved === 3);

      // 5. 目标类目必填校验
      const mvErr = await api('filter:move', { fromLibrary: LIB, fromCategory: 'movetestX', library: LIB2 });
      check('目标类目为空返回error', mvErr && mvErr.ok === false);
      // 6. 同库同类目报错
      const mvErr2 = await api('filter:move', { fromLibrary: LIB, fromCategory: 'movetestX', library: LIB, category: 'movetestX' });
      check('同库同类目返回error', mvErr2 && mvErr2.ok === false);

      // 7. keywords 同库类目间迁移
      await api('import', { files: [{ filename: 't.csv', content: '关键词\n' + T4 }] });
      // 入库空类目应报错
      const promErr = await evalJs(`(async () => { try { await window.electronAPI.invoke("keywords:promote", ${JSON.stringify({ library: '通用库', category: '' })}); return 'noerr'; } catch (e) { return e.message; } })()`);
      check('keywords:promote 空类目报错', promErr !== 'noerr' && /类目/.test(promErr));
      // 正常入库
      await api('keywords:promote', { library: '通用库', category: 'movetestKW1' });
      const kw1 = await api('keywords:list', { keyword: T4, limit: 10 });
      const kwId = kw1.rows[0]?.id;
      check('关键词已入库到movetestKW1', kwId != null && kw1.rows[0]?.category === 'movetestKW1');
      // 同库类目迁移
      const kmv = await api('keywords:move', { fromLibrary: '通用库', fromCategory: 'movetestKW1', library: '通用库', category: 'movetestKW2' });
      check('keywords 同库类目间迁移成功', kmv && kmv.ok && kmv.moved >= 1);
      const kw2 = await api('keywords:list', { keyword: T4, limit: 10 });
      check('关键词类目已变为movetestKW2', kw2.rows[0]?.category === 'movetestKW2');
      // 空目标类目报错
      const kmvErr = await evalJs(`(async () => { try { await window.electronAPI.invoke("keywords:move", ${JSON.stringify({ fromLibrary: '通用库', fromCategory: 'movetestKW2', library: '通用库' })}); return 'noerr'; } catch (e) { return e.message; } })()`);
      check('keywords:move 空类目报错', kmvErr !== 'noerr' && /类目/.test(kmvErr));

      // 8. 前端迁移弹窗
      await evalJs(`switchTab('filter'); 1`);
      await new Promise(r => setTimeout(r, 400));
      // 选中一个类目
      await evalJs(`curFilterCat = 'movetestX'; 1`);
      const dlg = await evalJs(`(async () => {
        showMoveDialog('filter');
        await new Promise(r => setTimeout(r, 800));
        const open = document.getElementById('moveDialogMask').classList.contains('show');
        const src = document.getElementById('moveSrcLib').textContent;
        const libOpts = [...document.getElementById('moveLibSel').options].map(o => o.value);
        const hasSrcLib = libOpts.includes('通用词库');
        const libSel = document.getElementById('moveLibSel').value;
        const catOpts = [...document.getElementById('moveCatSel').options].map(o => ({v:o.value, t:o.textContent}));
        const noSrcCat = !catOpts.some(o => o.v === 'movetestX');
        const noEnglish = catOpts.filter(o => o.v).every(o => o.t === (CATS[o.v] || o.v));
        const firstPrompt = catOpts[0]?.t === '请选择类目';
        cancelMoveDialog();
        return JSON.stringify({open, src, hasSrcLib, libSel, noSrcCat, noEnglish, firstPrompt});
      })()`);
      const d = JSON.parse(dlg);
      check('弹窗打开且源显示"库·类目"', d.open === true && d.src === '通用词库 · movetestX');
      check('目标库下拉含源库(支持同库迁移)', d.hasSrcLib === true && d.libSel === '通用词库');
      check('目标类目下拉排除源类目', d.noSrcCat === true);
      check('目标类目显示中文名无英文字段', d.noEnglish === true);
      check('目标类目首项为"请选择类目"(必填)', d.firstPrompt === true);

      // 9. 未选类目时源显示"全部类目"
      await evalJs(`curFilterCat = null; 1`);
      const dlg2 = await evalJs(`(async () => {
        showMoveDialog('filter');
        await new Promise(r => setTimeout(r, 500));
        const src = document.getElementById('moveSrcLib').textContent;
        cancelMoveDialog();
        return src;
      })()`);
      check('未选类目时源显示"库·全部类目"', dlg2 === '通用词库 · 全部类目');

      // 10. 入库弹窗强制类目
      const prom = await evalJs(`(async () => {
        showPromoteLib('all');
        await new Promise(r => setTimeout(r, 300));
        const firstCat = document.getElementById('promoteCatSel').options[0]?.textContent;
        const hasNewInput = !!document.getElementById('promoteNewCatInput');
        cancelPromoteLib();
        return firstCat + '|' + hasNewInput;
      })()`);
      const [pFirst, pNewInput] = prom.split('|');
      check('入库弹窗类目首项为"请选择类目"(无未分类)', pFirst === '请选择类目');
      check('入库弹窗有新建类目输入框', pNewInput === 'true');

      // 11. 已入库类目tab显示中文名（KW_CELL）
      await evalJs(`switchTab('keywords'); loadKeywords(1); 1`);
      await new Promise(r => setTimeout(r, 600));
      const cellDisplay = await evalJs(`(() => {
        const td = document.querySelector('#kwBody .tag-badge');
        if (!td) return 'nocell';
        const t = td.textContent;
        return t === (CATS[t] || t) ? 'ok' : 'bad:' + t;
      })()`);
      check('已入库表格类目列显示中文名', cellDisplay === 'ok');

      // 清理
      for (const cat of ['movetestX', 'movetestY', 'movetestZ']) {
        for (const lib of [LIB, LIB2]) {
          const lr = await api('filter:list', { library: lib, category: cat, pageSize: 500 });
          if (lr.rows.length) await api('filter:delete', { ids: lr.rows.map(r => r.id) });
        }
      }
      await api('keywords:delete', { ids: [kwId] });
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