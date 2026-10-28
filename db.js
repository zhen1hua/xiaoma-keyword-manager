// ============================================================
// 小马过河关键词管理器 - 数据库模块
// 从 server.js 抽取，供 Electron 主进程通过 IPC 调用
// ============================================================
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { suggestFieldName, getFieldTitle } = require('./pinyin');
const XLSX = require('xlsx');

let db = null;

// ===== 匹配引擎 Worker（Aho-Corasick，百万级过滤词毫秒匹配）=====
// 引擎常驻 worker 线程，匹配 O(文本长度) 与过滤词数量无关；构建在后台不阻塞 UI
// toggle 类目/词库不重建引擎（worker 内按 disabled 列表过滤命中），仅过滤词增删标记 dirty 重建
let matchWorker = null;
let engineReady = false;
let engineDirty = true; // 启动时需首次构建
let engineReqId = 0;
const enginePending = new Map(); // reqId -> resolve
let recomputeLock = Promise.resolve(); // recompute 并发锁（串行执行）

function initMatchWorker(dbPath) {
  if (matchWorker) return;
  matchWorker = new Worker(path.join(__dirname, 'match-worker.js'), { workerData: { dbPath } });
  matchWorker.on('message', msg => {
    const p = enginePending.get(msg.reqId);
    if (p) { enginePending.delete(msg.reqId); p.resolve(msg); }
  });
  matchWorker.on('error', e => { console.error('match-worker error:', e.message); engineReady = false; });
  matchWorker.on('exit', () => { matchWorker = null; engineReady = false; });
  // 启动即后台构建（不阻塞启动，首次 recompute 若未就绪会等待构建完成）
  workerBuild().then(r => { engineReady = !r.error; if (r.error) console.error('引擎初始构建失败:', r.error); }).catch(() => {});
}
function closeMatchWorker() {
  if (!matchWorker) return Promise.resolve();
  const w = matchWorker;
  matchWorker = null; engineReady = false;
  try { return w.terminate(); } catch { return Promise.resolve(); }
}
function workerBuild() {
  return new Promise(resolve => {
    if (!matchWorker) { resolve({ error: 'worker未初始化' }); return; }
    const reqId = ++engineReqId;
    enginePending.set(reqId, { resolve });
    matchWorker.postMessage({ type: 'build', reqId });
  });
}
function workerMatch(items, filter) {
  return new Promise(resolve => {
    if (!matchWorker || !engineReady) { resolve({ hits: [] }); return; }
    const reqId = ++engineReqId;
    enginePending.set(reqId, { resolve });
    matchWorker.postMessage({ type: 'match', reqId, items, ...filter });
  });
}
function markEngineDirty() { engineDirty = true; }


// ===== 初始化（dataDir 由主进程指定，打包后放 exe 同级）=====
function init(dataDir, opts = {}) {
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'keywords.db');
  db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA cache_size = -16000;
    PRAGMA temp_store = MEMORY;
  `);
  // Schema（面向大数据量设计）
  db.exec(`
    CREATE TABLE IF NOT EXISTS filter_words (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      word TEXT NOT NULL, word_lower TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'custom', note TEXT DEFAULT '',
      created_at INTEGER DEFAULT (unixepoch()),
      UNIQUE(word_lower)
    );
    CREATE INDEX IF NOT EXISTS idx_fw_cat ON filter_words(category);
    CREATE TABLE IF NOT EXISTS industry_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      created_at INTEGER DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS filter_categories (
      library TEXT NOT NULL,
      category TEXT NOT NULL,
      sort_order INTEGER DEFAULT 0,
      PRIMARY KEY(library, category)
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY, value TEXT
    );
    CREATE TABLE IF NOT EXISTS header_models (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      columns TEXT DEFAULT '[]',
      created_at INTEGER DEFAULT (unixepoch())
    );
    -- brand_words 遗留表已废弃，品牌词存于 filter_words(category='brand')；旧库升级由迁移 2a/2b/2d 处理
    CREATE TABLE IF NOT EXISTS import_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_name TEXT NOT NULL, file_format TEXT DEFAULT '',
      total_rows INTEGER DEFAULT 0, imported_at INTEGER DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS staging (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id INTEGER DEFAULT 0, keyword TEXT NOT NULL, keyword_lower TEXT NOT NULL,
      competition TEXT DEFAULT '', search_index INTEGER DEFAULT 0, bid REAL DEFAULT 0,
      tags TEXT DEFAULT '[]', source_type TEXT DEFAULT '', source_file TEXT DEFAULT '', source_platform TEXT DEFAULT '',
      is_excluded INTEGER DEFAULT 0, exclude_reason TEXT DEFAULT '', UNIQUE(keyword_lower)
    );
    CREATE INDEX IF NOT EXISTS idx_stg_excluded ON staging(is_excluded);
    CREATE INDEX IF NOT EXISTS idx_stg_search ON staging(search_index DESC);
    CREATE INDEX IF NOT EXISTS idx_stg_batch ON staging(batch_id);
    CREATE TABLE IF NOT EXISTS keywords (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      keyword TEXT NOT NULL, keyword_lower TEXT NOT NULL,
      competition TEXT DEFAULT '', search_index INTEGER DEFAULT 0, bid REAL DEFAULT 0,
      tags TEXT DEFAULT '[]', source_type TEXT DEFAULT '', source_file TEXT DEFAULT '', source_platform TEXT DEFAULT '',
      note TEXT DEFAULT '', status INTEGER DEFAULT 1,
      library TEXT DEFAULT '通用库', category TEXT DEFAULT '',
      exempt_exclude INTEGER DEFAULT 0,
      created_at INTEGER DEFAULT (unixepoch()), updated_at INTEGER DEFAULT (unixepoch()),
      UNIQUE(keyword_lower, library)
    );
    CREATE INDEX IF NOT EXISTS idx_kw_search ON keywords(search_index DESC);
    CREATE INDEX IF NOT EXISTS idx_kw_bid ON keywords(bid);
    CREATE INDEX IF NOT EXISTS idx_kw_comp ON keywords(competition);
    CREATE INDEX IF NOT EXISTS idx_kw_status ON keywords(status);
    CREATE INDEX IF NOT EXISTS idx_kw_created ON keywords(created_at DESC);
    CREATE VIRTUAL TABLE IF NOT EXISTS keywords_fts USING fts5(
      keyword, content='keywords', content_rowid='id', tokenize='trigram'
    );
    CREATE TABLE IF NOT EXISTS effect_data (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      keyword_id INTEGER DEFAULT 0,
      keyword TEXT NOT NULL,
      keyword_lower TEXT NOT NULL UNIQUE,
      impressions INTEGER DEFAULT 0,
      clicks INTEGER DEFAULT 0,
      cost REAL DEFAULT 0,
      cpc REAL DEFAULT 0,
      orders INTEGER DEFAULT 0,
      gmv REAL DEFAULT 0,
      roi REAL DEFAULT 0,
      updated_at INTEGER DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_eff_kwid ON effect_data(keyword_id);
    CREATE TABLE IF NOT EXISTS excluded_keywords (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      keyword TEXT NOT NULL, keyword_lower TEXT NOT NULL,
      competition TEXT DEFAULT '', search_index INTEGER DEFAULT 0, bid REAL DEFAULT 0,
      tags TEXT DEFAULT '[]', source_type TEXT DEFAULT '', source_file TEXT DEFAULT '', source_platform TEXT DEFAULT '',
      note TEXT DEFAULT '', status INTEGER DEFAULT 1,
      library TEXT DEFAULT '通用库', category TEXT DEFAULT '',
      created_at INTEGER DEFAULT (unixepoch()), updated_at INTEGER DEFAULT (unixepoch()),
      exclude_reason TEXT DEFAULT '', excluded_at INTEGER DEFAULT (unixepoch()),
      UNIQUE(keyword_lower, library)
    );
    CREATE INDEX IF NOT EXISTS idx_exkw_lower ON excluded_keywords(keyword_lower);
    CREATE INDEX IF NOT EXISTS idx_exkw_lib ON excluded_keywords(library);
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
  // 旧库迁移：若FTS表仍为unicode61分词，重建为trigram以支持中文子串搜索
  try {
    const tok = db.prepare("SELECT v FROM keywords_fts_config WHERE k = 'tokenizer'").get();
    if (tok && !tok.v.includes('trigram')) {
      db.exec('DROP TABLE keywords_fts');
      db.exec("CREATE VIRTUAL TABLE keywords_fts USING fts5(keyword, content='keywords', content_rowid='id', tokenize='trigram')");
      db.exec('INSERT INTO keywords_fts(rowid, keyword) SELECT id, keyword FROM keywords');
    }
  } catch { /* 全新库已按trigram创建，无需迁移 */ }
  // 旧库迁移：staging/keywords 表新增 source_platform 列
  for (const t of ['staging', 'keywords']) {
    try { db.exec(`ALTER TABLE ${t} ADD COLUMN source_platform TEXT DEFAULT ''`); } catch { /* 列已存在 */ }
  }
  // 旧库迁移：keywords 表新增 library 列（词库分类，默认通用库）
  try { db.exec(`ALTER TABLE keywords ADD COLUMN library TEXT DEFAULT '通用库'`); } catch { /* 列已存在 */ }
  // 旧库迁移：keywords 表新增 category 列（词库内类目，默认空=未分类）
  try { db.exec(`ALTER TABLE keywords ADD COLUMN category TEXT DEFAULT ''`); } catch { /* 列已存在 */ }
  // P6迁移：keywords 表新增 exempt_exclude 列（1=豁免过滤词排除，手动恢复的词标记）
  try { db.exec(`ALTER TABLE keywords ADD COLUMN exempt_exclude INTEGER DEFAULT 0`); } catch { /* 列已存在 */ }
  // P7迁移：keywords 表唯一约束 (keyword_lower) → (keyword_lower, library)
  // 多库设计核心需求：同一关键词可存在于不同词库；旧约束导致跨库入库被静默跳过、dedupCheck 永远为空
  try {
    const tbl = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='keywords'").get();
    if (tbl && /UNIQUE\(\s*keyword_lower\s*\)/i.test(tbl.sql) && !/keyword_lower\s*,\s*library/i.test(tbl.sql)) {
      console.log('[迁移] keywords 表唯一约束升级: (keyword_lower) → (keyword_lower, library)');
      const oldCols = db.prepare('PRAGMA table_info(keywords)').all().map(r => r.name);
      db.exec('DROP TABLE IF EXISTS keywords_fts'); // 先删 FTS（content 引用 keywords，重建后 rowid 需重新同步）
      db.exec(`CREATE TABLE keywords_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        keyword TEXT NOT NULL, keyword_lower TEXT NOT NULL,
        competition TEXT DEFAULT '', search_index INTEGER DEFAULT 0, bid REAL DEFAULT 0,
        tags TEXT DEFAULT '[]', source_type TEXT DEFAULT '', source_file TEXT DEFAULT '', source_platform TEXT DEFAULT '',
        note TEXT DEFAULT '', status INTEGER DEFAULT 1,
        library TEXT DEFAULT '通用库', category TEXT DEFAULT '',
        exempt_exclude INTEGER DEFAULT 0,
        created_at INTEGER DEFAULT (unixepoch()), updated_at INTEGER DEFAULT (unixepoch()),
        UNIQUE(keyword_lower, library)
      )`);
      // 同步旧表的自定义字段列
      const newCols = new Set(db.prepare('PRAGMA table_info(keywords_new)').all().map(r => r.name));
      for (const c of oldCols) {
        if (!newCols.has(c)) { try { db.exec(`ALTER TABLE keywords_new ADD COLUMN ${c} TEXT DEFAULT ''`); } catch {} }
      }
      // 复制数据（两表共有列）
      const finalCols = db.prepare('PRAGMA table_info(keywords_new)').all().map(r => r.name).filter(c => oldCols.includes(c));
      const colList = finalCols.join(', ');
      db.exec(`INSERT INTO keywords_new(${colList}) SELECT ${colList} FROM keywords`);
      db.exec('DROP TABLE keywords');
      db.exec('ALTER TABLE keywords_new RENAME TO keywords');
      // 重建索引
      db.exec('CREATE INDEX IF NOT EXISTS idx_kw_search ON keywords(search_index DESC)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_kw_bid ON keywords(bid)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_kw_comp ON keywords(competition)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_kw_status ON keywords(status)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_kw_created ON keywords(created_at DESC)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_kw_lib ON keywords(library)');
      // 重建 FTS 表 + 数据 + 触发器
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS keywords_fts USING fts5(keyword, content='keywords', content_rowid='id', tokenize='trigram')`);
      db.exec('INSERT INTO keywords_fts(rowid, keyword) SELECT id, keyword FROM keywords');
      db.exec(`CREATE TRIGGER IF NOT EXISTS kw_ai AFTER INSERT ON keywords BEGIN INSERT INTO keywords_fts(rowid, keyword) VALUES (new.id, new.keyword); END`);
      db.exec(`CREATE TRIGGER IF NOT EXISTS kw_ad AFTER DELETE ON keywords BEGIN INSERT INTO keywords_fts(keywords_fts, rowid, keyword) VALUES('delete', old.id, old.keyword); END`);
      db.exec(`CREATE TRIGGER IF NOT EXISTS kw_aud AFTER UPDATE ON keywords BEGIN INSERT INTO keywords_fts(keywords_fts, rowid, keyword) VALUES('delete', old.id, old.keyword); INSERT INTO keywords_fts(rowid, keyword) VALUES (new.id, new.keyword); END`);
      console.log('[迁移] keywords 表约束升级完成');
    }
  } catch (e) { console.error('keywords表约束迁移失败:', e.message); }
  // P7迁移：excluded_keywords 表唯一约束 (keyword_lower) → (keyword_lower, library)
  try {
    const tbl = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='excluded_keywords'").get();
    if (tbl && /keyword_lower\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(tbl.sql)) {
      console.log('[迁移] excluded_keywords 表唯一约束升级: (keyword_lower) → (keyword_lower, library)');
      const oldCols = db.prepare('PRAGMA table_info(excluded_keywords)').all().map(r => r.name);
      db.exec(`CREATE TABLE excluded_kw_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        keyword TEXT NOT NULL, keyword_lower TEXT NOT NULL,
        competition TEXT DEFAULT '', search_index INTEGER DEFAULT 0, bid REAL DEFAULT 0,
        tags TEXT DEFAULT '[]', source_type TEXT DEFAULT '', source_file TEXT DEFAULT '', source_platform TEXT DEFAULT '',
        note TEXT DEFAULT '', status INTEGER DEFAULT 1,
        library TEXT DEFAULT '通用库', category TEXT DEFAULT '',
        created_at INTEGER DEFAULT (unixepoch()), updated_at INTEGER DEFAULT (unixepoch()),
        exclude_reason TEXT DEFAULT '', excluded_at INTEGER DEFAULT (unixepoch()),
        UNIQUE(keyword_lower, library)
      )`);
      const newCols = new Set(db.prepare('PRAGMA table_info(excluded_kw_new)').all().map(r => r.name));
      for (const c of oldCols) {
        if (!newCols.has(c)) { try { db.exec(`ALTER TABLE excluded_kw_new ADD COLUMN ${c} TEXT DEFAULT ''`); } catch {} }
      }
      const finalCols = db.prepare('PRAGMA table_info(excluded_kw_new)').all().map(r => r.name).filter(c => oldCols.includes(c));
      const colList = finalCols.join(', ');
      db.exec(`INSERT INTO excluded_kw_new(${colList}) SELECT ${colList} FROM excluded_keywords`);
      db.exec('DROP TABLE excluded_keywords');
      db.exec('ALTER TABLE excluded_kw_new RENAME TO excluded_keywords');
      db.exec('CREATE INDEX IF NOT EXISTS idx_exkw_lower ON excluded_keywords(keyword_lower)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_exkw_lib ON excluded_keywords(library)');
      console.log('[迁移] excluded_keywords 表约束升级完成');
    }
  } catch (e) { console.error('excluded_keywords表约束迁移失败:', e.message); }
  // P6迁移：excluded_keywords 表同步 keywords 的自定义字段列（保持两表结构一致）
  try {
    const kwCols = db.prepare('PRAGMA table_info(keywords)').all().map(r => r.name);
    const exCols = new Set(db.prepare('PRAGMA table_info(excluded_keywords)').all().map(r => r.name));
    for (const col of kwCols) {
      if (!exCols.has(col)) {
        try { db.exec(`ALTER TABLE excluded_keywords ADD COLUMN ${col} TEXT DEFAULT ''`); } catch { /* 忽略 */ }
      }
    }
  } catch { /* 全新库无需同步 */ }
  // 初始化默认词库列表
  if (!getSetting('kw_libraries', '')) setSetting('kw_libraries', JSON.stringify(['通用库']));
  // 打包版跳过预设过滤词初始化（用户自定义数据从零开始）；开发版保留预设便于测试
  if (!opts.skipDefaults) initDefaultFilters();
  initDefaultModels();
  migrateCustomFieldTitles(); // 补全旧自定义字段缺失的中文标题
  migrateFilterLibraries(); // 品牌词合并到通用过滤词库 + 行业词库归类 + 类目表迁移
  // P6-arch: filter_words 加 (library, category) 复合索引（加速按库/类目查询与 GROUP BY）
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_fw_lib_cat ON filter_words(library, category)'); } catch { /* 列可能尚未迁移 */ }
  // P6-arch: 同步 filter_words 实际类目到 filter_categories 注册表（确保 getFilterCats 只查注册表不漏，避免 DISTINCT 全扫26万+行）
  try {
    db.prepare('INSERT OR IGNORE INTO filter_categories(library, category, sort_order) SELECT DISTINCT library, category, 99 FROM filter_words').run();
  } catch { /* 忽略 */ }
  // 旧库迁移：过滤词全局唯一（word_lower），清理跨分类/跨词库重复词后建唯一索引
  try {
    const dupCnt = db.prepare('SELECT COUNT(*) AS c FROM filter_words WHERE id NOT IN (SELECT MIN(id) FROM filter_words GROUP BY word_lower)').get().c;
    if (dupCnt > 0) {
      db.prepare('DELETE FROM filter_words WHERE id NOT IN (SELECT MIN(id) FROM filter_words GROUP BY word_lower)').run();
      console.log(`[迁移] 清理跨分类重复过滤词 ${dupCnt} 条（保留最早一条）`);
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_fw_word_lower ON filter_words(word_lower)');
  } catch (e) { console.error('过滤词全局唯一迁移失败:', e.message); }
  autoBackup(dataDir); // 启动自动备份（每日首启1份，保留最近7份）
  return dbPath;
}

// ===== 启动自动备份（每日首次启动备份1份，保留最近7份）=====
function autoBackup(dataDir) {
  try {
    const dir = path.join(dataDir, 'backups');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`; // 本地日期
    const dest = path.join(dir, `backup-${today}.db`);
    if (fs.existsSync(dest)) return; // 今天已备份
    db.exec(`VACUUM INTO '${dest.replace(/\\/g, '/').replace(/'/g, "''")}'`);
    // 清理超过7份的旧备份
    const files = fs.readdirSync(dir).filter(f => /^backup-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
    while (files.length > 7) fs.unlinkSync(path.join(dir, files.shift()));
  } catch (e) { console.error('自动备份失败:', e.message); }
}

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
  if (cnt === 0) {
    const ins = db.prepare('INSERT OR IGNORE INTO filter_words(word, word_lower, category) VALUES(?, ?, ?)');
    for (const [cat, words] of Object.entries(DEFAULT_FILTERS)) {
      if (cat === 'brand') continue; // 品牌词改存独立品牌词库
      for (const w of words.split(',')) { const t = w.trim(); if (t) ins.run(t, t.toLowerCase(), cat); }
    }
    // 品牌词也写入 filter_words(category='brand')，与新架构一致（不再使用 brand_words 遗留表）
    const brandCnt = db.prepare("SELECT COUNT(*) AS c FROM filter_words WHERE category = 'brand'").get().c;
    if (brandCnt === 0) {
      for (const w of DEFAULT_FILTERS.brand.split(',')) { const t = w.trim(); if (t) ins.run(t, t.toLowerCase(), 'brand'); }
    }
  }
  // 注意：旧版曾在此处把 filter_words 中 category='brand' 的词移入 brand_words 并删除，
  // 但新版架构品牌词应存于 filter_words(category='brand', library='通用词库')，
  // 该迁移已移至 migrateFilterLibraries() 做一次性反向恢复，此处不再删除。
}

