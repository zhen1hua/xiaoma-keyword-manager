// 冒烟测试：通过 CDP 远程调试验证 Tauri 版前端+后端
// 用法：node scripts/smoke-test.js
// CDP URL 动态获取（需以 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 启动应用）

const http = require('http');

async function discoverTarget() {
  return new Promise((res, rej) => {
    http.get('http://127.0.0.1:9222/json', (r) => {
      let data = '';
      r.on('data', c => data += c);
      r.on('end', () => {
        try {
          const targets = JSON.parse(data);
          const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
          if (page) res(page.webSocketDebuggerUrl);
          else rej(new Error('未找到page类型target，请确认应用已以CDP调试模式启动'));
        } catch (e) { rej(e); }
      });
    }).on('error', rej);
  });
}

async function main() {
  const CDP_URL = await discoverTarget();
  console.log('CDP目标:', CDP_URL);
  const ws = new WebSocket(CDP_URL);
  let msgId = 0;
  const pending = new Map();
  const consoleLogs = [];
  const exceptions = [];

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else if (msg.method === 'Runtime.consoleAPICalled') {
      consoleLogs.push(`[${msg.params.type}] ${msg.params.args.map(a => a.value ?? a.description ?? '').join(' ')}`);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      exceptions.push(`${d.text} ${d.exception?.description || ''} @ ${d.url || ''}:${d.lineNumber || 0}`);
    }
  };

  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++msgId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async function evalJS(expression, awaitPromise = false) {
    const r = await send('Runtime.evaluate', {
      expression, awaitPromise, returnByValue: true, timeout: 30000
    });
    if (r.exceptionDetails) {
      return { __error: r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || '') };
    }
    return r.result.value;
  }

  // 启用 Runtime 以捕获控制台/异常
  await send('Runtime.enable');
  await new Promise(r => setTimeout(r, 1500)); // 收集已有的控制台输出

  const results = [];
  function record(name, pass, detail) {
    results.push({ name, pass, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'} | ${name} | ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
  }

  // ===== 前端检查 =====
  const shim = await evalJS(`typeof window.electronAPI === 'object' && typeof window.electronAPI.invoke === 'function' && typeof window.electronAPI.lanToggle === 'function' && typeof window.electronAPI.saveExport === 'function'`);
  record('electronAPI shim 注入', shim === true, shim);

  const isElectron = await evalJS(`!!window.electronAPI`);
  record('IS_ELECTRON 等效判断', isElectron === true, isElectron);

  const bodyChildren = await evalJS(`document.body.children.length`);
  record('页面 DOM 渲染', bodyChildren > 5, `body子元素数=${bodyChildren}`);

  const hasErrorOverlay = await evalJS(`!!document.querySelector('.error-overlay, .fatal-error')`);
  record('无致命错误遮罩', hasErrorOverlay === false, hasErrorOverlay);

  // ===== 后端 API 冒烟测试 =====
  async function api(action, params = {}) {
    return evalJS(`window.electronAPI.invoke(${JSON.stringify(action)}, ${JSON.stringify(params)})`, true);
  }

  // 1. app:info（v1.4.0）
  let r = await api('app:info');
  record('app:info', r && !r.__error && r.version === '1.4.0', r);

  // 2. library:list（词库列表）
  r = await api('library:list');
  record('library:list 词库列表', r && !r.__error && Array.isArray(r.libraries) && r.libraries.includes('通用库'), r);

  // 3. keywords:list（关键词列表）
  r = await api('keywords:list', { page: 1, limit: 10 });
  record('keywords:list 关键词列表', r && !r.__error && typeof r.total === 'number' && Array.isArray(r.rows) && r.rows.length <= 10, `total=${r?.total}, rows=${r?.rows?.length}`);

  // 4. staging:list（暂存区）
  r = await api('staging:list', { page: 1, limit: 5 });
  record('staging:list 暂存区列表', r && !r.__error && typeof r.total === 'number' && r.total > 0, `total=${r?.total}`);

  // 5. columns:list（累计导入列）
  r = await api('columns:list');
  record('columns:list 导入列', r && !r.__error && Array.isArray(r.columns) && r.columns.length > 0, `列数=${r?.columns?.length}`);

  // 6. filter:library:list（过滤词库）
  r = await api('filter:library:list');
  record('filter:library:list 过滤词库', r && !r.__error && Array.isArray(r.libraries) && r.libraries.length > 0, r);

  // 7. filter:libs:status（过滤词库类目状态）
  r = await api('filter:libs:status');
  const fwTotal = r?.libraries?.reduce((s, l) => s + (l.cats?.reduce((s2, c) => s2 + (c.count || 0), 0) || 0), 0) || 0;
  record('filter:libs:status 类目状态', r && !r.__error && Array.isArray(r.libraries) && fwTotal > 0, `词库数=${r?.libraries?.length}, 过滤词总数=${fwTotal}`);

  // 8. filter:list（过滤词列表）
  r = await api('filter:list', { page: 1, limit: 5 });
  record('filter:list 过滤词列表', r && !r.__error && typeof r.total === 'number' && r.total > 0, `total=${r?.total}`);

  // 9. effect:stats
  r = await api('effect:stats');
  record('effect:stats 效果统计', r && !r.__error && typeof r.total === 'number' && typeof r.matched === 'number', r);

  // 10. effect:list
  r = await api('effect:list', { page: 1, limit: 10 });
  record('effect:list 效果列表', r && !r.__error && typeof r.total === 'number' && Array.isArray(r.rows), r);

  // 11. settings:get
  r = await api('settings:get', { key: 'kw_libraries' });
  record('settings:get 设置读取', r && !r.__error && r.value && r.value.includes('通用库'), r);

  // 12. excluded:list（排除词列表）
  r = await api('excluded:list', { page: 1, limit: 5 });
  record('excluded:list 排除词列表', r && !r.__error && typeof r.total === 'number', `total=${r?.total}`);

  // 13. trash:list（v1.4.0 回收站）
  r = await api('trash:list', { page: 1, limit: 10 });
  record('trash:list 回收站列表', r && !r.__error && typeof r.total === 'number' && Array.isArray(r.rows), `total=${r?.total}`);

  // 14. stats:charts（v1.4.0 图表含 lenDist/roiTop/impTop）
  r = await api('stats:charts');
  const hasLenDist = Array.isArray(r?.lenDist);
  const hasRoiTop = Array.isArray(r?.roiTop);
  const hasImpTop = Array.isArray(r?.impTop);
  record('stats:charts 图表数据', r && !r.__error && hasLenDist && hasRoiTop && hasImpTop, `lenDist=${r?.lenDist?.length}, roiTop=${r?.roiTop?.length}, impTop=${r?.impTop?.length}`);

  // ===== 控制台异常检查 =====
  await new Promise(r => setTimeout(r, 500));
  record('前端无未捕获异常', exceptions.length === 0, exceptions.length ? exceptions.join('\n') : '0个异常');

  const errors = consoleLogs.filter(l => l.startsWith('[error]'));
  record('前端无 console.error', errors.length === 0, errors.length ? errors.join('\n') : `0个错误（共${consoleLogs.length}条日志）`);

  // ===== 汇总 =====
  const failed = results.filter(r => !r.pass);
  console.log('\n========== 冒烟测试汇总 ==========');
  console.log(`总计: ${results.length} 项, 通过: ${results.length - failed.length}, 失败: ${failed.length}`);
  if (failed.length) {
    console.log('失败项:', failed.map(f => f.name).join(', '));
    process.exit(1);
  }
  ws.close();
  process.exit(0);
}

main().catch(e => { console.error('测试脚本异常:', e.message); process.exit(2); });