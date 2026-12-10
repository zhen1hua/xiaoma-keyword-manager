// ===== 匹配引擎 Worker 线程 =====
// 常驻 Aho-Corasick 自动机，主进程通过 postMessage 通信：
//   {type:'build', reqId}            → 重建引擎（自己读 filter_words），回 {type:'built', reqId, size, ms}
//   {type:'match', reqId, items, disabled*}  → 批量匹配，回 {type:'matched', reqId, hits}
//   {type:'exit'}                    → 关闭退出
// 匹配结果在 worker 内按 disabled 列表过滤（toggle 不需重建引擎），长词优先取 reason
'use strict';
const { parentPort, workerData } = require('worker_threads');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { AhoCorasick } = require('./ac.js');

const DB_PATH = (workerData && workerData.dbPath) || path.join(__dirname, 'data', 'keywords.db');
let db = null;
let ac = null;

function openDB() {
  db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA query_only=ON;'); // 只读连接，WAL 下与主进程写并发安全
}

function buildEngine() {
  const t = Date.now();
  if (!db) openDB();
  const rows = db.prepare('SELECT word, word_lower, category, library FROM filter_words').all();
  ac = new AhoCorasick();
  ac.build(rows);
  return { size: ac.size, ms: Date.now() - t };
}

parentPort.on('message', (msg) => {
  if (msg.type === 'build') {
    try {
      const r = buildEngine();
      parentPort.postMessage({ type: 'built', reqId: msg.reqId, ...r });
    } catch (e) {
      parentPort.postMessage({ type: 'built', reqId: msg.reqId, error: e.message });
    }
  } else if (msg.type === 'match') {
    if (!ac || !ac.built) {
      parentPort.postMessage({ type: 'matched', reqId: msg.reqId, hits: [], notReady: true });
      return;
    }
    const dLibs = new Set(msg.disabledLibs || []);
    const dCats = new Set(msg.disabledCats || []);         // "词库|类目"
    const dCategories = new Set(msg.disabledCategories || []); // 类目禁用（不分库）
    const hits = [];
    for (const item of msg.items) {
      const idxs = ac.match(item.text);
      if (!idxs.length) continue;
      // 长词优先：在有效命中中取最长词作为 reason（与旧子串枚举行为一致）
      let best = null, bestLen = 0;
      for (const idx of idxs) {
        const w = ac.words[idx];
        if (dLibs.has(w.library)) continue;
        if (dCats.has(w.library + '|' + w.category)) continue;
        if (dCategories.has(w.category)) continue;
        const len = (w.word_lower || w.wordLower || '').length;
        if (len > bestLen) { bestLen = len; best = w; }
      }
      if (best) hits.push({ id: item.id, reason: best.category + '|' + best.word });
    }
    parentPort.postMessage({ type: 'matched', reqId: msg.reqId, hits });
  } else if (msg.type === 'exit') {
    if (db) try { db.close(); } catch {}
    process.exit(0);
  }
});