// ===== 自定义字段（导入时动态扩展 staging/keywords 表列）=====
function getCustomFields() {
  try { return JSON.parse(getSetting('custom_fields', '[]')); } catch { return []; }
}
// 添加自定义字段：接受中文列名，自动生成拼音字段名后 ALTER TABLE 两表加列
function addCustomField(name) {
  const cnName = String(name || '').trim();
  if (!cnName) throw new Error('字段名不能为空');
  // 中文名唯一性：已有同名字段则直接复用，不允许创建重复的中文映射字段名
  const titleMap = getAllFieldTitleMap();
  if (titleMap[cnName]) return { ok: true, field: titleMap[cnName], existed: true, reused: true, title: cnName };
  // 先按预设/拼音生成英文字段名（如"点击率"→click_rate、\"自定义指标\"→  // 先按预设/拼音生成英文字段名（如"点击率"→click_rate、"自定义指标"→zidingyizhibiao））
  let field = suggestFieldName(cnName);
  if (!field) throw new Error('字段名不能为空');
  if (field.length > 40) field = field.slice(0, 40);
  const RESERVED = ['id','keyword','keyword_lower','competition','search_index','bid','tags','source_type','source_file','note','status','created_at','updated_at','is_excluded','exclude_reason','batch_id','word','word_lower','category','name','columns','value','key','file_name','file_format','total_rows','imported_at'];
  if (RESERVED.includes(field)) throw new Error('字段名 ' + field + ' 与系统保留字段冲突');
  const custom = getCustomFields();
  if (custom.includes(field)) {
    // 字段已存在，但可能缺少中文标题（旧数据），补存
    const titles = getCustomFieldTitles();
    if (!titles[field]) { titles[field] = String(name || '').trim(); setSetting('custom_field_titles', JSON.stringify(titles)); }
    return { ok: true, field, existed: true };
  }
  // 检查表中是否已存在该列（容错：之前手动加过）
  for (const table of ['staging', 'keywords', 'excluded_keywords']) {
    try { db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + field + ' TEXT DEFAULT \'\''); } catch (e) {
      if (!/duplicate column/i.test(e.message)) throw e;
    }
  }
  custom.push(field);
  setSetting('custom_fields', JSON.stringify(custom));
  // 记录中文标题（前端仅显示中文，英文字段名仅内部使用）
  const titles = getCustomFieldTitles();
  if (!titles[field]) titles[field] = String(name || '').trim();
  setSetting('custom_field_titles', JSON.stringify(titles));
  return { ok: true, field, existed: false };
}
// 自定义字段中文标题映射 field → title
function getCustomFieldTitles() {
  try { return JSON.parse(getSetting('custom_field_titles', '{}')); } catch { return {}; }
}
// 收集所有字段的中文标题映射 title → field（标准+自定义），用于中文名唯一性检查
function getAllFieldTitleMap() {
  const map = {
    '关键词': 'keyword', '词库': 'library', '类目': 'category',
    '竞争指数': 'competition', '月均搜索指数': 'search_index', '月搜索指数': 'search_index', '搜索指数': 'search_index',
    '市场出价': 'bid', '出价': 'bid', '推荐标签': 'tags', '推荐理由': 'tags',
    '来源类型': 'source_type', '来源': 'source_type', '来源文件': 'source_file',
    '备注': 'note', '入库时间': 'created_at',
  };
  const titles = getCustomFieldTitles();
  for (const [f, t] of Object.entries(titles)) { if (t && !map[t]) map[t] = f; }
  return map;
}
// 迁移：为缺失中文标题的旧自定义字段补全标题（优先预设反向映射，否则用字段名本身）
function migrateCustomFieldTitles() {
  const custom = getCustomFields();
  const titles = getCustomFieldTitles();
  let changed = false;
  for (const f of custom) {
    if (!titles[f]) {
      titles[f] = getFieldTitle(f) || f;
      changed = true;
    }
  }
  if (changed) setSetting('custom_field_titles', JSON.stringify(titles));
  // 同步修正 imported_columns 中标题仍为英文字段名的旧记录
  const cols = getImportColumns();
  let colChanged = false;
  for (const c of cols) {
    if (c.title === c.field || !c.title) {
      const t = titles[c.field] || getFieldTitle(c.field);
      if (t && t !== c.title) { c.title = t; colChanged = true; }
    }
  }
  if (colChanged) setSetting('imported_columns', JSON.stringify(cols));
}

// ===== 导入来源平台管理 =====
function getImportSources() {
  try { return JSON.parse(getSetting('import_sources', '[]')); } catch { return []; }
}
function addImportSource(name) {
  const src = String(name || '').trim();
  if (!src) return getImportSources();
  const list = getImportSources();
  if (!list.includes(src)) { list.push(src); setSetting('import_sources', JSON.stringify(list)); }
  return list;
}
// 删除来源平台选项（仅删选项，不影响已导入数据；返回被使用计数供前端提示）
function removeImportSource(name) {
  const src = String(name || '').trim();
  if (!src) throw new Error('缺少来源名称');
  const list = getImportSources();
  if (!list.includes(src)) throw new Error('来源「' + src + '」不存在');
  setSetting('import_sources', JSON.stringify(list.filter(s => s !== src)));
  // 统计该来源被多少条数据引用（仅提示，不阻止删除）
  const kwCnt = db.prepare('SELECT COUNT(*) AS c FROM keywords WHERE source_platform = ?').get(src).c;
  const stgCnt = db.prepare('SELECT COUNT(*) AS c FROM staging WHERE source_platform = ?').get(src).c;
  return { sources: getImportSources(), usedBy: kwCnt + stgCnt };
}
// ===== 累计导入列（列设置动态化的数据源）=====
function getImportColumns() {
  try {
    const cols = JSON.parse(getSetting('imported_columns', '[]'));
    // 兼容旧数据：无 type 字段默认 range
    return cols.map(c => ({ type: 'range', ...c }));
  } catch { return []; }
}
// 已隐藏列（表面删除：前端不显示，但映射名/表列永久保留，重新导入同名自动映射）
function getHiddenColumns() {
  try { return JSON.parse(getSetting('hidden_columns', '[]')); } catch { return []; }
}
function setHiddenColumns(arr) { setSetting('hidden_columns', JSON.stringify(arr)); }
// 核心系统字段：运行必需，不可删除/隐藏
const CORE_SYS_FIELDS = new Set(['id', 'keyword', 'keyword_lower', 'library', 'category', 'created_at', 'status', 'updated_at', 'is_excluded', 'exclude_reason', 'batch_id', 'word', 'word_lower']);
// mapping: { header: field }，将映射结果累计到 imported_columns（同 field 取最新 title）
function mergeImportColumns(mapping) {
  const cols = getImportColumns();
  const byField = {};
  cols.forEach(c => byField[c.field] = c);
  for (const [header, field] of Object.entries(mapping || {})) {
    if (!field) continue;
    if (byField[field]) byField[field].title = header; // 已有列只更新标题，保留 type
    else byField[field] = { field, title: header, type: 'range' }; // 新列默认 range，稍后自动检测
  }
  const merged = Object.values(byField);
  setSetting('imported_columns', JSON.stringify(merged));
  // 重新导入的列自动恢复显示（从 hidden_columns 移除）
  const hidden = getHiddenColumns().filter(f => !byField[f]);
  if (hidden.length !== getHiddenColumns().length) setHiddenColumns(hidden);
  return merged;
}
// 自动检测字段类型：对每个字段查询去重值列表（SELECT DISTINCT），全数字→range，去重≤8个非数字值→enum，否则→text
function detectColumnTypes(fields) {
  const cols = getImportColumns();
  const byField = {};
  cols.forEach(c => byField[c.field] = c);
  const stagingCols = getTableColumns('staging');
  for (const field of fields) {
    if (!byField[field]) continue;
    if (!stagingCols.includes(field)) continue;
    // 查询去重值（排除空值，最多取9个用于判断）
    const rows = db.prepare(`SELECT DISTINCT "${field}" AS v FROM staging WHERE "${field}" IS NOT NULL AND "${field}" != '' LIMIT 9`).all();
    const vals = rows.map(r => String(r.v)).filter(Boolean);
    if (vals.length === 0) continue; // 无数据保持默认
    const allNumeric = vals.every(v => v !== '' && !isNaN(Number(v)));
    if (allNumeric) byField[field].type = 'range';
    else if (vals.length <= 8) byField[field].type = 'enum';
    else byField[field].type = 'text';
  }
  setSetting('imported_columns', JSON.stringify(Object.values(byField)));
}
// 获取某字段的枚举选项（从 staging + keywords 两表 SELECT DISTINCT 去重提取）
function getColumnOptions(field) {
  const set = new Set();
  const stagingCols = getTableColumns('staging');
  const kwCols = getTableColumns('keywords');
  if (stagingCols.includes(field)) {
    db.prepare(`SELECT DISTINCT "${field}" AS v FROM staging WHERE "${field}" IS NOT NULL AND "${field}" != '' LIMIT 30`).all().forEach(r => set.add(String(r.v)));
  }
  if (kwCols.includes(field)) {
    db.prepare(`SELECT DISTINCT "${field}" AS v FROM keywords WHERE "${field}" IS NOT NULL AND "${field}" != '' LIMIT 30`).all().forEach(r => set.add(String(r.v)));
  }
  return [...set];
}

// ===== 已入库关键词词库管理 =====
function getLibraries() {
  try { return JSON.parse(getSetting('kw_libraries', '["通用库"]')); } catch { return ['通用库']; }
}
function addLibrary(name) {
  const lib = String(name || '').trim();
  if (!lib) throw new Error('库名不能为空');
  const list = getLibraries();
  if (list.includes(lib)) throw new Error('该库已存在');
  list.push(lib);
  setSetting('kw_libraries', JSON.stringify(list));
  return list;
}
function deleteLibrary(name) {
  const list = getLibraries();
  if (!list.includes(name)) throw new Error('该库不存在');
  if (name === '通用库') throw new Error('通用库不可删除');
  const cnt = db.prepare('SELECT COUNT(*) AS c FROM keywords WHERE library = ? AND status = 1').get(name).c;
  if (cnt > 0) throw new Error(`该库下有 ${cnt} 个关键词，请先移走或删除`);
  setSetting('kw_libraries', JSON.stringify(list.filter(l => l !== name)));
  // 同时清除该库的类目列表
  const cats = getLibCategories();
  delete cats[name];
  setSetting('kw_lib_categories', JSON.stringify(cats));
  return getLibraries();
}
// ===== 词库类目管理（每个词库下可建多个类目，类似过滤词库） =====
function getLibCategories() {
  try { return JSON.parse(getSetting('kw_lib_categories', '{}')); } catch { return {}; }
}
function getLibCats(lib) {
  const cats = getLibCategories();
  return cats[lib] || [];
}
function addLibCategory(lib, name) {
  const cat = String(name || '').trim();
  if (!cat) throw new Error('类目名不能为空');
  const cats = getLibCategories();
  if (!cats[lib]) cats[lib] = [];
  if (cats[lib].includes(cat)) throw new Error('该类目已存在');
  cats[lib].push(cat);
  setSetting('kw_lib_categories', JSON.stringify(cats));
  return cats[lib];
}
function deleteLibCategory(lib, name) {
  const cats = getLibCategories();
  if (!cats[lib] || !cats[lib].includes(name)) throw new Error('该类目不存在');
  const cnt = db.prepare('SELECT COUNT(*) AS c FROM keywords WHERE library = ? AND category = ? AND status = 1').get(lib, name).c;
  if (cnt > 0) throw new Error(`该类目下有 ${cnt} 个关键词，请先移走或删除`);
  cats[lib] = cats[lib].filter(c => c !== name);
  setSetting('kw_lib_categories', JSON.stringify(cats));
  return cats[lib];
}

