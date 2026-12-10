// ============================================================
// 小马过河关键词管理器 - 数据库模块 (Rust/Tauri 版)
// 对应 Electron 版 db.js，1:1 功能复刻
// ============================================================
use rusqlite::{Connection, params};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use crate::matcher::MatchEngine;
use crate::pinyin;

pub struct Db {
    pub conn: Mutex<Connection>,
    pub engine: Mutex<Option<MatchEngine>>,
    pub engine_dirty: Mutex<bool>,
    pub recompute_lock: Mutex<()>,
    pub data_dir: PathBuf,
}

// 核心系统字段：不可删除/隐藏
pub const CORE_SYS_FIELDS: &[&str] = &[
    "id", "keyword", "keyword_lower", "library", "category", "created_at",
    "status", "updated_at", "is_excluded", "exclude_reason", "batch_id",
    "word", "word_lower",
];

// 保留字段名（不允许自定义字段使用）
pub const RESERVED_FIELDS: &[&str] = &[
    "id", "keyword", "keyword_lower", "competition", "search_index", "bid",
    "tags", "source_type", "source_file", "note", "status", "created_at",
    "updated_at", "is_excluded", "exclude_reason", "batch_id", "word",
    "word_lower", "category", "name", "columns", "value", "key",
    "file_name", "file_format", "total_rows", "imported_at",
];

// 默认过滤词（首次启动初始化，打包版跳过）
const DEFAULT_FILTERS_INFO: &str = "怎么洗,洗固色,洗了,洗完,洗衣机,洗出来,洗不掉,洗后,需要洗,第一次,多久洗,掉色,固色,缩水,染色,起球,发硬,变硬,怪味,油渍,油污,污渍,修补,缝补,磨破,改造,改短,改腰,改大,改小,改裙,改包,收纳,画法,养牛,烘干,扣子,拉链,裤脚太长,拖地,腰围大,腰大了,腰小了,卡裆,鼓包,三角区,外翻,下滑,褪色,泛白,废物利用,破了,怎么补,补无痕,发黄,起皱,裤裆,裆部,破损,越穿越,洗得,拆卸,塞到,塞进,扎进,用洗衣机,洗一次,洗几次,新买的";
const DEFAULT_FILTERS_BRAND: &str = "优衣库,uniqlo,李维斯,levis,lee,zara,香奈儿,chanel,ck,calvinklein,misssixty,逸阳,克罗心,chromehearts,acne,acnestudios,moco,ur,bm,brandy,lv,louisvuitton,路易威登,diesel,mother,gucci,古驰,dior,迪奥,prada,普拉达,miumiu,ysl,圣罗兰,马吉拉,rrl,frame,toteme,therow,khaite,evisu,福神,巴黎世家,balenciaga,卡哈特,carhartt,hollister,gap,only,veromoda,森马,以纯,真维斯,太平鸟,拉夏贝尔,伊芙丽,地素,哥弟,卓雅,阿玛施,茵曼,江南布衣,jnby,之禾,cos,hm,spao,muji,无印良品,三叶草,阿迪,阿迪达斯,adidas,耐克,nike,麦檬,初语,热风,三福,celine,思琳,罗意威,loewe,亚历山大王,alexanderwang,denham,arcteryx,始祖鸟,smfk,evisu,levis501,501牛仔裤";
const DEFAULT_FILTERS_PLATFORM: &str = "拼多多,pdd,1688,淘宝,pxx,闲鱼,微店,唯品会,拼夕夕,桑坡";
const DEFAULT_FILTERS_MALE: &str = "男生,男士,男童,男孩,男装,男款,裤男,牛仔裤男,穿搭男,男推荐,推荐男,搭配男,配男,男鞋,男裤,男牛仔裤";
const DEFAULT_FILTERS_KID: &str = "儿童,女童,男童,宝宝,婴儿,孕妇,小孩,少年,童装,童裤,中大童,小童,幼童,女童牛仔裤";
const DEFAULT_FILTERS_QUERY: &str = "怎么,为什么,什么意思,是什么,有什么,区别,多久,还是买,还是穿,好不好,能不能,有必要,需要吗,可以吗,会缩水,能改吗,哪种,哪个好,哪些,除了,还能买什么,可以穿什么,买什么,不穿,穿什么";

impl Db {
    /// 初始化数据库（data_dir 由主进程指定，打包后放 exe 同级）
    pub fn init(data_dir: &Path, skip_defaults: bool) -> Result<Self, String> {
        std::fs::create_dir_all(data_dir).map_err(|e| format!("创建数据目录失败: {}", e))?;
        let db_path = data_dir.join("keywords.db");
        let conn = Connection::open(&db_path).map_err(|e| format!("打开数据库失败: {}", e))?;

        // PRAGMA 调优（与 Electron 版一致）
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA cache_size = -16000;
             PRAGMA temp_store = MEMORY;"
        ).map_err(|e| format!("PRAGMA 设置失败: {}", e))?;

        // ===== 建表（面向大数据量设计，与 Electron 版 schema 一致）=====
        conn.execute_batch(r#"
            CREATE TABLE IF NOT EXISTS filter_words (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              word TEXT NOT NULL, word_lower TEXT NOT NULL,
              category TEXT NOT NULL DEFAULT 'custom', note TEXT DEFAULT '',
              library TEXT DEFAULT '通用词库',
              created_at INTEGER DEFAULT (unixepoch()),
              UNIQUE(word_lower)
            );
            CREATE INDEX IF NOT EXISTS idx_fw_cat ON filter_words(category);
            CREATE INDEX IF NOT EXISTS idx_fw_lib_cat ON filter_words(library, category);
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
            CREATE INDEX IF NOT EXISTS idx_kw_lib ON keywords(library);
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
              click_rate REAL DEFAULT 0,
              cpm REAL DEFAULT 0,
              fav INTEGER DEFAULT 0,
              cart INTEGER DEFAULT 0,
              updated_at INTEGER DEFAULT (unixepoch())
            );
            CREATE INDEX IF NOT EXISTS idx_eff_kwid ON effect_data(keyword_id);
            CREATE TABLE IF NOT EXISTS keyword_trash (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              keyword TEXT NOT NULL, keyword_lower TEXT NOT NULL,
              competition TEXT DEFAULT '', search_index INTEGER DEFAULT 0, bid REAL DEFAULT 0,
              tags TEXT DEFAULT '[]', source_type TEXT DEFAULT '', source_file TEXT DEFAULT '', source_platform TEXT DEFAULT '',
              note TEXT DEFAULT '', status INTEGER DEFAULT 1,
              library TEXT DEFAULT '通用库', category TEXT DEFAULT '',
              exempt_exclude INTEGER DEFAULT 0,
              created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0,
              deleted_at INTEGER DEFAULT (unixepoch())
            );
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
        "#).map_err(|e| format!("建表失败: {}", e))?;

        // 云端同步元数据表 + 变更捕获触发器（模块1：本地侧基础设施）
        // 幂等操作，已有库升级时会自动补齐新表与触发器
        crate::sync::init_sync_schema(&conn)?;

        // 效果数据表新增列迁移（直通车报表扩展字段，旧库升级时补充列，已存在则忽略）
        let _ = conn.execute("ALTER TABLE effect_data ADD COLUMN click_rate REAL DEFAULT 0", []);
        let _ = conn.execute("ALTER TABLE effect_data ADD COLUMN cpm REAL DEFAULT 0", []);
        let _ = conn.execute("ALTER TABLE effect_data ADD COLUMN fav INTEGER DEFAULT 0", []);
        let _ = conn.execute("ALTER TABLE effect_data ADD COLUMN cart INTEGER DEFAULT 0", []);

