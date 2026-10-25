// ============================================================
// 关键词管理器 - 后端服务
// 零依赖：仅使用 Node.js 24 内置模块 (http / node:sqlite / fs)
// ============================================================
const http = require('http');
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

// ===== 数据库初始化 =====
const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = path.join(DATA_DIR, 'keywords.db');
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA cache_size = -16000;
  PRAGMA temp_store = MEMORY;
`);

// ===== Schema（面向大数据量设计）=====
db.exec(`
  -- 过滤词库（排除词，分类管理，持续积累）
  CREATE TABLE IF NOT EXISTS filter_words (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    word TEXT NOT NULL,
    word_lower TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'custom',
    note TEXT DEFAULT '',
    created_at INTEGER DEFAULT (unixepoch()),
    UNIQUE(word_lower, category)
  );
  CREATE INDEX IF NOT EXISTS idx_fw_cat ON filter_words(category);

  -- 品牌词库（持续积累）
  CREATE TABLE IF NOT EXISTS brand_words (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    word TEXT NOT NULL,
    word_lower TEXT NOT NULL,
    note TEXT DEFAULT '',
    created_at INTEGER DEFAULT (unixepoch()),
    UNIQUE(word_lower)
  );

  -- 导入批次记录
  CREATE TABLE IF NOT EXISTS import_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_name TEXT NOT NULL,
    file_format TEXT DEFAULT '',
    total_rows INTEGER DEFAULT 0,
    imported_at INTEGER DEFAULT (unixepoch())
  );

  -- 暂存表（上传CSV后解析入此表，筛选后可入库）
  CREATE TABLE IF NOT EXISTS staging (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id INTEGER DEFAULT 0,
    keyword TEXT NOT NULL,
    keyword_lower TEXT NOT NULL,
    competition TEXT DEFAULT '',
    search_index INTEGER DEFAULT 0,
    bid REAL DEFAULT 0,
    tags TEXT DEFAULT '[]',
    source_type TEXT DEFAULT '',
    source_file TEXT DEFAULT '',
    is_excluded INTEGER DEFAULT 0,
    exclude_reason TEXT DEFAULT '',
    UNIQUE(keyword_lower)
  );
  CREATE INDEX IF NOT EXISTS idx_stg_excluded ON staging(is_excluded);
  CREATE INDEX IF NOT EXISTS idx_stg_search ON staging(search_index DESC);
  CREATE INDEX IF NOT EXISTS idx_stg_batch ON staging(batch_id);

  -- 关键词主表（筛选后入库，核心资产）
  CREATE TABLE IF NOT EXISTS keywords (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    keyword TEXT NOT NULL,
    keyword_lower TEXT NOT NULL,
    competition TEXT DEFAULT '',
    search_index INTEGER DEFAULT 0,
    bid REAL DEFAULT 0,
    tags TEXT DEFAULT '[]',
    source_type TEXT DEFAULT '',
    source_file TEXT DEFAULT '',
    note TEXT DEFAULT '',
    status INTEGER DEFAULT 1,
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch()),
    UNIQUE(keyword_lower)
  );
  CREATE INDEX IF NOT EXISTS idx_kw_search ON keywords(search_index DESC);
  CREATE INDEX IF NOT EXISTS idx_kw_bid ON keywords(bid);
  CREATE INDEX IF NOT EXISTS idx_kw_comp ON keywords(competition);
  CREATE INDEX IF NOT EXISTS idx_kw_status ON keywords(status);
  CREATE INDEX IF NOT EXISTS idx_kw_created ON keywords(created_at DESC);

  -- FTS5 全文索引（关键词模糊搜索，百万级毫秒响应）
  CREATE VIRTUAL TABLE IF NOT EXISTS keywords_fts USING fts5(
    keyword, content='keywords', content_rowid='id', tokenize='unicode61'
  );