// ===== 过滤词库管理（多库 + 类目） =====
function getFilterLibraries() {
  try { return JSON.parse(getSetting('filter_libraries', '["通用词库","行业词库"]')); } catch { return ['通用词库', '行业词库']; }
}
function addFilterLibrary(name) {
  const lib = String(name || '').trim();
  if (!lib) throw new Error('库名不能为空');
  const list = getFilterLibraries();
  if (list.includes(lib)) throw new Error('该库已存在');
  list.push(lib);
  setSetting('filter_libraries', JSON.stringify(list));
  return list;
}
function deleteFilterLibrary(name) {
  const list = getFilterLibraries();
  if (!list.includes(name)) throw new Error('该库不存在');
  if (name === '通用词库') throw new Error('通用词库不可删除');
  const cnt = db.prepare('SELECT COUNT(*) AS c FROM filter_words WHERE library = ?').get(name).c;
  if (cnt > 0) throw new Error(`该库下有 ${cnt} 条过滤词，请先清空或移走`);
  db.prepare('DELETE FROM filter_categories WHERE library = ?').run(name);
  setSetting('filter_libraries', JSON.stringify(list.filter(l => l !== name)));
  return getFilterLibraries();
}
// 获取指定库的类目列表（只查 filter_categories 注册表，避免 DISTINCT 全扫 filter_words 26万+行）
function getFilterCats(lib) {
  return db.prepare('SELECT category FROM filter_categories WHERE library = ? ORDER BY sort_order, category').all(lib).map(r => r.category);
}
// 一次性迁移：品牌词并入通用过滤词库、行业词归类、类目表迁移、禁用分类迁移
function migrateFilterLibraries() {
  // 1. filter_words 加 library 列
  try { db.exec(`ALTER TABLE filter_words ADD COLUMN library TEXT DEFAULT '通用词库'`); } catch { /* 列已存在 */ }
  // 2. 品牌词 → filter_words(category='brand', library='通用词库')
  const brandMigrated = getSetting('brand_merged_to_filter', '');
  if (!brandMigrated) {
    const hasOldTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='brand_words'").get();
    if (hasOldTable) {
      const brands = db.prepare('SELECT word, word_lower, note FROM brand_words').all();
      const ins = db.prepare("INSERT OR IGNORE INTO filter_words(word, word_lower, category, library, note) VALUES(?, ?, 'brand', '通用词库', ?)");
      for (const b of brands) ins.run(b.word, b.word_lower, b.note || '');
    }
    setSetting('brand_merged_to_filter', '1');
  }
  // 2b. 一次性恢复：旧版 initDefaultFilters 每次启动会把 filter_words 的品牌词移入 brand_words 并删除，
  //     导致用户右键添加的品牌词重启后消失。此处将 brand_words 中尚未存在于 filter_words 的词恢复回来。
  const brandRecovered = getSetting('brand_recovered_v2', '');
  if (!brandRecovered) {
    const hasOldTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='brand_words'").get();
    if (hasOldTable) {
      const brands = db.prepare('SELECT word, word_lower, note FROM brand_words').all();
      if (brands.length) {
        const ins = db.prepare("INSERT OR IGNORE INTO filter_words(word, word_lower, category, library, note) VALUES(?, ?, 'brand', '通用词库', ?)");
        for (const b of brands) ins.run(b.word, b.word_lower, b.note || '');
      }
    }
    setSetting('brand_recovered_v2', '1');
  }
  // 2c. 分类纠正：brand_words 历史被污染（含 info/platform/male/kid/query 等非品牌词），
  //     2b 恢复时全部归入 brand 分类导致分类错乱。此处将属于其他默认分类的词移回正确分类。
  const brandCatFix = getSetting('brand_cat_fix_v1', '');
  if (!brandCatFix) {
    const catMap = {}; // word_lower → 正确分类
    for (const [cat, words] of Object.entries(DEFAULT_FILTERS)) {
      if (cat === 'brand') continue;
      for (const w of words.split(',')) { const t = w.trim().toLowerCase(); if (t) catMap[t] = cat; }
    }
    const brandRows = db.prepare("SELECT id, word_lower FROM filter_words WHERE library = '通用词库' AND category = 'brand'").all();
    const upd = db.prepare('UPDATE filter_words SET category = ? WHERE id = ?');
    let fixed = 0;
    for (const r of brandRows) {
      const correctCat = catMap[r.word_lower];
      if (correctCat) { upd.run(correctCat, r.id); fixed++; }
    }
    if (fixed) markEngineDirty();
    setSetting('brand_cat_fix_v1', '1');
  }
  // 2d. 清理遗留表：brand_words 历史被污染（26万+行混入非品牌词），恢复/纠正迁移已完成后，
  //     品牌词唯一权威存储为 filter_words(category='brand')，遗留表可安全删除
  const brandTableDropped = getSetting('brand_words_dropped_v1', '');
  if (!brandTableDropped) {
    const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='brand_words'").get();
    if (hasTable) db.exec('DROP TABLE IF EXISTS brand_words');
    setSetting('brand_words_dropped_v1', '1');
  }
  // 3. 行业词：library='行业词库'，category 由 ind_<id> 改为中文名
  const indMigrated = getSetting('industry_migrated_to_lib', '');
  if (!indMigrated) {
    const inds = db.prepare('SELECT id, name FROM industry_categories').all();
    for (const c of inds) {
      const rows = db.prepare('SELECT id, word_lower FROM filter_words WHERE category = ?').all('ind_' + c.id);
      const upd = db.prepare("UPDATE filter_words SET category = ?, library = '行业词库' WHERE id = ?");
      for (const r of rows) {
        const dup = db.prepare('SELECT id FROM filter_words WHERE word_lower = ? AND category = ? AND id != ?').get(r.word_lower, c.name, r.id);
        if (!dup) upd.run(c.name, r.id);
      }
    }
    db.prepare("UPDATE filter_words SET library = '行业词库' WHERE category LIKE 'ind_%'").run();
    setSetting('industry_migrated_to_lib', '1');
  }
  // 4. 初始化过滤词库列表
  if (!getSetting('filter_libraries', '')) setSetting('filter_libraries', JSON.stringify(['通用词库', '行业词库']));
  // 5. 类目表迁移：行业类目 → filter_categories；通用词库默认类目
  const catMigrated = getSetting('filter_cats_migrated', '');
  if (!catMigrated) {
    const inds = db.prepare('SELECT name FROM industry_categories').all();
    const insInd = db.prepare("INSERT OR IGNORE INTO filter_categories(library, category, sort_order) VALUES('行业词库', ?, 0)");
    for (const c of inds) insInd.run(c.name);
    const genCats = ['info', 'platform', 'male', 'kid', 'query', 'brand', 'custom'];
    const insGen = db.prepare("INSERT OR IGNORE INTO filter_categories(library, category, sort_order) VALUES('通用词库', ?, ?)");
    genCats.forEach((c, i) => insGen.run(c, i));
    setSetting('filter_cats_migrated', '1');
  }
  // 6. 禁用分类迁移：brand_kw → brand
  const disabled = getDisabledCategories();
  if (disabled.includes('brand_kw')) {
    setSetting('disabled_categories', JSON.stringify(disabled.map(d => d === 'brand_kw' ? 'brand' : d)));
  }
}

// ===== 默认表头模型初始化 =====
const DEFAULT_MODEL_COLUMNS = [
  { field: 'keyword', title: '关键词' }, { field: 'competition', title: '竞争指数' },
  { field: 'search_index', title: '月均搜索指数' }, { field: 'bid', title: '市场出价' },
  { field: 'tags', title: '推荐标签' }, { field: 'source_type', title: '来源类型' }
];
function initDefaultModels() {
  // 迁移：旧版默认名"默认格式"改为"默认模板"
  const old = db.prepare("SELECT id FROM header_models WHERE name = '默认格式'").get();
  if (old) {
    const dup = db.prepare("SELECT id FROM header_models WHERE name = '默认模板'").get();
    if (!dup) db.prepare("UPDATE header_models SET name = '默认模板' WHERE id = ?").run(old.id);
  }
  const cnt = db.prepare('SELECT COUNT(*) AS c FROM header_models').get().c;
  if (cnt > 0) return;
  db.prepare('INSERT INTO header_models(name, columns) VALUES(?, ?)').run('默认模板', JSON.stringify(DEFAULT_MODEL_COLUMNS));
}

// ===== 设置读写 =====
function getSetting(key, def = null) {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return r ? r.value : def;
}
function setSetting(key, value) {
  db.prepare('INSERT OR REPLACE INTO settings(key, value) VALUES(?, ?)').run(key, String(value));
}
// 获取禁用的分类列表
function getDisabledCategories() {
  try { return JSON.parse(getSetting('disabled_categories', '[]')); } catch { return []; }
}
// P6: 获取未勾选（不参与过滤）的过滤词库列表
function getDisabledFilterLibs() {
  try { return JSON.parse(getSetting('disabled_filter_libs', '[]')); } catch { return []; }
}
// P6: 获取未勾选（不参与过滤）的过滤词库类目列表（格式 "词库|类目"）
function getDisabledFilterCats() {
  try { return JSON.parse(getSetting('disabled_filter_cats', '[]')); } catch { return []; }
}

// ===== 排除词预计算（核心性能设计）=====
// P6-arch 性能架构（Aho-Corasick + Worker 线程）：
//   1) 匹配引擎：AC自动机放 worker 线程，匹配 O(文本长度) 与过滤词数量无关（百万词仍毫秒级）
//   2) 引擎常驻缓存：仅过滤词增删时重建（engineDirty），toggle 类目/词库不重建（worker 内按 disabled 过滤命中）
//   3) SQL 批量化：按 reason 分组批量 UPDATE/INSERT/DELETE，IN 子句分批（每批500）
//   4) 并发锁：串行执行避免连续操作时 worker 消息交错
async function recomputeExcluded() {
  const prev = recomputeLock;
  let unlock;
  recomputeLock = new Promise(r => { unlock = r; });
  await prev;
  try {
    // 引擎需重建时（过滤词增删或首次）：worker 后台重建
    if (engineDirty || !engineReady) {
      engineDirty = false;
      const br = await workerBuild();
      engineReady = !br.error;
      if (br.error) console.error('引擎构建失败:', br.error);
    }
    // 无引擎（空库或构建失败）：清空暂存标记
    if (!engineReady) {
      db.prepare("UPDATE staging SET is_excluded = 0, exclude_reason = ''").run();
      return { total: db.prepare('SELECT COUNT(*) AS c FROM staging').get().c, excluded: 0, transferred: 0 };
    }
    const filter = {
      disabledCategories: getDisabledCategories(),
      disabledLibs: getDisabledFilterLibs(),
      disabledCats: getDisabledFilterCats(),
    };
    // ---- worker 匹配 staging（分批5万，避免单次 postMessage 过大）----
    const staging = db.prepare('SELECT id, keyword FROM staging').all();
    const stgHits = {}; // reason -> [ids]
    let excluded = 0;
    const BATCH = 50000;
    for (let i = 0; i < staging.length; i += BATCH) {
      const items = staging.slice(i, i + BATCH).map(r => ({ id: r.id, text: r.keyword.toLowerCase() }));
      const r = await workerMatch(items, filter);
      for (const h of r.hits) { (stgHits[h.reason] = stgHits[h.reason] || []).push(h.id); excluded++; }
    }
    // ---- worker 匹配 keywords（豁免词跳过）----
    const kwRows = db.prepare('SELECT id, keyword FROM keywords WHERE exempt_exclude = 0').all();
    const kwHits = {}; // reason -> [ids]
    for (let i = 0; i < kwRows.length; i += BATCH) {
      const items = kwRows.slice(i, i + BATCH).map(r => ({ id: r.id, text: r.keyword.toLowerCase() }));
      const r = await workerMatch(items, filter);
      for (const h of r.hits) { (kwHits[h.reason] = kwHits[h.reason] || []).push(h.id); }
    }
    // ---- 批量写入（事务 + 按 reason 分组 + IN 分批）----
    const SQL_BATCH = 500;
    const chunks = arr => { const out = []; for (let i = 0; i < arr.length; i += SQL_BATCH) out.push(arr.slice(i, i + SQL_BATCH)); return out; };
    let transferred = 0;
    db.prepare('BEGIN').run();
    try {
      // 1. 清空暂存标记
      db.prepare("UPDATE staging SET is_excluded = 0, exclude_reason = ''").run();
      // 2. 批量标记暂存命中（按 reason 分组，每组一条 UPDATE）
      for (const [reason, ids] of Object.entries(stgHits)) {
        for (const batch of chunks(ids)) {
          db.prepare(`UPDATE staging SET is_excluded = 1, exclude_reason = ? WHERE id IN (${batch.join(',')})`).run(reason);
        }
      }
      // 3. 批量转移已入库命中词（按 reason 分组 INSERT...SELECT，再统一 DELETE）
      const kwCols = db.prepare('PRAGMA table_info(keywords)').all().map(r => r.name).filter(c => c !== 'id');
      const colList = kwCols.join(', ');
      const allKwHitIds = [];
      for (const [reason, ids] of Object.entries(kwHits)) {
        for (const batch of chunks(ids)) {
          db.prepare(`INSERT OR IGNORE INTO excluded_keywords(${colList}, exclude_reason, excluded_at) SELECT ${colList}, ?, unixepoch() FROM keywords WHERE id IN (${batch.join(',')})`).run(reason);
        }
        allKwHitIds.push(...ids);
      }
      if (allKwHitIds.length) {
        for (const batch of chunks(allKwHitIds)) {
          const r = db.prepare(`DELETE FROM keywords WHERE id IN (${batch.join(',')})`).run();
          transferred += r.changes;
        }
      }
      db.prepare('COMMIT').run();
    } catch (e) { db.prepare('ROLLBACK').run(); throw e; }
    return { total: staging.length, excluded, transferred };
  } finally { unlock(); }
}

// ===== CSV 解析 =====
// 关键词清洗：全角空格→半角、合并连续空白、去首尾空格
function cleanKeyword(s) {
  return String(s == null ? '' : s).replace(/\u3000/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseCSVLine(line) {
  const result = []; let cur = ''; let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else inQ = false; } else cur += ch; }
    else { if (ch === '"') inQ = true; else if (ch === ',') { result.push(cur); cur = ''; } else cur += ch; }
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
// 解析 txt 文件：每行一个关键词，全部映射到"关键词"列（自动跳过空行、去首尾空格）
function parseTxt(text) {
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const lines = text.split(/\r\n|\r|\n/).map(l => cleanKeyword(l)).filter(l => l !== '');
  if (!lines.length) return null;
  return { headers: ['关键词'], rows: lines.map(l => ({ '关键词': l })) };
}
// 统一文件解析入口：按类型分派 Excel / txt / CSV
function parseFile(f) {
  if (f.excel) return parseExcel(f.excel);
  if (/\.(txt)$/i.test(f.filename || f.fileName || '')) return parseTxt(f.content || '');
  return parseCSV(f.content || '');
}
// 解析 Excel（.xlsx/.xls）base64 内容，输出与 parseCSV 一致的 { headers, rows }
// 优先取含"关键词"表头的 sheet（跳过说明页），否则回退第一个有数据的 sheet
function parseExcel(base64) {
  let wb;
  try { wb = XLSX.read(Buffer.from(base64, 'base64'), { type: 'buffer' }); }
  catch (e) { throw new Error('Excel 文件解析失败: ' + e.message); }
  let fallback = null;
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws || !ws['!ref']) continue;
    const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' });
    if (!aoa.length || !aoa[0]) continue;
    const headers = aoa[0].map(h => String(h == null ? '' : h).trim()).filter(h => h !== '');
    if (!headers.length) continue;
    const rows = [];
    for (let i = 1; i < aoa.length; i++) {
      const vals = aoa[i] || [];
      if (vals.every(v => v == null || String(v).trim() === '')) continue; // 跳过空行
      const obj = {};
      for (let j = 0; j < headers.length; j++) obj[headers[j]] = String(vals[j] == null ? '' : vals[j]).trim();
      rows.push(obj);
    }
    if (!rows.length) continue;
    if (headers.includes('关键词')) return { headers, rows }; // 数据页优先
    if (!fallback) fallback = { headers, rows };
  }
  return fallback;
}
function detectFormat(headers) {
  const h = headers.join(',');
  if (h.includes('推荐理由')) return 'A';
  if (h.includes('来源') && !h.includes('路径')) return 'B';
  if (h.includes('路径') || h.includes('节点')) return 'C';
  return 'A';
}
function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
// 导出表头配置：优先按 model_id 取模型列，否则读 settings 中的列定义，缺省返回 defaultCols
function getExportColumns(p, defaultCols) {
  if (p && p.model_id) {
    const model = db.prepare('SELECT columns FROM header_models WHERE id = ?').get(p.model_id);
    if (model) {
      try {
        const cols = JSON.parse(model.columns || '[]');
        if (Array.isArray(cols) && cols.length) return cols;
      } catch { /* 模型配置损坏则回退 */ }
    }
    throw new Error('所选模型不存在，请重新选择');
  }
  try {
    const cfg = JSON.parse(getSetting('export_headers', 'null') || 'null');
    if (cfg && Array.isArray(cfg.columns) && cfg.columns.length) return cfg.columns;
  } catch { /* 配置损坏时回退默认 */ }
  return defaultCols;
}