        // FTS5 同步触发器
        conn.execute_batch(r#"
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
        "#).map_err(|e| format!("创建FTS触发器失败: {}", e))?;

        // ===== 旧库迁移（兼容 Electron 版数据库）=====
        Self::run_migrations(&conn)?;

        // 初始化默认词库列表
        if Self::get_setting_conn(&conn, "kw_libraries", "").is_none() {
            Self::set_setting_conn(&conn, "kw_libraries", r#"["通用库"]"#);
        }
        // 打包版跳过预设过滤词初始化（用户自定义数据从零开始）；开发版保留预设便于测试
        if !skip_defaults {
            Self::init_default_filters(&conn);
        }
        Self::init_default_models(&conn);

        // 同步 filter_words 实际类目到 filter_categories 注册表
        let _ = conn.execute(
            "INSERT OR IGNORE INTO filter_categories(library, category, sort_order) SELECT DISTINCT library, category, 99 FROM filter_words",
            [],
        );

        // 旧库迁移：过滤词全局唯一（word_lower），清理跨分类/跨词库重复词后建唯一索引
        Self::cleanup_duplicate_filter_words(&conn);

        let db = Db {
            conn: Mutex::new(conn),
            engine: Mutex::new(None),
            engine_dirty: Mutex::new(true),
            recompute_lock: Mutex::new(()),
            data_dir: data_dir.to_path_buf(),
        };

        // 启动自动备份（每日首启1份，按保留天数清理）
        db.auto_backup();

        // 迁移自定义字段中文标题（需 Db 已构造）
        db.migrate_custom_field_titles();

        Ok(db)
    }

    /// 旧库迁移逻辑（兼容从 Electron 版迁移过来的数据库）
    fn run_migrations(conn: &Connection) -> Result<(), String> {
        // 1. FTS5 分词器迁移：unicode61 → trigram
        let tok: Option<String> = conn.query_row(
            "SELECT v FROM keywords_fts_config WHERE k = 'tokenizer'",
            [], |row| row.get(0),
        ).ok();
        if let Some(tok) = tok {
            if !tok.contains("trigram") {
                conn.execute_batch(
                    "DROP TABLE keywords_fts;
                     CREATE VIRTUAL TABLE keywords_fts USING fts5(keyword, content='keywords', content_rowid='id', tokenize='trigram');
                     INSERT INTO keywords_fts(rowid, keyword) SELECT id, keyword FROM keywords;"
                ).map_err(|e| format!("FTS迁移失败: {}", e))?;
            }
        }

        // 2. staging/keywords 表新增 source_platform 列
        for t in ["staging", "keywords"] {
            let _ = conn.execute(&format!("ALTER TABLE {} ADD COLUMN source_platform TEXT DEFAULT ''", t), []);
        }

        // 3. keywords 表新增 library/category/exempt_exclude 列
        let _ = conn.execute("ALTER TABLE keywords ADD COLUMN library TEXT DEFAULT '通用库'", []);
        let _ = conn.execute("ALTER TABLE keywords ADD COLUMN category TEXT DEFAULT ''", []);
        let _ = conn.execute("ALTER TABLE keywords ADD COLUMN exempt_exclude INTEGER DEFAULT 0", []);

        // 4. keywords 表唯一约束升级: (keyword_lower) → (keyword_lower, library)
        Self::migrate_keywords_unique(conn)?;

        // 5. excluded_keywords 表唯一约束升级
        Self::migrate_excluded_unique(conn)?;

        // 6. excluded_keywords 表同步 keywords 的自定义字段列
        Self::sync_excluded_columns(conn)?;

        // 7. filter_words 加 library 列
        let _ = conn.execute("ALTER TABLE filter_words ADD COLUMN library TEXT DEFAULT '通用词库'", []);

        // 8. 初始化过滤词库列表
        if Self::get_setting_conn(conn, "filter_libraries", "").is_none() {
            Self::set_setting_conn(conn, "filter_libraries", r#"["通用词库","行业词库"]"#);
        }

        // 9. 类目注册表初始化（旧库迁移：行业类目→filter_categories + 通用词库默认类目）
        if Self::get_setting_conn(conn, "filter_cats_migrated", "").is_none() {
            let mut stmt = conn.prepare("SELECT name FROM industry_categories").map_err(|e| e.to_string())?;
            let inds: Vec<String> = stmt.query_map([], |row| row.get(0)).map_err(|e| e.to_string())?
                .filter_map(|r| r.ok()).collect();
            for name in &inds {
                let _ = conn.execute("INSERT OR IGNORE INTO filter_categories(library, category, sort_order) VALUES('行业词库', ?, 0)", params![name]);
            }
            for (i, c) in ["info", "platform", "male", "kid", "query", "brand", "custom"].iter().enumerate() {
                let _ = conn.execute("INSERT OR IGNORE INTO filter_categories(library, category, sort_order) VALUES('通用词库', ?, ?)", params![c, i as i64]);
            }
            Self::set_setting_conn(conn, "filter_cats_migrated", "1");
        }

        Ok(())
    }

    /// keywords 表唯一约束升级: (keyword_lower) → (keyword_lower, library)
    fn migrate_keywords_unique(conn: &Connection) -> Result<(), String> {
        let tbl_sql: Option<String> = conn.query_row(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='keywords'",
            [], |row| row.get(0),
        ).ok();
        if let Some(sql) = tbl_sql {
            // 检查是否是旧约束（只有 keyword_lower 唯一，没有 library 组合）
            let has_old = regex_like_check(&sql, "UNIQUE\\s*\\(\\s*keyword_lower\\s*\\)") 
                && !regex_like_check(&sql, "keyword_lower\\s*,\\s*library");
            if has_old {
                let old_cols = Self::get_table_columns_conn(conn, "keywords");
                conn.execute_batch("DROP TABLE IF EXISTS keywords_fts;").map_err(|e| e.to_string())?;
                conn.execute_batch(r#"
                    CREATE TABLE keywords_new (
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
                "#).map_err(|e| format!("创建keywords_new失败: {}", e))?;
                // 同步旧表的自定义字段列
                let new_cols = Self::get_table_columns_conn(conn, "keywords_new");
                for c in &old_cols {
                    if !new_cols.contains(c) {
                        let _ = conn.execute(&format!("ALTER TABLE keywords_new ADD COLUMN {} TEXT DEFAULT ''", c), []);
                    }
                }
                // 复制数据（两表共有列）
                let final_cols: Vec<&String> = new_cols.iter().filter(|c| old_cols.contains(c)).collect();
                let col_list = final_cols.iter().map(|c| c.as_str()).collect::<Vec<_>>().join(", ");
                conn.execute(&format!("INSERT INTO keywords_new({}) SELECT {} FROM keywords", col_list, col_list), [])
                    .map_err(|e| format!("复制keywords数据失败: {}", e))?;
                conn.execute_batch("DROP TABLE keywords; ALTER TABLE keywords_new RENAME TO keywords;")
                    .map_err(|e| format!("重命名keywords失败: {}", e))?;
                // 重建索引
                conn.execute_batch(r#"
                    CREATE INDEX IF NOT EXISTS idx_kw_search ON keywords(search_index DESC);
                    CREATE INDEX IF NOT EXISTS idx_kw_bid ON keywords(bid);
                    CREATE INDEX IF NOT EXISTS idx_kw_comp ON keywords(competition);
                    CREATE INDEX IF NOT EXISTS idx_kw_status ON keywords(status);
                    CREATE INDEX IF NOT EXISTS idx_kw_created ON keywords(created_at DESC);
                    CREATE INDEX IF NOT EXISTS idx_kw_lib ON keywords(library);
                "#).map_err(|e| e.to_string())?;
                // 重建 FTS 表 + 数据 + 触发器
                conn.execute_batch(r#"
                    CREATE VIRTUAL TABLE IF NOT EXISTS keywords_fts USING fts5(keyword, content='keywords', content_rowid='id', tokenize='trigram');
                    INSERT INTO keywords_fts(rowid, keyword) SELECT id, keyword FROM keywords;
                    CREATE TRIGGER IF NOT EXISTS kw_ai AFTER INSERT ON keywords BEGIN INSERT INTO keywords_fts(rowid, keyword) VALUES (new.id, new.keyword); END;
                    CREATE TRIGGER IF NOT EXISTS kw_ad AFTER DELETE ON keywords BEGIN INSERT INTO keywords_fts(keywords_fts, rowid, keyword) VALUES('delete', old.id, old.keyword); END;
                    CREATE TRIGGER IF NOT EXISTS kw_aud AFTER UPDATE ON keywords BEGIN INSERT INTO keywords_fts(keywords_fts, rowid, keyword) VALUES('delete', old.id, old.keyword); INSERT INTO keywords_fts(rowid, keyword) VALUES (new.id, new.keyword); END;
                "#).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    /// excluded_keywords 表唯一约束升级: (keyword_lower) → (keyword_lower, library)
    fn migrate_excluded_unique(conn: &Connection) -> Result<(), String> {
        let tbl_sql: Option<String> = conn.query_row(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='excluded_keywords'",
            [], |row| row.get(0),
        ).ok();
        if let Some(sql) = tbl_sql {
            let has_old = regex_like_check(&sql, "keyword_lower\\s+TEXT\\s+NOT\\s+NULL\\s+UNIQUE");
            if has_old {
                let old_cols = Self::get_table_columns_conn(conn, "excluded_keywords");
                conn.execute_batch(r#"
                    CREATE TABLE excluded_kw_new (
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
                "#).map_err(|e| format!("创建excluded_kw_new失败: {}", e))?;
                let new_cols = Self::get_table_columns_conn(conn, "excluded_kw_new");
                for c in &old_cols {
                    if !new_cols.contains(c) {
                        let _ = conn.execute(&format!("ALTER TABLE excluded_kw_new ADD COLUMN {} TEXT DEFAULT ''", c), []);
                    }
                }
                let final_cols: Vec<&String> = new_cols.iter().filter(|c| old_cols.contains(c)).collect();
                let col_list = final_cols.iter().map(|c| c.as_str()).collect::<Vec<_>>().join(", ");
                conn.execute(&format!("INSERT INTO excluded_kw_new({}) SELECT {} FROM excluded_keywords", col_list, col_list), [])
                    .map_err(|e| format!("复制excluded数据失败: {}", e))?;
                conn.execute_batch("DROP TABLE excluded_keywords; ALTER TABLE excluded_kw_new RENAME TO excluded_keywords;")
                    .map_err(|e| format!("重命名excluded失败: {}", e))?;
                conn.execute_batch(r#"
                    CREATE INDEX IF NOT EXISTS idx_exkw_lower ON excluded_keywords(keyword_lower);
                    CREATE INDEX IF NOT EXISTS idx_exkw_lib ON excluded_keywords(library);
                "#).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    /// excluded_keywords 表同步 keywords 的自定义字段列
    fn sync_excluded_columns(conn: &Connection) -> Result<(), String> {
        let kw_cols = Self::get_table_columns_conn(conn, "keywords");
        let ex_cols = Self::get_table_columns_conn(conn, "excluded_keywords");
        for col in &kw_cols {
            if !ex_cols.contains(col) {
                let _ = conn.execute(&format!("ALTER TABLE excluded_keywords ADD COLUMN {} TEXT DEFAULT ''", col), []);
            }
        }
        Ok(())
    }

    /// 清理跨分类重复过滤词，建全局唯一索引
    fn cleanup_duplicate_filter_words(conn: &Connection) {
        let dup_cnt: i64 = conn.query_row(
            "SELECT COUNT(*) AS c FROM filter_words WHERE id NOT IN (SELECT MIN(id) FROM filter_words GROUP BY word_lower)",
            [], |row| row.get(0),
        ).unwrap_or(0);
        if dup_cnt > 0 {
            let _ = conn.execute(
                "DELETE FROM filter_words WHERE id NOT IN (SELECT MIN(id) FROM filter_words GROUP BY word_lower)",
                [],
            );
        }
        let _ = conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_fw_word_lower ON filter_words(word_lower)", []);
    }

    // ===== 设置读写 =====
    pub fn get_setting(&self, key: &str, def: &str) -> String {
        let conn = self.conn.lock().unwrap();
        Self::get_setting_conn(&conn, key, def).unwrap_or_else(|| def.to_string())
    }
    fn get_setting_conn(conn: &Connection, key: &str, def: &str) -> Option<String> {
        conn.query_row("SELECT value FROM settings WHERE key = ?", params![key], |row| row.get(0))
            .ok()
            .or_else(|| if def.is_empty() { None } else { Some(def.to_string()) })
    }
    pub fn set_setting(&self, key: &str, value: &str) {
        let conn = self.conn.lock().unwrap();
        Self::set_setting_conn(&conn, key, value);
    }
    fn set_setting_conn(conn: &Connection, key: &str, value: &str) {
        let _ = conn.execute("INSERT OR REPLACE INTO settings(key, value) VALUES(?, ?)", params![key, value]);
    }

    // ===== 默认过滤词初始化 =====
    fn init_default_filters(conn: &Connection) {
        let cnt: i64 = conn.query_row("SELECT COUNT(*) AS c FROM filter_words", [], |row| row.get(0)).unwrap_or(0);
        if cnt == 0 {
            let cats: Vec<(&str, &str)> = vec![
                ("info", DEFAULT_FILTERS_INFO), ("platform", DEFAULT_FILTERS_PLATFORM),
                ("male", DEFAULT_FILTERS_MALE), ("kid", DEFAULT_FILTERS_KID),
                ("query", DEFAULT_FILTERS_QUERY),
            ];
            for (cat, words) in cats {
                for w in words.split(',') {
                    let t = w.trim();
                    if !t.is_empty() {
                        let _ = conn.execute(
                            "INSERT OR IGNORE INTO filter_words(word, word_lower, category, library) VALUES(?, ?, ?, '通用词库')",
                            params![t, t.to_lowercase(), cat],
                        );
                    }
                }
            }
            // 品牌词
            let brand_cnt: i64 = conn.query_row(
                "SELECT COUNT(*) AS c FROM filter_words WHERE category = 'brand'", [], |row| row.get(0),
            ).unwrap_or(0);
            if brand_cnt == 0 {
                for w in DEFAULT_FILTERS_BRAND.split(',') {
                    let t = w.trim();
                    if !t.is_empty() {
                        let _ = conn.execute(
                            "INSERT OR IGNORE INTO filter_words(word, word_lower, category, library) VALUES(?, ?, 'brand', '通用词库')",
                            params![t, t.to_lowercase()],
                        );
                    }
                }
            }
        }
    }

    // ===== 默认表头模型初始化 =====
    fn init_default_models(conn: &Connection) {
        // 迁移：旧版默认名"默认格式"改为"默认模板"
        let old_id: Option<i64> = conn.query_row(
            "SELECT id FROM header_models WHERE name = '默认格式'", [], |row| row.get(0),
        ).ok();
        if let Some(old_id) = old_id {
            let dup: Option<i64> = conn.query_row(
                "SELECT id FROM header_models WHERE name = '默认模板'", [], |row| row.get(0),
            ).ok();
            if dup.is_none() {
                let _ = conn.execute("UPDATE header_models SET name = '默认模板' WHERE id = ?", params![old_id]);
            }
        }
        let cnt: i64 = conn.query_row("SELECT COUNT(*) AS c FROM header_models", [], |row| row.get(0)).unwrap_or(0);
        if cnt == 0 {
            let default_cols = r#"[{"field":"keyword","title":"关键词"},{"field":"competition","title":"竞争指数"},{"field":"search_index","title":"月均搜索指数"},{"field":"bid","title":"市场出价"},{"field":"tags","title":"推荐标签"},{"field":"source_type","title":"来源类型"}]"#;
            let _ = conn.execute("INSERT INTO header_models(name, columns) VALUES(?, ?)", params!["默认模板", default_cols]);
        }
    }

    // ===== 获取表的列名列表 =====
    pub fn get_table_columns(&self, table: &str) -> Vec<String> {
        let conn = self.conn.lock().unwrap();
        Self::get_table_columns_conn(&conn, table)
    }
    fn get_table_columns_conn(conn: &Connection, table: &str) -> Vec<String> {
        // 安全检查：表名只允许字母数字下划线
        if !table.chars().all(|c| c.is_alphanumeric() || c == '_') {
            return vec![];
        }
        let mut stmt = match conn.prepare(&format!("PRAGMA table_info({})", table)) {
            Ok(s) => s,
            Err(_) => return vec![],
        };
        stmt.query_map([], |row| row.get::<_, String>(1))
            .map(|rows| rows.filter_map(|r| r.ok()).collect())
            .unwrap_or_default()
    }

    // ===== WAL 检查点（备份恢复用）=====
    pub fn checkpoint(&self) {
        let conn = self.conn.lock().unwrap();
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)");
    }

    /// 从备份文件恢复数据库（关闭连接→备份当前库→替换→重连，失败自动回滚）
    pub fn restore_from(&self, backup_path: &str, data_dir: &Path) -> Result<(), String> {
        let db_path = data_dir.join("keywords.db");
        let db_str = db_path.to_string_lossy().to_string();
        let bak_path = data_dir.join("keywords.db.pre-restore.bak");
        let bak_str = bak_path.to_string_lossy().to_string();
        let mut conn = self.conn.lock().unwrap();
        // checkpoint 当前 WAL
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)");
        // 关闭当前连接：换入临时内存库，旧连接 drop 后释放文件句柄
        let old = std::mem::replace(&mut *conn, Connection::open_in_memory().map_err(|e| e.to_string())?);
        drop(old);
        // 先备份当前库，恢复失败时回滚
        if db_path.exists() {
            std::fs::copy(&db_str, &bak_str).map_err(|e| format!("备份当前库失败: {}", e))?;
        }
        // 清理 WAL/SHM，避免与新主库文件不匹配
        for ext in ["-wal", "-shm"] {
            let p = format!("{}{}", db_str, ext);
            if std::path::Path::new(&p).exists() { let _ = std::fs::remove_file(&p); }
        }
        // 复制备份文件
        if let Err(e) = std::fs::copy(backup_path, &db_str) {
            // 回滚
            if bak_path.exists() { let _ = std::fs::copy(&bak_str, &db_str); }
            return Err(format!("恢复失败: {}", e));
        }
        // 重新打开连接
        match Connection::open(&db_str) {
            Ok(new_conn) => { *conn = new_conn; }
            Err(e) => {
                if bak_path.exists() { let _ = std::fs::copy(&bak_str, &db_str); }
                return Err(format!("恢复失败: {}", e));
            }
        }
        // 重新应用 PRAGMA
        let _ = conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA cache_size = -16000;
             PRAGMA temp_store = MEMORY;"
        );
        drop(conn);
        // 清理回滚备份
        if bak_path.exists() { let _ = std::fs::remove_file(&bak_str); }
        Ok(())
    }

    // ===== 自动备份（每日首次启动备份1份，按保留天数清理旧备份）=====
    /// 备份目录：优先使用用户自定义路径（settings: backup_path），为空则用 data_dir/backups/
    pub fn get_backup_dir(&self) -> PathBuf {
        let custom = self.get_setting("backup_path", "");
        if !custom.trim().is_empty() {
            PathBuf::from(custom.trim())
        } else {
            self.data_dir.join("backups")
        }
    }
    pub fn auto_backup(&self) {
        // 先读取配置（get_setting 内部也会锁 conn，必须在锁 conn 之前调用，避免死锁）
        let dir = self.get_backup_dir();
        if !dir.exists() {
            let _ = std::fs::create_dir_all(&dir);
        }
        let now = chrono::Local::now();
        let today = now.format("%Y-%m-%d").to_string();
        let dest = dir.join(format!("backup-{}.db", today));
        if dest.exists() {
            return; // 今天已备份
        }
        let dest_str = dest.to_string_lossy().replace('\\', "/").replace('\'', "''");
        let conn = self.conn.lock().unwrap();
        let _ = conn.execute_batch(&format!("VACUUM INTO '{}'", dest_str));
        drop(conn);
        self.cleanup_old_backups(&dir, &now);
    }
    /// 清理超过保留天数的旧备份（backup-YYYY-MM-DD.db）；保留天数=0 表示永不清理
    fn cleanup_old_backups(&self, dir: &Path, now: &chrono::DateTime<chrono::Local>) {
        let retention: i64 = self.get_setting("backup_retention_days", "7").parse().unwrap_or(7);
        if retention <= 0 { return; } // 0 = 保留全部
        let cutoff = *now - chrono::Duration::days(retention);
        let cutoff_str = cutoff.format("%Y-%m-%d").to_string();
        if let Ok(entries) = std::fs::read_dir(dir) {
            for e in entries.filter_map(|e| e.ok()) {
                let name = match e.file_name().to_str() { Some(s) => s.to_string(), None => continue };
                // backup-YYYY-MM-DD.db 共17字符
                if name.starts_with("backup-") && name.ends_with(".db") && name.len() == 17 {
                    let date_part = &name[7..17]; // YYYY-MM-DD
                    if date_part < cutoff_str.as_str() {
                        let _ = std::fs::remove_file(e.path());
                    }
                }
            }
        }
    }

    // ===== JSON 设置辅助 =====
    pub fn get_setting_json(&self, key: &str, def: &str) -> Value {
        let v = self.get_setting(key, def);
        serde_json::from_str(&v).unwrap_or_else(|_| serde_json::from_str(def).unwrap_or(Value::Null))
    }
    pub fn set_setting_json(&self, key: &str, val: &Value) {
        self.set_setting(key, &val.to_string());
    }
    fn json_str_array(&self, key: &str, def: &str) -> Vec<String> {
        self.get_setting_json(key, def)
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default()
    }

    // ===== 自定义字段管理 =====
    pub fn get_custom_fields(&self) -> Vec<String> {
        self.json_str_array("custom_fields", "[]")
    }
    /// 添加自定义字段：接受中文列名，自动生成拼音字段名后 ALTER TABLE 三表加列
    pub fn add_custom_field(&self, name: &str) -> Result<Value, String> {
        let cn_name = name.trim();
        if cn_name.is_empty() { return Err("字段名不能为空".into()); }
        // 中文名唯一性：已有同名字段则直接复用
        let title_map = self.get_all_field_title_map();
        if let Some(field) = title_map.get(cn_name) {
            return Ok(json!({ "ok": true, "field": field, "existed": true, "reused": true, "title": cn_name }));
        }
        let mut field = pinyin::suggest_field_name(cn_name);
        if field.is_empty() { return Err("字段名不能为空".into()); }
        if field.chars().count() > 40 { field = field.chars().take(40).collect(); }
        if RESERVED_FIELDS.contains(&field.as_str()) {
            return Err(format!("字段名 {} 与系统保留字段冲突", field));
        }
        let mut custom = self.get_custom_fields();
        if custom.contains(&field) {
            // 字段已存在但可能缺少中文标题（旧数据），补存
            let mut titles = self.get_custom_field_titles();
            if titles.get(&field).is_none() {
                titles.insert(field.clone(), cn_name.to_string());
                self.set_setting_json("custom_field_titles", &json!(titles));
            }
            return Ok(json!({ "ok": true, "field": field, "existed": true }));
        }
        // ALTER TABLE 三表加列（容错：列已存在则忽略）
        let conn = self.conn.lock().unwrap();
        for table in ["staging", "keywords", "excluded_keywords"] {
            let _ = conn.execute(&format!("ALTER TABLE {} ADD COLUMN {} TEXT DEFAULT ''", table, field), []);
        }
        drop(conn);
        custom.push(field.clone());
        self.set_setting_json("custom_fields", &json!(custom));
        let mut titles = self.get_custom_field_titles();
        titles.insert(field.clone(), cn_name.to_string());
        self.set_setting_json("custom_field_titles", &json!(titles));
        Ok(json!({ "ok": true, "field": field, "existed": false }))
    }
    /// 自定义字段中文标题映射 field → title
    pub fn get_custom_field_titles(&self) -> HashMap<String, String> {
        self.get_setting_json("custom_field_titles", "{}")
            .as_object()
            .map(|m| m.iter().filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string()))).collect())
            .unwrap_or_default()
    }
    /// 收集所有字段的中文标题映射 title → field（标准+自定义），用于中文名唯一性检查
    pub fn get_all_field_title_map(&self) -> HashMap<String, String> {
        let mut map = HashMap::new();
        let presets: Vec<(&str, &str)> = vec![
            ("关键词", "keyword"), ("词库", "library"), ("类目", "category"),
            ("竞争指数", "competition"), ("月均搜索指数", "search_index"),
            ("月搜索指数", "search_index"), ("搜索指数", "search_index"),
            ("市场出价", "bid"), ("出价", "bid"), ("推荐标签", "tags"), ("推荐理由", "tags"),
            ("来源类型", "source_type"), ("来源", "source_type"), ("来源文件", "source_file"),
            ("备注", "note"), ("入库时间", "created_at"),
        ];
        for (title, field) in presets { map.insert(title.to_string(), field.to_string()); }
        let titles = self.get_custom_field_titles();
        for (field, title) in &titles {
            if !title.is_empty() && !map.contains_key(title) { map.insert(title.clone(), field.clone()); }
        }
        map
    }
    /// 迁移：为缺失中文标题的旧自定义字段补全标题
    pub fn migrate_custom_field_titles(&self) {
        let custom = self.get_custom_fields();
        let mut titles = self.get_custom_field_titles();
        let mut changed = false;
        for f in &custom {
            if titles.get(f).is_none() {
                let t = pinyin::get_field_title(f).map(String::from).unwrap_or_else(|| f.clone());
                titles.insert(f.clone(), t);
                changed = true;
            }
        }
        if changed { self.set_setting_json("custom_field_titles", &json!(titles)); }
        // 同步修正 imported_columns 中标题仍为英文字段名的旧记录
        let cols = self.get_import_columns();
        let mut col_changed = false;
        let mut new_cols = cols.clone();
        for c in new_cols.iter_mut() {
            let title = c.get("title").and_then(|t| t.as_str()).unwrap_or("");
            let field = c.get("field").and_then(|f| f.as_str()).unwrap_or("");
            if title == field || title.is_empty() {
                let t = titles.get(field).cloned()
                    .or_else(|| pinyin::get_field_title(field).map(String::from))
                    .unwrap_or_default();
                if !t.is_empty() && t != title { c["title"] = json!(t); col_changed = true; }
            }
        }
        if col_changed { self.set_setting_json("imported_columns", &json!(new_cols)); }
    }

    // ===== 导入来源平台管理 =====
    pub fn get_import_sources(&self) -> Vec<String> { self.json_str_array("import_sources", "[]") }
    pub fn add_import_source(&self, name: &str) -> Vec<String> {
        let src = name.trim();
        if !src.is_empty() {
            let mut list = self.get_import_sources();
            if !list.contains(&src.to_string()) {
                list.push(src.to_string());
                self.set_setting_json("import_sources", &json!(list));
            }
        }
        self.get_import_sources()
    }
    pub fn remove_import_source(&self, name: &str) -> Result<Value, String> {
        let src = name.trim();
        if src.is_empty() { return Err("缺少来源名称".into()); }
        let list = self.get_import_sources();
        if !list.contains(&src.to_string()) { return Err(format!("来源「{}」不存在", src)); }
        let new_list: Vec<String> = list.into_iter().filter(|s| s != src).collect();
        self.set_setting_json("import_sources", &json!(new_list));
        let conn = self.conn.lock().unwrap();
        let kw_cnt: i64 = conn.query_row("SELECT COUNT(*) FROM keywords WHERE source_platform = ?", params![src], |r| r.get(0)).unwrap_or(0);
        let stg_cnt: i64 = conn.query_row("SELECT COUNT(*) FROM staging WHERE source_platform = ?", params![src], |r| r.get(0)).unwrap_or(0);
        drop(conn);
        Ok(json!({ "sources": self.get_import_sources(), "usedBy": kw_cnt + stg_cnt }))
    }

    // ===== 累计导入列（列设置动态化的数据源）=====
    pub fn get_import_columns(&self) -> Vec<Value> {
        self.get_setting_json("imported_columns", "[]")
            .as_array()
            .map(|a| a.iter().map(|c| {
                let mut obj = c.clone();
                if obj.get("type").is_none() { obj["type"] = json!("range"); }
                obj
            }).collect())
            .unwrap_or_default()
    }
    /// 已隐藏列（表面删除：前端不显示，但映射名/表列永久保留）
    pub fn get_hidden_columns(&self) -> Vec<String> { self.json_str_array("hidden_columns", "[]") }
    pub fn set_hidden_columns(&self, arr: &[String]) { self.set_setting_json("hidden_columns", &json!(arr)); }
    /// mapping: { header: field }，将映射结果累计到 imported_columns（同 field 取最新 title）
    pub fn merge_import_columns(&self, mapping: &Value) -> Vec<Value> {
        let mut cols = self.get_import_columns();
        let by_field_idx: HashMap<String, usize> = cols.iter().enumerate()
            .filter_map(|(i, c)| c.get("field").and_then(|f| f.as_str()).map(|f| (f.to_string(), i)))
            .collect();
        if let Some(map) = mapping.as_object() {
            for (header, field_val) in map {
                let field = match field_val.as_str() { Some(f) if !f.is_empty() => f, _ => continue };
                if let Some(&idx) = by_field_idx.get(field) {
                    cols[idx]["title"] = json!(header);
                } else {
                    cols.push(json!({ "field": field, "title": header, "type": "range" }));
                }
            }
        }
        self.set_setting_json("imported_columns", &json!(cols));
        // 重新导入的列自动恢复显示（从 hidden_columns 移除）
        let hidden = self.get_hidden_columns();
        let by_field: std::collections::HashSet<String> = cols.iter()
            .filter_map(|c| c.get("field").and_then(|f| f.as_str()).map(String::from))
            .collect();
        let new_hidden: Vec<String> = hidden.into_iter().filter(|f| !by_field.contains(f)).collect();
        if new_hidden.len() != self.get_hidden_columns().len() {
            self.set_hidden_columns(&new_hidden);
        }
        cols
    }
    /// 自动检测字段类型：全数字→range，去重≤8个非数字值→enum，否则→text
    pub fn detect_column_types(&self, fields: &[String]) {
        let mut cols = self.get_import_columns();
        let conn = self.conn.lock().unwrap();
        let staging_cols = Self::get_table_columns_conn(&conn, "staging");
        for field in fields {
            let idx = cols.iter().position(|c| c.get("field").and_then(|f| f.as_str()) == Some(field.as_str()));
            let idx = match idx { Some(i) => i, None => continue };
            if !staging_cols.contains(field) { continue; }
            let sql = format!("SELECT DISTINCT \"{}\" AS v FROM staging WHERE \"{}\" IS NOT NULL AND \"{}\" != '' LIMIT 9", field, field, field);
            let vals: Vec<String> = match conn.prepare(&sql) {
                Ok(mut stmt) => stmt.query_map([], |row| row.get::<_, Option<String>>(0))
                    .map(|rows| rows.filter_map(|r| r.ok()).flatten().collect())
                    .unwrap_or_default(),
                Err(_) => continue,
            };
            if vals.is_empty() { continue; }
            let all_numeric = vals.iter().all(|v| !v.is_empty() && v.parse::<f64>().is_ok());
            let col_type = if all_numeric { "range" } else if vals.len() <= 8 { "enum" } else { "text" };
            cols[idx]["type"] = json!(col_type);
        }
        drop(conn);
        self.set_setting_json("imported_columns", &json!(cols));
    }
    /// 获取某字段的枚举选项（从 staging + keywords 两表 SELECT DISTINCT 去重提取）
    pub fn get_column_options(&self, field: &str) -> Vec<String> {
        let conn = self.conn.lock().unwrap();
        let mut set = std::collections::BTreeSet::new();
        let staging_cols = Self::get_table_columns_conn(&conn, "staging");
        let kw_cols = Self::get_table_columns_conn(&conn, "keywords");
        for (table, has_col) in [("staging", staging_cols.iter().any(|c| c == field)), ("keywords", kw_cols.iter().any(|c| c == field))] {
            if !has_col { continue; }
            let sql = format!("SELECT DISTINCT \"{}\" AS v FROM {} WHERE \"{}\" IS NOT NULL AND \"{}\" != '' LIMIT 30", field, table, field, field);
            if let Ok(mut stmt) = conn.prepare(&sql) {
                if let Ok(rows) = stmt.query_map([], |row| row.get::<_, Option<String>>(0)) {
                    for r in rows.flatten().flatten() { set.insert(r); }
                }
            }
        }
        set.into_iter().collect()
    }

    // ===== 已入库关键词词库管理 =====
    pub fn get_libraries(&self) -> Vec<String> {
        let v = self.json_str_array("kw_libraries", r#"["通用库"]"#);
        if v.is_empty() { vec!["通用库".to_string()] } else { v }
    }
    pub fn add_library(&self, name: &str) -> Result<Vec<String>, String> {
        let lib = name.trim();
        if lib.is_empty() { return Err("库名不能为空".into()); }
        let mut list = self.get_libraries();
        if list.contains(&lib.to_string()) { return Err("该库已存在".into()); }
        list.push(lib.to_string());
        self.set_setting_json("kw_libraries", &json!(list));
        Ok(list)
    }
    pub fn delete_library(&self, name: &str) -> Result<Vec<String>, String> {
        let mut list = self.get_libraries();
        if !list.contains(&name.to_string()) { return Err("该库不存在".into()); }
        if name == "通用库" { return Err("通用库不可删除".into()); }
        let conn = self.conn.lock().unwrap();
        let cnt: i64 = conn.query_row("SELECT COUNT(*) FROM keywords WHERE library = ? AND status = 1", params![name], |r| r.get(0)).unwrap_or(0);
        if cnt > 0 { return Err(format!("该库下有 {} 个关键词，请先移走或删除", cnt)); }
        drop(conn);
        list.retain(|l| l != name);
        self.set_setting_json("kw_libraries", &json!(list));
        let mut cats = self.get_lib_categories();
        cats.remove(name);
        self.set_setting_json("kw_lib_categories", &json!(cats));
        Ok(list)
    }
    /// 词库类目管理（每个词库下可建多个类目）
    pub fn get_lib_categories(&self) -> HashMap<String, Vec<String>> {
        self.get_setting_json("kw_lib_categories", "{}")
            .as_object()
            .map(|m| m.iter().filter_map(|(k, v)| {
                v.as_array().map(|a| (k.clone(), a.iter().filter_map(|x| x.as_str().map(String::from)).collect()))
            }).collect())
            .unwrap_or_default()
    }
    pub fn get_lib_cats(&self, lib: &str) -> Vec<String> {
        self.get_lib_categories().get(lib).cloned().unwrap_or_default()
    }
    pub fn add_lib_category(&self, lib: &str, name: &str) -> Result<Vec<String>, String> {
        let cat = name.trim();
        if cat.is_empty() { return Err("类目名不能为空".into()); }
        let mut cats = self.get_lib_categories();
        {
            let list = cats.entry(lib.to_string()).or_default();
            if list.contains(&cat.to_string()) { return Err("该类目已存在".into()); }
            list.push(cat.to_string());
        }
        self.set_setting_json("kw_lib_categories", &json!(cats));
        Ok(cats.get(lib).cloned().unwrap_or_default())
    }
    pub fn delete_lib_category(&self, lib: &str, name: &str) -> Result<Vec<String>, String> {
        let mut cats = self.get_lib_categories();
        {
            let list = match cats.get_mut(lib) { Some(l) => l, None => return Err("该类目不存在".into()) };
            if !list.contains(&name.to_string()) { return Err("该类目不存在".into()); }
            let conn = self.conn.lock().unwrap();
            let cnt: i64 = conn.query_row("SELECT COUNT(*) FROM keywords WHERE library = ? AND category = ? AND status = 1", params![lib, name], |r| r.get(0)).unwrap_or(0);
            if cnt > 0 { return Err(format!("该类目下有 {} 个关键词，请先移走或删除", cnt)); }
            drop(conn);
            list.retain(|c| c != name);
        }
        self.set_setting_json("kw_lib_categories", &json!(cats));
        Ok(cats.get(lib).cloned().unwrap_or_default())
    }

    // ===== 过滤词库管理（多库 + 类目）=====
    pub fn get_filter_libraries(&self) -> Vec<String> {
        let v = self.json_str_array("filter_libraries", r#"["通用词库","行业词库"]"#);
        if v.is_empty() { vec!["通用词库".to_string(), "行业词库".to_string()] } else { v }
    }
    pub fn add_filter_library(&self, name: &str) -> Result<Vec<String>, String> {
        let lib = name.trim();
        if lib.is_empty() { return Err("库名不能为空".into()); }
        let mut list = self.get_filter_libraries();
        if list.contains(&lib.to_string()) { return Err("该库已存在".into()); }
        list.push(lib.to_string());
        self.set_setting_json("filter_libraries", &json!(list));
        Ok(list)
    }
    pub fn delete_filter_library(&self, name: &str) -> Result<Vec<String>, String> {
        let mut list = self.get_filter_libraries();
        if !list.contains(&name.to_string()) { return Err("该库不存在".into()); }
        if name == "通用词库" { return Err("通用词库不可删除".into()); }
        let conn = self.conn.lock().unwrap();
        let cnt: i64 = conn.query_row("SELECT COUNT(*) FROM filter_words WHERE library = ?", params![name], |r| r.get(0)).unwrap_or(0);
        if cnt > 0 { return Err(format!("该库下有 {} 条过滤词，请先清空或移走", cnt)); }
        conn.execute("DELETE FROM filter_categories WHERE library = ?", params![name]).map_err(|e| e.to_string())?;
        drop(conn);
        list.retain(|l| l != name);
        self.set_setting_json("filter_libraries", &json!(list));
        Ok(list)
    }
    /// 获取指定库的类目列表（只查 filter_categories 注册表，避免 DISTINCT 全扫 filter_words）
    pub fn get_filter_cats(&self, lib: &str) -> Vec<String> {
        let conn = self.conn.lock().unwrap();
        Self::get_filter_cats_conn(&conn, lib)
    }
    /// 不获取锁的版本：供已持有 conn 锁的调用方使用（避免同线程 Mutex 重入死锁）
    fn get_filter_cats_conn(conn: &Connection, lib: &str) -> Vec<String> {
        let mut stmt = match conn.prepare("SELECT category FROM filter_categories WHERE library = ? ORDER BY sort_order, category") {
            Ok(s) => s,
            Err(_) => return vec![],
        };
        let result: Vec<String> = stmt.query_map(params![lib], |row| row.get::<_, String>(0))
            .map(|rows| rows.filter_map(|r| r.ok()).collect())
            .unwrap_or_default();
        result
    }
    pub fn add_filter_cat(&self, lib: &str, name: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute("INSERT OR IGNORE INTO filter_categories(library, category, sort_order) VALUES(?, ?, 99)", params![lib, name]).map_err(|e| e.to_string())?;
        Ok(())
    }
    pub fn delete_filter_cat(&self, lib: &str, name: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM filter_categories WHERE library = ? AND category = ?", params![lib, name]).map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM filter_words WHERE library = ? AND category = ?", params![lib, name]).map_err(|e| e.to_string())?;
        Ok(())
    }

    // ===== 禁用分类/词库/类目管理 =====
    pub fn get_disabled_categories(&self) -> Vec<String> { self.json_str_array("disabled_categories", "[]") }
    pub fn toggle_category(&self, cat: &str) -> Result<Value, String> {
        let mut cats = self.get_disabled_categories();
        if let Some(idx) = cats.iter().position(|c| c == cat) { cats.remove(idx); }
        else { cats.push(cat.to_string()); }
        self.set_setting_json("disabled_categories", &json!(cats));
        self.recompute_excluded()
    }
    pub fn get_disabled_filter_libs(&self) -> Vec<String> { self.json_str_array("disabled_filter_libs", "[]") }
    pub fn toggle_filter_lib(&self, lib: &str) -> Result<Value, String> {
        let mut libs = self.get_disabled_filter_libs();
        if let Some(idx) = libs.iter().position(|l| l == lib) { libs.remove(idx); }
        else { libs.push(lib.to_string()); }
        self.set_setting_json("disabled_filter_libs", &json!(libs));
        self.recompute_excluded()
    }
    pub fn get_disabled_filter_cats(&self) -> Vec<String> { self.json_str_array("disabled_filter_cats", "[]") }
    pub fn toggle_filter_cat(&self, cat: &str) -> Result<Value, String> {
        let mut cats = self.get_disabled_filter_cats();
        if let Some(idx) = cats.iter().position(|c| c == cat) { cats.remove(idx); }
        else { cats.push(cat.to_string()); }
        self.set_setting_json("disabled_filter_cats", &json!(cats));
        self.recompute_excluded()
    }

    // ===== 匹配引擎 =====
    pub fn mark_engine_dirty(&self) { *self.engine_dirty.lock().unwrap() = true; }
    /// 构建引擎：读取 filter_words 全表，构建 AC 自动机
    pub fn build_engine(&self) {
        let conn = self.conn.lock().unwrap();
        let rows: Vec<(String, String, String, String)> = match conn.prepare("SELECT word, word_lower, category, library FROM filter_words") {
            Ok(mut stmt) => stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))
                .map(|rows| rows.filter_map(|r| r.ok()).collect())
                .unwrap_or_default(),
            Err(_) => { *self.engine.lock().unwrap() = None; return; }
        };
        drop(conn);
        let mut engine = MatchEngine::new();
        engine.build(rows);
        *self.engine.lock().unwrap() = Some(engine);
    }

    // ===== 排除词预计算（核心性能设计）=====
    // AC自动机匹配 O(文本长度)，SQL批量化（按reason分组+IN分批500），事务+并发锁
    pub fn recompute_excluded(&self) -> Result<Value, String> {
        let _lock = self.recompute_lock.lock().unwrap();
        // 引擎需重建时（过滤词增删或首次）
        let dirty = *self.engine_dirty.lock().unwrap();
        {
            let eg = self.engine.lock().unwrap();
            let ready = eg.as_ref().map(|e| e.is_built()).unwrap_or(false);
            if dirty || !ready {
                drop(eg);
                *self.engine_dirty.lock().unwrap() = false;
                self.build_engine();
            }
        }
        // 无引擎（空库或构建失败）：清空暂存标记
        let engine_built = {
            let eg = self.engine.lock().unwrap();
            eg.as_ref().map(|e| e.is_built()).unwrap_or(false)
        };
        if !engine_built {
            let conn = self.conn.lock().unwrap();
            conn.execute("UPDATE staging SET is_excluded = 0, exclude_reason = ''", []).map_err(|e| e.to_string())?;
            let total: i64 = conn.query_row("SELECT COUNT(*) FROM staging", [], |r| r.get(0)).unwrap_or(0);
            return Ok(json!({ "total": total, "excluded": 0, "transferred": 0 }));
        }
        // 获取禁用列表
        let disabled_categories: std::collections::HashSet<String> = self.get_disabled_categories().into_iter().collect();
        let disabled_libs: std::collections::HashSet<String> = self.get_disabled_filter_libs().into_iter().collect();
        let disabled_cats: std::collections::HashSet<String> = self.get_disabled_filter_cats().into_iter().collect();

        let conn = self.conn.lock().unwrap();
        // ---- 匹配 staging（分批5万）----
        let staging_rows: Vec<(i64, String)> = {
            let mut stmt = conn.prepare("SELECT id, keyword FROM staging").map_err(|e| e.to_string())?;
            let rows: Vec<(i64, String)> = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .map_err(|e| e.to_string())?
                .filter_map(|r| r.ok()).collect();
            rows
        };
        let mut stg_hits: HashMap<String, Vec<i64>> = HashMap::new();
        let mut excluded: i64 = 0;
        let batch_size: usize = 50000;
        {
            let eg = self.engine.lock().unwrap();
            let engine = eg.as_ref().unwrap();
            for chunk in staging_rows.chunks(batch_size) {
                let items: Vec<(i64, String)> = chunk.iter().map(|(id, kw)| (*id, kw.to_lowercase())).collect();
                let hits = engine.match_batch(&items, &disabled_libs, &disabled_cats, &disabled_categories);
                for h in hits { stg_hits.entry(h.reason).or_default().push(h.id); excluded += 1; }
            }
            // ---- 匹配 keywords（豁免词跳过）----
            let kw_rows: Vec<(i64, String)> = {
                let mut stmt = conn.prepare("SELECT id, keyword FROM keywords WHERE exempt_exclude = 0").map_err(|e| e.to_string())?;
                let rows: Vec<(i64, String)> = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                    .map_err(|e| e.to_string())?
                    .filter_map(|r| r.ok()).collect();
                rows
            };
            let mut kw_hits: HashMap<String, Vec<i64>> = HashMap::new();
            for chunk in kw_rows.chunks(batch_size) {
                let items: Vec<(i64, String)> = chunk.iter().map(|(id, kw)| (*id, kw.to_lowercase())).collect();
                let hits = engine.match_batch(&items, &disabled_libs, &disabled_cats, &disabled_categories);
                for h in hits { kw_hits.entry(h.reason).or_default().push(h.id); }
            }
            drop(eg);
            // ---- 批量写入（事务 + 按 reason 分组 + IN 分批500）----
            let sql_batch: usize = 500;
            let mut transferred: i64 = 0;
            conn.execute_batch("BEGIN").map_err(|e| e.to_string())?;
            let tx_result = (|| -> Result<(), String> {
                // 1. 清空暂存标记
                conn.execute("UPDATE staging SET is_excluded = 0, exclude_reason = ''", []).map_err(|e| e.to_string())?;
                // 2. 批量标记暂存命中
                for (reason, ids) in &stg_hits {
                    for batch in ids.chunks(sql_batch) {
                        let placeholders = vec!["?"; batch.len()].join(",");
                        let sql = format!("UPDATE staging SET is_excluded = 1, exclude_reason = ? WHERE id IN ({})", placeholders);
                        let params: Vec<rusqlite::types::Value> = std::iter::once(rusqlite::types::Value::Text(reason.clone()))
                            .chain(batch.iter().map(|id| rusqlite::types::Value::Integer(*id)))
                            .collect();
                        conn.execute(&sql, rusqlite::params_from_iter(params.iter())).map_err(|e| e.to_string())?;
                    }
                }
                // 3. 批量转移已入库命中词（INSERT...SELECT + DELETE）
                let kw_cols: Vec<String> = Self::get_table_columns_conn(&conn, "keywords")
                    .into_iter().filter(|c| c != "id").collect();
                let col_list = kw_cols.join(", ");
                let mut all_kw_hit_ids: Vec<i64> = Vec::new();
                for (reason, ids) in &kw_hits {
                    for batch in ids.chunks(sql_batch) {
                        let placeholders = vec!["?"; batch.len()].join(",");
                        let sql = format!(
                            "INSERT OR IGNORE INTO excluded_keywords({}, exclude_reason, excluded_at) SELECT {}, ?, unixepoch() FROM keywords WHERE id IN ({})",
                            col_list, col_list, placeholders
                        );
                        let params: Vec<rusqlite::types::Value> = std::iter::once(rusqlite::types::Value::Text(reason.clone()))
                            .chain(batch.iter().map(|id| rusqlite::types::Value::Integer(*id)))
                            .collect();
                        conn.execute(&sql, rusqlite::params_from_iter(params.iter())).map_err(|e| e.to_string())?;
                    }
                    all_kw_hit_ids.extend(ids);
                }
                if !all_kw_hit_ids.is_empty() {
                    for batch in all_kw_hit_ids.chunks(sql_batch) {
                        let placeholders = vec!["?"; batch.len()].join(",");
                        let sql = format!("DELETE FROM keywords WHERE id IN ({})", placeholders);
                        let params: Vec<rusqlite::types::Value> = batch.iter().map(|id| rusqlite::types::Value::Integer(*id)).collect();
                        let r = conn.execute(&sql, rusqlite::params_from_iter(params.iter())).map_err(|e| e.to_string())?;
                        transferred += r as i64;
                    }
                }
                Ok(())
            })();
            match tx_result {
                Ok(()) => conn.execute_batch("COMMIT").map_err(|e| e.to_string())?,
                Err(e) => { let _ = conn.execute_batch("ROLLBACK"); return Err(e); }
            }
            Ok(json!({ "total": staging_rows.len(), "excluded": excluded, "transferred": transferred }))
        }
    }
}

/// 简易正则式检查（避免引入 regex crate，仅用于迁移判断）
fn regex_like_check(s: &str, pattern: &str) -> bool {
    // 将简单正则转为手动检查
    // UNIQUE\s*\(\s*keyword_lower\s*\) → 检查包含 "UNIQUE" 和 "(keyword_lower)" 且不含 ", library"
    // keyword_lower\s+TEXT\s+NOT\s+NULL\s+UNIQUE → 检查包含 "keyword_lower TEXT NOT NULL UNIQUE"
    let s_lower = s.to_lowercase();
    let p_lower = pattern.to_lowercase();
    if p_lower.contains(r"\s*\(\s*keyword_lower\s*\)") {
        // 检查 UNIQUE(keyword_lower) 或 UNIQUE( keyword_lower ) 等变体
        let s_nospace: String = s_lower.chars().filter(|c| !c.is_whitespace()).collect();
        return s_nospace.contains("unique(keyword_lower)") && !s_nospace.contains("unique(keyword_lower,library)");
    }
    if p_lower.contains(r"\s+text\s+not\s+null\s+unique") {
        let s_nospace: String = s_lower.chars().filter(|c| !c.is_whitespace()).collect();
        return s_nospace.contains("keyword_lowertextnotnullunique");
    }
    if p_lower.contains(r"\s*,\s*library") {
        let s_nospace: String = s_lower.chars().filter(|c| !c.is_whitespace()).collect();
        return s_nospace.contains(",library");
    }
    false
}

// ============================================================
// Part 3: WHERE 构建器 + 统一 API 入口
// ============================================================
type SqlValue = rusqlite::types::Value;

/// 将 rusqlite 值转为 JSON 值（对应 better-sqlite3 的行对象语义）
fn value_from_sql(v: SqlValue) -> Value {
    match v {
        SqlValue::Null => Value::Null,
        SqlValue::Integer(i) => json!(i),
        SqlValue::Real(f) => serde_json::Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null),
        SqlValue::Text(s) => Value::String(s),
        SqlValue::Blob(b) => Value::String(String::from_utf8_lossy(&b).to_string()),
    }
}

/// 通用行查询：执行 SQL 并返回 JSON 行数组
fn query_rows(conn: &Connection, sql: &str, params: &[SqlValue]) -> Result<Vec<Value>, String> {
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let col_count = stmt.column_count();
    let col_names: Vec<String> = (0..col_count).map(|i| stmt.column_name(i).unwrap_or("").to_string()).collect();
    let rows = stmt.query_map(rusqlite::params_from_iter(params.iter()), |row| {
        let mut obj = serde_json::Map::new();
        for (i, name) in col_names.iter().enumerate() {
            let val: rusqlite::types::Value = row.get(i)?;
            obj.insert(name.clone(), value_from_sql(val));
        }
        Ok(Value::Object(obj))
    }).map_err(|e| e.to_string())?.filter_map(|r| r.ok()).collect();
    Ok(rows)
}

/// 通用单值查询（COUNT 等）
fn query_count(conn: &Connection, sql: &str, params: &[SqlValue]) -> i64 {
    conn.query_row(sql, rusqlite::params_from_iter(params.iter()), |r| r.get(0)).unwrap_or(0)
}

/// 格式化 Unix 时间戳为中文本地时间字符串（对应 JS toLocaleString('zh-CN', { hour12: false })）
fn format_timestamp(ts: i64) -> String {
    use chrono::{TimeZone, Local};
    match Local.timestamp_opt(ts, 0) {
        chrono::LocalResult::Single(dt) => dt.format("%Y/%m/%d %H:%M:%S").to_string(),
        _ => String::new(),
    }
}

/// JS truthy 语义：null/undefined/空串/0 为假
fn is_truthy(p: &Value, key: &str) -> bool {
    match p.get(key) {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
        Some(Value::Bool(b)) => *b,
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(o)) => !o.is_empty(),
    }
}
fn p_str(p: &Value, key: &str) -> String {
    p.get(key).and_then(|v| v.as_str()).unwrap_or("").to_string()
}
fn p_opt_str(p: &Value, key: &str) -> Option<String> {
    p.get(key).and_then(|v| v.as_str()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}
fn p_i64(p: &Value, key: &str) -> Option<i64> {
    match p.get(key) {
        Some(Value::Number(n)) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok().map(|f| f as i64),
        _ => None,
    }
}
fn p_f64(p: &Value, key: &str) -> Option<f64> {
    match p.get(key) {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}
fn p_bool(p: &Value, key: &str) -> bool {
    p.get(key).and_then(|v| v.as_bool()).unwrap_or(false)
}
fn p_ids(p: &Value) -> Option<Vec<i64>> {
    p.get("ids").and_then(|v| v.as_array()).map(|arr| {
        arr.iter().filter_map(|v| match v {
            Value::Number(n) => n.as_i64(),
            Value::String(s) => s.parse().ok(),
            _ => None,
        }).collect()
    })
}
/// 逗号分隔列表（兼容字符串 "a,b" 和数组 ["a","b"] 两种形式）
fn p_csv_list(p: &Value, key: &str) -> Vec<String> {
    match p.get(key) {
        Some(Value::String(s)) => s.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect(),
        Some(Value::Array(arr)) => arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).filter(|s| !s.is_empty()).collect(),
        _ => vec![],
    }
}
/// 解析 JSON 参数（兼容字符串编码和原生对象）
fn parse_json_param(p: &Value, key: &str) -> Option<Value> {
    match p.get(key) {
        Some(Value::String(s)) if !s.is_empty() => serde_json::from_str(s).ok(),
        Some(v) if !v.is_null() => Some(v.clone()),
        _ => None,
    }
}
/// 范围值提取（JS: range.min != null && range.min !== '' → parseFloat || 0）
fn range_val(v: &Value) -> Option<f64> {
    match v {
        Value::Null => None,
        Value::String(s) if s.is_empty() => None,
        Value::String(s) => Some(s.trim().parse::<f64>().unwrap_or(0.0)),
        Value::Number(n) => n.as_f64(),
        _ => None,
    }
}
/// 任意 JSON 值 → 字符串（JS String() 语义）
fn val_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Null => String::new(),
        _ => v.to_string(),
    }
}
/// 逗号/中文逗号分隔词根列表
fn split_roots(s: &str) -> Vec<String> {
    s.split([',', '，']).map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect()
}

/// WHERE 子句构建器
struct WhereBuilder {
    clauses: Vec<String>,
    params: Vec<SqlValue>,
}
impl WhereBuilder {
    fn new() -> Self { WhereBuilder { clauses: vec![], params: vec![] } }
    fn push(&mut self, clause: &str) { self.clauses.push(clause.to_string()); }
    fn text(&mut self, clause: &str, param: String) { self.clauses.push(clause.to_string()); self.params.push(SqlValue::Text(param)); }
    fn int(&mut self, clause: &str, param: i64) { self.clauses.push(clause.to_string()); self.params.push(SqlValue::Integer(param)); }
    fn real(&mut self, clause: &str, param: f64) { self.clauses.push(clause.to_string()); self.params.push(SqlValue::Real(param)); }
    fn where_str(&self) -> String {
        if self.clauses.is_empty() { return String::new(); }
        format!("WHERE {}", self.clauses.join(" AND "))
    }
    fn params(&self) -> Vec<SqlValue> { self.params.clone() }
}

impl Db {
    /// 暂存表 WHERE 构建（对应 db.js buildStagingWhere）
    fn build_staging_where(&self, p: &Value, skip_dims: &std::collections::HashSet<String>) -> WhereBuilder {
        let mut wb = WhereBuilder::new();
        // excluded: '0'→保留 '1'→排除
        let excl = match p.get("excluded") {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            _ => "0".to_string(),
        };
        if excl == "0" { wb.push("is_excluded = 0"); }
        else if excl == "1" { wb.push("is_excluded = 1"); }
        // 去重：排除已在关键词表中的词
        if p_bool(p, "hide_existing") && !skip_dims.contains("hide_existing") {
            wb.push("keyword_lower NOT IN (SELECT keyword_lower FROM keywords WHERE status = 1)");
        }
        // 关键词搜索
        if !skip_dims.contains("keyword") {
            if let Some(kw) = p_opt_str(p, "keyword") {
                if p_str(p, "keyword_mode") == "exclude" { wb.text("keyword NOT LIKE ?", format!("%{}%", kw)); }
                else { wb.text("keyword LIKE ?", format!("%{}%", kw)); }
            }
        }
        // 包含词根（OR）
        if !skip_dims.contains("include_roots") {
            if let Some(rs) = p_opt_str(p, "include_roots") {
                let roots = split_roots(&rs);
                if !roots.is_empty() {
                    let ors: Vec<&str> = roots.iter().map(|_| "keyword LIKE ?").collect();
                    wb.push(&format!("({})", ors.join(" OR ")));
                    for r in &roots { wb.params.push(SqlValue::Text(format!("%{}%", r))); }
                }
            }
        }
        // 排除词根（AND NOT）
        if !skip_dims.contains("exclude_roots") {
            if let Some(rs) = p_opt_str(p, "exclude_roots") {
                for r in split_roots(&rs) { wb.text("keyword NOT LIKE ?", format!("%{}%", r)); }
            }
        }
        // 词长筛选
        if !skip_dims.contains("length") {
            if is_truthy(p, "length_min") { wb.int("length(keyword) >= ?", p_i64(p, "length_min").filter(|v| *v != 0).unwrap_or(1)); }
            if is_truthy(p, "length_max") { wb.int("length(keyword) <= ?", p_i64(p, "length_max").filter(|v| *v != 0).unwrap_or(999)); }
        }
        // 竞争指数 IN（≤3个）
        if !skip_dims.contains("competition") {
            let list = p_csv_list(p, "comps");
            if !list.is_empty() && list.len() < 4 {
                let ph: Vec<&str> = list.iter().map(|_| "?").collect();
                wb.push(&format!("competition IN ({})", ph.join(",")));
                for c in &list { wb.params.push(SqlValue::Text(c.clone())); }
            }
        }
        // 搜索指数范围
        if !skip_dims.contains("search_index") {
            if is_truthy(p, "search_min") { wb.int("search_index >= ?", p_i64(p, "search_min").unwrap_or(0)); }
            if is_truthy(p, "search_max") { wb.int("search_index <= ?", p_i64(p, "search_max").unwrap_or(0)); }
        }
        // 出价上限
        if !skip_dims.contains("bid") {
            if is_truthy(p, "bid_max") { wb.real("bid <= ?", p_f64(p, "bid_max").unwrap_or(0.0)); }
        }
        // 来源类型
        if !skip_dims.contains("source_type") {
            let list = p_csv_list(p, "srcs");
            if list.len() == 1 { wb.text("source_type = ?", list[0].clone()); }
            else if list.len() > 1 {
                let ph: Vec<&str> = list.iter().map(|_| "?").collect();
                wb.push(&format!("source_type IN ({})", ph.join(",")));
                for s in &list { wb.params.push(SqlValue::Text(s.clone())); }
            }
        }
        // 来源平台
        if !skip_dims.contains("source_platform") {
            if let Some(pf) = p_opt_str(p, "platform") { wb.text("source_platform = ?", pf); }
        }
        // 指标筛选（自定义字段 min/max 范围）
        if let Some(mf) = parse_json_param(p, "metric_filters") {
            if let Some(obj) = mf.as_object() {
                let staging_cols: std::collections::HashSet<String> = {
                    let conn = self.conn.lock().unwrap();
                    let cols = Self::get_table_columns_conn(&conn, "staging");
                    drop(conn);
                    cols.into_iter().collect()
                };
                for (field, range) in obj {
                    if skip_dims.contains(field) { continue; }
                    if field == "_length" {
                        if let Some(min) = range.get("min").and_then(range_val) { wb.int("length(keyword) >= ?", if min as i64 == 0 { 1 } else { min as i64 }); }
                        if let Some(max) = range.get("max").and_then(range_val) { wb.int("length(keyword) <= ?", if max as i64 == 0 { 999 } else { max as i64 }); }
                        continue;
                    }
                    if !staging_cols.contains(field) { continue; }
                    if let Some(min) = range.get("min").and_then(range_val) { wb.real(&format!("\"{}\" >= ?", field), min); }
                    if let Some(max) = range.get("max").and_then(range_val) { wb.real(&format!("\"{}\" <= ?", field), max); }
                }
            }
        }
        // 枚举型指标筛选（通用 IN 匹配）
        if let Some(ef) = parse_json_param(p, "enum_filters") {
            if let Some(obj) = ef.as_object() {
                let staging_cols: std::collections::HashSet<String> = {
                    let conn = self.conn.lock().unwrap();
                    let cols = Self::get_table_columns_conn(&conn, "staging");
                    drop(conn);
                    cols.into_iter().collect()
                };
                for (field, vals_v) in obj {
                    if skip_dims.contains(field) { continue; }
                    let vals: Vec<String> = vals_v.as_array().map(|arr| arr.iter().map(val_to_string).collect()).unwrap_or_default();
                    if vals.is_empty() || !staging_cols.contains(field) { continue; }
                    let ph: Vec<&str> = vals.iter().map(|_| "?").collect();
                    wb.push(&format!("\"{}\" IN ({})", field, ph.join(",")));
                    for v in vals { wb.params.push(SqlValue::Text(v)); }
                }
            }
        }
        wb
    }

    /// 已入库关键词 WHERE 构建（对应 db.js buildKeywordsWhere）
    fn build_keywords_where(&self, p: &Value) -> WhereBuilder {
        let mut wb = WhereBuilder::new();
        wb.push("status = 1");
        if let Some(kw) = p_opt_str(p, "keyword") {
            if p_str(p, "keyword_mode") == "exclude" { wb.text("keyword NOT LIKE ?", format!("%{}%", kw)); }
            else { wb.text("keyword LIKE ?", format!("%{}%", kw)); }
        }
        if let Some(rs) = p_opt_str(p, "include_roots") {
            let roots = split_roots(&rs);
            if !roots.is_empty() {
                let ors: Vec<&str> = roots.iter().map(|_| "keyword LIKE ?").collect();
                wb.push(&format!("({})", ors.join(" OR ")));
                for r in &roots { wb.params.push(SqlValue::Text(format!("%{}%", r))); }
            }
        }
        if let Some(rs) = p_opt_str(p, "exclude_roots") {
            for r in split_roots(&rs) { wb.text("keyword NOT LIKE ?", format!("%{}%", r)); }
        }
        if is_truthy(p, "length_min") { wb.int("length(keyword) >= ?", p_i64(p, "length_min").filter(|v| *v != 0).unwrap_or(1)); }
        if is_truthy(p, "length_max") { wb.int("length(keyword) <= ?", p_i64(p, "length_max").filter(|v| *v != 0).unwrap_or(999)); }
        // comps 多值 或 comp 单值兼容
        let comps_list = p_csv_list(p, "comps");
        if !comps_list.is_empty() && comps_list.len() < 4 {
            let ph: Vec<&str> = comps_list.iter().map(|_| "?").collect();
            wb.push(&format!("competition IN ({})", ph.join(",")));
            for c in &comps_list { wb.params.push(SqlValue::Text(c.clone())); }
        } else if let Some(comp) = p_opt_str(p, "comp") {
            wb.text("competition = ?", comp);
        }
        if is_truthy(p, "search_min") { wb.int("search_index >= ?", p_i64(p, "search_min").unwrap_or(0)); }
        if is_truthy(p, "search_max") { wb.int("search_index <= ?", p_i64(p, "search_max").unwrap_or(0)); }
        if is_truthy(p, "bid_max") { wb.real("bid <= ?", p_f64(p, "bid_max").unwrap_or(0.0)); }
        let srcs = p_csv_list(p, "srcs");
        if srcs.len() == 1 { wb.text("source_type = ?", srcs[0].clone()); }
        else if srcs.len() > 1 {
            let ph: Vec<&str> = srcs.iter().map(|_| "?").collect();
            wb.push(&format!("source_type IN ({})", ph.join(",")));
            for s in &srcs { wb.params.push(SqlValue::Text(s.clone())); }
        }
        if let Some(pf) = p_opt_str(p, "platform") { wb.text("source_platform = ?", pf); }
        if let Some(lib) = p_opt_str(p, "library") { wb.text("library = ?", lib); }
        if let Some(cat) = p_opt_str(p, "category") { wb.text("category = ?", cat); }
        // 指标筛选
        if let Some(mf) = parse_json_param(p, "metric_filters") {
            if let Some(obj) = mf.as_object() {
                let kw_cols: std::collections::HashSet<String> = {
                    let conn = self.conn.lock().unwrap();
                    let cols = Self::get_table_columns_conn(&conn, "keywords");
                    drop(conn);
                    cols.into_iter().collect()
                };
                for (field, range) in obj {
                    if field == "_length" {
                        if let Some(min) = range.get("min").and_then(range_val) { wb.int("length(keyword) >= ?", if min as i64 == 0 { 1 } else { min as i64 }); }
                        if let Some(max) = range.get("max").and_then(range_val) { wb.int("length(keyword) <= ?", if max as i64 == 0 { 999 } else { max as i64 }); }
                        continue;
                    }
                    if !kw_cols.contains(field) { continue; }
                    if let Some(min) = range.get("min").and_then(range_val) { wb.real(&format!("\"{}\" >= ?", field), min); }
                    if let Some(max) = range.get("max").and_then(range_val) { wb.real(&format!("\"{}\" <= ?", field), max); }
                }
            }
        }
        // 枚举型指标筛选
        if let Some(ef) = parse_json_param(p, "enum_filters") {
            if let Some(obj) = ef.as_object() {
                let kw_cols: std::collections::HashSet<String> = {
                    let conn = self.conn.lock().unwrap();
                    let cols = Self::get_table_columns_conn(&conn, "keywords");
                    drop(conn);
                    cols.into_iter().collect()
                };
                for (field, vals_v) in obj {
                    let vals: Vec<String> = vals_v.as_array().map(|arr| arr.iter().map(val_to_string).collect()).unwrap_or_default();
                    if vals.is_empty() || !kw_cols.contains(field) { continue; }
                    let ph: Vec<&str> = vals.iter().map(|_| "?").collect();
                    wb.push(&format!("\"{}\" IN ({})", field, ph.join(",")));
                    for v in vals { wb.params.push(SqlValue::Text(v)); }
                }
            }
        }
        wb
    }

    /// 入库 SQL：动态复制 staging∩keywords 共同列 + library + category
    fn promote_sql(&self, where_str: &str, library: &str, category: &str) -> (String, Vec<SqlValue>) {
        let conn = self.conn.lock().unwrap();
        let stg_cols: std::collections::HashSet<String> = Self::get_table_columns_conn(&conn, "staging").into_iter().collect();
        let kw_cols = Self::get_table_columns_conn(&conn, "keywords");
        drop(conn);
        let shared: Vec<String> = kw_cols.into_iter().filter(|c| stg_cols.contains(c) && c != "id").collect();
        let lib = if library.is_empty() { "通用库" } else { library };
        let cat = if category.is_empty() { "" } else { category };
        let cols = shared.join(", ");
        let sql = format!("INSERT OR IGNORE INTO keywords({}, library, category) SELECT {}, ?, ? FROM staging WHERE {}",
            cols, cols, where_str);
        (sql, vec![SqlValue::Text(lib.to_string()), SqlValue::Text(cat.to_string())])
    }

    /// 入库SQL（覆盖模式）：INSERT OR REPLACE，重复词用暂存区数据覆盖
    fn promote_sql_replace(&self, where_str: &str, library: &str, category: &str) -> (String, Vec<SqlValue>) {
        let conn = self.conn.lock().unwrap();
        let stg_cols: std::collections::HashSet<String> = Self::get_table_columns_conn(&conn, "staging").into_iter().collect();
        let kw_cols = Self::get_table_columns_conn(&conn, "keywords");
        drop(conn);
        let shared: Vec<String> = kw_cols.into_iter().filter(|c| stg_cols.contains(c) && c != "id").collect();
        let lib = if library.is_empty() { "通用库" } else { library };
        let cat = if category.is_empty() { "" } else { category };
        let cols = shared.join(", ");
        let sql = format!("INSERT OR REPLACE INTO keywords({}, library, category) SELECT {}, ?, ? FROM staging WHERE {}",
            cols, cols, where_str);
        (sql, vec![SqlValue::Text(lib.to_string()), SqlValue::Text(cat.to_string())])
    }

    /// 导出表头配置：model_id → export_headers 设置 → 默认列
    fn get_export_columns(&self, p: &Value, default_cols: Vec<Value>) -> Result<Vec<Value>, String> {
        if let Some(mid) = p_i64(p, "model_id") {
            let conn = self.conn.lock().unwrap();
            let columns_str: Option<String> = conn.query_row(
                "SELECT columns FROM header_models WHERE id = ?", [mid], |r| r.get(0)
            ).ok();
            drop(conn);
            if let Some(s) = columns_str {
                if let Ok(cols) = serde_json::from_str::<Vec<Value>>(&s) {
                    if !cols.is_empty() { return Ok(cols); }
                }
            }
            return Err("所选模型不存在，请重新选择".to_string());
        }
        let cfg = self.get_setting_json("export_headers", "null");
        if let Some(cols) = cfg.get("columns").and_then(|c| c.as_array()) {
            if !cols.is_empty() { return Ok(cols.clone()); }
        }
        Ok(default_cols)
    }

    /// 从 JSON 文件对象解析（excel 为 base64 编码）
    fn parse_file_from_json(f: &Value) -> Result<Option<crate::file_parser::ParsedFile>, String> {
        let filename = f.get("filename").or_else(|| f.get("fileName")).and_then(|v| v.as_str()).unwrap_or("unknown");
        let content = f.get("content").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(b64) = f.get("excel").and_then(|v| v.as_str()) {
            if !b64.is_empty() {
                let bytes = crate::file_parser::base64_decode(b64)?;
                return crate::file_parser::parse_file(Some(&bytes), filename, content);
            }
        }
        crate::file_parser::parse_file(None, filename, content)
    }

    // ===== 统一 API 入口（对应 db.js handleAPI）=====
    pub fn handle_api(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            "import:preview" | "import" => self.api_import(action, p),
            "staging:list" | "staging:dedupInfo" | "staging:delete" | "staging:clear"
            | "staging:export" | "staging:promoteIds" | "staging:markExcluded" => self.api_staging(action, p),
            "keywords:promote" | "keywords:list" | "keywords:delete" | "keywords:clearLibrary"
            | "keywords:note" | "keywords:tag" | "keywords:move" | "keywords:setField"
            | "keywords:dedupCheck" | "keywords:dedupClean" | "keywords:compareLibs" => self.api_keywords(action, p),
            "filter:list" | "filter:exportAll" | "filter:add" | "filter:delete" | "filter:clearLibrary"
            | "filter:move" | "filter:library:list" | "filter:library:add" | "filter:library:delete"
            | "filter:cat:add" | "filter:cat:delete" | "filter:libs:toggle" | "filter:libs:status"
            | "filter:cats:toggle" | "filter:cats:setDisabled" | "filter:importPreview" | "filter:import"
            | "brand:list" | "brand:add" | "brand:delete" => self.api_filter(action, p),
            "excluded:list" | "excluded:delete" | "excluded:restore" => self.api_excluded(action, p),
            "category:list" | "category:add" | "category:delete" | "category:rename" => self.api_category(action, p),
            "settings:get" | "settings:set" | "settings:toggleCategory" | "app:info" => self.api_settings(action, p),
            "model:list" | "model:save" | "model:delete" => self.api_model(action, p),
            "fields:listCustom" | "fields:addCustom" | "fields:suggest" | "field:rename" | "field:titles" => self.api_fields(action, p),
            "sources:list" | "sources:add" | "sources:delete" => self.api_sources(action, p),
            "columns:list" | "columns:setType" | "columns:options" | "columns:addCustom"
            | "columns:delete" | "columns:restore" | "columns:getSettings" | "columns:setSettings" => self.api_columns(action, p),
            "library:list" | "library:add" | "library:delete" | "library:cat:add" | "library:cat:delete" => self.api_library(action, p),
            "stats" | "stats:charts" => self.api_stats(action, p),
            "export" => self.api_export(action, p),
            "search:global" | "batch:list" | "batch:delete" => self.api_search_batch(action, p),
            "effect:import" | "effect:list" | "effect:stats" | "effect:clear" => self.api_effect(action, p),
            "backup:list" | "backup:delete" | "backup:restore" | "backup:now" => self.api_backup(action, p),
            "trash:list" | "trash:restore" | "trash:delete" | "trash:clear" => self.api_trash(action, p),
            "sync:config:get" | "sync:config:set" | "sync:status"
            | "sync:kv:set" | "sync:kv:get" | "sync:kv:delete" | "sync:kv:export" | "sync:kv:export_state" => self.api_sync(action, p),
            _ => Err(format!("未知操作: {}", action)),
        }
    }

    /// 云端同步：配置与本地基础设施 API（模块1）
    fn api_sync(&self, action: &str, p: &Value) -> Result<Value, String> {
        let conn = self.conn.lock().map_err(|e| format!("数据库锁失败: {}", e))?;
        match action {
            "sync:config:get" => crate::sync::get_config(&conn),
            "sync:config:set" => crate::sync::save_config(&conn, p),
            "sync:status" => crate::sync::status(&conn),
            "sync:kv:set" => {
                let key = p.get("key").and_then(|v| v.as_str()).unwrap_or("");
                let value = p.get("value").and_then(|v| v.as_str()).unwrap_or("");
                crate::sync::kv_set(&conn, key, value, false)
            }
            "sync:kv:get" => {
                let key = p.get("key").and_then(|v| v.as_str()).unwrap_or("");
                Ok(json!({ "value": crate::sync::kv_get(&conn, key)? }))
            }
            "sync:kv:delete" => {
                let key = p.get("key").and_then(|v| v.as_str()).unwrap_or("");
                crate::sync::kv_delete(&conn, key)
            }
            "sync:kv:export" => crate::sync::kv_export(&conn),
            "sync:kv:export_state" => crate::sync::kv_export_state(&conn),
            _ => Err(format!("未知同步操作: {}", action)),
        }
    }

    /// 导入相关 API
    fn api_import(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            "import:preview" => {
                let files: Vec<Value> = p.get("files").and_then(|v| v.as_array()).cloned().unwrap_or_else(|| vec![p.clone()]);
                let mut all_headers: Vec<String> = vec![];
                let mut header_set: std::collections::HashSet<String> = std::collections::HashSet::new();
                let mut file_infos: Vec<Value> = vec![];
                for f in &files {
                    let parsed = match Self::parse_file_from_json(f)? { Some(pf) => pf, None => continue };
                    let filename = f.get("filename").or_else(|| f.get("fileName")).and_then(|v| v.as_str()).unwrap_or("unknown");
                    let sample_rows: Vec<Value> = parsed.rows.iter().take(5).map(|row| {
                        let mut obj = serde_json::Map::new();
                        for h in &parsed.headers { obj.insert(h.clone(), Value::String(row.get(h).cloned().unwrap_or_default())); }
                        Value::Object(obj)
                    }).collect();
                    file_infos.push(json!({ "filename": filename, "headers": parsed.headers, "rowCount": parsed.rows.len(), "sampleRows": sample_rows }));
                    for h in &parsed.headers { if header_set.insert(h.clone()) { all_headers.push(h.clone()); } }
                }
                if file_infos.is_empty() { return Err("没有可解析的文件".into()); }
                // 标准标题映射
                let std_title_map: HashMap<&str, &str> = HashMap::from([
                    ("关键词", "keyword"), ("竞争指数", "competition"),
                    ("月均搜索指数", "search_index"), ("月搜索指数", "search_index"), ("搜索指数", "search_index"),
                    ("市场出价", "bid"), ("出价", "bid"),
                    ("推荐标签", "tags"), ("推荐理由", "tags"),
                    ("来源类型", "source_type"), ("来源", "source_type"),
                ]);
                let custom_fields = self.get_custom_fields();
                let field_titles = self.get_custom_field_titles();
                let mut title_to_field: HashMap<String, String> = HashMap::new();
                for (field, title) in [("keyword","关键词"),("competition","竞争指数"),("search_index","月均搜索指数"),("search_index","搜索指数"),("bid","市场出价"),("bid","出价"),("tags","推荐标签"),("tags","推荐理由"),("source_type","来源类型"),("source_type","来源"),("note","备注")] {
                    title_to_field.insert(title.to_string(), field.to_string());
                }
                for cf in &custom_fields {
                    let t = field_titles.get(cf).cloned().or_else(|| pinyin::get_field_title(cf).map(|s| s.to_string())).unwrap_or_default();
                    if !t.is_empty() { title_to_field.insert(t, cf.clone()); }
                }
                let auto_add = self.get_setting("auto_add_import_column", "1") == "1";
                let mut matches_map = serde_json::Map::new();
                for h in &all_headers {
                    if let Some(field) = std_title_map.get(h.as_str()) {
                        matches_map.insert(h.clone(), json!({ "field": field, "type": "std" }));
                    } else if let Some(field) = title_to_field.get(h) {
                        let typ = if custom_fields.contains(field) { "custom" } else { "std" };
                        matches_map.insert(h.clone(), json!({ "field": field, "type": typ }));
                    } else if auto_add {
                        matches_map.insert(h.clone(), json!({ "field": pinyin::suggest_field_name(h), "type": "new" }));
                    } else {
                        matches_map.insert(h.clone(), json!({ "field": "", "type": "ignore" }));
                    }
                }
                // 模板覆盖
                if let Some(mid) = p_i64(p, "model_id") {
                    let conn = self.conn.lock().unwrap();
                    let columns_str: Option<String> = conn.query_row("SELECT columns FROM header_models WHERE id = ?", [mid], |r| r.get(0)).ok();
                    drop(conn);
                    if let Some(s) = columns_str {
                        if let Ok(cols) = serde_json::from_str::<Vec<Value>>(&s) {
                            for c in &cols {
                                if let (Some(field), Some(title)) = (c.get("field").and_then(|v| v.as_str()), c.get("title").and_then(|v| v.as_str())) {
                                    if matches_map.contains_key(title) {
                                        matches_map.insert(title.to_string(), json!({ "field": field, "type": "model" }));
                                    }
                                }
                            }
                        }
                    }
                }
                let mut fields_ret = vec![
                    json!({ "field": "keyword", "title": "关键词" }), json!({ "field": "competition", "title": "竞争指数" }),
                    json!({ "field": "search_index", "title": "月均搜索指数" }), json!({ "field": "bid", "title": "市场出价" }),
                    json!({ "field": "tags", "title": "推荐标签" }), json!({ "field": "source_type", "title": "来源类型" }),
                ];
                for cf in &custom_fields {
                    let title = field_titles.get(cf).cloned().or_else(|| pinyin::get_field_title(cf).map(|s| s.to_string())).unwrap_or_else(|| cf.clone());
                    fields_ret.push(json!({ "field": cf, "title": title }));
                }
                // 上次导入配置
                let last_config = {
                    let cfgs = self.get_setting_json("import_file_configs", "{}");
                    let mut result = Value::Null;
                    if let Some(obj) = cfgs.as_object() {
                        for f in &files {
                            let fn_ = f.get("filename").or_else(|| f.get("fileName")).and_then(|v| v.as_str()).unwrap_or("");
                            if let Some(saved) = obj.get(fn_) {
                                let mut lc = serde_json::Map::new();
                                lc.insert("filename".into(), Value::String(fn_.into()));
                                if let Some(o) = saved.as_object() { for (k, v) in o { lc.insert(k.clone(), v.clone()); } }
                                result = Value::Object(lc);
                                break;
                            }
                        }
                    }
                    result
                };
                Ok(json!({ "files": file_infos, "headers": all_headers, "matches": Value::Object(matches_map), "fields": fields_ret, "sources": self.get_import_sources(), "autoAdd": auto_add, "lastConfig": last_config }))
            }
            "import" => {
                let files: Vec<Value> = p.get("files").and_then(|v| v.as_array()).cloned().unwrap_or_else(|| vec![p.clone()]);
                // 确定列映射 field → csv列名
                let std_set: std::collections::HashSet<&str> = ["keyword","competition","search_index","bid","tags","source_type","note","source_file","source_platform"].into_iter().collect();
                let existing_custom = self.get_custom_fields();
                let mut field_map: Option<HashMap<String, String>> = None; // field → header
                let mut resolved_mapping: Option<HashMap<String, String>> = None; // header → field
                if let Some(cm) = parse_json_param(p, "column_mapping").and_then(|v| v.as_object().cloned()) {
                    let mut field_resolve: HashMap<String, String> = HashMap::new();
                    for (header, val_v) in &cm {
                        let val = val_v.as_str().unwrap_or("");
                        if val.is_empty() { continue; }
                        if val == "__new__" {
                            let field = match self.add_custom_field(header) {
                                Ok(r) => r.get("field").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                Err(_) => pinyin::suggest_field_name(header),
                            };
                            field_resolve.insert(header.clone(), field);
                        } else if std_set.contains(val) || existing_custom.iter().any(|c| c == val) {
                            field_resolve.insert(header.clone(), val.to_string());
                        } else {
                            let field = match self.add_custom_field(val) {
                                Ok(r) => r.get("field").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                Err(_) => val.to_string(),
                            };
                            field_resolve.insert(header.clone(), field);
                        }
                    }
                    let mut fm: HashMap<String, String> = HashMap::new();
                    let mut rm: HashMap<String, String> = HashMap::new();
                    for (header, val_v) in &cm {
                        let val = val_v.as_str().unwrap_or("");
                        if !val.is_empty() {
                            let actual = field_resolve.get(header).cloned().unwrap_or_else(|| val.to_string());
                            fm.insert(actual.clone(), header.clone());
                            rm.insert(header.clone(), actual);
                        }
                    }
                    if !fm.contains_key("keyword") { return Err("必须映射关键词列".into()); }
                    field_map = Some(fm);
                    resolved_mapping = Some(rm);
                } else if let Some(mid) = p_i64(p, "model_id") {
                    let conn = self.conn.lock().unwrap();
                    let columns_str: Option<String> = conn.query_row("SELECT columns FROM header_models WHERE id = ?", [mid], |r| r.get(0)).ok();
                    drop(conn);
                    let s = columns_str.ok_or("所选模型不存在")?;
                    let cols: Vec<Value> = serde_json::from_str(&s).map_err(|_| "模型配置损坏".to_string())?;
                    let mut fm: HashMap<String, String> = HashMap::new();
                    for c in &cols {
                        if let (Some(field), Some(title)) = (c.get("field").and_then(|v| v.as_str()), c.get("title").and_then(|v| v.as_str())) {
                            fm.insert(field.to_string(), title.to_string());
                        }
                    }
                    if !fm.contains_key("keyword") { return Err("模型缺少 keyword 列映射".into()); }
                    field_map = Some(fm);
                } else if p_bool(p, "customHeaders") {
                    let cfg = self.get_setting_json("import_headers", "null");
                    if let Some(cols) = cfg.get("columns").and_then(|c| c.as_array()) {
                        let mut fm: HashMap<String, String> = HashMap::new();
                        for c in cols {
                            if let (Some(field), Some(title)) = (c.get("field").and_then(|v| v.as_str()), c.get("title").and_then(|v| v.as_str())) {
                                fm.insert(field.to_string(), title.to_string());
                            }
                        }
                        if !fm.is_empty() { field_map = Some(fm); }
                    }
                }
                let custom_fields = self.get_custom_fields();
                // 解析所有文件
                let mut parsed_files: Vec<(String, crate::file_parser::ParsedFile)> = vec![];
                for f in &files {
                    let parsed = match Self::parse_file_from_json(f)? { Some(pf) => pf, None => continue };
                    let filename = f.get("filename").or_else(|| f.get("fileName")).and_then(|v| v.as_str()).unwrap_or("unknown");
                    parsed_files.push((filename.to_string(), parsed));
                }
                // 未映射列检查
                if let Some(fm) = &field_map {
                    if !p_bool(p, "ignoreUnmapped") {
                        let mapped_titles: std::collections::HashSet<&str> = fm.values().map(|s| s.as_str()).collect();
                        let mut unmapped: Vec<String> = vec![];
                        for (_, parsed) in &parsed_files {
                            for h in &parsed.headers {
                                if !mapped_titles.contains(h.as_str()) && !unmapped.contains(h) { unmapped.push(h.clone()); }
                            }
                        }
                        if !unmapped.is_empty() {
                            return Ok(json!({ "ok": false, "error": format!("以下列未映射：{}，请在导入向导中为它们选择字段或设为忽略", unmapped.join("、")), "unmapped": unmapped, "modelId": p.get("model_id").cloned().unwrap_or(Value::Null), "needMapping": true }));
                        }
                    }
                }
                let mut total_parsed: i64 = 0; let mut skipped_empty: i64 = 0; let mut skipped_dup: i64 = 0; let mut total_rows: i64 = 0;
                let mut batch_names: Vec<String> = vec![];
                let source_platform = p_str(p, "source_platform");
                let conn = self.conn.lock().unwrap();
                for (filename, parsed) in &parsed_files {
                    let is_excel = filename.to_lowercase().ends_with(".xlsx") || filename.to_lowercase().ends_with(".xls");
                    let base_fmt = if field_map.is_some() { 'C' } else { crate::file_parser::detect_format(&parsed.headers) };
                    let fmt = format!("{}{}", base_fmt, if is_excel { "(Excel)" } else { "" });
                    conn.execute("INSERT INTO import_batches(file_name, file_format, total_rows) VALUES(?, ?, ?)", params![filename, fmt, parsed.rows.len()]).map_err(|e| e.to_string())?;
                    let bid: i64 = conn.query_row("SELECT last_insert_rowid()", [], |r| r.get(0)).unwrap_or(0);
                    batch_names.push(filename.clone());
                    total_rows += parsed.rows.len() as i64;
                    conn.execute_batch("BEGIN").map_err(|e| e.to_string())?;
                    let tx_result = (|| -> Result<(), String> {
                        for r in &parsed.rows {
                            let mut keyword: String; let mut competition = String::new();
                            let search: i64; let mut bid_val: f64 = 0.0;
                            let mut tags = "[]".to_string(); let mut src = String::new();
                            let mut custom_vals: Vec<String> = vec![];
                            if let Some(fm) = &field_map {
                                keyword = fm.get("keyword").and_then(|h| r.get(h.as_str())).cloned().unwrap_or_default();
                                competition = fm.get("competition").and_then(|h| r.get(h.as_str())).cloned().unwrap_or_default();
                                search = fm.get("search_index").and_then(|h| r.get(h.as_str())).and_then(|v| v.parse().ok()).unwrap_or(0);
                                bid_val = fm.get("bid").and_then(|h| r.get(h.as_str())).and_then(|v| v.parse().ok()).unwrap_or(0.0);
                                let tags_raw = fm.get("tags").and_then(|h| r.get(h.as_str())).cloned().unwrap_or_default();
                                let tags_list: Vec<String> = tags_raw.split('|').map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect();
                                tags = serde_json::to_string(&tags_list).unwrap_or_else(|_| "[]".into());
                                src = fm.get("source_type").and_then(|h| r.get(h.as_str())).cloned().unwrap_or_default();
                                for cf in &custom_fields {
                                    custom_vals.push(fm.get(cf.as_str()).and_then(|h| r.get(h.as_str())).map(|v| v.to_string()).unwrap_or_default());
                                }
                            } else {
                                for _ in &custom_fields { custom_vals.push(String::new()); }
                                match base_fmt {
                                    'A' => {
                                        keyword = r.get("关键词").cloned().unwrap_or_default();
                                        competition = r.get("竞争指数").cloned().unwrap_or_default();
                                        search = r.get("月均搜索指数").and_then(|v| v.parse().ok()).unwrap_or(0);
                                        bid_val = r.get("市场出价").and_then(|v| v.parse().ok()).unwrap_or(0.0);
                                        let tags_raw = r.get("推荐理由").cloned().unwrap_or_default();
                                        let tags_list: Vec<String> = tags_raw.split('|').map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect();
                                        tags = serde_json::to_string(&tags_list).unwrap_or_else(|_| "[]".into());
                                    }
                                    'B' => {
                                        keyword = r.get("关键词").cloned().unwrap_or_default();
                                        competition = r.get("竞争指数").cloned().unwrap_or_default();
                                        search = r.get("月均搜索指数").and_then(|v| v.parse().ok()).unwrap_or(0);
                                        bid_val = r.get("市场出价").and_then(|v| v.parse().ok()).unwrap_or(0.0);
                                        src = r.get("来源").cloned().unwrap_or_default();
                                    }
                                    _ => { // 'C'
                                        keyword = r.get("关键词").cloned().unwrap_or_default();
                                        search = r.get("月搜索指数").and_then(|v| v.parse().ok()).unwrap_or(0);
                                    }
                                }
                            }
                            keyword = crate::file_parser::clean_keyword(&keyword);
                            if !keyword.is_empty() {
                                // 动态 INSERT（含自定义列）
                                let base_cols = "keyword, keyword_lower, competition, search_index, bid, tags, source_type, source_file, source_platform, batch_id";
                                let custom_col_sql = if custom_fields.is_empty() { String::new() } else { format!(", {}", custom_fields.join(", ")) };
                                let custom_ph = if custom_fields.is_empty() { String::new() } else { format!(", {}", custom_fields.iter().map(|_| "?").collect::<Vec<_>>().join(", ")) };
                                let sql = format!("INSERT OR IGNORE INTO staging({}{}) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?{})", base_cols, custom_col_sql, custom_ph);
                                let mut all_params: Vec<SqlValue> = vec![
                                    SqlValue::Text(keyword.clone()), SqlValue::Text(keyword.to_lowercase()),
                                    SqlValue::Text(competition), SqlValue::Integer(search), SqlValue::Real(bid_val),
                                    SqlValue::Text(tags), SqlValue::Text(src), SqlValue::Text(filename.clone()),
                                    SqlValue::Text(source_platform.clone()), SqlValue::Integer(bid),
                                ];
                                for cv in &custom_vals { all_params.push(SqlValue::Text(cv.clone())); }
                                let inserted = conn.execute(&sql, rusqlite::params_from_iter(all_params.iter())).map_err(|e| e.to_string())?;
                                if inserted > 0 { total_parsed += 1; } else { skipped_dup += 1; }
                            } else { skipped_empty += 1; }
                        }
                        Ok(())
                    })();
                    match tx_result {
                        Ok(()) => conn.execute_batch("COMMIT").map_err(|e| e.to_string())?,
                        Err(e) => { let _ = conn.execute_batch("ROLLBACK"); return Err(e); }
                    }
                }
                // 清理旧批次（保留30条）
                conn.execute_batch("DELETE FROM import_batches WHERE id NOT IN (SELECT id FROM import_batches ORDER BY id DESC LIMIT 30)").map_err(|e| e.to_string())?;
                drop(conn);
                // 累计导入列 + 类型检测（必须在 drop(conn) 之后，这些方法内部会获取 conn 锁）
                if let Some(rm) = &resolved_mapping {
                    let before_fields: std::collections::HashSet<String> = self.get_import_columns().iter().filter_map(|c| c.get("field").and_then(|v| v.as_str()).map(|s| s.to_string())).collect();
                    let mapping_val = json!(rm);
                    self.merge_import_columns(&mapping_val);
                    let new_fields: Vec<String> = rm.values().cloned().collect::<std::collections::HashSet<_>>().into_iter().filter(|f| !f.is_empty() && !before_fields.contains(f)).collect();
                    if !new_fields.is_empty() { self.detect_column_types(&new_fields); }
                }
                if !source_platform.is_empty() { self.add_import_source(&source_platform); }
                // 保存导入配置
                if let Some(rm) = &resolved_mapping {
                    let mut cfgs = self.get_setting_json("import_file_configs", "{}");
                    if let Some(obj) = cfgs.as_object_mut() {
                        for (filename, parsed) in &parsed_files {
                            let mut full_map = serde_json::Map::new();
                            for h in &parsed.headers {
                                full_map.insert(h.clone(), Value::String(rm.get(h).cloned().unwrap_or_else(|| "__ignore__".into())));
                            }
                            obj.insert(filename.clone(), json!({ "column_mapping": Value::Object(full_map), "source_platform": source_platform }));
                        }
                        // 最多保留50个
                        let keys: Vec<String> = obj.keys().cloned().collect();
                        if keys.len() > 50 { for k in &keys[..keys.len() - 50] { obj.remove(k); } }
                    }
                    self.set_setting_json("import_file_configs", &cfgs);
                }
                let rc = self.recompute_excluded()?;
                Ok(json!({ "ok": true, "imported": total_parsed, "skippedEmpty": skipped_empty, "skippedDup": skipped_dup, "totalRows": total_rows, "files": batch_names, "excluded": rc.get("excluded").cloned().unwrap_or(json!(0)), "transferred": rc.get("transferred").cloned().unwrap_or(json!(0)), "total": rc.get("total").cloned().unwrap_or(json!(0)) }))
            }
            _ => unreachable!(),
        }
    }

    /// 暂存区相关 API
    fn api_staging(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            "staging:list" => {
                let wb = self.build_staging_where(p, &HashSet::new());
                let page = p_i64(p, "page").unwrap_or(1).max(1);
                let page_size = p_i64(p, "limit").unwrap_or(50).clamp(10, 1000);
                let staging_cols = self.get_table_columns("staging");
                let sort = p_str(p, "sort");
                let sort_valid = ["search_index", "bid", "keyword", "competition", "tags", "id"].contains(&sort.as_str()) || staging_cols.contains(&sort);
                let sort = if sort_valid { sort } else { "search_index".into() };
                let dir = if p_str(p, "dir") == "asc" { "ASC" } else { "DESC" };
                let conn = self.conn.lock().unwrap();
                let total: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM staging {}", wb.where_str()), rusqlite::params_from_iter(wb.params().iter()), |r| r.get(0)).unwrap_or(0);
                let mut stmt = conn.prepare(&format!("SELECT * FROM staging {} ORDER BY \"{}\" {} LIMIT ? OFFSET ?", wb.where_str(), sort, dir)).map_err(|e| e.to_string())?;
                let col_count = stmt.column_count();
                let col_names: Vec<String> = (0..col_count).map(|i| stmt.column_name(i).unwrap_or("").to_string()).collect();
                let rows: Vec<Value> = stmt.query_map(rusqlite::params_from_iter(wb.params().iter().cloned().chain(std::iter::once(SqlValue::Integer(page_size)).chain(std::iter::once(SqlValue::Integer((page - 1) * page_size))))), |row| {
                    let mut obj = serde_json::Map::new();
                    for i in 0..col_count {
                        let val: rusqlite::types::Value = row.get(i)?;
                        obj.insert(col_names[i].clone(), value_from_sql(val));
                    }
                    Ok(Value::Object(obj))
                }).map_err(|e| e.to_string())?.filter_map(|r| r.ok()).collect();
                drop(stmt);
                // exists_in_keywords 批量标记
                let mut rows_mut = rows;
                if !rows_mut.is_empty() {
                    let lowers: Vec<String> = rows_mut.iter().filter_map(|r| r.get("keyword_lower").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string())).collect();
                    if !lowers.is_empty() {
                        let ph = lowers.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                        let exist_set: std::collections::HashSet<String> = conn.prepare(&format!("SELECT keyword_lower FROM keywords WHERE status = 1 AND keyword_lower IN ({})", ph))
                            .map_err(|e| e.to_string())?
                            .query_map(rusqlite::params_from_iter(lowers.iter()), |r| r.get::<_, String>(0))
                            .map_err(|e| e.to_string())?
                            .filter_map(|r| r.ok()).collect();
                        for r in rows_mut.iter_mut() {
                            let kl = r.get("keyword_lower").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            if let Some(obj) = r.as_object_mut() {
                                obj.insert("source".into(), obj.get("source_type").cloned().unwrap_or(Value::Null));
                                let tags_raw = obj.get("tags").and_then(|v| v.as_str()).unwrap_or("[]");
                                let tags_list: Vec<String> = serde_json::from_str(tags_raw).unwrap_or_default();
                                obj.insert("tags".into(), Value::String(tags_list.join(",")));
                                obj.insert("exists_in_keywords".into(), json!(if exist_set.contains(&kl) { 1 } else { 0 }));
                            }
                        }
                    } else {
                        for r in rows_mut.iter_mut() {
                            if let Some(obj) = r.as_object_mut() {
                                obj.insert("source".into(), obj.get("source_type").cloned().unwrap_or(Value::Null));
                                let tags_raw = obj.get("tags").and_then(|v| v.as_str()).unwrap_or("[]");
                                let tags_list: Vec<String> = serde_json::from_str(tags_raw).unwrap_or_default();
                                obj.insert("tags".into(), Value::String(tags_list.join(",")));
                                obj.insert("exists_in_keywords".into(), json!(0));
                            }
                        }
                    }
                }
                let stats = json!({
                    "total": conn.query_row("SELECT COUNT(*) FROM staging", [], |r| r.get(0)).unwrap_or(0i64),
                    "excluded": conn.query_row("SELECT COUNT(*) FROM staging WHERE is_excluded = 1", [], |r| r.get(0)).unwrap_or(0i64),
                    "kept": conn.query_row("SELECT COUNT(*) FROM staging WHERE is_excluded = 0", [], |r| r.get(0)).unwrap_or(0i64)
                });
                drop(conn);
                Ok(json!({ "rows": rows_mut, "total": total, "page": page, "pageSize": page_size, "stats": stats }))
            }
            "staging:dedupInfo" => {
                let conn = self.conn.lock().unwrap();
                let total: i64 = conn.query_row("SELECT COUNT(*) FROM staging WHERE is_excluded = 0", [], |r| r.get(0)).unwrap_or(0);
                let existing: i64 = conn.query_row("SELECT COUNT(*) FROM staging WHERE is_excluded = 0 AND keyword_lower IN (SELECT keyword_lower FROM keywords WHERE status = 1)", [], |r| r.get(0)).unwrap_or(0);
                drop(conn);
                Ok(json!({ "total": total, "existing": existing, "unique": total - existing }))
            }
            "staging:delete" => {
                if let Some(ids) = p_ids(p) {
                    if !ids.is_empty() {
                        let conn = self.conn.lock().unwrap();
                        let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                        conn.execute(&format!("DELETE FROM staging WHERE id IN ({})", ph), rusqlite::params_from_iter(ids.iter())).map_err(|e| e.to_string())?;
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "staging:clear" => {
                let conn = self.conn.lock().unwrap();
                conn.execute("DELETE FROM staging", []).map_err(|e| e.to_string())?;
                drop(conn);
                Ok(json!({ "ok": true }))
            }
            "staging:export" => {
                let mut p2 = p.clone();
                if let Some(obj) = p2.as_object_mut() { obj.insert("excluded".into(), Value::String("0".into())); }
                let wb = self.build_staging_where(&p2, &HashSet::new());
                let conn = self.conn.lock().unwrap();
                let mut stmt = conn.prepare(&format!("SELECT * FROM staging {} ORDER BY search_index DESC", wb.where_str())).map_err(|e| e.to_string())?;
                let col_count = stmt.column_count();
                let col_names: Vec<String> = (0..col_count).map(|i| stmt.column_name(i).unwrap_or("").to_string()).collect();
                let rows: Vec<Value> = stmt.query_map(rusqlite::params_from_iter(wb.params().iter()), |row| {
                    let mut obj = serde_json::Map::new();
                    for i in 0..col_count {
                        let val: rusqlite::types::Value = row.get(i)?;
                        obj.insert(col_names[i].clone(), value_from_sql(val));
                    }
                    Ok(Value::Object(obj))
                }).map_err(|e| e.to_string())?.filter_map(|r| r.ok()).collect();
                drop(stmt);
                drop(conn);
                let col_cfg = self.get_export_columns(p, vec![
                    json!({ "field": "keyword", "title": "关键词" }), json!({ "field": "competition", "title": "竞争指数" }),
                    json!({ "field": "search_index", "title": "月均搜索指数" }), json!({ "field": "bid", "title": "市场出价" }),
                    json!({ "field": "tags", "title": "推荐标签" }), json!({ "field": "source_type", "title": "来源类型" })
                ])?;
                let mut lines = vec![format!("\u{FEFF}{}", col_cfg.iter().map(|c| crate::file_parser::csv_cell(c.get("title").and_then(|v| v.as_str()).unwrap_or(""))).collect::<Vec<_>>().join(","))];
                for r in &rows {
                    let cells: Vec<String> = col_cfg.iter().map(|c| {
                        let field = c.get("field").and_then(|v| v.as_str()).unwrap_or("");
                        let mut v = r.get(field).and_then(|v| v.as_str()).unwrap_or("").to_string();
                        if field == "tags" {
                            let tags_list: Vec<String> = serde_json::from_str(&v).unwrap_or_default();
                            v = tags_list.join("|");
                        }
                        crate::file_parser::csv_cell(&v)
                    }).collect();
                    lines.push(cells.join(","));
                }
                Ok(json!({ "csv": lines.join("\r\n"), "count": rows.len() }))
            }
            "staging:promoteIds" => {
                let ids = p_ids(p).ok_or("未选择任何关键词")?;
                if ids.is_empty() { return Err("未选择任何关键词".into()); }
                let library = p_str(p, "library");
                if library.is_empty() { return Err("请选择要入库的词库".into()); }
                let category = p_str(p, "category");
                if category.is_empty() { return Err("关键词必须放在类目下，请选择或新建类目".into()); }
                let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                let where_str = format!("id IN ({})", ph);
                let (sql, prefix) = self.promote_sql(&where_str, &library, &category);
                let conn = self.conn.lock().unwrap();
                let all_params: Vec<SqlValue> = prefix.into_iter().chain(ids.iter().map(|i| SqlValue::Integer(*i))).collect();
                let promoted = conn.execute(&sql, rusqlite::params_from_iter(all_params.iter())).map_err(|e| e.to_string())?;
                drop(conn);
                let rc = self.recompute_excluded()?;
                Ok(json!({ "ok": true, "promoted": promoted, "skipped": ids.len() as i64 - promoted as i64, "transferred": rc.get("transferred").cloned().unwrap_or(json!(0)) }))
            }
            "staging:markExcluded" => {
                let ids = p_ids(p).ok_or("未选择任何关键词")?;
                if ids.is_empty() { return Err("未选择任何关键词".into()); }
                let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                let conn = self.conn.lock().unwrap();
                if p_bool(p, "excluded") {
                    let mut all_params: Vec<SqlValue> = vec![SqlValue::Text("manual|手动标记".into())];
                    all_params.extend(ids.iter().map(|i| SqlValue::Integer(*i)));
                    conn.execute(&format!("UPDATE staging SET is_excluded = 1, exclude_reason = ? WHERE id IN ({})", ph), rusqlite::params_from_iter(all_params.iter())).map_err(|e| e.to_string())?;
                } else {
                    conn.execute(&format!("UPDATE staging SET is_excluded = 0, exclude_reason = '' WHERE id IN ({})", ph), rusqlite::params_from_iter(ids.iter())).map_err(|e| e.to_string())?;
                }
                drop(conn);
                Ok(json!({ "ok": true }))
            }
            _ => unreachable!(),
        }
    }

    /// 关键词主表相关 API
    fn api_keywords(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            "keywords:promote" => {
                let library = p_str(p, "library");
                if library.is_empty() { return Err("请选择要入库的词库".into()); }
                let category = p_str(p, "category");
                if category.is_empty() { return Err("关键词必须放在类目下，请选择或新建类目".into()); }
                let (where_str, params): (String, Vec<SqlValue>) = if p_bool(p, "filtered") {
                    let mut p2 = p.clone();
                    if let Some(obj) = p2.as_object_mut() { obj.insert("excluded".into(), Value::String("0".into())); }
                    let wb = self.build_staging_where(&p2, &HashSet::new());
                    let ws = wb.where_str();
                    let w = ws.strip_prefix("WHERE ").unwrap_or("1=1").to_string();
                    (if w.is_empty() { "1=1".into() } else { w }, wb.params().clone())
                } else {
                    let mut w = "is_excluded = 0".to_string();
                    let mut params: Vec<SqlValue> = vec![];
                    if let Some(ids) = p_ids(p) {
                        if !ids.is_empty() {
                            let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                            w.push_str(&format!(" AND id IN ({})", ph));
                            params.extend(ids.iter().map(|i| SqlValue::Integer(*i)));
                        }
                    }
                    (w, params)
                };
                let overwrite = p_bool(p, "overwrite");
                // 预检：检测目标词库中已存在的重复关键词
                let conn = self.conn.lock().unwrap();
                let kept_total = query_count(&conn, &format!("SELECT COUNT(*) FROM staging WHERE {}", where_str), &params);
                let dup_count = query_count(&conn, &format!(
                    "SELECT COUNT(*) FROM staging s WHERE {} AND EXISTS(SELECT 1 FROM keywords k WHERE k.keyword_lower = s.keyword_lower AND k.library = ?)",
                    where_str), &params.iter().cloned().chain(std::iter::once(SqlValue::Text(library.clone()))).collect::<Vec<_>>());
                drop(conn);
                // 如有重复且未选择覆盖，返回重复信息让前端确认
                if dup_count > 0 && !overwrite && !p_bool(p, "force") {
                    return Ok(json!({ "ok": true, "needConfirm": true, "duplicates": dup_count, "total": kept_total }));
                }
                let (promote_sql, prefix) = if overwrite {
                    self.promote_sql_replace(&where_str, &library, &category)
                } else {
                    self.promote_sql(&where_str, &library, &category)
                };
                let conn = self.conn.lock().unwrap();
                let all_params: Vec<SqlValue> = prefix.into_iter().chain(params.iter().cloned()).collect();
                let promoted = conn.execute(&promote_sql, rusqlite::params_from_iter(all_params.iter())).map_err(|e| e.to_string())?;
                drop(conn);
                let rc = self.recompute_excluded()?;
                Ok(json!({ "ok": true, "promoted": promoted, "skipped": kept_total - promoted as i64, "duplicates": dup_count, "transferred": rc.get("transferred").cloned().unwrap_or(json!(0)) }))
            }
            "keywords:list" => {
                let wb = self.build_keywords_where(p);
                let page = p_i64(p, "page").unwrap_or(1).max(1);
                let page_size = p_i64(p, "limit").unwrap_or(50).clamp(10, 1000);
                let kw_cols = self.get_table_columns("keywords");
                let sort = p_str(p, "sort");
                let sort_valid = ["search_index", "bid", "keyword", "competition", "created_at", "id"].contains(&sort.as_str()) || kw_cols.contains(&sort);
                let sort = if sort_valid { sort } else { "created_at".into() };
                let dir = if p_str(p, "dir") == "asc" { "ASC" } else { "DESC" };
                let conn = self.conn.lock().unwrap();
                let total = query_count(&conn, &format!("SELECT COUNT(*) FROM keywords {}", wb.where_str()), &wb.params());
                let mut rows = query_rows(&conn, &format!("SELECT * FROM keywords {} ORDER BY \"{}\" {} LIMIT ? OFFSET ?", wb.where_str(), sort, dir),
                    &wb.params().iter().cloned().chain(std::iter::once(SqlValue::Integer(page_size))).chain(std::iter::once(SqlValue::Integer((page - 1) * page_size))).collect::<Vec<_>>())?;
                for r in rows.iter_mut() {
                    if let Some(obj) = r.as_object_mut() {
                        obj.insert("source".into(), obj.get("source_type").cloned().unwrap_or(Value::Null));
                        let tags_raw = obj.get("tags").and_then(|v| v.as_str()).unwrap_or("[]");
                        let tags_list: Vec<String> = serde_json::from_str(tags_raw).unwrap_or_default();
                        obj.insert("tags".into(), Value::String(tags_list.join(",")));
                        let ts = obj.get("created_at").and_then(|v| v.as_i64()).unwrap_or(0);
                        obj.insert("created_at".into(), Value::String(if ts > 0 { format_timestamp(ts) } else { String::new() }));
                    }
                }
                let stats = json!({ "total": query_count(&conn, "SELECT COUNT(*) FROM keywords WHERE status = 1", &[]) });
                drop(conn);
                Ok(json!({ "rows": rows, "total": total, "page": page, "pageSize": page_size, "stats": stats }))
            }
            "keywords:delete" => {
                if let Some(ids) = p_ids(p) {
                    if !ids.is_empty() {
                        let conn = self.conn.lock().unwrap();
                        let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                        // 先移入回收站再删除
                        conn.execute(&format!("INSERT INTO keyword_trash(keyword, keyword_lower, competition, search_index, bid, tags, source_type, source_file, source_platform, note, status, library, category, exempt_exclude, created_at, updated_at) SELECT keyword, keyword_lower, competition, search_index, bid, tags, source_type, source_file, source_platform, note, status, library, category, exempt_exclude, created_at, updated_at FROM keywords WHERE id IN ({})", ph), rusqlite::params_from_iter(ids.iter())).map_err(|e| e.to_string())?;
                        conn.execute(&format!("DELETE FROM keywords WHERE id IN ({})", ph), rusqlite::params_from_iter(ids.iter())).map_err(|e| e.to_string())?;
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "keywords:clearLibrary" => {
                let library = p_str(p, "library");
                if library.is_empty() { return Err("请指定要清空的词库".into()); }
                let category = p_str(p, "category");
                let conn = self.conn.lock().unwrap();
                // 先移入回收站再删除
                if !category.is_empty() {
                    conn.execute("INSERT INTO keyword_trash(keyword, keyword_lower, competition, search_index, bid, tags, source_type, source_file, source_platform, note, status, library, category, exempt_exclude, created_at, updated_at) SELECT keyword, keyword_lower, competition, search_index, bid, tags, source_type, source_file, source_platform, note, status, library, category, exempt_exclude, created_at, updated_at FROM keywords WHERE library = ? AND category = ?", params![library, category]).map_err(|e| e.to_string())?;
                    conn.execute("DELETE FROM keywords WHERE library = ? AND category = ?", params![library, category]).map_err(|e| e.to_string())?;
                } else {
                    conn.execute("INSERT INTO keyword_trash(keyword, keyword_lower, competition, search_index, bid, tags, source_type, source_file, source_platform, note, status, library, category, exempt_exclude, created_at, updated_at) SELECT keyword, keyword_lower, competition, search_index, bid, tags, source_type, source_file, source_platform, note, status, library, category, exempt_exclude, created_at, updated_at FROM keywords WHERE library = ?", params![library]).map_err(|e| e.to_string())?;
                    conn.execute("DELETE FROM keywords WHERE library = ?", params![library]).map_err(|e| e.to_string())?;
                }
                drop(conn);
                Ok(json!({ "ok": true }))
            }
            "keywords:note" => {
                if let Some(ids) = p_ids(p) {
                    if !ids.is_empty() {
                        let note = p_str(p, "note");
                        let conn = self.conn.lock().unwrap();
                        let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                        let mut all_params: Vec<SqlValue> = vec![SqlValue::Text(note)];
                        all_params.extend(ids.iter().map(|i| SqlValue::Integer(*i)));
                        conn.execute(&format!("UPDATE keywords SET note = ?, updated_at = unixepoch() WHERE id IN ({})", ph), rusqlite::params_from_iter(all_params.iter())).map_err(|e| e.to_string())?;
                        return Ok(json!({ "ok": true, "count": ids.len() }));
                    }
                }
                let id = p_i64(p, "id").ok_or("缺少关键词ID")?;
                let note = p_str(p, "note");
                let conn = self.conn.lock().unwrap();
                conn.execute("UPDATE keywords SET note = ?, updated_at = unixepoch() WHERE id = ?", params![note, id]).map_err(|e| e.to_string())?;
                drop(conn);
                Ok(json!({ "ok": true }))
            }
            "keywords:tag" => {
                let ids = p_ids(p).ok_or("未选择任何关键词")?;
                if ids.is_empty() { return Err("未选择任何关键词".into()); }
                let tags_raw = p_str(p, "tags");
                let tags: Vec<String> = tags_raw.split(|c: char| c == ',' || c == '，' || c == '|' || c == '、').map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect();
                if tags.is_empty() { return Err("未输入有效标签".into()); }
                let mode = if p_str(p, "mode") == "remove" { "remove" } else { "add" };
                let conn = self.conn.lock().unwrap();
                let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                let rows = query_rows(&conn, &format!("SELECT id, tags FROM keywords WHERE id IN ({})", ph), &ids.iter().map(|i| SqlValue::Integer(*i)).collect::<Vec<_>>())?;
                for r in &rows {
                    let id = r.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
                    let cur_raw = r.get("tags").and_then(|v| v.as_str()).unwrap_or("[]");
                    let cur: Vec<String> = serde_json::from_str(cur_raw).unwrap_or_default();
                    let next: Vec<String> = if mode == "add" {
                        let mut set: Vec<String> = cur.clone();
                        for t in &tags { if !set.contains(t) { set.push(t.clone()); } }
                        set
                    } else {
                        cur.into_iter().filter(|t| !tags.contains(t)).collect()
                    };
                    conn.execute("UPDATE keywords SET tags = ?, updated_at = unixepoch() WHERE id = ?", params![serde_json::to_string(&next).unwrap_or_else(|_| "[]".into()), id]).map_err(|e| e.to_string())?;
                }
                drop(conn);
                Ok(json!({ "ok": true, "count": rows.len() }))
            }
            "keywords:move" => {
                let from_lib = p_str(p, "fromLibrary");
                if !from_lib.is_empty() {
                    let to_lib = p_str(p, "library");
                    if to_lib.is_empty() { return Err("未指定目标词库".into()); }
                    let cat = p_str(p, "category");
                    if cat.is_empty() { return Err("关键词必须放在类目下，请选择或新建目标类目".into()); }
                    let has_from_cat = p.get("fromCategory").map(|v| !v.is_null() && v.as_str().map(|s| !s.is_empty()).unwrap_or(false)).unwrap_or(false);
                    let from_cat = if has_from_cat { p_str(p, "fromCategory") } else { String::new() };
                    if from_lib == to_lib && from_cat == cat { return Err("源类目与目标类目相同".into()); }
                    // 注册目标类目
                    let mut kw_cats = self.get_lib_categories();
                    let cats = kw_cats.entry(to_lib.clone()).or_insert_with(Vec::new);
                    if !cats.contains(&cat) { cats.push(cat.clone()); }
                    self.set_setting("kw_lib_categories", &serde_json::to_string(&kw_cats).unwrap_or_else(|_| "{}".into()));
                    let conn = self.conn.lock().unwrap();
                    let moved = if has_from_cat {
                        conn.execute("UPDATE keywords SET library = ?, category = ?, updated_at = unixepoch() WHERE library = ? AND category = ? AND status = 1", params![to_lib, cat, from_lib, from_cat]).map_err(|e| e.to_string())?
                    } else {
                        conn.execute("UPDATE keywords SET library = ?, category = ?, updated_at = unixepoch() WHERE library = ? AND status = 1", params![to_lib, cat, from_lib]).map_err(|e| e.to_string())?
                    };
                    drop(conn);
                    return Ok(json!({ "ok": true, "moved": moved }));
                }
                let ids = p_ids(p).ok_or("未选择任何关键词")?;
                if ids.is_empty() { return Err("未选择任何关键词".into()); }
                let mut sets: Vec<String> = vec![];
                let mut params_list: Vec<SqlValue> = vec![];
                let library = p_str(p, "library");
                if !library.is_empty() { sets.push("library = ?".into()); params_list.push(SqlValue::Text(library)); }
                if p.get("category").is_some() {
                    sets.push("category = ?".into());
                    params_list.push(SqlValue::Text(p_str(p, "category")));
                }
                if sets.is_empty() { return Err("未指定移动目标".into()); }
                sets.push("updated_at = unixepoch()".into());
                let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                params_list.extend(ids.iter().map(|i| SqlValue::Integer(*i)));
                let conn = self.conn.lock().unwrap();
                conn.execute(&format!("UPDATE keywords SET {} WHERE id IN ({})", sets.join(", "), ph), rusqlite::params_from_iter(params_list.iter())).map_err(|e| e.to_string())?;
                drop(conn);
                Ok(json!({ "ok": true }))
            }
            "keywords:setField" => {
                let ids = p_ids(p).ok_or("未选择任何关键词")?;
                if ids.is_empty() { return Err("未选择任何关键词".into()); }
                let field = p_str(p, "field");
                if field.is_empty() { return Err("未指定字段".into()); }
                if !field.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_') || field.starts_with(|c: char| c.is_ascii_digit()) {
                    return Err("非法字段名格式".into());
                }
                let kw_cols = self.get_table_columns("keywords");
                if !kw_cols.contains(&field) { return Err(format!("字段 {} 不存在", field)); }
                let val = p.get("value").map(|v| match v { Value::Null => String::new(), Value::String(s) => s.clone(), other => other.to_string() }).unwrap_or_default();
                let conn = self.conn.lock().unwrap();
                let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                let mut all_params: Vec<SqlValue> = vec![SqlValue::Text(val)];
                all_params.extend(ids.iter().map(|i| SqlValue::Integer(*i)));
                conn.execute(&format!("UPDATE keywords SET \"{}\" = ?, updated_at = unixepoch() WHERE id IN ({})", field, ph), rusqlite::params_from_iter(all_params.iter())).map_err(|e| e.to_string())?;
                drop(conn);
                Ok(json!({ "ok": true, "count": ids.len() }))
            }
            "keywords:dedupCheck" => {
                let conn = self.conn.lock().unwrap();
                let rows = query_rows(&conn, "SELECT keyword, keyword_lower, COUNT(DISTINCT library) AS lib_count, GROUP_CONCAT(DISTINCT library) AS libs FROM keywords WHERE status = 1 GROUP BY keyword_lower HAVING lib_count > 1 ORDER BY lib_count DESC, keyword LIMIT 1000", &[])?;
                let details = if !rows.is_empty() {
                    let lowers: Vec<SqlValue> = rows.iter().filter_map(|r| r.get("keyword_lower").and_then(|v| v.as_str()).map(|s| SqlValue::Text(s.to_string()))).collect();
                    let ph = lowers.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                    query_rows(&conn, &format!("SELECT keyword_lower, library, GROUP_CONCAT(id) AS ids FROM keywords WHERE status = 1 AND keyword_lower IN ({}) GROUP BY keyword_lower, library", ph), &lowers)?
                } else { vec![] };
                drop(conn);
                let mut map: HashMap<String, Vec<Value>> = HashMap::new();
                for d in &details {
                    let kl = d.get("keyword_lower").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let lib = d.get("library").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let ids_str = d.get("ids").and_then(|v| v.as_str()).unwrap_or("");
                    let ids: Vec<i64> = ids_str.split(',').filter_map(|s| s.parse().ok()).collect();
                    map.entry(kl).or_default().push(json!({ "library": lib, "ids": ids }));
                }
                let mut rows_mut = rows;
                let mut dup_row_count: i64 = 0;
                for r in rows_mut.iter_mut() {
                    let kl = r.get("keyword_lower").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let dist = map.get(&kl).cloned().unwrap_or_default();
                    dup_row_count += dist.iter().filter_map(|d| d.get("ids").and_then(|v| v.as_array()).map(|a| a.len() as i64)).sum::<i64>();
                    if let Some(obj) = r.as_object_mut() { obj.insert("dist".into(), Value::Array(dist)); }
                }
                Ok(json!({ "rows": rows_mut, "dupWordCount": rows_mut.len(), "dupRowCount": dup_row_count }))
            }
            "keywords:dedupClean" => {
                let keep_lib = p_str(p, "keep_library");
                if keep_lib.is_empty() { return Err("请指定要保留的词库".into()); }
                let conn = self.conn.lock().unwrap();
                let dup_rows = query_rows(&conn, "SELECT keyword_lower FROM keywords WHERE status = 1 GROUP BY keyword_lower HAVING COUNT(DISTINCT library) > 1", &[])?;
                if dup_rows.is_empty() { drop(conn); return Ok(json!({ "ok": true, "deleted": 0 })); }
                let lowers: Vec<SqlValue> = dup_rows.iter().filter_map(|r| r.get("keyword_lower").and_then(|v| v.as_str()).map(|s| SqlValue::Text(s.to_string()))).collect();
                let ph = lowers.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                let mut all_params: Vec<SqlValue> = lowers.clone();
                all_params.push(SqlValue::Text(keep_lib));
                let deleted = conn.execute(&format!("DELETE FROM keywords WHERE status = 1 AND keyword_lower IN ({}) AND library != ?", ph), rusqlite::params_from_iter(all_params.iter())).map_err(|e| e.to_string())?;
                drop(conn);
                Ok(json!({ "ok": true, "deleted": deleted }))
            }
            "keywords:compareLibs" => {
                let lib_a = p_str(p, "libA");
                let lib_b = p_str(p, "libB");
                if lib_a.is_empty() || lib_b.is_empty() { return Err("请选择两个词库进行对比".into()); }
                if lib_a == lib_b { return Err("请选择两个不同的词库".into()); }
                let limit = 500;
                let conn = self.conn.lock().unwrap();
                let only_a = query_rows(&conn, "SELECT keyword FROM keywords WHERE status = 1 AND library = ? AND keyword_lower NOT IN (SELECT keyword_lower FROM keywords WHERE status = 1 AND library = ?) ORDER BY search_index DESC LIMIT ?", &[SqlValue::Text(lib_a.clone()), SqlValue::Text(lib_b.clone()), SqlValue::Integer(limit)])?;
                let only_b = query_rows(&conn, "SELECT keyword FROM keywords WHERE status = 1 AND library = ? AND keyword_lower NOT IN (SELECT keyword_lower FROM keywords WHERE status = 1 AND library = ?) ORDER BY search_index DESC LIMIT ?", &[SqlValue::Text(lib_b.clone()), SqlValue::Text(lib_a.clone()), SqlValue::Integer(limit)])?;
                let common = query_rows(&conn, "SELECT keyword FROM keywords WHERE status = 1 AND library = ? AND keyword_lower IN (SELECT keyword_lower FROM keywords WHERE status = 1 AND library = ?) ORDER BY search_index DESC LIMIT ?", &[SqlValue::Text(lib_a.clone()), SqlValue::Text(lib_b.clone()), SqlValue::Integer(limit)])?;
                let cnt_a = query_count(&conn, "SELECT COUNT(*) FROM keywords WHERE status = 1 AND library = ?", &[SqlValue::Text(lib_a)]);
                let cnt_b = query_count(&conn, "SELECT COUNT(*) FROM keywords WHERE status = 1 AND library = ?", &[SqlValue::Text(lib_b)]);
                drop(conn);
                let truncated = only_a.len() >= limit as usize || only_b.len() >= limit as usize || common.len() >= limit as usize;
                Ok(json!({ "onlyA": only_a, "onlyB": only_b, "common": common, "cntA": cnt_a, "cntB": cnt_b, "truncated": truncated }))
            }
            _ => unreachable!(),
        }
    }

    /// 过滤词库相关 API（含品牌词兼容 API）
    fn api_filter(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            // --- 品牌词（兼容 API → filter_words category='brand'） ---
            "brand:list" => {
                let page = p_i64(p, "page").unwrap_or(1).max(1);
                let page_size = p_i64(p, "pageSize").unwrap_or(100).clamp(20, 1000);
                let mut w = "WHERE library = '通用词库' AND category = 'brand'".to_string();
                let mut params: Vec<SqlValue> = vec![];
                let kw = p_str(p, "keyword");
                if !kw.is_empty() { w.push_str(" AND word LIKE ?"); params.push(SqlValue::Text(format!("%{}%", kw))); }
                let conn = self.conn.lock().unwrap();
                let total = query_count(&conn, &format!("SELECT COUNT(*) FROM filter_words {}", w), &params);
                let rows = query_rows(&conn, &format!("SELECT id, word, word_lower, note, created_at FROM filter_words {} ORDER BY id DESC LIMIT ? OFFSET ?", w),
                    &params.iter().cloned().chain(std::iter::once(SqlValue::Integer(page_size))).chain(std::iter::once(SqlValue::Integer((page - 1) * page_size))).collect::<Vec<_>>())?;
                drop(conn);
                Ok(json!({ "rows": rows, "total": total, "page": page, "pageSize": page_size }))
            }
            "brand:add" => {
                let raw = if let Some(arr) = p.get("words").and_then(|v| v.as_array()) { arr.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join(",") } else { p_str(p, "words") };
                let words: Vec<String> = raw.split(|c: char| c == ',' || c == '，' || c == '\n').map(|w| w.trim().to_string()).filter(|w| !w.is_empty()).collect();
                let note = p_str(p, "note");
                let conn = self.conn.lock().unwrap();
                let mut added = 0;
                for w in &words {
                    let ins = conn.execute("INSERT OR IGNORE INTO filter_words(word, word_lower, category, library, note) VALUES(?, ?, 'brand', '通用词库', ?)", params![w, w.to_lowercase(), note]).map_err(|e| e.to_string())?;
                    added += ins;
                }
                drop(conn);
                if added > 0 { self.mark_engine_dirty(); self.recompute_excluded()?; }
                Ok(json!({ "ok": true, "added": added, "duplicates": words.len() as i64 - added as i64 }))
            }
            "brand:delete" => {
                if let Some(ids) = p_ids(p) {
                    if !ids.is_empty() {
                        let conn = self.conn.lock().unwrap();
                        let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                        conn.execute(&format!("DELETE FROM filter_words WHERE id IN ({})", ph), rusqlite::params_from_iter(ids.iter())).map_err(|e| e.to_string())?;
                        drop(conn);
                        self.mark_engine_dirty();
                        self.recompute_excluded()?;
                    }
                }
                Ok(json!({ "ok": true }))
            }
            // --- 过滤词列表 ---
            "filter:list" => {
                let lib = { let s = p_str(p, "library"); if s.is_empty() { "通用词库".into() } else { s } };
                let conn = self.conn.lock().unwrap();
                let cat_count_rows = query_rows(&conn, "SELECT category, COUNT(*) AS c FROM filter_words WHERE library = ? GROUP BY category", &[SqlValue::Text(lib.clone())])?;
                let mut cat_counts: HashMap<String, i64> = HashMap::new();
                let mut lib_total: i64 = 0;
                for r in &cat_count_rows {
                    let cat = r.get("category").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let c = r.get("c").and_then(|v| v.as_i64()).unwrap_or(0);
                    lib_total += c;
                    cat_counts.insert(cat, c);
                }
                let cat_names = Self::get_filter_cats_conn(&conn, &lib);
                let cats: Vec<Value> = cat_names.iter().map(|c| json!({ "category": c, "count": cat_counts.get(c).copied().unwrap_or(0) })).collect();
                if p_bool(p, "catsOnly") {
                    drop(conn);
                    return Ok(json!({ "rows": [], "cats": cats, "total": lib_total }));
                }
                let mut w = "WHERE library = ?".to_string();
                let mut params: Vec<SqlValue> = vec![SqlValue::Text(lib.clone())];
                let category = p_str(p, "category");
                if !category.is_empty() { w.push_str(" AND category = ?"); params.push(SqlValue::Text(category)); }
                let kw = p_str(p, "keyword");
                if !kw.is_empty() { w.push_str(" AND word LIKE ?"); params.push(SqlValue::Text(format!("%{}%", kw))); }
                let page = p_i64(p, "page").unwrap_or(1).max(1);
                let page_size = p_i64(p, "pageSize").unwrap_or(200).clamp(1, 50000);
                let total = query_count(&conn, &format!("SELECT COUNT(*) FROM filter_words {}", w), &params);
                let rows = query_rows(&conn, &format!("SELECT * FROM filter_words {} ORDER BY category, id LIMIT ? OFFSET ?", w),
                    &params.iter().cloned().chain(std::iter::once(SqlValue::Integer(page_size))).chain(std::iter::once(SqlValue::Integer((page - 1) * page_size))).collect::<Vec<_>>())?;
                drop(conn);
                Ok(json!({ "rows": rows, "cats": cats, "total": total, "page": page, "pageSize": page_size, "libTotal": lib_total }))
            }
            "filter:exportAll" => {
                let lib = { let s = p_str(p, "library"); if s.is_empty() { "通用词库".into() } else { s } };
                let mut w = "WHERE library = ?".to_string();
                let mut params: Vec<SqlValue> = vec![SqlValue::Text(lib)];
                let category = p_str(p, "category");
                if !category.is_empty() { w.push_str(" AND category = ?"); params.push(SqlValue::Text(category)); }
                let conn = self.conn.lock().unwrap();
                let total = query_count(&conn, &format!("SELECT COUNT(*) FROM filter_words {}", w), &params);
                let rows = query_rows(&conn, &format!("SELECT word, category FROM filter_words {} ORDER BY category, id", w), &params)?;
                drop(conn);
                Ok(json!({ "rows": rows, "total": total }))
            }
            "filter:add" => {
                let raw = if let Some(arr) = p.get("words").and_then(|v| v.as_array()) { arr.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join(",") } else { p_str(p, "words") };
                let words: Vec<String> = raw.split(|c: char| c == ',' || c == '，' || c == '\n').map(|w| w.trim().to_string()).filter(|w| !w.is_empty()).collect();
                let lib = { let s = p_str(p, "library"); if s.is_empty() { "通用词库".into() } else { s } };
                let cat = { let s = p_str(p, "category"); if s.is_empty() { "custom".into() } else { s } };
                let conn = self.conn.lock().unwrap();
                conn.execute("INSERT OR IGNORE INTO filter_categories(library, category) VALUES(?, ?)", params![lib, cat]).map_err(|e| e.to_string())?;
                let mut added = 0;
                for w in &words {
                    let ins = conn.execute("INSERT OR IGNORE INTO filter_words(word, word_lower, category, library) VALUES(?, ?, ?, ?)", params![w, w.to_lowercase(), cat, lib]).map_err(|e| e.to_string())?;
                    added += ins;
                }
                drop(conn);
                if added > 0 { self.mark_engine_dirty(); self.recompute_excluded()?; }
                Ok(json!({ "ok": true, "added": added, "duplicates": words.len() as i64 - added as i64 }))
            }
            "filter:delete" => {
                if let Some(ids) = p_ids(p) {
                    if !ids.is_empty() {
                        let conn = self.conn.lock().unwrap();
                        let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                        conn.execute(&format!("DELETE FROM filter_words WHERE id IN ({})", ph), rusqlite::params_from_iter(ids.iter())).map_err(|e| e.to_string())?;
                        drop(conn);
                        self.mark_engine_dirty();
                        self.recompute_excluded()?;
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "filter:clearLibrary" => {
                let library = p_str(p, "library");
                if library.is_empty() { return Err("请指定要清空的词库".into()); }
                let category = p_str(p, "category");
                let conn = self.conn.lock().unwrap();
                let deleted = if !category.is_empty() {
                    conn.execute("DELETE FROM filter_words WHERE library = ? AND category = ?", params![library, category]).map_err(|e| e.to_string())?
                } else {
                    conn.execute("DELETE FROM filter_words WHERE library = ?", params![library]).map_err(|e| e.to_string())?
                };
                drop(conn);
                self.mark_engine_dirty();
                self.recompute_excluded()?;
                Ok(json!({ "ok": true, "deleted": deleted }))
            }
            "filter:move" => {
                if let Some(ids) = p_ids(p) {
                    if !ids.is_empty() {
                        let to_lib = p_str(p, "library");
                        let cat = p_str(p, "category");
                        if to_lib.is_empty() { return Ok(json!({ "ok": false, "error": "缺少目标词库" })); }
                        if cat.is_empty() { return Ok(json!({ "ok": false, "error": "必须选择或新建目标类目" })); }
                        let conn = self.conn.lock().unwrap();
                        let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                        let mut dup_params: Vec<SqlValue> = ids.iter().map(|i| SqlValue::Integer(*i)).collect();
                        dup_params.push(SqlValue::Text(to_lib.clone()));
                        dup_params.push(SqlValue::Text(cat.clone()));
                        let dup = query_count(&conn, &format!("SELECT COUNT(*) FROM filter_words WHERE id IN ({}) AND library = ? AND category = ?", ph), &dup_params);
                        if dup == ids.len() as i64 { drop(conn); return Ok(json!({ "ok": false, "error": "选中的词已在目标类目中" })); }
                        let max_sort: Option<i64> = conn.query_row("SELECT MAX(sort_order) FROM filter_categories WHERE library = ?", params![to_lib], |r| r.get(0)).unwrap_or(None);
                        conn.execute("INSERT OR IGNORE INTO filter_categories(library, category, sort_order) VALUES(?, ?, ?)", params![to_lib, cat, max_sort.map(|m| m + 1).unwrap_or(0)]).map_err(|e| e.to_string())?;
                        let moved = conn.execute(&format!("UPDATE filter_words SET library = ?, category = ? WHERE id IN ({})", ph), rusqlite::params_from_iter(std::iter::once(SqlValue::Text(to_lib.clone())).chain(std::iter::once(SqlValue::Text(cat.clone())).chain(ids.iter().map(|i| SqlValue::Integer(*i)))))).map_err(|e| e.to_string())?;
                        drop(conn);
                        if moved > 0 { self.mark_engine_dirty(); self.recompute_excluded()?; }
                        return Ok(json!({ "ok": true, "moved": moved }));
                    }
                }
                // 类目级迁移
                let from_lib = p_str(p, "fromLibrary");
                let to_lib = p_str(p, "library");
                let cat = p_str(p, "category");
                let has_from_cat = p.get("fromCategory").map(|v| !v.is_null() && v.as_str().map(|s| !s.is_empty()).unwrap_or(false)).unwrap_or(false);
                let from_cat = if has_from_cat { p_str(p, "fromCategory") } else { String::new() };
                if from_lib.is_empty() { return Ok(json!({ "ok": false, "error": "缺少源词库" })); }
                if to_lib.is_empty() { return Ok(json!({ "ok": false, "error": "缺少目标词库" })); }
                if cat.is_empty() { return Ok(json!({ "ok": false, "error": "必须选择或新建目标类目" })); }
                if from_lib == to_lib && from_cat == cat { return Ok(json!({ "ok": false, "error": "源类目与目标类目相同" })); }
                let conn = self.conn.lock().unwrap();
                let max_sort: Option<i64> = conn.query_row("SELECT MAX(sort_order) FROM filter_categories WHERE library = ?", params![to_lib], |r| r.get(0)).unwrap_or(None);
                conn.execute("INSERT OR IGNORE INTO filter_categories(library, category, sort_order) VALUES(?, ?, ?)", params![to_lib, cat, max_sort.map(|m| m + 1).unwrap_or(0)]).map_err(|e| e.to_string())?;
                let moved = if has_from_cat {
                    conn.execute("UPDATE filter_words SET library = ?, category = ? WHERE library = ? AND category = ?", params![to_lib, cat, from_lib, from_cat]).map_err(|e| e.to_string())?
                } else {
                    conn.execute("UPDATE filter_words SET library = ?, category = ? WHERE library = ?", params![to_lib, cat, from_lib]).map_err(|e| e.to_string())?
                };
                drop(conn);
                if moved > 0 { self.mark_engine_dirty(); self.recompute_excluded()?; }
                Ok(json!({ "ok": true, "moved": moved }))
            }
            // --- 过滤词库管理 ---
            "filter:library:list" => {
                let libs = self.get_filter_libraries();
                let conn = self.conn.lock().unwrap();
                let count_rows = query_rows(&conn, "SELECT library, COUNT(*) AS c FROM filter_words GROUP BY library", &[])?;
                let mut counts = serde_json::Map::new();
                for r in &count_rows {
                    let lib = r.get("library").and_then(|v| v.as_str()).unwrap_or("");
                    let c = r.get("c").and_then(|v| v.as_i64()).unwrap_or(0);
                    counts.insert(lib.to_string(), json!(c));
                }
                drop(conn);
                Ok(json!({ "libraries": libs, "counts": Value::Object(counts) }))
            }
            "filter:library:add" => {
                let name = p_str(p, "name");
                let libs = self.add_filter_library(&name)?;
                Ok(json!({ "libraries": libs, "added": name }))
            }
            "filter:library:delete" => {
                let lib_name = p_str(p, "name");
                let libs = self.delete_filter_library(&lib_name)?;
                let mut disabled = self.get_disabled_filter_libs();
                disabled.retain(|l| l != &lib_name);
                self.set_setting("disabled_filter_libs", &serde_json::to_string(&disabled).unwrap_or_else(|_| "[]".into()));
                let mut disabled_cats = self.get_disabled_filter_cats();
                let prefix = format!("{}|", lib_name);
                disabled_cats.retain(|c| !c.starts_with(&prefix));
                self.set_setting("disabled_filter_cats", &serde_json::to_string(&disabled_cats).unwrap_or_else(|_| "[]".into()));
                Ok(json!({ "libraries": libs }))
            }
            "filter:cat:add" => {
                let name = p_str(p, "name");
                if name.is_empty() { return Err("类目名称不能为空".into()); }
                let lib = { let s = p_str(p, "library"); if s.is_empty() { "通用词库".into() } else { s } };
                let libs = self.get_filter_libraries();
                if !libs.contains(&lib) { return Err("词库不存在".into()); }
                let conn = self.conn.lock().unwrap();
                let exist = query_count(&conn, "SELECT COUNT(*) FROM filter_categories WHERE library = ? AND category = ?", &[SqlValue::Text(lib.clone()), SqlValue::Text(name.clone())]);
                let in_words = query_count(&conn, "SELECT COUNT(*) FROM filter_words WHERE library = ? AND category = ?", &[SqlValue::Text(lib.clone()), SqlValue::Text(name.clone())]);
                if exist > 0 || in_words > 0 { drop(conn); return Err("该类目已存在".into()); }
                let max_order: i64 = conn.query_row("SELECT COALESCE(MAX(sort_order), 0) FROM filter_categories WHERE library = ?", params![lib], |r| r.get(0)).unwrap_or(0);
                conn.execute("INSERT INTO filter_categories(library, category, sort_order) VALUES(?, ?, ?)", params![lib, name, max_order + 1]).map_err(|e| e.to_string())?;
                drop(conn);
                Ok(json!({ "ok": true, "name": name, "library": lib }))
            }
            "filter:cat:delete" => {
                let name = p_str(p, "name");
                let lib = { let s = p_str(p, "library"); if s.is_empty() { "通用词库".into() } else { s } };
                if name.is_empty() { return Err("缺少类目名称".into()); }
                let conn = self.conn.lock().unwrap();
                conn.execute("DELETE FROM filter_categories WHERE library = ? AND category = ?", params![lib, name]).map_err(|e| e.to_string())?;
                conn.execute("DELETE FROM filter_words WHERE library = ? AND category = ?", params![lib, name]).map_err(|e| e.to_string())?;
                drop(conn);
                let mut disabled_cats = self.get_disabled_filter_cats();
                let key = format!("{}|{}", lib, name);
                disabled_cats.retain(|c| c != &key);
                self.set_setting("disabled_filter_cats", &serde_json::to_string(&disabled_cats).unwrap_or_else(|_| "[]".into()));
                self.mark_engine_dirty();
                self.recompute_excluded()?;
                Ok(json!({ "ok": true }))
            }
            // --- 勾选切换 ---
            "filter:libs:toggle" => {
                let lib = p_str(p, "library");
                if lib.is_empty() { return Err("缺少词库名".into()); }
                let enabled = p_bool(p, "enabled");
                let mut disabled = self.get_disabled_filter_libs();
                if enabled { disabled.retain(|l| l != &lib); } else if !disabled.contains(&lib) { disabled.push(lib); }
                self.set_setting("disabled_filter_libs", &serde_json::to_string(&disabled).unwrap_or_else(|_| "[]".into()));
                let rc = self.recompute_excluded()?;
                let mut result = json!({ "ok": true, "disabled": disabled });
                if let Some(obj) = result.as_object_mut() { if let Some(rc_obj) = rc.as_object() { for (k, v) in rc_obj { obj.insert(k.clone(), v.clone()); } } }
                Ok(result)
            }
            "filter:libs:status" => {
                let libs = self.get_filter_libraries();
                let disabled_libs = self.get_disabled_filter_libs();
                let disabled_cats = self.get_disabled_filter_cats();
                let conn = self.conn.lock().unwrap();
                let libraries: Vec<Value> = libs.iter().map(|lib| {
                    let cats = Self::get_filter_cats_conn(&conn, lib);
                    let cnt_rows = query_rows(&conn, "SELECT category, COUNT(*) AS c FROM filter_words WHERE library = ? GROUP BY category", &[SqlValue::Text(lib.clone())]).unwrap_or_default();
                    let cnt_map: HashMap<String, i64> = cnt_rows.iter().filter_map(|r| {
                        let cat = r.get("category").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let c = r.get("c").and_then(|v| v.as_i64()).unwrap_or(0);
                        Some((cat, c))
                    }).collect();
                    let cats_val: Vec<Value> = cats.iter().map(|cat| {
                        let key = format!("{}|{}", lib, cat);
                        json!({ "name": cat, "enabled": !disabled_cats.contains(&key), "count": cnt_map.get(cat).copied().unwrap_or(0) })
                    }).collect();
                    json!({ "name": lib, "enabled": !disabled_libs.contains(lib), "cats": cats_val })
                }).collect();
                drop(conn);
                Ok(json!({ "libraries": libraries, "disabledLibs": disabled_libs, "disabledCats": disabled_cats }))
            }
            "filter:cats:toggle" => {
                let lib = p_str(p, "library");
                if lib.is_empty() { return Err("缺少词库名".into()); }
                let enabled = p_bool(p, "enabled");
                let mut disabled = self.get_disabled_filter_cats();
                let category = p_str(p, "category");
                let cats: Vec<String> = if !category.is_empty() { vec![category] } else { self.get_filter_cats(&lib) };
                for cat in &cats {
                    let key = format!("{}|{}", lib, cat);
                    if enabled { disabled.retain(|c| c != &key); } else if !disabled.contains(&key) { disabled.push(key); }
                }
                self.set_setting("disabled_filter_cats", &serde_json::to_string(&disabled).unwrap_or_else(|_| "[]".into()));
                let rc = self.recompute_excluded()?;
                let mut result = json!({ "ok": true, "disabled": disabled });
                if let Some(obj) = result.as_object_mut() { if let Some(rc_obj) = rc.as_object() { for (k, v) in rc_obj { obj.insert(k.clone(), v.clone()); } } }
                Ok(result)
            }
            "filter:cats:setDisabled" => {
                let disabled: Vec<String> = p.get("disabled").and_then(|v| v.as_array()).map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect()).unwrap_or_default();
                let disabled: Vec<String> = { let mut seen = std::collections::HashSet::new(); disabled.into_iter().filter(|s| seen.insert(s.clone())).collect() };
                self.set_setting("disabled_filter_cats", &serde_json::to_string(&disabled).unwrap_or_else(|_| "[]".into()));
                let rc = self.recompute_excluded()?;
                let mut result = json!({ "ok": true, "disabled": disabled });
                if let Some(obj) = result.as_object_mut() { if let Some(rc_obj) = rc.as_object() { for (k, v) in rc_obj { obj.insert(k.clone(), v.clone()); } } }
                Ok(result)
            }
            // --- 过滤词导入 ---
            "filter:importPreview" => {
                let files: Vec<Value> = p.get("files").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                let mut result: Vec<Value> = vec![];
                for f in &files {
                    let filename = f.get("filename").or_else(|| f.get("fileName")).and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let has_excel = f.get("excel").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false);
                    let mut parsed = Self::parse_file_from_json(f)?;
                    if let Some(ref pf) = parsed {
                        if pf.headers.len() == 1 && filename.to_lowercase().ends_with(".csv") && !has_excel {
                            let content = f.get("content").and_then(|v| v.as_str()).unwrap_or("");
                            parsed = crate::file_parser::parse_txt(content);
                        }
                    } else if !has_excel {
                        let content = f.get("content").and_then(|v| v.as_str()).unwrap_or("");
                        parsed = crate::file_parser::parse_txt(content);
                    }
                    match parsed {
                        Some(pf) => {
                            let single_col = pf.headers.len() == 1;
                            let sample: Vec<Value> = pf.rows.iter().take(5).map(|row| {
                                let mut obj = serde_json::Map::new();
                                for h in &pf.headers { obj.insert(h.clone(), Value::String(row.get(h).cloned().unwrap_or_default())); }
                                Value::Object(obj)
                            }).collect();
                            result.push(json!({ "filename": filename, "headers": pf.headers, "rowCount": pf.rows.len(), "singleCol": single_col, "sample": sample }));
                        }
                        None => { result.push(json!({ "filename": filename, "headers": [], "rowCount": 0, "singleCol": false, "sample": [] })); }
                    }
                }
                Ok(json!({ "files": result }))
            }
            "filter:import" => {
                let files: Vec<Value> = p.get("files").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                let lib = { let s = p_str(p, "library"); if s.is_empty() { "通用词库".into() } else { s } };
                let cat_param = p_str(p, "category");
                let keep_file_cat = cat_param.is_empty(); // 未指定类目→按文件"类目"列导入（整库导入模式）
                let cat = if cat_param.is_empty() { "custom".to_string() } else { cat_param };
                if files.is_empty() { return Err("未选择文件".into()); }
                let libs = self.get_filter_libraries();
                if !libs.contains(&lib) { self.add_filter_library(&lib)?; }
                let conn = self.conn.lock().unwrap();
                conn.execute("INSERT OR IGNORE INTO filter_categories(library, category) VALUES(?, ?)", params![lib, cat]).map_err(|e| e.to_string())?;
                let mut added: i64 = 0;
                let mut total_words: i64 = 0;
                conn.execute_batch("BEGIN").map_err(|e| e.to_string())?;
                let tx_result = (|| -> Result<(), String> {
                    for f in &files {
                        let filename = f.get("filename").or_else(|| f.get("fileName")).and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let has_excel = f.get("excel").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false);
                        let mut parsed = Self::parse_file_from_json(f)?;
                        if let Some(ref pf) = parsed {
                            if pf.headers.len() == 1 && filename.to_lowercase().ends_with(".csv") && !has_excel {
                                let content = f.get("content").and_then(|v| v.as_str()).unwrap_or("");
                                parsed = crate::file_parser::parse_txt(content);
                            }
                        } else if !has_excel {
                            let content = f.get("content").and_then(|v| v.as_str()).unwrap_or("");
                            parsed = crate::file_parser::parse_txt(content);
                        }
                        let pf = match parsed { Some(pf) => pf, None => continue };
                        // 检测是否有"类目"列（整库导入时按文件类目分类）
                        let cat_col = if keep_file_cat { pf.headers.iter().find(|h| h.contains("类目") || h.to_lowercase().contains("category")).cloned() } else { None };
                        let words: Vec<(String, String)> = if pf.headers.len() == 1 {
                            pf.rows.iter().filter_map(|r| r.get(pf.headers[0].as_str()).map(|v| v.trim().to_string())).filter(|w| !w.is_empty()).map(|w| (w, cat.clone())).collect()
                        } else {
                            let col = p.get("columns").and_then(|c| c.get(&filename)).and_then(|v| v.as_str()).map(|s| s.to_string()).unwrap_or_else(|| {
                                // 自动找"词"列
                                pf.headers.iter().find(|h| h.contains("词") || h.to_lowercase().contains("word")).cloned().unwrap_or_else(|| pf.headers[0].clone())
                            });
                            pf.rows.iter().filter_map(|r| {
                                let w = r.get(col.as_str()).map(|v| v.trim().to_string()).unwrap_or_default();
                                if w.is_empty() { return None; }
                                let c = if let Some(ref cc) = cat_col {
                                    let raw = r.get(cc.as_str()).map(|v| v.trim().to_string()).unwrap_or_default();
                                    if raw.is_empty() { cat.clone() } else { raw }
                                } else { cat.clone() };
                                Some((w, c))
                            }).collect()
                        };
                        for (w, c) in &words {
                            total_words += 1;
                            conn.execute("INSERT OR IGNORE INTO filter_categories(library, category) VALUES(?, ?)", params![lib, c]).map_err(|e| e.to_string())?;
                            let ins = conn.execute("INSERT OR IGNORE INTO filter_words(word, word_lower, category, library) VALUES(?, ?, ?, ?)", params![w, w.to_lowercase(), c, lib]).map_err(|e| e.to_string())?;
                            added += ins as i64;
                        }
                    }
                    Ok(())
                })();
                match tx_result {
                    Ok(()) => conn.execute_batch("COMMIT").map_err(|e| e.to_string())?,
                    Err(e) => { let _ = conn.execute_batch("ROLLBACK"); drop(conn); return Err(e); }
                }
                drop(conn);
                if added > 0 { self.mark_engine_dirty(); self.recompute_excluded()?; }
                Ok(json!({ "ok": true, "added": added, "duplicates": total_words - added }))
            }
            _ => unreachable!(),
        }
    }

    /// 被过滤词表 API
    fn api_excluded(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            "excluded:list" => {
                let mut where_clauses: Vec<String> = vec![];
                let mut params: Vec<SqlValue> = vec![];
                let kw = p_str(p, "keyword");
                if !kw.is_empty() { where_clauses.push("keyword LIKE ?".into()); params.push(SqlValue::Text(format!("%{}%", kw))); }
                let library = p_str(p, "library");
                if !library.is_empty() { where_clauses.push("library = ?".into()); params.push(SqlValue::Text(library)); }
                let category = p_str(p, "category");
                if !category.is_empty() { where_clauses.push("category = ?".into()); params.push(SqlValue::Text(category)); }
                let w = if where_clauses.is_empty() { String::new() } else { format!("WHERE {}", where_clauses.join(" AND ")) };
                let page = p_i64(p, "page").unwrap_or(1).max(1);
                let page_size = p_i64(p, "limit").unwrap_or(100).clamp(10, 500);
                let conn = self.conn.lock().unwrap();
                let total = query_count(&conn, &format!("SELECT COUNT(*) FROM excluded_keywords {}", w), &params);
                let mut rows = query_rows(&conn, &format!("SELECT * FROM excluded_keywords {} ORDER BY excluded_at DESC LIMIT ? OFFSET ?", w),
                    &params.iter().cloned().chain(std::iter::once(SqlValue::Integer(page_size))).chain(std::iter::once(SqlValue::Integer((page - 1) * page_size))).collect::<Vec<_>>())?;
                for r in rows.iter_mut() {
                    if let Some(obj) = r.as_object_mut() {
                        let tags_raw = obj.get("tags").and_then(|v| v.as_str()).unwrap_or("[]");
                        let tags_list: Vec<String> = serde_json::from_str(tags_raw).unwrap_or_default();
                        obj.insert("tags".into(), Value::String(tags_list.join(",")));
                        let ts = obj.get("excluded_at").and_then(|v| v.as_i64()).unwrap_or(0);
                        obj.insert("excluded_at".into(), Value::String(if ts > 0 { format_timestamp(ts) } else { String::new() }));
                    }
                }
                drop(conn);
                Ok(json!({ "rows": rows, "total": total, "page": page, "pageSize": page_size }))
            }
            "excluded:delete" => {
                let ids = p_ids(p).ok_or("未选择任何词")?;
                if ids.is_empty() { return Err("未选择任何词".into()); }
                let conn = self.conn.lock().unwrap();
                let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                conn.execute(&format!("DELETE FROM excluded_keywords WHERE id IN ({})", ph), rusqlite::params_from_iter(ids.iter())).map_err(|e| e.to_string())?;
                drop(conn);
                Ok(json!({ "ok": true }))
            }
            "excluded:restore" => {
                let ids = p_ids(p).ok_or("未选择任何词")?;
                if ids.is_empty() { return Err("未选择任何词".into()); }
                let conn = self.conn.lock().unwrap();
                let kw_cols: Vec<String> = {
                    let mut cols: Vec<String> = Self::get_table_columns_conn(&conn, "keywords").into_iter().filter(|c| c != "id").collect();
                    // excluded_keywords 有 exempt_exclude 列但 keywords 也有，确保不重复
                    cols.dedup();
                    cols
                };
                let col_list = kw_cols.join(", ");
                conn.execute_batch("BEGIN").map_err(|e| e.to_string())?;
                let mut restored: i64 = 0;
                let mut skipped: i64 = 0;
                let tx_result = (|| -> Result<(), String> {
                    for id in &ids {
                        let kl: Option<String> = conn.query_row("SELECT keyword_lower FROM excluded_keywords WHERE id = ?", [id], |r| r.get(0)).ok();
                        let kl = match kl { Some(k) => k, None => continue };
                        let ins = conn.execute(&format!("INSERT OR IGNORE INTO keywords({}) SELECT {} FROM excluded_keywords WHERE id = ?", col_list, col_list), [id]).map_err(|e| e.to_string())?;
                        if ins > 0 {
                            conn.execute("UPDATE keywords SET exempt_exclude = 1 WHERE keyword_lower = ?", params![kl]).map_err(|e| e.to_string())?;
                            restored += 1;
                        } else { skipped += 1; }
                        conn.execute("DELETE FROM excluded_keywords WHERE id = ?", [id]).map_err(|e| e.to_string())?;
                    }
                    Ok(())
                })();
                match tx_result {
                    Ok(()) => conn.execute_batch("COMMIT").map_err(|e| e.to_string())?,
                    Err(e) => { let _ = conn.execute_batch("ROLLBACK"); drop(conn); return Err(e); }
                }
                drop(conn);
                Ok(json!({ "ok": true, "restored": restored, "skipped": skipped }))
            }
            _ => unreachable!(),
        }
    }

    /// 行业类目 API
    fn api_category(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            "category:list" => {
                let conn = self.conn.lock().unwrap();
                let rows = query_rows(&conn, "SELECT c.id, c.name, c.created_at, (SELECT COUNT(*) FROM filter_words f WHERE f.category = 'ind_' || c.id) AS word_count FROM industry_categories c ORDER BY c.id DESC", &[])?;
                drop(conn);
                Ok(json!({ "rows": rows }))
            }
            "category:add" => {
                let name = p_str(p, "name");
                if name.is_empty() { return Err("类目名称不能为空".into()); }
                let conn = self.conn.lock().unwrap();
                conn.execute("INSERT INTO industry_categories(name) VALUES(?)", params![name]).map_err(|e| e.to_string())?;
                let id: i64 = conn.query_row("SELECT last_insert_rowid()", [], |r| r.get(0)).unwrap_or(0);
                drop(conn);
                Ok(json!({ "ok": true, "id": id, "name": name }))
            }
            "category:delete" => {
                let id = p_i64(p, "id").ok_or("缺少类目ID")?;
                let conn = self.conn.lock().unwrap();
                conn.execute("DELETE FROM filter_words WHERE category = ?", params![format!("ind_{}", id)]).map_err(|e| e.to_string())?;
                conn.execute("DELETE FROM industry_categories WHERE id = ?", [id]).map_err(|e| e.to_string())?;
                drop(conn);
                self.mark_engine_dirty();
                self.recompute_excluded()?;
                Ok(json!({ "ok": true }))
            }
            "category:rename" => {
                let id = p_i64(p, "id").ok_or("参数不完整")?;
                let name = p_str(p, "name");
                if name.is_empty() { return Err("参数不完整".into()); }
                let conn = self.conn.lock().unwrap();
                conn.execute("UPDATE industry_categories SET name = ? WHERE id = ?", params![name, id]).map_err(|e| e.to_string())?;
                drop(conn);
                Ok(json!({ "ok": true }))
            }
            _ => unreachable!(),
        }
    }

    /// 设置 API
    fn api_settings(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            "settings:get" => {
                let key = p_str(p, "key");
                let def = p.get("def").cloned().unwrap_or(Value::Null);
                let raw = self.get_setting(&key, "");
                if raw.is_empty() { Ok(json!({ "value": def })) } else { Ok(json!({ "value": raw })) }
            }
            "settings:set" => {
                let key = p_str(p, "key");
                let value = p.get("value").cloned().unwrap_or(Value::Null);
                let val_str = match &value { Value::String(s) => s.clone(), Value::Null => String::new(), other => other.to_string() };
                self.set_setting(&key, &val_str);
                Ok(json!({ "ok": true }))
            }
            "settings:toggleCategory" => {
                let cat = p_str(p, "category");
                let enabled = p_bool(p, "enabled");
                let mut disabled = self.get_disabled_categories();
                if enabled { disabled.retain(|c| c != &cat); } else if !disabled.contains(&cat) { disabled.push(cat); }
                self.set_setting("disabled_categories", &serde_json::to_string(&disabled).unwrap_or_else(|_| "[]".into()));
                self.recompute_excluded()?;
                Ok(json!({ "ok": true, "disabled": disabled }))
            }
            "app:info" => {
                Ok(json!({ "name": "小马过河关键词管理器", "version": env!("CARGO_PKG_VERSION") }))
            }
            _ => unreachable!(),
        }
    }

    /// 表头模型 API
    fn api_model(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            "model:list" => {
                let conn = self.conn.lock().unwrap();
                let mut rows = query_rows(&conn, "SELECT id, name, columns, created_at FROM header_models ORDER BY id", &[])?;
                drop(conn);
                for r in rows.iter_mut() {
                    if let Some(obj) = r.as_object_mut() {
                        let cols_raw = obj.get("columns").and_then(|v| v.as_str()).unwrap_or("[]");
                        let cols: Value = serde_json::from_str(cols_raw).unwrap_or(Value::Array(vec![]));
                        obj.insert("columns".into(), cols);
                    }
                }
                let titles = self.get_custom_field_titles();
                let custom_fields = self.get_custom_fields();
                let cf_list: Vec<Value> = custom_fields.iter().map(|f| {
                    let title = titles.get(f).cloned().or_else(|| pinyin::get_field_title(f).map(|s| s.to_string())).unwrap_or_else(|| f.clone());
                    json!({ "field": f, "title": title })
                }).collect();
                Ok(json!({ "rows": rows, "customFields": cf_list }))
            }
            "model:save" => {
                let name = p_str(p, "name");
                if name.is_empty() { return Err("模型名称不能为空".into()); }
                let mut columns = p.get("columns").cloned().unwrap_or(Value::Array(vec![]));
                if let Value::String(s) = &columns { columns = serde_json::from_str(s).unwrap_or(Value::Array(vec![])); }
                let cols_arr = columns.as_array().cloned().unwrap_or_default();
                if cols_arr.is_empty() { return Err("模型至少需要一列".into()); }
                if !cols_arr.iter().any(|c| c.get("field").and_then(|v| v.as_str()) == Some("keyword")) { return Err("模型必须包含 keyword 列".into()); }
                let clean_cols: Vec<Value> = cols_arr.iter().filter(|c| c.get("field").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false) && c.get("title").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false)).map(|c| {
                    json!({ "field": c.get("field").and_then(|v| v.as_str()).unwrap_or(""), "title": c.get("title").and_then(|v| v.as_str()).unwrap_or("") })
                }).collect();
                let cols_str = serde_json::to_string(&clean_cols).unwrap_or_else(|_| "[]".into());
                let conn = self.conn.lock().unwrap();
                if let Some(id) = p_i64(p, "id") {
                    let exist: Option<i64> = conn.query_row("SELECT id FROM header_models WHERE id = ?", [id], |r| r.get(0)).ok();
                    if exist.is_none() { drop(conn); return Err("模型不存在".into()); }
                    conn.execute("UPDATE header_models SET name = ?, columns = ? WHERE id = ?", params![name, cols_str, id]).map_err(|e| e.to_string())?;
                    drop(conn);
                    return Ok(json!({ "ok": true, "id": id }));
                }
                conn.execute("INSERT INTO header_models(name, columns) VALUES(?, ?)", params![name, cols_str]).map_err(|e| e.to_string())?;
                let id: i64 = conn.query_row("SELECT last_insert_rowid()", [], |r| r.get(0)).unwrap_or(0);
                drop(conn);
                Ok(json!({ "ok": true, "id": id }))
            }
            "model:delete" => {
                let id = p_i64(p, "id").ok_or("缺少模型ID")?;
                let conn = self.conn.lock().unwrap();
                let cnt = query_count(&conn, "SELECT COUNT(*) FROM header_models", &[]);
                if cnt <= 1 { drop(conn); return Err("至少保留一个模型".into()); }
                conn.execute("DELETE FROM header_models WHERE id = ?", [id]).map_err(|e| e.to_string())?;
                drop(conn);
                Ok(json!({ "ok": true }))
            }
            _ => unreachable!(),
        }
    }

    /// 自定义字段 API
    fn api_fields(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            "fields:listCustom" => {
                let titles = self.get_custom_field_titles();
                let custom_fields = self.get_custom_fields();
                let fields: Vec<Value> = custom_fields.iter().map(|f| {
                    let title = titles.get(f).cloned().or_else(|| pinyin::get_field_title(f).map(|s| s.to_string())).unwrap_or_else(|| f.clone());
                    json!({ "field": f, "title": title })
                }).collect();
                Ok(json!({ "fields": fields }))
            }
            "fields:addCustom" => {
                let name = p_str(p, "name");
                let field = if name.is_empty() { p_str(p, "field") } else { name };
                self.add_custom_field(&field)
            }
            "fields:suggest" => {
                let title = p_str(p, "title");
                Ok(json!({ "field": pinyin::suggest_field_name(&title) }))
            }
            "field:rename" => {
                let field = p_str(p, "field");
                let title = p_str(p, "title");
                if field.is_empty() { return Err("缺少字段名".into()); }
                if title.is_empty() { return Err("字段中文名不能为空".into()); }
                let all_titles = self.get_all_field_title_map();
                if let Some(existing_field) = all_titles.get(&title) {
                    if existing_field != &field { return Err(format!("字段中文名「{}」已被其他字段使用，不可重复", title)); }
                }
                let mut titles = self.get_custom_field_titles();
                titles.insert(field.clone(), title.clone());
                self.set_setting("custom_field_titles", &serde_json::to_string(&titles).unwrap_or_else(|_| "{}".into()));
                let mut cols = self.get_import_columns();
                if let Some(col) = cols.iter_mut().find(|c| c.get("field").and_then(|v| v.as_str()) == Some(field.as_str())) {
                    if let Some(obj) = col.as_object_mut() { obj.insert("title".into(), Value::String(title.clone())); }
                }
                self.set_setting_json("imported_columns", &Value::Array(cols));
                Ok(json!({ "ok": true, "titles": titles }))
            }
            "field:titles" => {
                Ok(json!({ "titles": self.get_custom_field_titles() }))
            }
            _ => unreachable!(),
        }
    }

    /// 来源平台 API
    fn api_sources(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            "sources:list" => Ok(json!({ "sources": self.get_import_sources() })),
            "sources:add" => {
                let name = p_str(p, "name");
                Ok(json!({ "sources": self.add_import_source(&name) }))
            }
            "sources:delete" => {
                let name = p_str(p, "name");
                self.remove_import_source(&name)
            }
            _ => unreachable!(),
        }
    }

    /// 已入库词库管理 API
    fn api_library(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            "library:list" => {
                let libs = self.get_libraries();
                let cats = self.get_lib_categories();
                let conn = self.conn.lock().unwrap();
                let mut counts = serde_json::Map::new();
                for lib in &libs {
                    let c = query_count(&conn, "SELECT COUNT(*) FROM keywords WHERE library = ? AND status = 1", &[SqlValue::Text(lib.clone())]);
                    counts.insert(lib.clone(), json!(c));
                }
                drop(conn);
                Ok(json!({ "libraries": libs, "counts": Value::Object(counts), "categories": cats }))
            }
            "library:add" => {
                let name = p_str(p, "name");
                let libs = self.add_library(&name)?;
                Ok(json!({ "libraries": libs, "added": name }))
            }
            "library:delete" => {
                let name = p_str(p, "name");
                let libs = self.delete_library(&name)?;
                Ok(json!({ "libraries": libs }))
            }
            "library:cat:add" => {
                let library = p_str(p, "library");
                let name = p_str(p, "name");
                let cats = self.add_lib_category(&library, &name)?;
                Ok(json!({ "categories": cats }))
            }
            "library:cat:delete" => {
                let library = p_str(p, "library");
                let name = p_str(p, "name");
                let cats = self.delete_lib_category(&library, &name)?;
                Ok(json!({ "categories": cats }))
            }
            _ => unreachable!(),
        }
    }

    /// 累计导入列（列设置）API
    fn api_columns(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            "columns:list" => {
                Ok(json!({ "columns": self.get_import_columns(), "hidden": self.get_hidden_columns() }))
            }
            "columns:setType" => {
                let field = p_str(p, "field");
                let typ = p_str(p, "type");
                if !["range", "enum", "text"].contains(&typ.as_str()) { return Err("无效类型".into()); }
                let mut cols = self.get_import_columns();
                let col = cols.iter_mut().find(|c| c.get("field").and_then(|v| v.as_str()) == Some(field.as_str()));
                let col = match col { Some(c) => c, None => return Err("字段不存在".into()) };
                if let Some(obj) = col.as_object_mut() { obj.insert("type".into(), Value::String(typ)); }
                self.set_setting_json("imported_columns", &Value::Array(cols.clone()));
                Ok(json!({ "columns": cols }))
            }
            "columns:options" => {
                let field = p_str(p, "field");
                Ok(json!({ "field": field, "options": self.get_column_options(&field) }))
            }
            "columns:addCustom" => {
                let name = p_str(p, "name");
                if name.is_empty() { return Err("列名不能为空".into()); }
                let r = self.add_custom_field(&name)?;
                let field = r.get("field").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let mut cols = self.get_import_columns();
                if !cols.iter().any(|c| c.get("field").and_then(|v| v.as_str()) == Some(field.as_str())) {
                    cols.push(json!({ "field": field, "title": name, "type": "text" }));
                    self.set_setting_json("imported_columns", &Value::Array(cols.clone()));
                }
                let titles = self.get_custom_field_titles();
                let title = titles.get(&field).cloned().or_else(|| pinyin::get_field_title(&field).map(|s| s.to_string())).unwrap_or_else(|| name.clone());
                let existed = r.get("existed").and_then(|v| v.as_bool()).unwrap_or(false);
                Ok(json!({ "ok": true, "field": field, "title": title, "existed": existed, "columns": cols }))
            }
            "columns:delete" => {
                let field = p_str(p, "field");
                if field.is_empty() { return Err("缺少字段名".into()); }
                if !field.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_') || field.starts_with(|c: char| c.is_ascii_digit()) {
                    return Err("非法字段名格式".into());
                }
                if CORE_SYS_FIELDS.contains(&field.as_str()) { return Err(format!("核心系统字段「{}」不允许删除", field)); }
                let cols: Vec<Value> = self.get_import_columns().into_iter().filter(|c| c.get("field").and_then(|v| v.as_str()) != Some(field.as_str())).collect();
                self.set_setting_json("imported_columns", &Value::Array(cols.clone()));
                let mut hidden = self.get_hidden_columns();
                if !hidden.contains(&field) { hidden.push(field.clone()); self.set_hidden_columns(&hidden); }
                let mut cleared: Vec<&str> = vec![];
                let conn = self.conn.lock().unwrap();
                for table in ["staging", "keywords", "excluded_keywords"] {
                    let result = conn.execute(&format!("UPDATE {} SET \"{}\" = ''", table, field), []);
                    match result {
                        Ok(_) => cleared.push(table),
                        Err(e) => {
                            let msg = e.to_string();
                            if !msg.to_lowercase().contains("no such column") { drop(conn); return Err(msg); }
                        }
                    }
                }
                drop(conn);
                Ok(json!({ "ok": true, "field": field, "cleared": cleared, "columns": cols }))
            }
            "columns:restore" => {
                let field = p_str(p, "field");
                if field.is_empty() { return Err("缺少字段名".into()); }
                let hidden: Vec<String> = self.get_hidden_columns().into_iter().filter(|f| f != &field).collect();
                self.set_hidden_columns(&hidden);
                let mut cols = self.get_import_columns();
                if !cols.iter().any(|c| c.get("field").and_then(|v| v.as_str()) == Some(field.as_str())) {
                    let titles = self.get_custom_field_titles();
                    let custom = self.get_custom_fields();
                    let mut title = titles.get(&field).cloned().or_else(|| pinyin::get_field_title(&field).map(|s| s.to_string())).unwrap_or_else(|| field.clone());
                    let typ = "range";
                    let std_data_titles: HashMap<&str, &str> = HashMap::from([
                        ("competition", "竞争指数"), ("search_index", "月均搜索指数"), ("bid", "市场出价"),
                        ("tags", "推荐标签"), ("source_type", "来源类型"), ("source_file", "来源文件"),
                        ("source_platform", "来源平台"), ("note", "备注"),
                    ]);
                    if let Some(t) = std_data_titles.get(field.as_str()) { title = t.to_string(); }
                    let _ = custom; // custom not needed for title resolution here
                    cols.push(json!({ "field": field, "title": title, "type": typ }));
                    self.set_setting_json("imported_columns", &Value::Array(cols.clone()));
                }
                Ok(json!({ "ok": true, "field": field, "columns": cols }))
            }
            "columns:getSettings" => {
                Ok(json!({ "autoAdd": self.get_setting("auto_add_import_column", "1") == "1" }))
            }
            "columns:setSettings" => {
                if let Some(auto_add) = p.get("autoAdd").and_then(|v| v.as_bool()) {
                    self.set_setting("auto_add_import_column", if auto_add { "1" } else { "0" });
                }
                Ok(json!({ "ok": true, "autoAdd": self.get_setting("auto_add_import_column", "1") == "1" }))
            }
            _ => unreachable!(),
        }
    }

    /// 统计 API
    fn api_stats(&self, action: &str, _p: &Value) -> Result<Value, String> {
        match action {
            "stats" => {
                let conn = self.conn.lock().unwrap();
                let result = json!({
                    "keywords": query_count(&conn, "SELECT COUNT(*) FROM keywords WHERE status = 1", &[]),
                    "staging": query_count(&conn, "SELECT COUNT(*) FROM staging", &[]),
                    "staging_excluded": query_count(&conn, "SELECT COUNT(*) FROM staging WHERE is_excluded = 1", &[]),
                    "brand_words": query_count(&conn, "SELECT COUNT(*) FROM filter_words WHERE category = 'brand'", &[]),
                    "filter_words": query_count(&conn, "SELECT COUNT(*) FROM filter_words", &[]),
                    "batches": query_count(&conn, "SELECT COUNT(*) FROM import_batches", &[]),
                    "excluded_keywords": query_count(&conn, "SELECT COUNT(*) FROM excluded_keywords", &[])
                });
                drop(conn);
                Ok(result)
            }
            "stats:charts" => {
                let conn = self.conn.lock().unwrap();
                let comp_dist = query_rows(&conn, "SELECT competition AS name, COUNT(*) AS c FROM keywords WHERE status = 1 GROUP BY competition", &[])?;
                let search_ranges: Vec<(&str, i64, i64)> = vec![("0-1000", 0, 1000), ("1000-5000", 1000, 5000), ("5000-1万", 5000, 10000), ("1万-5万", 10000, 50000), ("5万+", 50000, 999999999)];
                let search_dist: Vec<Value> = search_ranges.iter().map(|(name, min, max)| {
                    json!({ "name": name, "c": query_count(&conn, "SELECT COUNT(*) FROM keywords WHERE status = 1 AND search_index >= ? AND search_index < ?", &[SqlValue::Integer(*min), SqlValue::Integer(*max)]) })
                }).collect();
                let bid_ranges: Vec<(&str, f64, f64)> = vec![("0-0.5元", 0.0, 0.5), ("0.5-1元", 0.5, 1.0), ("1-2元", 1.0, 2.0), ("2-5元", 2.0, 5.0), ("5元+", 5.0, 999999.0)];
                let bid_dist: Vec<Value> = bid_ranges.iter().map(|(name, min, max)| {
                    json!({ "name": name, "c": query_count(&conn, "SELECT COUNT(*) FROM keywords WHERE status = 1 AND bid >= ? AND bid < ?", &[SqlValue::Real(*min), SqlValue::Real(*max)]) })
                }).collect();
                let lib_dist = query_rows(&conn, "SELECT library AS name, COUNT(*) AS c FROM keywords WHERE status = 1 GROUP BY library ORDER BY c DESC", &[])?;
                let cat_dist = query_rows(&conn, "SELECT category AS name, COUNT(*) AS c FROM keywords WHERE status = 1 AND category IS NOT NULL AND category != '' GROUP BY category ORDER BY c DESC LIMIT 20", &[])?;
                // 关键词长度分布（短词/中词/长尾词）
                let len_dist = query_rows(&conn, "SELECT CASE WHEN LENGTH(keyword) <= 4 THEN '短词(≤4字)' WHEN LENGTH(keyword) <= 8 THEN '中词(5-8字)' WHEN LENGTH(keyword) <= 12 THEN '长词(9-12字)' ELSE '超长词(13字+)' END AS name, COUNT(*) AS c FROM keywords WHERE status = 1 GROUP BY name ORDER BY MIN(LENGTH(keyword))", &[])?;
                // 效果数据TOP榜（ROI TOP10 + 展现 TOP10）
                let roi_top = query_rows(&conn, "SELECT keyword AS name, roi AS v, cost, gmv FROM effect_data WHERE keyword_id > 0 AND roi > 0 ORDER BY roi DESC LIMIT 10", &[])?;
                let imp_top = query_rows(&conn, "SELECT keyword AS name, impressions AS v FROM effect_data WHERE keyword_id > 0 AND impressions > 0 ORDER BY impressions DESC LIMIT 10", &[])?;
                drop(conn);
                Ok(json!({ "compDist": comp_dist, "searchDist": search_dist, "bidDist": bid_dist, "libDist": lib_dist, "catDist": cat_dist, "lenDist": len_dist, "roiTop": roi_top, "impTop": imp_top }))
            }
            _ => unreachable!(),
        }
    }

    /// 导出 API
    fn api_export(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            "export" => {
                let wb = self.build_keywords_where(p);
                let mut all_params = wb.params().clone();
                let mut ids_where = String::new();
                if let Some(ids) = p_ids(p) {
                    if !ids.is_empty() {
                        let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                        ids_where = format!(" AND id IN ({})", ph);
                        all_params.extend(ids.iter().map(|i| SqlValue::Integer(*i)));
                    }
                }
                let conn = self.conn.lock().unwrap();
                let rows = query_rows(&conn, &format!("SELECT * FROM keywords {} {} ORDER BY search_index DESC", wb.where_str(), ids_where), &all_params)?;
                drop(conn);
                let col_cfg = self.get_export_columns(p, vec![
                    json!({ "field": "keyword", "title": "关键词" }), json!({ "field": "competition", "title": "竞争指数" }),
                    json!({ "field": "search_index", "title": "月均搜索指数" }), json!({ "field": "bid", "title": "市场出价" }),
                    json!({ "field": "tags", "title": "推荐标签" }), json!({ "field": "source_type", "title": "来源类型" }),
                    json!({ "field": "source_file", "title": "来源文件" }), json!({ "field": "note", "title": "备注" }),
                    json!({ "field": "created_at", "title": "入库时间" })
                ])?;
                let mut lines = vec![format!("\u{FEFF}{}", col_cfg.iter().map(|c| crate::file_parser::csv_cell(c.get("title").and_then(|v| v.as_str()).unwrap_or(""))).collect::<Vec<_>>().join(","))];
                for r in &rows {
                    let cells: Vec<String> = col_cfg.iter().map(|c| {
                        let field = c.get("field").and_then(|v| v.as_str()).unwrap_or("");
                        let mut v = r.get(field).and_then(|v| v.as_str()).unwrap_or("").to_string();
                        if field == "tags" {
                            let tags_list: Vec<String> = serde_json::from_str(&v).unwrap_or_default();
                            v = tags_list.join("|");
                        }
                        if field == "created_at" {
                            if let Ok(ts) = v.parse::<i64>() {
                                if ts > 0 { v = format_timestamp(ts); }
                            }
                        }
                        crate::file_parser::csv_cell(&v)
                    }).collect();
                    lines.push(cells.join(","));
                }
                Ok(json!({ "csv": lines.join("\r\n"), "count": rows.len() }))
            }
            _ => unreachable!(),
        }
    }

    /// 全局搜索 / 批次管理 API
    fn api_search_batch(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            "search:global" => {
                let q = p_str(p, "q");
                if q.is_empty() { return Ok(json!({ "keywords": [], "staging": [] })); }
                let like = format!("%{}%", q);
                let conn = self.conn.lock().unwrap();
                let keywords = query_rows(&conn, "SELECT id, keyword FROM keywords WHERE status = 1 AND keyword LIKE ? LIMIT 200", &[SqlValue::Text(like.clone())])?;
                let staging = query_rows(&conn, "SELECT id, keyword FROM staging WHERE keyword LIKE ? LIMIT 200", &[SqlValue::Text(like)])?;
                drop(conn);
                Ok(json!({ "keywords": keywords, "staging": staging }))
            }
            "batch:list" => {
                let conn = self.conn.lock().unwrap();
                let mut batches = query_rows(&conn, "SELECT * FROM import_batches ORDER BY created_at DESC LIMIT 30", &[])?;
                drop(conn);
                for b in &mut batches {
                    if let Some(obj) = b.as_object_mut() {
                        let id = obj.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
                        let conn = self.conn.lock().unwrap();
                        let count = query_count(&conn, "SELECT COUNT(*) FROM staging WHERE batch_id = ?", &[SqlValue::Integer(id)]);
                        drop(conn);
                        obj.insert("staging_count".into(), json!(count));
                    }
                }
                Ok(json!({ "batches": batches }))
            }
            "batch:delete" => {
                let id = p_i64(p, "id");
                let conn = self.conn.lock().unwrap();
                conn.execute("DELETE FROM staging WHERE batch_id = ?", [id]).map_err(|e| e.to_string())?;
                conn.execute("DELETE FROM import_batches WHERE id = ?", [id]).map_err(|e| e.to_string())?;
                drop(conn);
                Ok(json!({ "ok": true }))
            }
            _ => unreachable!(),
        }
    }

    /// 效果数据 API
    fn api_effect(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            "effect:import" => {
                let files: Vec<Value> = p.get("files").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                if files.is_empty() { return Err("未选择文件".into()); }
                // 直通车报表常见列名 → 字段映射（补充更多别名提高自动匹配率）
                let col_map: &[(&str, &[&str])] = &[
                    ("keyword", &["关键词", "keyword", "词"]),
                    ("impressions", &["展现量", "展现", "impressions", "impression"]),
                    ("clicks", &["点击量", "点击次数", "点击", "clicks", "click"]),
                    ("click_rate", &["点击率", "ctr", "click_rate"]),
                    ("cost", &["花费", "总花费", "消耗", "消耗金额", "cost"]),
                    ("cpc", &["平均点击花费", "cpc", "ppc"]),
                    ("cpm", &["千次展现花费", "cpm"]),
                    ("orders", &["成交笔数", "订单数", "成交订单", "成交订单数", "交易笔数", "orders", "order_count"]),
                    ("gmv", &["成交金额", "销售额", "交易金额", "销售金额", "gmv", "sales"]),
                    ("roi", &["投入产出比", "roi", "roas"]),
                    ("fav", &["收藏宝贝数", "收藏数", "收藏量"]),
                    ("cart", &["加购宝贝数", "加购数", "加购量"]),
                ];
                let mut total: i64 = 0; let mut matched: i64 = 0; let mut unmatched: i64 = 0; let mut skipped_no_kw: i64 = 0;
                let conn = self.conn.lock().unwrap();
                conn.execute_batch("BEGIN").map_err(|e| e.to_string())?;
                let result = (|| -> Result<(), String> {
                    for f in &files {
                        let parsed = match Self::parse_file_from_json(f)? { Some(pf) => pf, None => continue };
                        // 自动匹配列名（大小写不敏感、去空白、包含匹配，与 db.js 一致）
                        let mut col_headers: HashMap<&str, String> = HashMap::new();
                        for &(field, names) in col_map {
                            for h in &parsed.headers {
                                let hl = h.to_lowercase().replace(|c: char| c.is_whitespace(), "");
                                if names.iter().any(|n| { let nl = n.to_lowercase(); hl == nl || hl.contains(&nl) }) {
                                    if !col_headers.contains_key(field) { col_headers.insert(field, h.clone()); }
                                    break;
                                }
                            }
                        }
                        if !col_headers.contains_key("keyword") { continue; }
                        let kw_header = col_headers["keyword"].clone();
                        for row in &parsed.rows {
                            let kw_raw = row.get(kw_header.as_str()).map(|s| s.as_str()).unwrap_or("");
                            let kw = crate::file_parser::clean_keyword(kw_raw);
                            if kw.is_empty() { skipped_no_kw += 1; continue; }
                            let kwl = kw.to_lowercase();
                            let kid: i64 = conn.query_row("SELECT id FROM keywords WHERE keyword_lower = ?", params![&kwl], |r| r.get(0)).unwrap_or(0);
                            if kid > 0 { matched += 1; } else { unmatched += 1; }
                            total += 1;
                            let impressions = col_headers.get("impressions").and_then(|h| row.get(h.as_str())).map(|v| to_num(v)).unwrap_or(0.0);
                            let clicks = col_headers.get("clicks").and_then(|h| row.get(h.as_str())).map(|v| to_num(v)).unwrap_or(0.0);
                            let cost = col_headers.get("cost").and_then(|h| row.get(h.as_str())).map(|v| to_num(v)).unwrap_or(0.0);
                            let cpc = col_headers.get("cpc").and_then(|h| row.get(h.as_str())).map(|v| to_num(v)).unwrap_or(0.0);
                            let orders = col_headers.get("orders").and_then(|h| row.get(h.as_str())).map(|v| to_num(v)).unwrap_or(0.0);
                            let gmv = col_headers.get("gmv").and_then(|h| row.get(h.as_str())).map(|v| to_num(v)).unwrap_or(0.0);
                            let roi = col_headers.get("roi").and_then(|h| row.get(h.as_str())).map(|v| to_num(v)).unwrap_or(0.0);
                            let click_rate = col_headers.get("click_rate").and_then(|h| row.get(h.as_str())).map(|v| to_num(v)).unwrap_or(0.0);
                            let cpm = col_headers.get("cpm").and_then(|h| row.get(h.as_str())).map(|v| to_num(v)).unwrap_or(0.0);
                            let fav = col_headers.get("fav").and_then(|h| row.get(h.as_str())).map(|v| to_num(v)).unwrap_or(0.0);
                            let cart = col_headers.get("cart").and_then(|h| row.get(h.as_str())).map(|v| to_num(v)).unwrap_or(0.0);
                            conn.execute(
                                "INSERT INTO effect_data(keyword_id, keyword, keyword_lower, impressions, clicks, cost, cpc, orders, gmv, roi, click_rate, cpm, fav, cart, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch()) ON CONFLICT(keyword_lower) DO UPDATE SET keyword_id = excluded.keyword_id, impressions = excluded.impressions, clicks = excluded.clicks, cost = excluded.cost, cpc = excluded.cpc, orders = excluded.orders, gmv = excluded.gmv, roi = excluded.roi, click_rate = excluded.click_rate, cpm = excluded.cpm, fav = excluded.fav, cart = excluded.cart, updated_at = unixepoch()",
                                params![kid, kw, kwl, impressions, clicks, cost, cpc, orders, gmv, roi, click_rate, cpm, fav, cart],
                            ).map_err(|e| e.to_string())?;
                        }
                    }
                    Ok(())
                })();
                match result {
                    Ok(_) => { conn.execute_batch("COMMIT").map_err(|e| e.to_string())?; }
                    Err(e) => { let _ = conn.execute_batch("ROLLBACK"); drop(conn); return Err(e); }
                }
                drop(conn);
                Ok(json!({ "ok": true, "total": total, "matched": matched, "unmatched": unmatched, "skippedNoKw": skipped_no_kw }))
            }
            "effect:list" => {
                let page = p.get("page").and_then(|v| v.as_i64()).unwrap_or(1).max(1);
                let limit = p.get("limit").or_else(|| p.get("pageSize")).and_then(|v| v.as_i64()).unwrap_or(50).clamp(1, 500);
                let matched_only = p.get("matched_only").and_then(|v| v.as_bool()).unwrap_or(false);
                let conn = self.conn.lock().unwrap();
                let where_clause = if matched_only { "WHERE e.keyword_id > 0" } else { "" };
                let total = query_count(&conn, &format!("SELECT COUNT(*) FROM effect_data e {}", where_clause), &[]);
                let rows = query_rows(&conn, &format!(
                    "SELECT e.*, k.search_index, k.bid, k.competition, k.library FROM effect_data e LEFT JOIN keywords k ON e.keyword_id = k.id {} ORDER BY e.cost DESC LIMIT ? OFFSET ?",
                    where_clause
                ), &[SqlValue::Integer(limit), SqlValue::Integer((page - 1) * limit)])?;
                drop(conn);
                Ok(json!({ "rows": rows, "total": total, "page": page, "pageSize": limit }))
            }
            "effect:stats" => {
                let conn = self.conn.lock().unwrap();
                let row = query_rows(&conn, "SELECT COUNT(*) AS total, SUM(CASE WHEN keyword_id > 0 THEN 1 ELSE 0 END) AS matched, COALESCE(SUM(impressions),0) AS impressions, COALESCE(SUM(clicks),0) AS clicks, COALESCE(SUM(cost),0) AS cost, COALESCE(SUM(orders),0) AS orders, COALESCE(SUM(gmv),0) AS gmv FROM effect_data", &[])?;
                let s = row.first().cloned().unwrap_or(json!({}));
                let total = s.get("total").and_then(|v| v.as_i64()).unwrap_or(0);
                let matched = s.get("matched").and_then(|v| v.as_i64()).unwrap_or(0);
                let impressions = s.get("impressions").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let clicks = s.get("clicks").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let cost = s.get("cost").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let orders = s.get("orders").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let gmv = s.get("gmv").and_then(|v| v.as_f64()).unwrap_or(0.0);
                drop(conn);
                Ok(json!({
                    "total": total, "matched": matched,
                    "impressions": impressions, "clicks": clicks, "cost": cost, "orders": orders, "gmv": gmv,
                    "ctr": if impressions > 0.0 { clicks / impressions * 100.0 } else { 0.0 },
                    "avg_roi": if cost > 0.0 { gmv / cost } else { 0.0 },
                    "cpc": if clicks > 0.0 { cost / clicks } else { 0.0 },
                    "cv": if clicks > 0.0 { orders / clicks * 100.0 } else { 0.0 }
                }))
            }
            "effect:clear" => {
                let conn = self.conn.lock().unwrap();
                conn.execute("DELETE FROM effect_data", []).map_err(|e| e.to_string())?;
                drop(conn);
                Ok(json!({ "ok": true }))
            }
            _ => unreachable!(),
        }
    }

    /// 自动备份管理 API
    fn api_backup(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            // 列出备份目录中的自动备份文件
            "backup:list" => {
                let dir = self.get_backup_dir();
                let retention: i64 = self.get_setting("backup_retention_days", "7").parse().unwrap_or(7);
                let mut files: Vec<Value> = Vec::new();
                if let Ok(entries) = std::fs::read_dir(&dir) {
                    for e in entries.filter_map(|e| e.ok()) {
                        let name = match e.file_name().to_str() { Some(s) => s.to_string(), None => continue };
                        if name.starts_with("backup-") && name.ends_with(".db") {
                            let meta = e.metadata().ok();
                            let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                            let date = if name.len() == 17 { name[7..17].to_string() } else { name[7..name.len()-3].to_string() };
                            files.push(json!({
                                "name": name,
                                "date": date,
                                "size": size,
                            }));
                        }
                    }
                }
                files.sort_by(|a, b| b.get("date").and_then(|v| v.as_str()).cmp(&a.get("date").and_then(|v| v.as_str())));
                Ok(json!({ "files": files, "dir": dir.to_string_lossy(), "retention": retention }))
            }
            // 删除指定备份（仅允许删除备份目录内的 backup-*.db 文件）
            "backup:delete" => {
                let name = p_str(p, "name");
                if !is_safe_backup_name(&name) {
                    return Err("非法的备份文件名".into());
                }
                let path = self.get_backup_dir().join(&name);
                if !path.exists() { return Err("备份文件不存在".into()); }
                std::fs::remove_file(&path).map_err(|e| format!("删除失败: {}", e))?;
                Ok(json!({ "ok": true }))
            }
            // 从指定自动备份恢复
            "backup:restore" => {
                let name = p_str(p, "name");
                if !is_safe_backup_name(&name) {
                    return Err("非法的备份文件名".into());
                }
                let path = self.get_backup_dir().join(&name);
                if !path.exists() { return Err("备份文件不存在".into()); }
                let path_str = path.to_string_lossy().to_string();
                self.restore_from(&path_str, &self.data_dir)?;
                Ok(json!({ "ok": true }))
            }
            // 立即执行一次备份（文件名带时间戳，不覆盖当日自动备份）
            "backup:now" => {
                let dir = self.get_backup_dir();
                if !dir.exists() { let _ = std::fs::create_dir_all(&dir); }
                let now = chrono::Local::now();
                let stamp = now.format("%Y-%m-%d_%H%M%S").to_string();
                let dest = dir.join(format!("backup-{}.db", stamp));
                let dest_str = dest.to_string_lossy().replace('\\', "/").replace('\'', "''");
                let conn = self.conn.lock().unwrap();
                conn.execute_batch(&format!("VACUUM INTO '{}'", dest_str)).map_err(|e| format!("备份失败: {}", e))?;
                drop(conn);
                let size = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
                Ok(json!({ "ok": true, "name": dest.file_name().unwrap_or_default().to_string_lossy(), "size": size }))
            }
            _ => unreachable!(),
        }
    }

    /// 回收站 API
    fn api_trash(&self, action: &str, p: &Value) -> Result<Value, String> {
        match action {
            "trash:list" => {
                let page = p_i64(p, "page").unwrap_or(1).max(1);
                let limit = p_i64(p, "limit").or_else(|| p_i64(p, "pageSize")).unwrap_or(50).clamp(1, 500);
                let kw = p_str(p, "keyword");
                let conn = self.conn.lock().unwrap();
                let mut where_clauses: Vec<String> = vec![];
                let mut params: Vec<SqlValue> = vec![];
                if !kw.is_empty() { where_clauses.push("keyword LIKE ?".into()); params.push(SqlValue::Text(format!("%{}%", kw))); }
                let library = p_str(p, "library");
                if !library.is_empty() { where_clauses.push("library = ?".into()); params.push(SqlValue::Text(library)); }
                let w = if where_clauses.is_empty() { String::new() } else { format!("WHERE {}", where_clauses.join(" AND ")) };
                let total = query_count(&conn, &format!("SELECT COUNT(*) FROM keyword_trash {}", w), &params);
                let mut query_params = params.clone();
                query_params.push(SqlValue::Integer(limit));
                query_params.push(SqlValue::Integer((page - 1) * limit));
                let rows = query_rows(&conn, &format!("SELECT * FROM keyword_trash {} ORDER BY deleted_at DESC LIMIT ? OFFSET ?", w), &query_params)?;
                drop(conn);
                Ok(json!({ "rows": rows, "total": total, "page": page, "pageSize": limit }))
            }
            "trash:restore" => {
                let ids = p_ids(p).unwrap_or_default();
                if ids.is_empty() { return Err("请选择要恢复的关键词".into()); }
                let conn = self.conn.lock().unwrap();
                let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                // 恢复到原词库（如原词库已被删除则恢复到"通用库"）
                let mut restored: i64 = 0;
                let mut skipped: i64 = 0;
                let rows = query_rows(&conn, &format!("SELECT * FROM keyword_trash WHERE id IN ({})", ph), &ids.iter().map(|i| SqlValue::Integer(*i)).collect::<Vec<_>>())?;
                for row in &rows {
                    let kw = row.get("keyword").and_then(|s| s.as_str()).unwrap_or("");
                    let kwl = row.get("keyword_lower").and_then(|s| s.as_str()).unwrap_or("");
                    let lib = row.get("library").and_then(|s| s.as_str()).unwrap_or("通用库");
                    let cat = row.get("category").and_then(|s| s.as_str()).unwrap_or("");
                    let exists: i64 = conn.query_row("SELECT COUNT(*) FROM keywords WHERE keyword_lower = ? AND library = ?", params![kwl, lib], |r| r.get(0)).unwrap_or(0);
                    if exists > 0 { skipped += 1; continue; }
                    let comp = row.get("competition").and_then(|s| s.as_str()).unwrap_or("");
                    let si = row.get("search_index").and_then(|v| v.as_i64()).unwrap_or(0);
                    let bid = row.get("bid").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let tags = row.get("tags").and_then(|s| s.as_str()).unwrap_or("[]");
                    let st = row.get("source_type").and_then(|s| s.as_str()).unwrap_or("");
                    let sf = row.get("source_file").and_then(|s| s.as_str()).unwrap_or("");
                    let sp = row.get("source_platform").and_then(|s| s.as_str()).unwrap_or("");
                    let note = row.get("note").and_then(|s| s.as_str()).unwrap_or("");
                    let status = row.get("status").and_then(|v| v.as_i64()).unwrap_or(1);
                    let exempt = row.get("exempt_exclude").and_then(|v| v.as_i64()).unwrap_or(0);
                    let created = row.get("created_at").and_then(|v| v.as_i64()).unwrap_or(0);
                    let updated = row.get("updated_at").and_then(|v| v.as_i64()).unwrap_or(0);
                    conn.execute(
                        "INSERT INTO keywords(keyword, keyword_lower, competition, search_index, bid, tags, source_type, source_file, source_platform, note, status, library, category, exempt_exclude, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        params![kw, kwl, comp, si, bid, tags, st, sf, sp, note, status, lib, cat, exempt, created, updated],
                    ).map_err(|e| e.to_string())?;
                    restored += 1;
                }
                conn.execute(&format!("DELETE FROM keyword_trash WHERE id IN ({})", ph), rusqlite::params_from_iter(ids.iter())).map_err(|e| e.to_string())?;
                drop(conn);
                if restored > 0 { self.recompute_excluded()?; }
                Ok(json!({ "ok": true, "restored": restored, "skipped": skipped }))
            }
            "trash:delete" => {
                let ids = p_ids(p).unwrap_or_default();
                if ids.is_empty() { return Err("请选择要删除的项".into()); }
                let conn = self.conn.lock().unwrap();
                let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                conn.execute(&format!("DELETE FROM keyword_trash WHERE id IN ({})", ph), rusqlite::params_from_iter(ids.iter())).map_err(|e| e.to_string())?;
                drop(conn);
                Ok(json!({ "ok": true }))
            }
            "trash:clear" => {
                let conn = self.conn.lock().unwrap();
                let deleted = conn.execute("DELETE FROM keyword_trash", []).map_err(|e| e.to_string())?;
                drop(conn);
                Ok(json!({ "ok": true, "deleted": deleted }))
            }
            _ => unreachable!(),
        }
    }
}

/// 数字解析辅助：清洗字符串为 f64
fn to_num(s: &str) -> f64 {
    let cleaned: String = s.chars().filter(|c| c.is_ascii_digit() || *c == '.' || *c == '-').collect();
    cleaned.parse().unwrap_or(0.0)
}

/// 校验备份文件名安全性：backup-*.db，禁止路径分隔符和 ..
fn is_safe_backup_name(name: &str) -> bool {
    name.starts_with("backup-")
        && name.ends_with(".db")
        && name.len() > 11
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && !name.contains(':')
}