`);

// FTS5 同步触发器
db.exec(`
  CREATE TRIGGER IF NOT EXISTS kw_ai AFTER INSERT ON keywords BEGIN
    INSERT INTO keywords_fts(rowid, keyword) VALUES (new.id, new.keyword);
  END;
  CREATE TRIGGER IF NOT EXISTS kw_ad AFTER DELETE ON keywords BEGIN
    INSERT INTO keywords_fts(keywords_fts, rowid, keyword) VALUES('delete', old.id, old.keyword);
  END;
  CREATE TRIGGER IF NOT EXISTS kw_aud AFTER UPDATE ON keywords BEGIN
    INSERT INTO keywords_fts(keywords_fts, rowid, keyword) VALUES('delete', old.id, old.keyword);
    INSERT INTO keywords_fts(rowid, keyword) VALUES (new.id, new.keyword);
  END;
`);

// ===== 默认词库（首次启动初始化）=====
const DEFAULT_FILTERS = {
  info: '怎么洗,洗固色,洗了,洗完,洗衣机,洗出来,洗不掉,洗后,需要洗,第一次,多久洗,掉色,固色,缩水,染色,起球,发硬,变硬,怪味,油渍,油污,污渍,修补,缝补,磨破,改造,改短,改腰,改大,改小,改裙,改包,收纳,画法,养牛,烘干,扣子,拉链,裤脚太长,拖地,腰围大,腰大了,腰小了,卡裆,鼓包,三角区,外翻,下滑,褪色,泛白,废物利用,破了,怎么补,补无痕,发黄,起皱,裤裆,裆部,破损,越穿越,洗得,拆卸,塞到,塞进,扎进,用洗衣机,洗一次,洗几次,新买的',
  brand: '优衣库,uniqlo,李维斯,levis,lee,zara,香奈儿,chanel,ck,calvinklein,misssixty,逸阳,克罗心,chromehearts,acne,acnestudios,moco,ur,bm,brandy,lv,louisvuitton,路易威登,diesel,mother,gucci,古驰,dior,迪奥,prada,普拉达,miumiu,ysl,圣罗兰,马吉拉,rrl,frame,toteme,therow,khaite,evisu,福神,巴黎世家,balenciaga,卡哈特,carhartt,hollister,gap,only,veromoda,森马,以纯,真维斯,太平鸟,拉夏贝尔,伊芙丽,地素,哥弟,卓雅,阿玛施,茵曼,江南布衣,jnby,之禾,cos,hm,spao,muji,无印良品,三叶草,阿迪,阿迪达斯,adidas,耐克,nike,麦檬,初语,热风,三福,celine,思琳,罗意威,loewe,亚历山大王,alexanderwang,denham,arcteryx,始祖鸟,smfk,evisu,levis501,501牛仔裤',
  platform: '拼多多,pdd,1688,淘宝,pxx,闲鱼,微店,唯品会,拼夕夕,桑坡',
  male: '男生,男士,男童,男孩,男装,男款,裤男,牛仔裤男,穿搭男,男推荐,推荐男,搭配男,配男,男鞋,男裤,男牛仔裤',
  kid: '儿童,女童,男童,宝宝,婴儿,孕妇,小孩,少年,童装,童裤,中大童,小童,幼童,女童牛仔裤',
  query: '怎么,为什么,什么意思,是什么,有什么,区别,多久,还是买,还是穿,好不好,能不能,有必要,需要吗,可以吗,会缩水,能改吗,哪种,哪个好,哪些,除了,还能买什么,可以穿什么,买什么,不穿,穿什么'
};
function initDefaultFilters() {
  const cnt = db.prepare('SELECT COUNT(*) AS c FROM filter_words').get().c;
  if (cnt > 0) return;
  const ins = db.prepare('INSERT OR IGNORE INTO filter_words(word, word_lower, category) VALUES(?, ?, ?)');
  for (const [cat, words] of Object.entries(DEFAULT_FILTERS)) {
    for (const w of words.split(',')) {
      const t = w.trim();
      if (t) ins.run(t, t.toLowerCase(), cat);
    }
  }
}
initDefaultFilters();

// ===== 排除词预计算（核心性能设计）=====
// 将词库构建为单个正则，对暂存表批量打标记，查询时走索引
function recomputeExcluded() {
  // 过滤词库 + 品牌词库 共同参与排除计算
  const rows = [
    ...db.prepare('SELECT word_lower, category FROM filter_words').all(),
    ...db.prepare("SELECT word_lower, 'brand_kw' AS category FROM brand_words").all()
  ];
  if (!rows.length) {
    db.prepare("UPDATE staging SET is_excluded = 0, exclude_reason = ''").run();
    return { total: 0, excluded: 0 };
  }
  // 按分类构建正则映射
  const byCat = {};
  for (const r of rows) {
    if (!byCat[r.category]) byCat[r.category] = [];
    byCat[r.category].push(r.word_lower);
  }
  const regexes = {};
  for (const [cat, words] of Object.entries(byCat)) {
    const escaped = words.sort((a, b) => b.length - a.length)
      .map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    regexes[cat] = new RegExp(escaped.join('|'), 'i');
  }
  const allRegex = new RegExp(rows.map(r => r.word_lower).sort((a, b) => b.length - a.length)
    .map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'i');

  const stmts = {
    clear: db.prepare("UPDATE staging SET is_excluded = 0, exclude_reason = ''"),
    mark: db.prepare('UPDATE staging SET is_excluded = 1, exclude_reason = ? WHERE id = ?'),
    getAll: db.prepare('SELECT id, keyword FROM staging')
  };
  stmts.clear.run();
  const staging = stmts.getAll.all();
  let excluded = 0;
  const markMany = db.prepare('BEGIN');
  markMany.run();
  try {
    for (const row of staging) {
      if (allRegex.test(row.keyword)) {
        let reason = '';
        for (const [cat, re] of Object.entries(regexes)) {
          if (re.test(row.keyword)) { reason = cat; break; }
        }
        stmts.mark.run(reason || 'other', row.id);
        excluded++;
      }
    }
    db.prepare('COMMIT').run();
  } catch (e) {
    db.prepare('ROLLBACK').run();
    throw e;
  }
  return { total: staging.length, excluded };
}

// ===== CSV 解析 =====
function parseCSVLine(line) {
  const result = []; let cur = ''; let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else inQ = false; }
      else cur += ch;
    } else {
      if (ch === '"') inQ = true;
      else if (ch === ',') { result.push(cur); cur = ''; }
      else cur += ch;
    }
  }
  result.push(cur);
  return result;
}
function parseCSV(text) {
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const lines = text.split(/\r\n|\r|\n/).filter(l => l.trim() !== '');
  if (lines.length < 2) return null;
  const headers = parseCSVLine(lines[0]).map(h => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const vals = parseCSVLine(lines[i]);
    const obj = {};
    for (let j = 0; j < headers.length; j++) obj[headers[j]] = (vals[j] || '').trim();
    rows.push(obj);
  }
  return { headers, rows };
}
function detectFormat(headers) {
  const h = headers.join(',');
  if (h.includes('推荐理由')) return 'A';
  if (h.includes('来源') && !h.includes('路径')) return 'B';
  if (h.includes('路径') || h.includes('节点')) return 'C';
  return 'A';
}

// ===== HTTP 工具 =====
function sendJSON(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
  });
}
// 动态构建 WHERE + 参数（防注入：全部参数化）
function buildStagingWhere(q) {
  const where = []; const params = [];
  const excl = q.get('excluded') || '0';
  if (excl === '0') where.push('is_excluded = 0');
  else if (excl === '1') where.push('is_excluded = 1');
  const kw = q.get('keyword');
  if (kw) { where.push('keyword LIKE ?'); params.push('%' + kw + '%'); }
  // 竞争指数多选（逗号分隔：高,中,低,无）
  const comps = q.get('comps');
  if (comps) {
    const list = comps.split(',').filter(Boolean);
    if (list.length && list.length < 4) {
      where.push('competition IN (' + list.map(() => '?').join(',') + ')');
      params.push(...list);
    }
  }
  const sMin = q.get('search_min');
  if (sMin) { where.push('search_index >= ?'); params.push(parseInt(sMin) || 0); }
  const sMax = q.get('search_max');
  if (sMax) { where.push('search_index <= ?'); params.push(parseInt(sMax) || 0); }
  const bMax = q.get('bid_max');
  if (bMax) { where.push('bid <= ?'); params.push(parseFloat(bMax) || 0); }
  // 来源类型多选（逗号分隔：上游,下游）
  const srcs = q.get('srcs');
  if (srcs) {
    const list = srcs.split(',').filter(Boolean);
    if (list.length === 1) { where.push('source_type = ?'); params.push(list[0]); }
    else if (list.length > 1) { where.push('source_type IN (' + list.map(() => '?').join(',') + ')'); params.push(...list); }
  }
  return { where: where.length ? 'WHERE ' + where.join(' AND ') : '', params };
}

// ===== API 路由 =====
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname; const method = req.method; const q = url.searchParams;
  try {
    // --- 导入CSV（前端读文件内容POST JSON）---
    if (p === '/api/import' && method === 'POST') {
      const body = JSON.parse(await readBody(req));
      const files = Array.isArray(body.files) ? body.files : [body];
      let totalParsed = 0; const batchNames = [];
      const insBatch = db.prepare('INSERT INTO import_batches(file_name, file_format, total_rows) VALUES(?, ?, ?)');
      const insStg = db.prepare(`INSERT OR IGNORE INTO staging(keyword, keyword_lower, competition, search_index, bid, tags, source_type, source_file, batch_id)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const f of files) {
        const parsed = parseCSV(f.content || '');
        if (!parsed) continue;
        const fmt = detectFormat(parsed.headers);
        const info = insBatch.run(f.filename || f.fileName || 'unknown', fmt, parsed.rows.length);
        const bid = Number(info.lastInsertRowid);
        batchNames.push(f.fileName);
        db.prepare('BEGIN').run();
        for (const r of parsed.rows) {
          let rec = { keyword: '', competition: '', search: 0, bid: 0, tags: '[]', src: '' };
          if (fmt === 'A') {
            rec.keyword = r['关键词'] || '';
            rec.competition = r['竞争指数'] || '';
            rec.search = parseInt(r['月均搜索指数']) || 0;
            rec.bid = parseFloat(r['市场出价']) || 0;
            rec.tags = JSON.stringify((r['推荐理由'] || '').split('|').map(t => t.trim()).filter(Boolean));
          } else if (fmt === 'B') {
            rec.keyword = r['关键词'] || '';
            rec.competition = r['竞争指数'] || '';
            rec.search = parseInt(r['月均搜索指数']) || 0;
            rec.bid = parseFloat(r['市场出价']) || 0;
            rec.src = r['来源'] || '';
          } else if (fmt === 'C') {
            rec.keyword = r['关键词'] || '';
            rec.search = parseInt(r['月搜索指数']) || 0;
          }
          if (rec.keyword) {
            insStg.run(rec.keyword, rec.keyword.toLowerCase(), rec.competition, rec.search, rec.bid, rec.tags, rec.src, f.filename || f.fileName || '', bid);
            totalParsed++;
          }
        }
        db.prepare('COMMIT').run();
      }
      const result = recomputeExcluded();
      sendJSON(res, 200, { ok: true, imported: totalParsed, files: batchNames, ...result });
      return;
    }

    // --- 暂存表查询（分页+筛选）---
    if (p === '/api/staging' && method === 'GET') {
      const { where, params } = buildStagingWhere(q);
      const page = Math.max(1, parseInt(q.get('page')) || 1);
      const pageSize = Math.min(200, Math.max(10, parseInt(q.get('limit')) || 50));
      const sort = ['search_index', 'bid', 'keyword', 'competition', 'tags', 'id'].includes(q.get('sort')) ? q.get('sort') : 'search_index';
      const dir = q.get('dir') === 'asc' ? 'ASC' : 'DESC';
      const total = db.prepare('SELECT COUNT(*) AS c FROM staging ' + where).get(...params).c;
      const rows = db.prepare(`SELECT * FROM staging ${where} ORDER BY ${sort} ${dir} LIMIT ? OFFSET ?`)
        .all(...params, pageSize, (page - 1) * pageSize);
      // 字段映射：source_type→source，tags JSON→逗号分隔
      rows.forEach(r => {
        r.source = r.source_type;
        try { r.tags = JSON.parse(r.tags || '[]').join(','); } catch { r.tags = ''; }
      });
      const stats = {
        total: db.prepare('SELECT COUNT(*) AS c FROM staging').get().c,
        excluded: db.prepare('SELECT COUNT(*) AS c FROM staging WHERE is_excluded = 1').get().c,
        kept: db.prepare('SELECT COUNT(*) AS c FROM staging WHERE is_excluded = 0').get().c
      };
      sendJSON(res, 200, { rows, total, page, pageSize, stats });
      return;
    }

    // --- 清空暂存 ---
    if (p === '/api/staging/clear' && method === 'POST') {
      db.prepare('DELETE FROM staging').run();
      sendJSON(res, 200, { ok: true });
      return;
    }

    // --- 入库：暂存→主表 ---
    if (p === '/api/keywords/promote' && method === 'POST') {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      let where = 'is_excluded = 0'; const params = [];
      if (Array.isArray(body.ids) && body.ids.length) {
        where += ' AND id IN (' + body.ids.map(() => '?').join(',') + ')';
        params.push(...body.ids);
      }
      const keptTotal = db.prepare(`SELECT COUNT(*) AS c FROM staging WHERE ${where}`).get(...params).c;
      const r = db.prepare(`INSERT OR IGNORE INTO keywords(keyword, keyword_lower, competition, search_index, bid, tags, source_type, source_file)
        SELECT keyword, keyword_lower, competition, search_index, bid, tags, source_type, source_file FROM staging WHERE ${where}`).run(...params);
      sendJSON(res, 200, { ok: true, promoted: r.changes, skipped: keptTotal - r.changes });
      return;
    }

    // --- 主表查询（分页+筛选+FTS搜索）---
    if (p === '/api/keywords' && method === 'GET') {
      const where = ['status = 1']; const params = [];
      const kw = q.get('keyword');
      if (kw) { where.push('keyword LIKE ?'); params.push('%' + kw + '%'); }
      const comp = q.get('comp');
      if (comp) { where.push('competition = ?'); params.push(comp); }
      const sMin = q.get('search_min');
      if (sMin) { where.push('search_index >= ?'); params.push(parseInt(sMin) || 0); }
      const sMax = q.get('search_max');
      if (sMax) { where.push('search_index <= ?'); params.push(parseInt(sMax) || 0); }
      const bMax = q.get('bid_max');
      if (bMax) { where.push('bid <= ?'); params.push(parseFloat(bMax) || 0); }
      const w = 'WHERE ' + where.join(' AND ');
      const page = Math.max(1, parseInt(q.get('page')) || 1);
      const pageSize = Math.min(200, Math.max(10, parseInt(q.get('limit')) || 50));
      const sort = ['search_index', 'bid', 'keyword', 'competition', 'created_at', 'id'].includes(q.get('sort')) ? q.get('sort') : 'created_at';
      const dir = q.get('dir') === 'asc' ? 'ASC' : 'DESC';
      const total = db.prepare('SELECT COUNT(*) AS c FROM keywords ' + w).get(...params).c;
      const rows = db.prepare(`SELECT * FROM keywords ${w} ORDER BY ${sort} ${dir} LIMIT ? OFFSET ?`)
        .all(...params, pageSize, (page - 1) * pageSize);
      // 字段映射：source_type→source，tags JSON→逗号分隔，created_at 时间戳→可读时间
      rows.forEach(r => {
        r.source = r.source_type;
        try { r.tags = JSON.parse(r.tags || '[]').join(','); } catch { r.tags = ''; }
        r.created_at = r.created_at ? new Date(r.created_at * 1000).toLocaleString('zh-CN', { hour12: false }) : '';
      });
      sendJSON(res, 200, { rows, total, page, pageSize });
      return;
    }

    // --- 主表删除 ---
    if (p === '/api/keywords' && method === 'DELETE') {
      const body = JSON.parse(await readBody(req));
      if (Array.isArray(body.ids) && body.ids.length) {
        const ph = body.ids.map(() => '?').join(',');
        db.prepare(`DELETE FROM keywords WHERE id IN (${ph})`).run(...body.ids);
      }
      sendJSON(res, 200, { ok: true });
      return;
    }

    // --- 品牌词库 ---
    if (p === '/api/brand-words' && method === 'GET') {
      const kw = q.get('keyword');
      const page = Math.max(1, parseInt(q.get('page')) || 1);
      const pageSize = Math.min(500, Math.max(20, parseInt(q.get('pageSize')) || 100));
      let w = ''; const params = [];
      if (kw) { w = 'WHERE word LIKE ?'; params.push('%' + kw + '%'); }
      const total = db.prepare('SELECT COUNT(*) AS c FROM brand_words ' + w).get(...params).c;
      const rows = db.prepare(`SELECT * FROM brand_words ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, pageSize, (page - 1) * pageSize);
      sendJSON(res, 200, { rows, total, page, pageSize });
      return;
    }
    if (p === '/api/brand-words' && method === 'POST') {
      const body = JSON.parse(await readBody(req));
      const raw = Array.isArray(body.words) ? body.words.join(',') : (body.words || '');
      const words = raw.split(/[,，\n]/).map(w => w.trim()).filter(Boolean);
      const ins = db.prepare('INSERT OR IGNORE INTO brand_words(word, word_lower, note) VALUES(?, ?, ?)');
      let added = 0;
      for (const w of words) { const r = ins.run(w, w.toLowerCase(), body.note || ''); if (r.changes) added++; }
      if (added) recomputeExcluded();
      sendJSON(res, 200, { ok: true, added, duplicates: words.length - added });
      return;
    }
    if (p === '/api/brand-words' && method === 'DELETE') {
      const body = JSON.parse(await readBody(req));
      if (Array.isArray(body.ids) && body.ids.length) {
        db.prepare('DELETE FROM brand_words WHERE id IN (' + body.ids.map(() => '?').join(',') + ')').run(...body.ids);
        recomputeExcluded();
      }
      sendJSON(res, 200, { ok: true });
      return;
    }

    // --- 过滤词库 ---
    if (p === '/api/filter-words' && method === 'GET') {
      const cat = q.get('category');
      let w = ''; const params = [];
      if (cat) { w = 'WHERE category = ?'; params.push(cat); }
      const rows = db.prepare(`SELECT * FROM filter_words ${w} ORDER BY category, id`).all(...params);
      // 按分类分组统计
      const cats = db.prepare('SELECT category, COUNT(*) AS c FROM filter_words GROUP BY category').all();
      const total = db.prepare('SELECT COUNT(*) AS c FROM filter_words').get().c;
      sendJSON(res, 200, { rows, cats, total });
      return;
    }
    if (p === '/api/filter-words' && method === 'POST') {
      const body = JSON.parse(await readBody(req));
      const raw = Array.isArray(body.words) ? body.words.join(',') : (body.words || '');
      const words = raw.split(/[,，\n]/).map(w => w.trim()).filter(Boolean);
      const ins = db.prepare('INSERT OR IGNORE INTO filter_words(word, word_lower, category) VALUES(?, ?, ?)');
      let added = 0;
      for (const w of words) { const r = ins.run(w, w.toLowerCase(), body.category || 'custom'); if (r.changes) added++; }
      if (added) recomputeExcluded();
      sendJSON(res, 200, { ok: true, added, duplicates: words.length - added });
      return;
    }
    if (p === '/api/filter-words' && method === 'DELETE') {
      const body = JSON.parse(await readBody(req));
      if (Array.isArray(body.ids) && body.ids.length) {
        db.prepare('DELETE FROM filter_words WHERE id IN (' + body.ids.map(() => '?').join(',') + ')').run(...body.ids);
        recomputeExcluded();
      }
      sendJSON(res, 200, { ok: true });
      return;
    }

    // --- 统计 ---
    if (p === '/api/stats' && method === 'GET') {
      sendJSON(res, 200, {
        keywords: db.prepare('SELECT COUNT(*) AS c FROM keywords WHERE status = 1').get().c,
        staging: db.prepare('SELECT COUNT(*) AS c FROM staging').get().c,
        staging_excluded: db.prepare('SELECT COUNT(*) AS c FROM staging WHERE is_excluded = 1').get().c,
        brand_words: db.prepare('SELECT COUNT(*) AS c FROM brand_words').get().c,
        filter_words: db.prepare('SELECT COUNT(*) AS c FROM filter_words').get().c,
        batches: db.prepare('SELECT COUNT(*) AS c FROM import_batches').get().c
      });
      return;
    }

    // --- 导出 ---
    if (p === '/api/export' && method === 'GET') {
      const where = ['status = 1']; const params = [];
      const kw = q.get('keyword');
      if (kw) { where.push('keyword LIKE ?'); params.push('%' + kw + '%'); }
      const comp = q.get('comp');
      if (comp) { where.push('competition = ?'); params.push(comp); }
      const sMin = q.get('search_min');
      if (sMin) { where.push('search_index >= ?'); params.push(parseInt(sMin) || 0); }
      const rows = db.prepare('SELECT * FROM keywords WHERE ' + where.join(' AND ') + ' ORDER BY search_index DESC').all(...params);
      const lines = ['\uFEFF关键词,竞争指数,月均搜索指数,市场出价,推荐标签,来源类型,来源文件,入库时间'];
      for (const r of rows) {
        const tags = JSON.parse(r.tags || '[]').join('|');
        const cells = [r.keyword, r.competition, r.search_index, r.bid, tags, r.source_type, r.source_file, new Date(r.created_at * 1000).toLocaleString('zh-CN')];
        lines.push(cells.map(c => { const s = String(c == null ? '' : c); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(','));
      }
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="keywords_export.csv"' });
      res.end(lines.join('\r\n'));
      return;
    }

    // --- 静态文件 ---
    let filePath = p === '/' ? '/index.html' : p;
    const full = path.join(__dirname, 'public', filePath);
    if (full.startsWith(path.join(__dirname, 'public')) && fs.existsSync(full) && fs.statSync(full).isFile()) {
      const ext = path.extname(full).toLowerCase();
      const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.ico': 'image/x-icon' }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime });
      fs.createReadStream(full).pipe(res);
      return;
    }
    sendJSON(res, 404, { error: 'Not Found' });
  } catch (e) {
    sendJSON(res, 500, { error: e.message });
  }
});

const PORT = 3456;
server.listen(PORT, () => {
  console.log(`关键词管理器服务已启动: http://localhost:${PORT}`);
  console.log(`数据库位置: ${DB_PATH}`);
});