// ===== 统一 API 入口（替代 HTTP 路由，供 IPC 调用）=====
// 入库SQL：基础列 + 自定义字段列，staging→keywords
function promoteSql(where, library, category) {
  // P5-30: 入库保存 关键词/词库(强制)/类目/来源平台(强制)/入库时间(默认)/备注(默认空)
  // 修复：动态复制 staging 与 keywords 的共同数据列（competition/search_index/bid/tags/自定义字段等），
  // 保留完整指标数据，否则入库后指标筛选/comps筛选/导出全部失效
  const libExpr = library ? `'${String(library).replace(/'/g, "''")}'` : `'通用库'`;
  const catExpr = category ? `'${String(category).replace(/'/g, "''")}'` : `''`;
  const stgCols = new Set(getTableColumns('staging'));
  const shared = getTableColumns('keywords').filter(c => stgCols.has(c) && c !== 'id');
  return `INSERT OR IGNORE INTO keywords(${shared.join(', ')}, library, category) SELECT ${shared.join(', ')}, ${libExpr}, ${catExpr} FROM staging WHERE ${where}`;
}
// 获取表的列名列表（用于指标筛选安全检查）
function getTableColumns(table) {
  try { return db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name); } catch { return []; }
}

function buildStagingWhere(p, skipDims) {
  skipDims = skipDims || new Set();
  const where = []; const params = [];
  const excl = String(p.excluded ?? '0');
  if (excl === '0') where.push('is_excluded = 0');
  else if (excl === '1') where.push('is_excluded = 1');
  // 向导步骤1：去重——排除已在关键词表中的词（动态子查询，无需标记列）
  if (p.hide_existing && !skipDims.has('hide_existing')) {
    where.push('keyword_lower NOT IN (SELECT keyword_lower FROM keywords WHERE status = 1)');
  }
  if (p.keyword && !skipDims.has('keyword')) {
    if (p.keyword_mode === 'exclude') {
      where.push('keyword NOT LIKE ?'); params.push('%' + p.keyword + '%');
    } else {
      where.push('keyword LIKE ?'); params.push('%' + p.keyword + '%');
    }
  }
  // P7: 包含词根（逗号分隔多词，含任一即保留，OR）
  if (p.include_roots && !skipDims.has('include_roots')) {
    const roots = String(p.include_roots).split(/[,，]/).map(s => s.trim()).filter(Boolean);
    if (roots.length) {
      where.push('(' + roots.map(() => 'keyword LIKE ?').join(' OR ') + ')');
      roots.forEach(r => params.push('%' + r + '%'));
    }
  }
  // P7: 排除词根（逗号分隔多词，含任一即排除，AND NOT）
  if (p.exclude_roots && !skipDims.has('exclude_roots')) {
    const roots = String(p.exclude_roots).split(/[,，]/).map(s => s.trim()).filter(Boolean);
    roots.forEach(r => { where.push('keyword NOT LIKE ?'); params.push('%' + r + '%'); });
  }
  // P7: 词长筛选（字符数）
  if (!skipDims.has('length')) {
    if (p.length_min) { where.push('length(keyword) >= ?'); params.push(parseInt(p.length_min) || 1); }
    if (p.length_max) { where.push('length(keyword) <= ?'); params.push(parseInt(p.length_max) || 999); }
  }
  if (p.comps && !skipDims.has('competition')) {
    const list = String(p.comps).split(',').filter(Boolean);
    if (list.length && list.length < 4) {
      where.push('competition IN (' + list.map(() => '?').join(',') + ')');
      params.push(...list);
    }
  }
  if ((p.search_min || p.search_max) && !skipDims.has('search_index')) {
    if (p.search_min) { where.push('search_index >= ?'); params.push(parseInt(p.search_min) || 0); }
    if (p.search_max) { where.push('search_index <= ?'); params.push(parseInt(p.search_max) || 0); }
  }
  if (p.bid_max && !skipDims.has('bid')) { where.push('bid <= ?'); params.push(parseFloat(p.bid_max) || 0); }
  if (p.srcs && !skipDims.has('source_type')) {
    const list = String(p.srcs).split(',').filter(Boolean);
    if (list.length === 1) { where.push('source_type = ?'); params.push(list[0]); }
    else if (list.length > 1) { where.push('source_type IN (' + list.map(() => '?').join(',') + ')'); params.push(...list); }
  }
  if (p.platform && !skipDims.has('source_platform')) { where.push('source_platform = ?'); params.push(p.platform); }
  // 指标筛选（自定义字段 min/max 范围）
  if (p.metric_filters) {
    try {
      const mf = JSON.parse(p.metric_filters);
      const stagingCols = getTableColumns('staging');
      for (const [field, range] of Object.entries(mf)) {
        if (skipDims.has(field)) continue;
        // _length 是虚拟维度，映射到 length(keyword)
        if (field === '_length') {
          if (range.min != null && range.min !== '') { where.push('length(keyword) >= ?'); params.push(parseInt(range.min) || 1); }
          if (range.max != null && range.max !== '') { where.push('length(keyword) <= ?'); params.push(parseInt(range.max) || 999); }
          continue;
        }
        if (!stagingCols.includes(field)) continue;
        if (range.min != null && range.min !== '') { where.push(`${field} >= ?`); params.push(parseFloat(range.min) || 0); }
        if (range.max != null && range.max !== '') { where.push(`${field} <= ?`); params.push(parseFloat(range.max) || 0); }
      }
    } catch {}
  }
  // 枚举型指标筛选（competition 等选项型字段，通用 IN 匹配）
  if (p.enum_filters) {
    try {
      const ef = JSON.parse(p.enum_filters);
      const stagingCols = getTableColumns('staging');
      for (const [field, vals] of Object.entries(ef)) {
        if (skipDims.has(field)) continue;
        if (!Array.isArray(vals) || !vals.length || !stagingCols.includes(field)) continue;
        where.push(`"${field}" IN (` + vals.map(() => '?').join(',') + ')');
        params.push(...vals.map(String));
      }
    } catch {}
  }
  return { where: where.length ? 'WHERE ' + where.join(' AND ') : '', params };
}

// 已入库关键词筛选条件（与暂存表标准统一：comps/srcs/search_max/bid_max）
// 额外支持 FTS5 子串搜索（≥3字 MATCH，短词 LIKE）
function buildKeywordsWhere(p) {
  const where = ['status = 1']; const params = [];
  if (p.keyword) {
    const kw = String(p.keyword).trim();
    // 统一使用 LIKE 子串匹配（FTS5 trigram 对中文3字以上查询不稳定，改用 LIKE 更可靠）
    if (p.keyword_mode === 'exclude') {
      where.push('keyword NOT LIKE ?'); params.push('%' + kw + '%');
    } else {
      where.push('keyword LIKE ?'); params.push('%' + kw + '%');
    }
  }
  // P7: 包含词根（逗号分隔多词，含任一即保留，OR）
  if (p.include_roots) {
    const roots = String(p.include_roots).split(/[,，]/).map(s => s.trim()).filter(Boolean);
    if (roots.length) {
      where.push('(' + roots.map(() => 'keyword LIKE ?').join(' OR ') + ')');
      roots.forEach(r => params.push('%' + r + '%'));
    }
  }
  // P7: 排除词根（逗号分隔多词，含任一即排除，AND NOT）
  if (p.exclude_roots) {
    const roots = String(p.exclude_roots).split(/[,，]/).map(s => s.trim()).filter(Boolean);
    roots.forEach(r => { where.push('keyword NOT LIKE ?'); params.push('%' + r + '%'); });
  }
  // P7: 词长筛选（字符数）
  if (p.length_min) { where.push('length(keyword) >= ?'); params.push(parseInt(p.length_min) || 1); }
  if (p.length_max) { where.push('length(keyword) <= ?'); params.push(parseInt(p.length_max) || 999); }
  if (p.comps) {
    const list = String(p.comps).split(',').filter(Boolean);
    if (list.length && list.length < 4) {
      where.push('competition IN (' + list.map(() => '?').join(',') + ')');
      params.push(...list);
    }
  } else if (p.comp) {
    where.push('competition = ?'); params.push(p.comp);
  }
  if (p.search_min) { where.push('search_index >= ?'); params.push(parseInt(p.search_min) || 0); }
  if (p.search_max) { where.push('search_index <= ?'); params.push(parseInt(p.search_max) || 0); }
  if (p.bid_max) { where.push('bid <= ?'); params.push(parseFloat(p.bid_max) || 0); }
  if (p.srcs) {
    const list = String(p.srcs).split(',').filter(Boolean);
    if (list.length === 1) { where.push('source_type = ?'); params.push(list[0]); }
    else if (list.length > 1) { where.push('source_type IN (' + list.map(() => '?').join(',') + ')'); params.push(...list); }
  }
  if (p.platform) { where.push('source_platform = ?'); params.push(p.platform); }
  if (p.library) { where.push('library = ?'); params.push(p.library); }
  if (p.category) { where.push('category = ?'); params.push(p.category); }
  // 指标筛选（自定义字段 min/max 范围）
  if (p.metric_filters) {
    try {
      const mf = JSON.parse(p.metric_filters);
      const kwCols = getTableColumns('keywords');
      for (const [field, range] of Object.entries(mf)) {
        // _length 是虚拟维度，映射到 length(keyword)
        if (field === '_length') {
          if (range.min != null && range.min !== '') { where.push('length(keyword) >= ?'); params.push(parseInt(range.min) || 1); }
          if (range.max != null && range.max !== '') { where.push('length(keyword) <= ?'); params.push(parseInt(range.max) || 999); }
          continue;
        }
        if (!kwCols.includes(field)) continue;
        if (range.min != null && range.min !== '') { where.push(`${field} >= ?`); params.push(parseFloat(range.min) || 0); }
        if (range.max != null && range.max !== '') { where.push(`${field} <= ?`); params.push(parseFloat(range.max) || 0); }
      }
    } catch {}
  }
  // 枚举型指标筛选（competition 等选项型字段，通用 IN 匹配）
  if (p.enum_filters) {
    try {
      const ef = JSON.parse(p.enum_filters);
      const kwCols = getTableColumns('keywords');
      for (const [field, vals] of Object.entries(ef)) {
        if (!Array.isArray(vals) || !vals.length || !kwCols.includes(field)) continue;
        where.push(`"${field}" IN (` + vals.map(() => '?').join(',') + ')');
        params.push(...vals.map(String));
      }
    } catch {}
  }
  return { where: 'WHERE ' + where.join(' AND '), params };
}

