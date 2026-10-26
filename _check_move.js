// 整库迁移端到端验证：filter:move/keywords:move 整库对倒 + 前端弹窗 + 0异常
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
    const T1 = 'movetest过滤词A', T2 = 'movetest过滤词B', T3 = 'movetest关键词C';
    const SRC1 = 'movetest源库1', DST1 = 'movetest目标库1';
    const SRC2 = 'movetest源库2', DST2 = 'movetest目标库2';
    try {
      // 0. 确保测试库存在（已存在则忽略）
      for (const l of [SRC1, DST1, SRC2, DST2]) { try { await api('filter:library:add', { name: l }); } catch {} }
      try { await api('library:add', { name: SRC2 }); } catch {}
      try { await api('library:add', { name: DST2 }); } catch {}
      // 清空测试库旧数据
      for (const l of [SRC1, DST1]) {
        const lr = await api('filter:list', { library: l, pageSize: 50000 });
        if (lr.rows.length) await api('filter:delete', { ids: lr.rows.map(r => r.id) });
      }

      // 1. 源库1加2个过滤词（不同类目）
      await api('filter:add', { words: T1, library: SRC1, category: 'movetest类目X' });
      await api('filter:add', { words: T2, library: SRC1, category: 'movetest类目Y' });
      const l1 = await api('filter:list', { library: SRC1, pageSize: 50000 });
      check('源库1有2条过滤词', l1.rows.length === 2);
      // 2. 整库迁移到目标库1，指定类目
      const mv = await api('filter:move', { fromLibrary: SRC1, library: DST1, category: 'movetest统一类目' });
      check('filter:move 指定类目迁移成功', mv && mv.ok && mv.moved === 2);
      const l2 = await api('filter:list', { library: DST1, pageSize: 50000 });
      check('目标库1有2条且类目统一', l2.rows.length === 2 && l2.rows.every(r => r.category === 'movetest统一类目'));
      const l3 = await api('filter:list', { library: SRC1, pageSize: 50000 });
      check('源库1已清空', l3.rows.length === 0);

      // 3. 保留原类目迁移：目标库1 → 源库1（不指定category）
      const mv2 = await api('filter:move', { fromLibrary: DST1, library: SRC1 });
      check('filter:move 保留原类目迁移成功', mv2 && mv2.ok && mv2.moved === 2);
      const l4 = await api('filter:list', { library: SRC1, pageSize: 50000 });
      check('保留原类目：类目保持不变', l4.rows.length === 2 && l4.rows.some(r => r.category === 'movetest统一类目'));

      // 4. 边界：同库无类目报错
      const mvErr = await api('filter:move', { fromLibrary: SRC1, library: SRC1 });
      check('同库无类目返回error', mvErr && mvErr.ok === false);
      // 5. 边界：缺源库
      const mvErr2 = await api('filter:move', { library: DST1 });
      check('缺源库返回error', mvErr2 && mvErr2.ok === false);

      // 6. 已入库关键词整库迁移
      await api('import', { files: [{ filename: 't.csv', content: '关键词\n' + T3 }] });
      await api('keywords:promote', { library: SRC2, category: 'movetestKW类目' });
      const kw1 = await api('keywords:list', { library: SRC2, limit: 10 });
      check('源库2有测试关键词', kw1.rows.some(r => r.keyword === T3));
      const kmv = await api('keywords:move', { fromLibrary: SRC2, library: DST2, category: 'movetestKW新类目' });
      check('keywords:move 整库迁移成功', kmv && kmv.ok && kmv.moved >= 1);
      const kw2 = await api('keywords:list', { library: DST2, limit: 10 });
      check('关键词已到目标库2', kw2.rows.some(r => r.keyword === T3 && r.category === 'movetestKW新类目'));
      const kw3 = await api('keywords:list', { library: SRC2, limit: 10 });
      check('源库2已无该关键词', !kw3.rows.some(r => r.keyword === T3));

      // 7. 前端弹窗：过滤词库迁移弹窗
      await evalJs(`switchTab('filter'); 1`);
      const dlg = await evalJs(`(async () => {
        showMoveDialog('filter');
        await new Promise(r => setTimeout(r, 800));
        const open = document.getElementById('moveDialogMask').classList.contains('show');
        const src = document.getElementById('moveSrcLib').textContent;
        const libOpts = [...document.getElementById('moveLibSel').options].map(o => o.value);
        const catFirst = document.getElementById('moveCatSel').options[0]?.value;
        const hasKeep = catFirst === '__keep__';
        const srcNotInLibs = !libOpts.includes(src);
        cancelMoveDialog();
        return open + '|' + src + '|' + srcNotInLibs + '|' + hasKeep;
      })()`);
      const [dOpen, dSrc, dNoSrc, dKeep] = dlg.split('|');
      check('弹窗打开且显示源库', dOpen === 'true' && !!dSrc);
      check('目标库下拉不含源库', dNoSrc === 'true');
      check('类目下拉首项为保留原类目', dKeep === 'true');
      // 8. 无其他库时提示
      const onlyLib = await evalJs(`(async () => {
        const real = filterLibs; window._savedFilterLibs = real;
        filterLibs = ['通用词库'];
        curFilterLibrary = '通用词库';
        showMoveDialog('filter');
        const open = document.getElementById('moveDialogMask').classList.contains('show');
        filterLibs = window._savedFilterLibs;
        cancelMoveDialog();
        return open;
      })()`);
      check('仅一个库时弹窗不打开', onlyLib === false);

      // 9. 按钮存在
      const fBtn = await evalJs(`!!document.querySelector('[onclick="showMoveDialog(\\'filter\\')"]')`);
      await evalJs(`switchTab('keywords'); 1`);
      const kBtn = await evalJs(`!!document.querySelector('[onclick="showMoveDialog(\\'keywords\\')"]')`);
      check('迁移本库按钮存在(过滤词库+已入库)', fBtn === true && kBtn === true);

      // 清理
      for (const l of [SRC1, DST1]) {
        const lr = await api('filter:list', { library: l, pageSize: 50000 });
        if (lr.rows.length) await api('filter:delete', { ids: lr.rows.map(r => r.id) });
      }
      await api('filter:library:delete', { name: SRC1 });
      await api('filter:library:delete', { name: DST1 });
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