async function handleAPI(action, p = {}) {
  switch (action) {
    // --- 导入预检：解析表头+自动匹配（不写入数据） ---
    case 'import:preview': {
      const files = Array.isArray(p.files) ? p.files : [p];
      const allHeaders = []; const headerSet = new Set();
      const fileInfos = [];
      for (const f of files) {
        const parsed = parseFile(f);
        if (!parsed) continue;
        fileInfos.push({ filename: f.filename || f.fileName || 'unknown', headers: parsed.headers, rowCount: parsed.rows.length, sampleRows: parsed.rows.slice(0, 5) });
        for (const h of parsed.headers) { if (!headerSet.has(h)) { headerSet.add(h); allHeaders.push(h); } }
      }
      if (!fileInfos.length) throw new Error('没有可解析的文件');
      const STD_TITLE_MAP = {
        '关键词': 'keyword', '竞争指数': 'competition',
        '月均搜索指数': 'search_index', '月搜索指数': 'search_index', '搜索指数': 'search_index',
        '市场出价': 'bid', '出价': 'bid',
        '推荐标签': 'tags', '推荐理由': 'tags',
        '来源类型': 'source_type', '来源': 'source_type',
      };
      const customFields = getCustomFields();
      const fieldTitles = getCustomFieldTitles();
      // 构建中文标题 → 英文字段名映射（标准字段 + 自定义字段），用于按标题自动匹配
      const titleToField = {};
      const STD_FIELDS_ARR = [
        { field: 'keyword', title: '关键词' }, { field: 'competition', title: '竞争指数' },
        { field: 'search_index', title: '月均搜索指数' }, { field: 'search_index', title: '搜索指数' },
        { field: 'bid', title: '市场出价' }, { field: 'bid', title: '出价' },
        { field: 'tags', title: '推荐标签' }, { field: 'tags', title: '推荐理由' },
        { field: 'source_type', title: '来源类型' }, { field: 'source_type', title: '来源' },
        { field: 'note', title: '备注' },
      ];
      for (const sf of STD_FIELDS_ARR) titleToField[sf.title] = sf.field;
      for (const f of customFields) { const t = fieldTitles[f] || getFieldTitle(f); if (t) titleToField[t] = f; }
      const matches = {};
      const autoAdd = getSetting('auto_add_import_column', '1') === '1'; // 是否允许导入时自动添加新表头为数据列
      for (const h of allHeaders) {
        if (STD_TITLE_MAP[h]) matches[h] = { field: STD_TITLE_MAP[h], type: 'std' };
        else if (titleToField[h]) matches[h] = { field: titleToField[h], type: customFields.includes(titleToField[h]) ? 'custom' : 'std' };
        else if (autoAdd) matches[h] = { field: suggestFieldName(h), type: 'new' };
        else matches[h] = { field: '', type: 'ignore' }; // 开关关闭：未识别列默认忽略（用户仍可手动选新增字段）
      }
      // 选了模板时，用模板映射覆盖自动匹配
      if (p.model_id) {
        const model = db.prepare('SELECT columns FROM header_models WHERE id = ?').get(p.model_id);
        if (model) {
          try {
            const cols = JSON.parse(model.columns || '[]');
            for (const c of cols) {
              if (c.field && c.title && matches[c.title] !== undefined) {
                matches[c.title] = { field: c.field, type: 'model' };
              }
            }
          } catch {}
        }
      }
      const STD_FIELDS = [
        { field: 'keyword', title: '关键词' }, { field: 'competition', title: '竞争指数' },
        { field: 'search_index', title: '月均搜索指数' }, { field: 'bid', title: '市场出价' },
        { field: 'tags', title: '推荐标签' }, { field: 'source_type', title: '来源类型' },
      ];
      return {
        files: fileInfos, headers: allHeaders, matches,
        fields: [...STD_FIELDS, ...customFields.map(f => ({ field: f, title: fieldTitles[f] || getFieldTitle(f) || f }))],
        sources: getImportSources(),
        autoAdd,
        lastConfig: (() => {
          try {
            const cfgs = JSON.parse(getSetting('import_file_configs', '{}') || '{}');
            for (const f of files) {
              const fn = f.filename || f.fileName || '';
              if (cfgs[fn]) return { filename: fn, ...cfgs[fn] };
            }
          } catch { /* 无历史配置 */ }
          return null;
        })(),
      };
    }
    // --- 导入CSV ---
    case 'import': {
      const files = Array.isArray(p.files) ? p.files : [p];
      // 确定列映射 field -> csv列名（优先 column_mapping 向导，其次 model_id，兼容旧 import_headers）
      let fieldMap = null;
      let resolvedMapping = null; // header → 实际英文字段名（用于累计 imported_columns）
      if (p.column_mapping) {
        // 列映射向导确认的映射：header → field，'__new__' 表示新增自定义字段（用中文表头自动生成英文名）
        const STD_SET = new Set(['keyword', 'competition', 'search_index', 'bid', 'tags', 'source_type', 'note', 'source_file', 'source_platform']);
        const existingCustom = getCustomFields();
        const fieldResolve = {}; // header → 实际数据库字段（以 header 为 key，避免多个 '__new__' 互相覆盖）
        for (const [header, val] of Object.entries(p.column_mapping)) {
          if (!val) continue;
          if (val === '__new__') {
            try { const r = addCustomField(header); fieldResolve[header] = r.field; } catch { fieldResolve[header] = suggestFieldName(header); }
          } else if (STD_SET.has(val) || existingCustom.includes(val)) {
            fieldResolve[header] = val;
          } else {
            try { const r = addCustomField(val); fieldResolve[header] = r.field; } catch { fieldResolve[header] = val; }
          }
        }
        fieldMap = {};
        resolvedMapping = {};
        for (const [header, val] of Object.entries(p.column_mapping)) {
          if (val) {
            const actual = fieldResolve[header] || val;
            fieldMap[actual] = header;
            resolvedMapping[header] = actual;
          }
        }
        if (!fieldMap.keyword) throw new Error('必须映射关键词列');
      } else if (p.model_id) {
        const model = db.prepare('SELECT columns FROM header_models WHERE id = ?').get(p.model_id);
        if (!model) throw new Error('所选模型不存在');
        try {
          const cols = JSON.parse(model.columns || '[]');
          fieldMap = {};
          cols.forEach(c => { if (c.field && c.title) fieldMap[c.field] = c.title; });
        } catch { fieldMap = {}; }
        if (!fieldMap.keyword) throw new Error('模型缺少 keyword 列映射');
      } else if (p.customHeaders) {
        try {
          const cfg = JSON.parse(getSetting('import_headers', 'null') || 'null');
          if (cfg && Array.isArray(cfg.columns) && cfg.columns.length) {
            fieldMap = {};
            cfg.columns.forEach(c => { if (c.field && c.title) fieldMap[c.field] = c.title; });
          }
        } catch { /* 配置损坏时回退标准格式 */ }
      }
      const customFields = getCustomFields();
      // 先解析所有文件，检查未映射列（不写入任何数据）
      const parsedFiles = [];
      for (const f of files) {
        const parsed = parseFile(f);
        if (!parsed) continue;
        parsedFiles.push({ filename: f.filename || f.fileName || 'unknown', parsed });
      }
      if (fieldMap && !p.ignoreUnmapped) {
        const mappedTitles = new Set(Object.values(fieldMap));
        const unmapped = new Set();
        for (const pf of parsedFiles) {
          for (const h of pf.parsed.headers) {
            if (!mappedTitles.has(h)) unmapped.add(h);
          }
        }
        if (unmapped.size) {
          return { ok: false, error: `以下列未映射：${[...unmapped].join('、')}，请在导入向导中为它们选择字段或设为忽略`, unmapped: [...unmapped], modelId: p.model_id || null, needMapping: true };
        }
      }
      let totalParsed = 0, skippedEmpty = 0, skippedDup = 0, totalRows = 0; const batchNames = [];
      const insBatch = db.prepare('INSERT INTO import_batches(file_name, file_format, total_rows) VALUES(?, ?, ?)');
      // 动态构建 INSERT（含自定义字段列）
      const baseCols = 'keyword, keyword_lower, competition, search_index, bid, tags, source_type, source_file, source_platform, batch_id';
      const customColSql = customFields.length ? ', ' + customFields.join(', ') : '';
      const customPh = customFields.length ? ', ' + customFields.map(() => '?').join(', ') : '';
      const insStg = db.prepare(`INSERT OR IGNORE INTO staging(${baseCols}${customColSql}) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?${customPh})`);
      for (const pf of parsedFiles) {
        const isExcel = /\.(xlsx|xls)$/i.test(pf.filename);
        const baseFmt = fieldMap ? 'CUSTOM' : detectFormat(pf.parsed.headers);
        const fmt = baseFmt + (isExcel ? '(Excel)' : '');
        const info = insBatch.run(pf.filename, fmt, pf.parsed.rows.length);
        const bid = Number(info.lastInsertRowid);
        batchNames.push(pf.filename);
        db.prepare('BEGIN').run();
        try {
          totalRows += pf.parsed.rows.length;
          for (const r of pf.parsed.rows) {
            let rec = { keyword: '', competition: '', search: 0, bid: 0, tags: '[]', src: '' };
            const customVals = [];
            if (fieldMap) {
              rec.keyword = r[fieldMap.keyword] || '';
              rec.competition = r[fieldMap.competition] || '';
              rec.search = parseInt(r[fieldMap.search_index]) || 0;
              rec.bid = parseFloat(r[fieldMap.bid]) || 0;
              rec.tags = JSON.stringify((r[fieldMap.tags] || '').split('|').map(t => t.trim()).filter(Boolean));
              rec.src = r[fieldMap.source_type] || '';
              for (const cf of customFields) customVals.push(r[fieldMap[cf]] != null ? String(r[fieldMap[cf]]) : '');
            } else {
              for (const cf of customFields) customVals.push('');
              if (baseFmt === 'A') {
                rec.keyword = r['关键词'] || ''; rec.competition = r['竞争指数'] || '';
                rec.search = parseInt(r['月均搜索指数']) || 0; rec.bid = parseFloat(r['市场出价']) || 0;
                rec.tags = JSON.stringify((r['推荐理由'] || '').split('|').map(t => t.trim()).filter(Boolean));
              } else if (baseFmt === 'B') {
                rec.keyword = r['关键词'] || ''; rec.competition = r['竞争指数'] || '';
                rec.search = parseInt(r['月均搜索指数']) || 0; rec.bid = parseFloat(r['市场出价']) || 0;
                rec.src = r['来源'] || '';
              } else if (baseFmt === 'C') {
                rec.keyword = r['关键词'] || ''; rec.search = parseInt(r['月搜索指数']) || 0;
              }
            }
            rec.keyword = cleanKeyword(rec.keyword);
            if (rec.keyword) {
              const insInfo = insStg.run(rec.keyword, rec.keyword.toLowerCase(), rec.competition, rec.search, rec.bid, rec.tags, rec.src, pf.filename, p.source_platform || '', bid, ...customVals);
              if (insInfo.changes > 0) totalParsed++; else skippedDup++;
            } else { skippedEmpty++; }
          }
          db.prepare('COMMIT').run();
        } catch (e) { db.prepare('ROLLBACK').run(); throw e; }
      }
      // 累计导入列（列设置动态化）+ 来源平台
      if (resolvedMapping) {
        const beforeFields = new Set(getImportColumns().map(c => c.field)); // 记录导入前已有字段
        mergeImportColumns(resolvedMapping);
        // 对本次新增字段自动检测类型（去重值判断 range/enum/text）
        const newFields = [...new Set(Object.values(resolvedMapping))].filter(f => f && !beforeFields.has(f));
        if (newFields.length) detectColumnTypes(newFields);
      }
      if (p.source_platform) addImportSource(p.source_platform);
      // 保存本次导入配置（按文件名记忆，下次导入同文件自动预填向导）
      if (resolvedMapping) {
        try {
          const cfgs = JSON.parse(getSetting('import_file_configs', '{}') || '{}');
          for (const pf of parsedFiles) {
            const fullMap = {};
            for (const h of pf.parsed.headers) fullMap[h] = resolvedMapping[h] || '__ignore__'; // 未映射列记为忽略
            cfgs[pf.filename] = { column_mapping: fullMap, source_platform: p.source_platform || '' };
          }
          // 最多保留50个文件配置，避免无限增长
          const keys = Object.keys(cfgs);
          if (keys.length > 50) for (const k of keys.slice(0, keys.length - 50)) delete cfgs[k];
          setSetting('import_file_configs', JSON.stringify(cfgs));
        } catch { /* 配置保存失败不影响导入 */ }
      }
      // 自动清理导入批次：仅保留近30条
      db.prepare(`DELETE FROM import_batches WHERE id NOT IN (SELECT id FROM import_batches ORDER BY id DESC LIMIT 30)`).run();
      const result = await recomputeExcluded();
      return { ok: true, imported: totalParsed, skippedEmpty, skippedDup, totalRows, files: batchNames, ...result };
    }
    // --- 暂存表查询 ---
    case 'staging:list': {
      const { where, params } = buildStagingWhere(p);
      const page = Math.max(1, parseInt(p.page) || 1);
      const pageSize = Math.min(1000, Math.max(10, parseInt(p.limit) || 50));
      const sort = ['search_index', 'bid', 'keyword', 'competition', 'tags', 'id'].includes(p.sort) ? p.sort : (getTableColumns('staging').includes(p.sort) ? p.sort : 'search_index');
      const dir = p.dir === 'asc' ? 'ASC' : 'DESC';
      const total = db.prepare('SELECT COUNT(*) AS c FROM staging ' + where).get(...params).c;
      const rows = db.prepare(`SELECT * FROM staging ${where} ORDER BY ${sort} ${dir} LIMIT ? OFFSET ?`)
        .all(...params, pageSize, (page - 1) * pageSize);
      rows.forEach(r => {
        r.source = r.source_type;
        try { r.tags = JSON.parse(r.tags || '[]').join(','); } catch { r.tags = ''; }
      });
      // P2-12: 标记暂存词是否已存在于已入库主表（批量查询避免 N+1）
      if (rows.length) {
        const lowers = rows.map(r => r.keyword_lower).filter(Boolean);
        if (lowers.length) {
          const ph = lowers.map(() => '?').join(',');
          const existSet = new Set(db.prepare(`SELECT keyword_lower FROM keywords WHERE status = 1 AND keyword_lower IN (${ph})`).all(...lowers).map(r => r.keyword_lower));
          rows.forEach(r => { r.exists_in_keywords = existSet.has(r.keyword_lower) ? 1 : 0; });
        }
      }
      const stats = {
        total: db.prepare('SELECT COUNT(*) AS c FROM staging').get().c,
        excluded: db.prepare('SELECT COUNT(*) AS c FROM staging WHERE is_excluded = 1').get().c,
        kept: db.prepare('SELECT COUNT(*) AS c FROM staging WHERE is_excluded = 0').get().c
      };
      return { rows, total, page, pageSize, stats };
    }
    // --- 向导步骤1：去重统计（暂存词中已存在于关键词表的数量） ---
    case 'staging:dedupInfo': {
      const total = db.prepare('SELECT COUNT(*) AS c FROM staging WHERE is_excluded = 0').get().c;
      const existing = db.prepare('SELECT COUNT(*) AS c FROM staging WHERE is_excluded = 0 AND keyword_lower IN (SELECT keyword_lower FROM keywords WHERE status = 1)').get().c;
      return { total, existing, unique: total - existing };
    }
    // --- 删除暂存词 ---
    case 'staging:delete':
      if (Array.isArray(p.ids) && p.ids.length) {
        db.prepare('DELETE FROM staging WHERE id IN (' + p.ids.map(() => '?').join(',') + ')').run(...p.ids);
      }
      return { ok: true };
    // --- 清空暂存 ---
    case 'staging:clear':
      db.prepare('DELETE FROM staging').run();
      return { ok: true };
    // --- 入库：暂存→主表 ---
    case 'keywords:promote': {
      const library = String(p.library || '').trim();
      if (!library) throw new Error('请选择要入库的词库');
      const category = String(p.category || '').trim();
      if (!category) throw new Error('关键词必须放在类目下，请选择或新建类目');
      let where, params;
      if (p.filtered) {
        // P7: 按当前筛选条件入库（前端传完整筛选参数，强制仅保留词）
        const built = buildStagingWhere({ ...p, excluded: '0' });
        where = (built.where || '').replace(/^WHERE\s+/, '') || '1=1';
        params = built.params;
      } else {
        where = 'is_excluded = 0'; params = [];
        if (Array.isArray(p.ids) && p.ids.length) {
          where += ' AND id IN (' + p.ids.map(() => '?').join(',') + ')';
          params.push(...p.ids);
        }
      }
      const keptTotal = db.prepare(`SELECT COUNT(*) AS c FROM staging WHERE ${where}`).get(...params).c;
      const r = db.prepare(promoteSql(where, library, category)).run(...params);
      // P6: 入库后重算过滤（命中过滤词的已入库词转移到被过滤词表）
      const rc = await recomputeExcluded();
      return { ok: true, promoted: r.changes, skipped: keptTotal - r.changes, transferred: rc.transferred };
    }
    // --- 主表查询 ---
    case 'keywords:list': {
      const { where, params } = buildKeywordsWhere(p);
      const page = Math.max(1, parseInt(p.page) || 1);
      const pageSize = Math.min(1000, Math.max(10, parseInt(p.limit) || 50));
      const sort = ['search_index', 'bid', 'keyword', 'competition', 'created_at', 'id'].includes(p.sort) ? p.sort : (getTableColumns('keywords').includes(p.sort) ? p.sort : 'created_at');
      const dir = p.dir === 'asc' ? 'ASC' : 'DESC';
      const total = db.prepare('SELECT COUNT(*) AS c FROM keywords ' + where).get(...params).c;
      const rows = db.prepare(`SELECT * FROM keywords ${where} ORDER BY ${sort} ${dir} LIMIT ? OFFSET ?`)
        .all(...params, pageSize, (page - 1) * pageSize);
      rows.forEach(r => {
        r.source = r.source_type;
        try { r.tags = JSON.parse(r.tags || '[]').join(','); } catch { r.tags = ''; }
        r.created_at = r.created_at ? new Date(r.created_at * 1000).toLocaleString('zh-CN', { hour12: false }) : '';
      });
      const stats = { total: db.prepare('SELECT COUNT(*) AS c FROM keywords WHERE status = 1').get().c };
      return { rows, total, page, pageSize, stats };
    }
    // --- 主表删除 ---
    case 'keywords:delete':
      if (Array.isArray(p.ids) && p.ids.length) {
        const ph = p.ids.map(() => '?').join(',');
        db.prepare(`DELETE FROM keywords WHERE id IN (${ph})`).run(...p.ids);
      }
      return { ok: true };
    // --- 清空指定词库（可选类目）的所有关键词 ---
    case 'keywords:clearLibrary': {
      const library = String(p.library || '').trim();
      if (!library) throw new Error('请指定要清空的词库');
      const category = String(p.category || '').trim();
      let sql, params;
      if (category) { sql = 'DELETE FROM keywords WHERE library = ? AND category = ?'; params = [library, category]; }
      else { sql = 'DELETE FROM keywords WHERE library = ?'; params = [library]; }
      const r = db.prepare(sql).run(...params);
      return { ok: true, deleted: r.changes };
    }
    // --- 品牌词库（已合并到通用过滤词库 category='brand'，保留 API 兼容） ---
    case 'brand:list': {
      const page = Math.max(1, parseInt(p.page) || 1);
      const pageSize = Math.min(1000, Math.max(20, parseInt(p.pageSize) || 100));
      let w = "WHERE library = '通用词库' AND category = 'brand'"; const params = [];
      if (p.keyword) { w += ' AND word LIKE ?'; params.push('%' + p.keyword + '%'); }
      const total = db.prepare('SELECT COUNT(*) AS c FROM filter_words ' + w).get(...params).c;
      const rows = db.prepare(`SELECT id, word, word_lower, note, created_at FROM filter_words ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, pageSize, (page - 1) * pageSize);
      return { rows, total, page, pageSize };
    }
    case 'brand:add': {
      const raw = Array.isArray(p.words) ? p.words.join(',') : (p.words || '');
      const words = raw.split(/[,，\n]/).map(w => w.trim()).filter(Boolean);
      const ins = db.prepare("INSERT OR IGNORE INTO filter_words(word, word_lower, category, library, note) VALUES(?, ?, 'brand', '通用词库', ?)");
      let added = 0;
      for (const w of words) { const r = ins.run(w, w.toLowerCase(), p.note || ''); if (r.changes) added++; }
      if (added) { markEngineDirty(); await recomputeExcluded(); }
      return { ok: true, added, duplicates: words.length - added };
    }
    case 'brand:delete':
      if (Array.isArray(p.ids) && p.ids.length) {
        db.prepare('DELETE FROM filter_words WHERE id IN (' + p.ids.map(() => '?').join(',') + ')').run(...p.ids);
        markEngineDirty(); await recomputeExcluded();
      }
      return { ok: true };
    // --- 过滤词库 ---
    case 'filter:list': {
      const lib = p.library || '通用词库';
      // P6-arch: 类目计数一次 GROUP BY（走 idx_fw_lib_cat 覆盖索引，替代逐类目 COUNT）
      const catCounts = {};
      for (const r of db.prepare('SELECT category, COUNT(*) AS c FROM filter_words WHERE library = ? GROUP BY category').all(lib)) catCounts[r.category] = r.c;
      const cats = getFilterCats(lib).map(c => ({ category: c, count: catCounts[c] || 0 }));
      const libTotal = Object.values(catCounts).reduce((s, c) => s + c, 0);
      // P6-arch: catsOnly 模式（右键菜单等只需类目列表，跳过 rows 避免全量返回26万+行）
      if (p.catsOnly) return { rows: [], cats, total: libTotal };
      let w = 'WHERE library = ?'; const params = [lib];
      if (p.category) { w += ' AND category = ?'; params.push(p.category); }
      if (p.keyword) { w += ' AND word LIKE ?'; params.push('%' + p.keyword + '%'); }
      // P6-arch: 分页（默认200/页，导出可传大 pageSize），避免全量返回26万+行卡死
      const page = Math.max(1, parseInt(p.page) || 1);
      const pageSize = Math.min(50000, Math.max(1, parseInt(p.pageSize) || 200));
      const total = db.prepare(`SELECT COUNT(*) AS c FROM filter_words ${w}`).get(...params).c;
      const rows = db.prepare(`SELECT * FROM filter_words ${w} ORDER BY category, id LIMIT ? OFFSET ?`).all(...params, pageSize, (page - 1) * pageSize);
      return { rows, cats, total, page, pageSize, libTotal };
    }
    // 全量导出专用：无分页上限，按类目分批拉取避免一次性加载26万+行到内存
    case 'filter:exportAll': {
      const lib = p.library || '通用词库';
      let w = 'WHERE library = ?', params = [lib];
      if (p.category) { w += ' AND category = ?'; params.push(p.category); }
      const total = db.prepare(`SELECT COUNT(*) AS c FROM filter_words ${w}`).get(...params).c;
      const rows = db.prepare(`SELECT word, category FROM filter_words ${w} ORDER BY category, id`).all(...params);
      return { rows, total };
    }
    case 'filter:add': {
      const raw = Array.isArray(p.words) ? p.words.join(',') : (p.words || '');
      const words = raw.split(/[,，\n]/).map(w => w.trim()).filter(Boolean);
      const lib = p.library || '通用词库';
      const cat = p.category || 'custom';
      // 确保类目已注册
      db.prepare('INSERT OR IGNORE INTO filter_categories(library, category) VALUES(?, ?)').run(lib, cat);
      const ins = db.prepare('INSERT OR IGNORE INTO filter_words(word, word_lower, category, library) VALUES(?, ?, ?, ?)');
      let added = 0;
      for (const w of words) { const r = ins.run(w, w.toLowerCase(), cat, lib); if (r.changes) added++; }
      if (added) { markEngineDirty(); await recomputeExcluded(); }
      return { ok: true, added, duplicates: words.length - added };
    }
    case 'filter:delete':
      if (Array.isArray(p.ids) && p.ids.length) {
        db.prepare('DELETE FROM filter_words WHERE id IN (' + p.ids.map(() => '?').join(',') + ')').run(...p.ids);
        markEngineDirty(); await recomputeExcluded();
      }
      return { ok: true };
    // --- 清空指定过滤词库（可选类目）的所有过滤词 ---
    case 'filter:clearLibrary': {
      const library = String(p.library || '').trim();
      if (!library) throw new Error('请指定要清空的词库');
      const category = String(p.category || '').trim();
      let sql, params;
      if (category) { sql = 'DELETE FROM filter_words WHERE library = ? AND category = ?'; params = [library, category]; }
      else { sql = 'DELETE FROM filter_words WHERE library = ?'; params = [library]; }
      const r = db.prepare(sql).run(...params);
      markEngineDirty(); await recomputeExcluded();
      return { ok: true, deleted: r.changes };
    }
    case 'filter:move': {
      // 按ids迁移（勾选部分词）：ids → library+category（目标类目必填）
      if (Array.isArray(p.ids) && p.ids.length) {
        const toLib = String(p.library || '');
        const cat = String(p.category || '').trim();
        if (!toLib) return { ok: false, error: '缺少目标词库' };
        if (!cat) return { ok: false, error: '必须选择或新建目标类目' };
        const ph = p.ids.map(() => '?').join(',');
        // 目标与源同库同类目则跳过
        const dup = db.prepare(`SELECT COUNT(*) AS c FROM filter_words WHERE id IN (${ph}) AND library = ? AND category = ?`).get(...p.ids, toLib, cat).c;
        if (dup === p.ids.length) return { ok: false, error: '选中的词已在目标类目中' };
        const maxSort = db.prepare('SELECT MAX(sort_order) AS m FROM filter_categories WHERE library = ?').get(toLib);
        db.prepare('INSERT OR IGNORE INTO filter_categories(library, category, sort_order) VALUES(?, ?, ?)').run(toLib, cat, (maxSort && maxSort.m != null ? maxSort.m + 1 : 0));
        const r = db.prepare(`UPDATE filter_words SET library = ?, category = ? WHERE id IN (${ph})`).run(toLib, cat, ...p.ids);
        if (r.changes) { markEngineDirty(); await recomputeExcluded(); }
        return { ok: true, moved: r.changes };
      }
      // 类目级迁移：fromLibrary[+fromCategory] → library+category（目标类目必填）
      // fromCategory 空/缺省=整库迁移；支持同库类目间迁移
      const fromLib = String(p.fromLibrary || '');
      const toLib = String(p.library || '');
      const cat = String(p.category || '').trim();
      const hasFromCat = p.fromCategory !== undefined && p.fromCategory !== null && String(p.fromCategory) !== '';
      const fromCat = hasFromCat ? String(p.fromCategory) : '';
      if (!fromLib) return { ok: false, error: '缺少源词库' };
      if (!toLib) return { ok: false, error: '缺少目标词库' };
      if (!cat) return { ok: false, error: '必须选择或新建目标类目' };
      if (fromLib === toLib && fromCat === cat) return { ok: false, error: '源类目与目标类目相同' };
      // 注册目标类目到 filter_categories
      const maxSort = db.prepare('SELECT MAX(sort_order) AS m FROM filter_categories WHERE library = ?').get(toLib);
      db.prepare('INSERT OR IGNORE INTO filter_categories(library, category, sort_order) VALUES(?, ?, ?)').run(toLib, cat, (maxSort && maxSort.m != null ? maxSort.m + 1 : 0));
      const r = hasFromCat
        ? db.prepare('UPDATE filter_words SET library = ?, category = ? WHERE library = ? AND category = ?').run(toLib, cat, fromLib, fromCat)
        : db.prepare('UPDATE filter_words SET library = ?, category = ? WHERE library = ?').run(toLib, cat, fromLib);
      if (r.changes) { markEngineDirty(); await recomputeExcluded(); }
      return { ok: true, moved: r.changes };
    }
    // --- 过滤词库管理（多库） ---
    case 'filter:library:list': {
      const libs = getFilterLibraries();
      // P6-arch: 一次 GROUP BY 替代逐库 COUNT（走 idx_fw_lib_cat 覆盖索引）
      const counts = {};
      for (const r of db.prepare('SELECT library, COUNT(*) AS c FROM filter_words GROUP BY library').all()) counts[r.library] = r.c;
      return { libraries: libs, counts };
    }
    case 'filter:library:add':
      return { libraries: addFilterLibrary(p.name), added: String(p.name || '').trim() };
    case 'filter:library:delete': {
      const libName = String(p.name || '').trim();
      const libs = deleteFilterLibrary(libName);
      // P6: 同步从"未勾选过滤词库"列表移除已删的库
      const disabled = getDisabledFilterLibs().filter(l => l !== libName);
      setSetting('disabled_filter_libs', JSON.stringify(disabled));
      // P6-fix: 同步清理该库的类目级屏蔽记录（"库名|类目"格式）
      const disabledCats = getDisabledFilterCats().filter(c => !c.startsWith(libName + '|'));
      setSetting('disabled_filter_cats', JSON.stringify(disabledCats));
      return { libraries: libs };
    }
    // --- 过滤词类目管理（任意库下可新建类目） ---
    case 'filter:cat:add': {
      const name = String(p.name || '').trim();
      if (!name) throw new Error('类目名称不能为空');
      const lib = p.library || '通用词库';
      const libs = getFilterLibraries();
      if (!libs.includes(lib)) throw new Error('词库不存在');
      const exist = db.prepare('SELECT COUNT(*) AS c FROM filter_categories WHERE library = ? AND category = ?').get(lib, name).c;
      const inWords = db.prepare('SELECT COUNT(*) AS c FROM filter_words WHERE library = ? AND category = ?').get(lib, name).c;
      if (exist || inWords) throw new Error('该类目已存在');
      const maxOrder = db.prepare('SELECT MAX(sort_order) AS m FROM filter_categories WHERE library = ?').get(lib).m || 0;
      db.prepare('INSERT INTO filter_categories(library, category, sort_order) VALUES(?, ?, ?)').run(lib, name, maxOrder + 1);
      return { ok: true, name, library: lib };
    }
    case 'filter:cat:delete': {
      const name = String(p.name || '').trim();
      const lib = p.library || '通用词库';
      if (!name) throw new Error('缺少类目名称');
      db.prepare('DELETE FROM filter_categories WHERE library = ? AND category = ?').run(lib, name);
      db.prepare('DELETE FROM filter_words WHERE library = ? AND category = ?').run(lib, name);
      // P6-fix: 同步清理该类目的屏蔽记录
      const disabledCats = getDisabledFilterCats().filter(c => c !== lib + '|' + name);
      setSetting('disabled_filter_cats', JSON.stringify(disabledCats));
      markEngineDirty(); await recomputeExcluded();
      return { ok: true };
    }
    // --- P6: 过滤词库勾选切换（未勾选的库不参与过滤） ---
    case 'filter:libs:toggle': {
      const lib = String(p.library || '').trim();
      if (!lib) throw new Error('缺少词库名');
      const disabled = getDisabledFilterLibs();
      const idx = disabled.indexOf(lib);
      if (p.enabled && idx >= 0) disabled.splice(idx, 1);
      else if (!p.enabled && idx < 0) disabled.push(lib);
      setSetting('disabled_filter_libs', JSON.stringify(disabled));
      const rc = await recomputeExcluded();
      return { ok: true, disabled, ...rc };
    }
    // --- P6: 过滤词库+类目勾选状态（两级分组，供筛选面板渲染） ---
    case 'filter:libs:status': {
      const libs = getFilterLibraries();
      const disabledLibs = getDisabledFilterLibs();
      const disabledCats = getDisabledFilterCats();
      const cntStmt = db.prepare('SELECT category, COUNT(*) AS c FROM filter_words WHERE library = ? GROUP BY category');
      const libraries = libs.map(lib => {
        const cats = getFilterCats(lib);
        const cntMap = {};
        cntStmt.all(lib).forEach(r => cntMap[r.category] = r.c);
        return {
          name: lib,
          enabled: !disabledLibs.includes(lib),
          cats: cats.map(cat => ({
            name: cat,
            enabled: !disabledCats.includes(lib + '|' + cat),
            count: cntMap[cat] || 0
          }))
        };
      });
      return { libraries, disabledLibs, disabledCats };
    }
    // --- P6: 过滤词库类目勾选切换（单个类目或整库批量） ---
    case 'filter:cats:toggle': {
      const lib = String(p.library || '').trim();
      if (!lib) throw new Error('缺少词库名');
      const disabled = getDisabledFilterCats();
      let cats;
      if (p.category) {
        cats = [String(p.category)];
      } else {
        // 批量：该词库下所有类目
        cats = getFilterCats(lib);
      }
      for (const cat of cats) {
        const key = lib + '|' + cat;
        const idx = disabled.indexOf(key);
        if (p.enabled && idx >= 0) disabled.splice(idx, 1);
        else if (!p.enabled && idx < 0) disabled.push(key);
      }
      setSetting('disabled_filter_cats', JSON.stringify(disabled));
      const rc = await recomputeExcluded();
      return { ok: true, disabled, ...rc };
    }
    // --- 向导模板/工作台：一次性设置全部过滤分类启用状态（避免逐个toggle重复recompute） ---
    case 'filter:cats:setDisabled': {
      const disabled = Array.isArray(p.disabled) ? [...new Set(p.disabled.map(String))] : [];
      setSetting('disabled_filter_cats', JSON.stringify(disabled));
      const rc = await recomputeExcluded();
      return { ok: true, disabled, ...rc };
    }
    // --- P6: 被过滤词表（已入库词命中过滤词后转移至此） ---
    case 'excluded:list': {
      const where = []; const params = [];
      if (p.keyword) { where.push('keyword LIKE ?'); params.push('%' + p.keyword + '%'); }
      if (p.library) { where.push('library = ?'); params.push(p.library); }
      if (p.category) { where.push('category = ?'); params.push(p.category); }
      const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
      const page = Math.max(1, parseInt(p.page) || 1);
      const pageSize = Math.min(500, Math.max(10, parseInt(p.limit) || 100));
      const total = db.prepare('SELECT COUNT(*) AS c FROM excluded_keywords ' + w).get(...params).c;
      const rows = db.prepare(`SELECT * FROM excluded_keywords ${w} ORDER BY excluded_at DESC LIMIT ? OFFSET ?`)
        .all(...params, pageSize, (page - 1) * pageSize);
      rows.forEach(r => {
        try { r.tags = JSON.parse(r.tags || '[]').join(','); } catch { r.tags = ''; }
        r.excluded_at = r.excluded_at ? new Date(r.excluded_at * 1000).toLocaleString('zh-CN', { hour12: false }) : '';
      });
      return { rows, total, page, pageSize };
    }
    case 'excluded:delete': {
      if (!Array.isArray(p.ids) || !p.ids.length) throw new Error('未选择任何词');
      const ph = p.ids.map(() => '?').join(',');
      db.prepare(`DELETE FROM excluded_keywords WHERE id IN (${ph})`).run(...p.ids);
      return { ok: true };
    }
    case 'excluded:restore': {
      // 手动恢复：转回 keywords 并标记 exempt_exclude=1（豁免后续过滤词排除）
      if (!Array.isArray(p.ids) || !p.ids.length) throw new Error('未选择任何词');
      const ph = p.ids.map(() => '?').join(',');
      const kwCols = db.prepare('PRAGMA table_info(keywords)').all().map(r => r.name).filter(c => c !== 'id');
      const colList = kwCols.join(', ');
      const insKw = db.prepare(`INSERT OR IGNORE INTO keywords(${colList}) SELECT ${colList} FROM excluded_keywords WHERE id = ?`);
      const delEx = db.prepare('DELETE FROM excluded_keywords WHERE id = ?');
      const setExempt = db.prepare('UPDATE keywords SET exempt_exclude = 1 WHERE keyword_lower = ?');
      let restored = 0, skipped = 0;
      db.prepare('BEGIN').run();
      try {
        for (const id of p.ids) {
          const ex = db.prepare('SELECT keyword_lower FROM excluded_keywords WHERE id = ?').get(id);
          if (!ex) continue;
          const r = insKw.run(id);
          if (r.changes) { setExempt.run(ex.keyword_lower); restored++; }
          else skipped++;
          delEx.run(id); // 无论是否插入成功都从被过滤词表移除
        }
        db.prepare('COMMIT').run();
      } catch (e) { db.prepare('ROLLBACK').run(); throw e; }
      return { ok: true, restored, skipped };
    }
    // --- P6: 过滤词导入（.csv/.xlsx/.xls/.txt） ---
    case 'filter:importPreview': {
      const files = Array.isArray(p.files) ? p.files : [];
      const result = [];
      for (const f of files) {
        let parsed = parseFile(f);
        // 单列 CSV（无表头的词列表）按逐行解析，避免首行被当表头丢失
        if ((!parsed || (parsed.headers.length === 1 && /\.csv$/i.test(f.filename || ''))) && !f.excel) {
          parsed = parseTxt(f.content || '');
        }
        if (!parsed) { result.push({ filename: f.filename || '', headers: [], rowCount: 0, singleCol: false, sample: [] }); continue; }
        const singleCol = parsed.headers.length === 1;
        result.push({
          filename: f.filename || '',
          headers: parsed.headers,
          rowCount: parsed.rows.length,
          singleCol,
          sample: parsed.rows.slice(0, 5)
        });
      }
      return { files: result };
    }
    case 'filter:import': {
      const files = Array.isArray(p.files) ? p.files : [];
      const lib = p.library || '通用词库';
      const cat = p.category || 'custom';
      if (!files.length) throw new Error('未选择文件');
      // P6-fix: 自动注册新库到 filter_libraries（否则导入到新库后界面不显示但过滤词仍生效，造成"隐形库"）
      if (!getFilterLibraries().includes(lib)) addFilterLibrary(lib);
      // 确保类目已注册
      db.prepare('INSERT OR IGNORE INTO filter_categories(library, category) VALUES(?, ?)').run(lib, cat);
      const ins = db.prepare('INSERT OR IGNORE INTO filter_words(word, word_lower, category, library) VALUES(?, ?, ?, ?)');
      let added = 0, totalWords = 0;
      // P6-fix: 事务批量提交，避免逐条自动提交导致大量导入极慢/卡死
      db.prepare('BEGIN').run();
      try {
        for (const f of files) {
          let parsed = parseFile(f);
          if ((!parsed || (parsed.headers.length === 1 && /\.csv$/i.test(f.filename || ''))) && !f.excel) {
            parsed = parseTxt(f.content || '');
          }
          if (!parsed) continue;
          let words;
          if (parsed.headers.length === 1) {
            // 单列：所有行的该列值都是词
            words = parsed.rows.map(r => String(r[parsed.headers[0]] || '').trim()).filter(Boolean);
          } else {
            // 多列：取用户选定的列（默认第一列）
            const col = (p.columns && p.columns[f.filename]) || parsed.headers[0];
            words = parsed.rows.map(r => String(r[col] || '').trim()).filter(Boolean);
          }
          for (const w of words) {
            totalWords++;
            const r = ins.run(w, w.toLowerCase(), cat, lib);
            if (r.changes) added++;
          }
        }
        db.prepare('COMMIT').run();
      } catch (e) { db.prepare('ROLLBACK').run(); throw e; }
      let rc = { excluded: 0, transferred: 0 };
      if (added) { markEngineDirty(); rc = await recomputeExcluded(); }
      return { ok: true, added, duplicates: totalWords - added, ...rc };
    }
    // --- 行业类目管理 ---
    case 'category:list': {
      const rows = db.prepare(`
        SELECT c.id, c.name, c.created_at,
          (SELECT COUNT(*) FROM filter_words f WHERE f.category = 'ind_' || c.id) AS word_count
        FROM industry_categories c ORDER BY c.id DESC
      `).all();
      return { rows };
    }
    case 'category:add': {
      const name = String(p.name || '').trim();
      if (!name) throw new Error('类目名称不能为空');
      const r = db.prepare('INSERT INTO industry_categories(name) VALUES(?)').run(name);
      return { ok: true, id: Number(r.lastInsertRowid), name };
    }
    case 'category:delete': {
      const id = parseInt(p.id);
      if (!id) throw new Error('缺少类目ID');
      db.prepare("DELETE FROM filter_words WHERE category = ?").run('ind_' + id);
      db.prepare('DELETE FROM industry_categories WHERE id = ?').run(id);
      markEngineDirty(); await recomputeExcluded();
      return { ok: true };
    }
    case 'category:rename': {
      const id = parseInt(p.id);
      const name = String(p.name || '').trim();
      if (!id || !name) throw new Error('参数不完整');
      db.prepare('UPDATE industry_categories SET name = ? WHERE id = ?').run(name, id);
      return { ok: true };
    }
    // --- 统计 ---
    case 'stats':
      return {
        keywords: db.prepare('SELECT COUNT(*) AS c FROM keywords WHERE status = 1').get().c,
        staging: db.prepare('SELECT COUNT(*) AS c FROM staging').get().c,
        staging_excluded: db.prepare('SELECT COUNT(*) AS c FROM staging WHERE is_excluded = 1').get().c,
        brand_words: db.prepare("SELECT COUNT(*) AS c FROM filter_words WHERE category = 'brand'").get().c,
        filter_words: db.prepare('SELECT COUNT(*) AS c FROM filter_words').get().c,
        batches: db.prepare('SELECT COUNT(*) AS c FROM import_batches').get().c,
        excluded_keywords: db.prepare('SELECT COUNT(*) AS c FROM excluded_keywords').get().c
      };
    // --- 导出（返回CSV字符串，主进程负责保存）---
    case 'export': {
      const { where, params } = buildKeywordsWhere(p);
      let idsWhere = ''; const allParams = [...params];
      if (Array.isArray(p.ids) && p.ids.length) { // 仅导出选中行
        const numIds = p.ids.map(Number).filter(n => Number.isFinite(n));
        if (numIds.length) { idsWhere = ' AND id IN (' + numIds.map(() => '?').join(',') + ')'; allParams.push(...numIds); }
      }
      const rows = db.prepare('SELECT * FROM keywords ' + where + idsWhere + ' ORDER BY search_index DESC').all(...allParams);
      const colCfg = getExportColumns(p, [
        { field: 'keyword', title: '关键词' }, { field: 'competition', title: '竞争指数' },
        { field: 'search_index', title: '月均搜索指数' }, { field: 'bid', title: '市场出价' },
        { field: 'tags', title: '推荐标签' }, { field: 'source_type', title: '来源类型' },
        { field: 'source_file', title: '来源文件' }, { field: 'note', title: '备注' },
        { field: 'created_at', title: '入库时间' }
      ]);
      const lines = ['\uFEFF' + colCfg.map(c => csvCell(c.title)).join(',')];
      for (const r of rows) {
        const cells = colCfg.map(c => {
          let v = r[c.field];
          if (c.field === 'tags') { try { v = JSON.parse(v || '[]').join('|'); } catch { v = ''; } }
          if (c.field === 'created_at' && v) v = new Date(v * 1000).toLocaleString('zh-CN');
          return csvCell(v);
        });
        lines.push(cells.join(','));
      }
      return { csv: lines.join('\r\n'), count: rows.length };
    }
    // --- 设置 ---
    case 'settings:get':
      return { value: getSetting(p.key, p.def !== undefined ? p.def : null) };
    // --- 关于（软件名称/版本号自动从 package.json 读取，随版本迭代）---
    case 'app:info': {
      let version = '1.0.0';
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf-8'));
        if (pkg.version) version = pkg.version;
      } catch { /* 读取失败用默认版本号 */ }
      return { name: '小马过河关键词管理器', version };
    }
    case 'settings:set':
      setSetting(p.key, p.value);
      return { ok: true };
    case 'settings:toggleCategory': {
      const disabled = getDisabledCategories();
      const cat = String(p.category || '');
      const idx = disabled.indexOf(cat);
      if (p.enabled && idx >= 0) disabled.splice(idx, 1);
      else if (!p.enabled && idx < 0) disabled.push(cat);
      setSetting('disabled_categories', JSON.stringify(disabled));
      await recomputeExcluded();
      return { ok: true, disabled };
    }
    // --- 表头模型管理 ---
    case 'model:list': {
      const rows = db.prepare('SELECT id, name, columns, created_at FROM header_models ORDER BY id').all();
      rows.forEach(r => { try { r.columns = JSON.parse(r.columns || '[]'); } catch { r.columns = []; } });
      const titles = getCustomFieldTitles();
      return { rows, customFields: getCustomFields().map(f => ({ field: f, title: titles[f] || getFieldTitle(f) || f })) };
    }
    case 'model:save': {
      const name = String(p.name || '').trim();
      if (!name) throw new Error('模型名称不能为空');
      let columns = p.columns;
      if (typeof columns === 'string') { try { columns = JSON.parse(columns); } catch { columns = []; } }
      if (!Array.isArray(columns) || !columns.length) throw new Error('模型至少需要一列');
      if (!columns.find(c => c.field === 'keyword')) throw new Error('模型必须包含 keyword 列');
      const cleanCols = columns.filter(c => c.field && c.title).map(c => ({ field: String(c.field), title: String(c.title) }));
      if (p.id) {
        const exist = db.prepare('SELECT id FROM header_models WHERE id = ?').get(p.id);
        if (!exist) throw new Error('模型不存在');
        db.prepare('UPDATE header_models SET name = ?, columns = ? WHERE id = ?').run(name, JSON.stringify(cleanCols), p.id);
        return { ok: true, id: p.id };
      }
      const r = db.prepare('INSERT INTO header_models(name, columns) VALUES(?, ?)').run(name, JSON.stringify(cleanCols));
      return { ok: true, id: Number(r.lastInsertRowid) };
    }
    case 'model:delete': {
      const id = parseInt(p.id);
      if (!id) throw new Error('缺少模型ID');
      const cnt = db.prepare('SELECT COUNT(*) AS c FROM header_models').get().c;
      if (cnt <= 1) throw new Error('至少保留一个模型');
      db.prepare('DELETE FROM header_models WHERE id = ?').run(id);
      return { ok: true };
    }
    // --- 自定义字段管理 ---
    case 'fields:listCustom': {
      const titles = getCustomFieldTitles();
      return { fields: getCustomFields().map(f => ({ field: f, title: titles[f] || getFieldTitle(f) || f })) };
    }
    case 'fields:addCustom': {
      const r = addCustomField(p.name || p.field);
      return r;
    }
    case 'fields:suggest': {
      // 根据中文列名返回建议的英文字段名（前端实时预览用）
      return { field: suggestFieldName(String(p.title || '').trim()) };
    }
    // --- 来源平台管理 ---
    case 'sources:list':
      return { sources: getImportSources() };
    case 'sources:add':
      return { sources: addImportSource(p.name) };
    case 'sources:delete':
      return removeImportSource(p.name);
    // --- 累计导入列（列设置动态化）---
    case 'columns:list':
      return { columns: getImportColumns(), hidden: getHiddenColumns() };
    // 字段重命名（仅中文名，英文字段名不可改）
    case 'field:rename': {
      const field = String(p.field || '').trim();
      const title = String(p.title || '').trim();
      if (!field) throw new Error('缺少字段名');
      if (!title) throw new Error('字段中文名不能为空');
      // 中文名唯一性：不允许与其他字段重名
      const allTitles = getAllFieldTitleMap();
      if (allTitles[title] && allTitles[title] !== field) throw new Error('字段中文名「' + title + '」已被其他字段使用，不可重复');
      const titles = getCustomFieldTitles();
      titles[field] = title;
      setSetting('custom_field_titles', JSON.stringify(titles));
      const cols = getImportColumns();
      const col = cols.find(c => c.field === field);
      if (col) { col.title = title; setSetting('imported_columns', JSON.stringify(cols)); }
      return { ok: true, titles };
    }
    case 'field:titles':
      return { titles: getCustomFieldTitles() };
    // 手动设置字段类型（range/enum/text）
    case 'columns:setType': {
      const cols = getImportColumns();
      const col = cols.find(c => c.field === p.field);
      if (!col) throw new Error('字段不存在');
      if (!['range', 'enum', 'text'].includes(p.type)) throw new Error('无效类型');
      col.type = p.type;
      setSetting('imported_columns', JSON.stringify(cols));
      return { columns: cols };
    }
    // 获取某字段的枚举选项（去重值列表）
    case 'columns:options':
      return { field: p.field, options: getColumnOptions(p.field) };
    // 手动新增业务列（我的出价/匹配方式/所属计划等，复用自定义字段机制）
    case 'columns:addCustom': {
      const name = String(p.name || '').trim();
      if (!name) throw new Error('列名不能为空');
      const r = addCustomField(name);
      // 同步进 imported_columns（默认 text 类型，用户可在列设置中改）
      const cols = getImportColumns();
      const titles = getCustomFieldTitles();
      if (!cols.find(c => c.field === r.field)) {
        cols.push({ field: r.field, title: name, type: 'text' });
        setSetting('imported_columns', JSON.stringify(cols));
      }
      return { ok: true, field: r.field, title: titles[r.field] || name, existed: r.existed, columns: cols };
    }
    // 表面删除数据列：加入 hidden_columns + 从 imported_columns 移除 + 清空三表数据
    // 映射名（custom_fields/custom_field_titles）和数据库表列永久保留，重新导入同名列自动映射到同一字段
    case 'columns:delete': {
      const field = String(p.field || '').trim();
      if (!field) throw new Error('缺少字段名');
      if (!/^[a-z_][a-z0-9_]*$/.test(field)) throw new Error('非法字段名格式');
      if (CORE_SYS_FIELDS.has(field)) throw new Error('核心系统字段「' + field + '」不允许删除');
      // 1. 从 imported_columns 移除（前端不再显示）
      const cols = getImportColumns().filter(c => c.field !== field);
      setSetting('imported_columns', JSON.stringify(cols));
      // 2. 加入 hidden_columns（表面删除标记）
      const hidden = getHiddenColumns();
      if (!hidden.includes(field)) { hidden.push(field); setHiddenColumns(hidden); }
      // 3. 清空三表该列数据（数据删除，表列结构保留）
      let cleared = [];
      for (const table of ['staging', 'keywords', 'excluded_keywords']) {
        try {
          db.exec(`UPDATE ${table} SET "${field}" = ''`);
          cleared.push(table);
        } catch (e) {
          if (!/no such column/i.test(e.message)) throw e;
        }
      }
      // 4. 映射名/表列永久保留：custom_fields / custom_field_titles / 数据库列均不动
      return { ok: true, field, cleared, columns: cols };
    }
    // 恢复隐藏列：从 hidden_columns 移除，重新加入 imported_columns
    case 'columns:restore': {
      const field = String(p.field || '').trim();
      if (!field) throw new Error('缺少字段名');
      const hidden = getHiddenColumns().filter(f => f !== field);
      setHiddenColumns(hidden);
      // 重新加入 imported_columns（标题从映射取，类型默认 range）
      const cols = getImportColumns();
      if (!cols.find(c => c.field === field)) {
        const titles = getCustomFieldTitles();
        const custom = getCustomFields();
        let title = titles[field] || getFieldTitle(field) || field;
        let type = 'range';
        // 标准数据字段标题预设
        const STD_DATA_TITLES = { competition: '竞争指数', search_index: '月均搜索指数', bid: '市场出价', tags: '推荐标签', source_type: '来源类型', source_file: '来源文件', source_platform: '来源平台', note: '备注' };
        if (STD_DATA_TITLES[field]) title = STD_DATA_TITLES[field];
        cols.push({ field, title, type });
        setSetting('imported_columns', JSON.stringify(cols));
      }
      return { ok: true, field, columns: cols };
    }
    // 表头管理设置：是否允许导入时自动添加新表头为数据列
    case 'columns:getSettings': {
      return { autoAdd: getSetting('auto_add_import_column', '1') === '1' };
    }
    case 'columns:setSettings': {
      if (typeof p.autoAdd === 'boolean') setSetting('auto_add_import_column', p.autoAdd ? '1' : '0');
      return { ok: true, autoAdd: getSetting('auto_add_import_column', '1') === '1' };
    }
    // 批量设置字段值（自定义业务列批量改值）
    case 'keywords:setField': {
      if (!Array.isArray(p.ids) || !p.ids.length) throw new Error('未选择任何关键词');
      const field = String(p.field || '').trim();
      if (!field) throw new Error('未指定字段');
      if (!/^[a-z_][a-z0-9_]*$/.test(field)) throw new Error('非法字段名格式');
      const kwCols = getTableColumns('keywords');
      if (!kwCols.includes(field)) throw new Error('字段 ' + field + ' 不存在');
      const val = String(p.value != null ? p.value : '');
      const ph = p.ids.map(() => '?').join(',');
      db.prepare(`UPDATE keywords SET "${field}" = ?, updated_at = unixepoch() WHERE id IN (${ph})`).run(val, ...p.ids);
      return { ok: true, count: p.ids.length };
    }
    // --- 已入库关键词词库管理 ---
    case 'library:list': {
      const libs = getLibraries();
      const counts = {};
      const cats = getLibCategories();
      for (const lib of libs) {
        counts[lib] = db.prepare('SELECT COUNT(*) AS c FROM keywords WHERE library = ? AND status = 1').get(lib).c;
      }
      return { libraries: libs, counts, categories: cats };
    }
    case 'library:add':
      return { libraries: addLibrary(p.name), added: String(p.name || '').trim() };
    case 'library:delete':
      return { libraries: deleteLibrary(p.name) };
    // --- 词库类目管理 ---
    case 'library:cat:add':
      return { categories: addLibCategory(p.library, p.name) };
    case 'library:cat:delete':
      return { categories: deleteLibCategory(p.library, p.name) };
    // --- 暂存导出（下载筛选好的保留词）---
    case 'staging:export': {
      const { where, params } = buildStagingWhere({ ...p, excluded: '0' });
      const rows = db.prepare(`SELECT * FROM staging ${where} ORDER BY search_index DESC`).all(...params);
      const colCfg = getExportColumns(p, [
        { field: 'keyword', title: '关键词' }, { field: 'competition', title: '竞争指数' },
        { field: 'search_index', title: '月均搜索指数' }, { field: 'bid', title: '市场出价' },
        { field: 'tags', title: '推荐标签' }, { field: 'source_type', title: '来源类型' }
      ]);
      const lines = ['\uFEFF' + colCfg.map(c => csvCell(c.title)).join(',')];
      for (const r of rows) {
        const cells = colCfg.map(c => {
          let v = r[c.field];
          if (c.field === 'tags') { try { v = JSON.parse(v || '[]').join('|'); } catch { v = ''; } }
          return csvCell(v);
        });
        lines.push(cells.join(','));
      }
      return { csv: lines.join('\r\n'), count: rows.length };
    }
    // --- 暂存单条/多条入库 ---
    case 'staging:promoteIds': {
      if (!Array.isArray(p.ids) || !p.ids.length) throw new Error('未选择任何关键词');
      const library = String(p.library || '').trim();
      if (!library) throw new Error('请选择要入库的词库');
      const category = String(p.category || '').trim();
      if (!category) throw new Error('关键词必须放在类目下，请选择或新建类目');
      const ph = p.ids.map(() => '?').join(',');
      const r = db.prepare(promoteSql('id IN (' + ph + ')', library, category)).run(...p.ids);
      // P6: 入库后重算过滤
      const rc = await recomputeExcluded();
      return { ok: true, promoted: r.changes, skipped: p.ids.length - r.changes, transferred: rc.transferred };
    }
    // --- 暂存单条/多条手动排除/恢复 ---
    case 'staging:markExcluded': {
      if (!Array.isArray(p.ids) || !p.ids.length) throw new Error('未选择任何关键词');
      const ph = p.ids.map(() => '?').join(',');
      if (p.excluded) {
        db.prepare(`UPDATE staging SET is_excluded = 1, exclude_reason = ? WHERE id IN (${ph})`).run('manual|手动标记', ...p.ids);
      } else {
        db.prepare(`UPDATE staging SET is_excluded = 0, exclude_reason = '' WHERE id IN (${ph})`).run(...p.ids);
      }
      return { ok: true };
    }
    // --- 关键词备注（单条 id 或批量 ids）---
    case 'keywords:note': {
      if (Array.isArray(p.ids) && p.ids.length) {
        const ph = p.ids.map(() => '?').join(',');
        db.prepare(`UPDATE keywords SET note = ?, updated_at = unixepoch() WHERE id IN (${ph})`).run(p.note || '', ...p.ids);
        return { ok: true, count: p.ids.length };
      }
      const id = parseInt(p.id);
      if (!id) throw new Error('缺少关键词ID');
      db.prepare('UPDATE keywords SET note = ?, updated_at = unixepoch() WHERE id = ?').run(p.note || '', id);
      return { ok: true };
    }
    // --- 批量打标签（mode: add 追加 / remove 移除）---
    case 'keywords:tag': {
      if (!Array.isArray(p.ids) || !p.ids.length) throw new Error('未选择任何关键词');
      const tags = String(p.tags || '').split(/[,，|、]/).map(t => t.trim()).filter(Boolean);
      if (!tags.length) throw new Error('未输入有效标签');
      const mode = p.mode === 'remove' ? 'remove' : 'add';
      const ph = p.ids.map(() => '?').join(',');
      const rows = db.prepare(`SELECT id, tags FROM keywords WHERE id IN (${ph})`).all(...p.ids);
      const upd = db.prepare('UPDATE keywords SET tags = ?, updated_at = unixepoch() WHERE id = ?');
      for (const r of rows) {
        let cur; try { cur = JSON.parse(r.tags || '[]'); } catch { cur = []; }
        const next = mode === 'add' ? [...new Set([...cur, ...tags])] : cur.filter(t => !tags.includes(t));
        upd.run(JSON.stringify(next), r.id);
      }
      return { ok: true, count: rows.length };
    }
    // --- 关键词移动（词库/类目）---
    case 'keywords:move': {
      // 类目级迁移：fromLibrary[+fromCategory] → library+category（目标类目必填，关键词必须放在类目下）
      // fromCategory 空/缺省=整库迁移；支持同库类目间迁移
      if (p.fromLibrary) {
        const fromLib = String(p.fromLibrary);
        const toLib = String(p.library || '');
        const cat = String(p.category || '').trim();
        const hasFromCat = p.fromCategory !== undefined && p.fromCategory !== null && String(p.fromCategory) !== '';
        const fromCat = hasFromCat ? String(p.fromCategory) : '';
        if (!toLib) throw new Error('未指定目标词库');
        if (!cat) throw new Error('关键词必须放在类目下，请选择或新建目标类目');
        if (fromLib === toLib && fromCat === cat) throw new Error('源类目与目标类目相同');
        // 注册目标类目
        const kwCats = getLibCategories();
        if (!kwCats[toLib]) kwCats[toLib] = [];
        if (!kwCats[toLib].includes(cat)) kwCats[toLib].push(cat);
        setSetting('kw_lib_categories', JSON.stringify(kwCats));
        const r = hasFromCat
          ? db.prepare('UPDATE keywords SET library = ?, category = ?, updated_at = unixepoch() WHERE library = ? AND category = ? AND status = 1').run(toLib, cat, fromLib, fromCat)
          : db.prepare('UPDATE keywords SET library = ?, category = ?, updated_at = unixepoch() WHERE library = ? AND status = 1').run(toLib, cat, fromLib);
        return { ok: true, moved: r.changes };
      }
      // 按ids移动（原有逻辑）
      if (!Array.isArray(p.ids) || !p.ids.length) throw new Error('未选择任何关键词');
      const ph = p.ids.map(() => '?').join(',');
      const sets = []; const params = [];
      if (p.library) { sets.push('library = ?'); params.push(p.library); }
      if (p.category !== undefined) { sets.push('category = ?'); params.push(String(p.category || '')); }
      if (!sets.length) throw new Error('未指定移动目标');
      sets.push('updated_at = unixepoch()');
      db.prepare(`UPDATE keywords SET ${sets.join(', ')} WHERE id IN (${ph})`).run(...params, ...p.ids);
      return { ok: true };
    }
    // --- 跨库去重检测（找出在多个词库中出现的关键词）---
    case 'keywords:dedupCheck': {
      const rows = db.prepare(`
        SELECT keyword, keyword_lower, COUNT(DISTINCT library) AS lib_count,
               GROUP_CONCAT(DISTINCT library) AS libs
        FROM keywords WHERE status = 1
        GROUP BY keyword_lower HAVING lib_count > 1
        ORDER BY lib_count DESC, keyword
        LIMIT 1000
      `).all();
      // 每个重复词的详细分布（id 列表，供清理用）
      const details = rows.length ? db.prepare(`
        SELECT keyword_lower, library, GROUP_CONCAT(id) AS ids
        FROM keywords WHERE status = 1 AND keyword_lower IN (${rows.map(() => '?').join(',')})
        GROUP BY keyword_lower, library
      `).all(...rows.map(r => r.keyword_lower)) : [];
      const map = {};
      details.forEach(d => { if (!map[d.keyword_lower]) map[d.keyword_lower] = []; map[d.keyword_lower].push({ library: d.library, ids: d.ids.split(',').map(Number) }); });
      rows.forEach(r => { r.dist = map[r.keyword_lower] || []; });
      const dupWordCount = rows.length;
      const dupRowCount = rows.reduce((s, r) => s + r.dist.reduce((ss, d) => ss + d.ids.length, 0), 0);
      return { rows, dupWordCount, dupRowCount };
    }
    // --- 跨库去重清理（保留指定库，删除其他库中的重复词）---
    case 'keywords:dedupClean': {
      const keepLib = String(p.keep_library || '').trim();
      if (!keepLib) throw new Error('请指定要保留的词库');
      const dupRows = db.prepare(`
        SELECT keyword_lower FROM keywords WHERE status = 1
        GROUP BY keyword_lower HAVING COUNT(DISTINCT library) > 1
      `).all();
      if (!dupRows.length) return { ok: true, deleted: 0 };
      const lowers = dupRows.map(r => r.keyword_lower);
      const ph = lowers.map(() => '?').join(',');
      // 删除：重复词中 library != keepLib 的行
      const r = db.prepare(`DELETE FROM keywords WHERE status = 1 AND keyword_lower IN (${ph}) AND library != ?`).run(...lowers, keepLib);
      return { ok: true, deleted: r.changes };
    }
    // --- 库间对比（A独有 / B独有 / 共有）---
    case 'keywords:compareLibs': {
      const libA = String(p.libA || '').trim();
      const libB = String(p.libB || '').trim();
      if (!libA || !libB) throw new Error('请选择两个词库进行对比');
      if (libA === libB) throw new Error('请选择两个不同的词库');
      const LIMIT = 500;
      const onlyA = db.prepare(`SELECT keyword FROM keywords WHERE status = 1 AND library = ? AND keyword_lower NOT IN (SELECT keyword_lower FROM keywords WHERE status = 1 AND library = ?) ORDER BY search_index DESC LIMIT ?`).all(libA, libB, LIMIT);
      const onlyB = db.prepare(`SELECT keyword FROM keywords WHERE status = 1 AND library = ? AND keyword_lower NOT IN (SELECT keyword_lower FROM keywords WHERE status = 1 AND library = ?) ORDER BY search_index DESC LIMIT ?`).all(libB, libA, LIMIT);
      const common = db.prepare(`SELECT keyword FROM keywords WHERE status = 1 AND library = ? AND keyword_lower IN (SELECT keyword_lower FROM keywords WHERE status = 1 AND library = ?) ORDER BY search_index DESC LIMIT ?`).all(libA, libB, LIMIT);
      const cntA = db.prepare('SELECT COUNT(*) AS c FROM keywords WHERE status = 1 AND library = ?').get(libA).c;
      const cntB = db.prepare('SELECT COUNT(*) AS c FROM keywords WHERE status = 1 AND library = ?').get(libB).c;
      return { onlyA, onlyB, common, cntA, cntB, truncated: onlyA.length >= LIMIT || onlyB.length >= LIMIT || common.length >= LIMIT };
    }
    // --- 全局搜索（跨所有词库 + 暂存区，查某词是否存在）---
    case 'search:global': {
      const kw = String(p.keyword || '').trim();
      if (!kw) return { keywords: [], staging: [] };
      const like = '%' + kw + '%';
      const keywords = db.prepare(
        'SELECT id, keyword, library, category, note, tags, competition, search_index, bid FROM keywords WHERE status = 1 AND keyword LIKE ? ORDER BY search_index DESC LIMIT 200'
      ).all(like);
      keywords.forEach(r => { try { r.tags = JSON.parse(r.tags || '[]').join(','); } catch { r.tags = ''; } });
      const staging = db.prepare(
        'SELECT id, keyword, is_excluded, exclude_reason, source_file FROM staging WHERE keyword LIKE ? LIMIT 200'
      ).all(like);
      return { keywords, staging };
    }
    // --- 导入批次管理 ---
    case 'batch:list': {
      const rows = db.prepare(`
        SELECT b.*, (SELECT COUNT(*) FROM staging s WHERE s.batch_id = b.id) AS staging_count
        FROM import_batches b ORDER BY b.id DESC LIMIT 30
      `).all();
      return { rows };
    }
    case 'batch:delete': {
      const id = parseInt(p.id);
      if (!id) throw new Error('缺少批次ID');
      db.prepare('DELETE FROM staging WHERE batch_id = ?').run(id);
      db.prepare('DELETE FROM import_batches WHERE id = ?').run(id);
      return { ok: true };
    }
    // --- 统计图表数据 ---
    case 'stats:charts': {
      const compDist = db.prepare("SELECT competition AS name, COUNT(*) AS c FROM keywords WHERE status = 1 GROUP BY competition").all();
      const searchRanges = [
        { name: '0-1000', min: 0, max: 1000 },
        { name: '1000-5000', min: 1000, max: 5000 },
        { name: '5000-1万', min: 5000, max: 10000 },
        { name: '1万-5万', min: 10000, max: 50000 },
        { name: '5万+', min: 50000, max: 999999999 }
      ];
      const searchDist = searchRanges.map(r => ({
        name: r.name,
        c: db.prepare('SELECT COUNT(*) AS c FROM keywords WHERE status = 1 AND search_index >= ? AND search_index < ?').get(r.min, r.max).c
      }));
      const bidDist = [
        { name: '0-0.5元', min: 0, max: 0.5 },
        { name: '0.5-1元', min: 0.5, max: 1 },
        { name: '1-2元', min: 1, max: 2 },
        { name: '2-5元', min: 2, max: 5 },
        { name: '5元+', min: 5, max: 999999 }
      ].map(r => ({
        name: r.name,
        c: db.prepare('SELECT COUNT(*) AS c FROM keywords WHERE status = 1 AND bid >= ? AND bid < ?').get(r.min, r.max).c
      }));
      const libDist = db.prepare("SELECT library AS name, COUNT(*) AS c FROM keywords WHERE status = 1 GROUP BY library ORDER BY c DESC").all();
      const catDist = db.prepare("SELECT category AS name, COUNT(*) AS c FROM keywords WHERE status = 1 AND category IS NOT NULL AND category != '' GROUP BY category ORDER BY c DESC LIMIT 20").all();
      return { compDist, searchDist, bidDist, libDist, catDist };
    }

    // ===== 效果数据回填（直通车实际数据导入，按词匹配对比） =====
    case 'effect:import': {
      // 直通车报表常见列名 → 字段映射（支持多种写法）
      const COL_MAP = [
        { field: 'keyword', names: ['关键词', 'keyword', '词'] },
        { field: 'impressions', names: ['展现量', '展现', 'impressions', 'impression'] },
        { field: 'clicks', names: ['点击量', '点击次数', '点击', 'clicks', 'click'] },
        { field: 'cost', names: ['花费', '总花费', '消耗', 'cost'] },
        { field: 'cpc', names: ['平均点击花费', 'cpc', 'ppc'] },
        { field: 'orders', names: ['成交笔数', '订单数', '成交订单', 'orders', 'order_count'] },
        { field: 'gmv', names: ['成交金额', '销售额', 'gmv', 'sales'] },
        { field: 'roi', names: ['投入产出比', 'roi', 'roas'] },
      ];
      const toNum = v => {
        if (v == null) return 0;
        const s = String(v).replace(/[,，¥$%]/g, '').trim();
        const n = parseFloat(s);
        return isNaN(n) ? 0 : n;
      };
      let total = 0, matched = 0, unmatched = 0, skippedNoKw = 0;
      const files = p.files || [];
      const getKwId = db.prepare('SELECT id FROM keywords WHERE keyword_lower = ?');
      const upsert = db.prepare(`INSERT INTO effect_data(keyword_id, keyword, keyword_lower, impressions, clicks, cost, cpc, orders, gmv, roi, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch())
        ON CONFLICT(keyword_lower) DO UPDATE SET
          keyword_id = excluded.keyword_id, impressions = excluded.impressions, clicks = excluded.clicks,
          cost = excluded.cost, cpc = excluded.cpc, orders = excluded.orders, gmv = excluded.gmv, roi = excluded.roi, updated_at = unixepoch()`);
      const txEffectImport = db.transaction(() => {
      for (const f of files) {
        const parsed = f.excel ? parseExcel(f.excel) : parseCSV(f.content || '');
        if (!parsed) continue;
        // 自动匹配列名
        const colIdx = {};
        for (const cm of COL_MAP) {
          for (const h of parsed.headers) {
            const hl = h.toLowerCase().replace(/\s+/g, '');
            if (cm.names.some(n => hl === n.toLowerCase() || hl.includes(n.toLowerCase()))) {
              if (colIdx[cm.field] == null) colIdx[cm.field] = parsed.headers.indexOf(h);
              break;
            }
          }
        }
        if (colIdx.keyword == null) continue; // 没有关键词列，跳过该文件
        for (const row of parsed.rows) {
          const kw = cleanKeyword(row[parsed.headers[colIdx.keyword]] || '');
          if (!kw) { skippedNoKw++; continue; }
          const kwl = kw.toLowerCase();
          const kwRow = getKwId.get(kwl);
          const kid = kwRow ? kwRow.id : 0;
          if (kid) matched++; else unmatched++;
          total++;
          upsert.run(kid, kw, kwl,
            colIdx.impressions != null ? toNum(row[parsed.headers[colIdx.impressions]]) : 0,
            colIdx.clicks != null ? toNum(row[parsed.headers[colIdx.clicks]]) : 0,
            colIdx.cost != null ? toNum(row[parsed.headers[colIdx.cost]]) : 0,
            colIdx.cpc != null ? toNum(row[parsed.headers[colIdx.cpc]]) : 0,
            colIdx.orders != null ? toNum(row[parsed.headers[colIdx.orders]]) : 0,
            colIdx.gmv != null ? toNum(row[parsed.headers[colIdx.gmv]]) : 0,
            colIdx.roi != null ? toNum(row[parsed.headers[colIdx.roi]]) : 0
          );
        }
      }
      });
      txEffectImport();
      return { ok: true, total, matched, unmatched, skippedNoKw };
    }
    case 'effect:list': {
      const page = Math.max(1, p.page || 1);
      const limit = Math.min(500, Math.max(1, p.limit || 50));
      const offset = (page - 1) * limit;
      const where = p.matched_only ? 'WHERE e.keyword_id > 0' : '';
      const total = db.prepare(`SELECT COUNT(*) AS c FROM effect_data e ${where}`).get().c;
      const rows = db.prepare(`SELECT e.*, k.search_index, k.bid, k.competition, k.library
        FROM effect_data e LEFT JOIN keywords k ON e.keyword_id = k.id
        ${where} ORDER BY e.cost DESC LIMIT ? OFFSET ?`).all(limit, offset);
      return { rows, total, page, pageSize: limit };
    }
    case 'effect:stats': {
      const r = db.prepare(`SELECT COUNT(*) AS total,
        SUM(CASE WHEN keyword_id > 0 THEN 1 ELSE 0 END) AS matched,
        COALESCE(SUM(impressions),0) AS impressions,
        COALESCE(SUM(clicks),0) AS clicks,
        COALESCE(SUM(cost),0) AS cost,
        COALESCE(SUM(orders),0) AS orders,
        COALESCE(SUM(gmv),0) AS gmv
        FROM effect_data`).get();
      r.ctr = r.impressions ? (r.clicks / r.impressions * 100) : 0;
      r.avg_roi = r.cost ? (r.gmv / r.cost) : 0;
      r.cpc = r.clicks ? (r.cost / r.clicks) : 0;
      r.cv = r.clicks ? (r.orders / r.clicks * 100) : 0;
      return r;
    }
    case 'effect:clear': {
      db.prepare('DELETE FROM effect_data').run();
      return { ok: true };
    }

    default:
      throw new Error('未知操作: ' + action);
  }
}

// ===== 关闭/检查点（备份恢复用）=====
function checkpoint() {
  if (db) { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* 忽略 */ } }
}
function close() {
  if (db) { checkpoint(); try { db.close(); } catch { /* 忽略 */ } db = null; }
}

module.exports = { init, handleAPI, checkpoint, close, initMatchWorker, closeMatchWorker, getSetting };