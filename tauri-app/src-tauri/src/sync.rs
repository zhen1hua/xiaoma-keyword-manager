// ============================================================
// 小马过河关键词管理器 - 云端同步基础设施（模块 1）
// ------------------------------------------------------------
// 职责：
//   1. 定义需要同步的本地数据模型（11 张业务表 + localStorage KV 镜像）
//   2. 在本地 SQLite 建同步元数据表 + 变更捕获触发器（CDC）
//   3. 云端连接配置的保存/读取（对外返回的凭据一律脱敏）
//
// 边界：本模块不含任何网络驱动与同步算法（模块 2/3 实现）。
//       因此不引入新外部依赖，离线可编译。
//
// 安全说明：
//   密码 / API key 当前落在本地 settings 表，仅本机可读；
//   对前端只回传 passwordSet / apiKeySet 布尔值，绝不回传明文。
//   后续模块将改用系统凭据管理器加固。
// ============================================================

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// 远端数据库类型（用户自建，无固定服务商）
pub const DB_TYPE_POSTGRES: &str = "postgres";
pub const DB_TYPE_MYSQL: &str = "mysql";

/// 鉴权路线：API key（作为连接口令） / 账号密码 / REST 网关（API Key 走 HTTP API）
pub const AUTH_API_KEY: &str = "api_key";
pub const AUTH_PASSWORD: &str = "password";
pub const AUTH_SQLPUB_API: &str = "sqlpub_api";

/// 连接配置在 settings 表中的键名
const K_ENABLED: &str = "cloud_enabled";
const K_DB_TYPE: &str = "cloud_db_type";
const K_HOST: &str = "cloud_host";
const K_PORT: &str = "cloud_port";
const K_DATABASE: &str = "cloud_database";
const K_AUTH_MODE: &str = "cloud_auth_mode";
const K_USERNAME: &str = "cloud_username";
const K_PASSWORD: &str = "cloud_password";   // 敏感：禁止对外回传
const K_API_KEY: &str = "cloud_api_key";     // 敏感：禁止对外回传
const K_AUTO_SYNC: &str = "cloud_auto_sync";
const K_INTERVAL: &str = "cloud_interval_min";
const K_LAST_SYNC: &str = "cloud_last_sync_at";

/// 需要同步的业务表与主键（主键用于生成变更队列的 row_key）
/// 注意：keywords_fts 是 FTS5 虚表，由 keywords 触发器维护，不单独同步。
pub const SYNC_TABLES: &[(&str, &[&str])] = &[
    ("filter_words", &["id"]),
    ("industry_categories", &["id"]),
    ("filter_categories", &["library", "category"]),
    ("settings", &["key"]),
    ("header_models", &["id"]),
    ("import_batches", &["id"]),
    ("staging", &["id"]),
    ("keywords", &["id"]),
    ("effect_data", &["id"]),
    ("keyword_trash", &["id"]),
    ("excluded_keywords", &["id"]),
];

/// localStorage 中需要同步的键前缀。
/// 模板类数据（指标模板 / 表头模板 / 向导模板）主要落在这里，
/// 因此不能只同步 SQLite，必须把这些 KV 一并镜像到云端。
pub const KV_PREFIXES: &[&str] = &[
    "kwf_metric_tpls_",   // 指标模板
    "kwf_col_tpl_",       // 表头模板
    "kwf_wizard_templates",// 向导模板
    "kwf_wizard_workbench",// 向导工作台
    "kwf_wizard_memory",   // 向导记忆
    "kwf_filter_state_",   // 筛选状态
    "kwf_metrics_",        // 已选指标
    "kwf_metric_vals_",    // 指标自定义值
    "kwf_cols_",           // 列配置
    "kwf_colw_",           // 列宽
    "app_theme",           // 主题
    "app_custom_color",    // 自定义主题色
    "kw_ctx_menu_cfg",     // 右键菜单配置
];

/// 校验数据库类型
pub fn parse_db_type(s: &str) -> Result<&'static str, String> {
    match s.trim().to_ascii_lowercase().as_str() {
        "postgres" | "postgresql" | "pg" => Ok(DB_TYPE_POSTGRES),
        "mysql" | "mariadb" => Ok(DB_TYPE_MYSQL),
        _ => Err("数据库类型仅支持 postgres / mysql".to_string()),
    }
}

/// 校验鉴权方式
pub fn parse_auth_mode(s: &str) -> Result<&'static str, String> {
    match s.trim().to_ascii_lowercase().as_str() {
        "api_key" | "apikey" | "token" => Ok(AUTH_API_KEY),
        "password" | "username_password" | "userpass" => Ok(AUTH_PASSWORD),
        "sqlpub_api" | "sqlpub" | "gateway" => Ok(AUTH_SQLPUB_API),
        _ => Err("鉴权方式仅支持 api_key / password / sqlpub_api".to_string()),
    }
}

/// 初始化同步元数据表与变更捕获触发器。
/// 在 Db::init() 建表之后调用；幂等，重复调用安全。
pub fn init_sync_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS sync_state (
           key   TEXT PRIMARY KEY,
           value TEXT
         );
         CREATE TABLE IF NOT EXISTS sync_queue (
           seq        INTEGER PRIMARY KEY AUTOINCREMENT,
           table_name TEXT NOT NULL,
           row_key    TEXT NOT NULL,
           op         TEXT NOT NULL CHECK(op IN ('I','U','D')),
           ts         INTEGER NOT NULL DEFAULT (unixepoch()),
           pushed_at  INTEGER
         );
         CREATE INDEX IF NOT EXISTS idx_sync_queue_pending ON sync_queue(pushed_at, seq);
         CREATE TABLE IF NOT EXISTS cloud_kv (
           key        TEXT PRIMARY KEY,
           value      TEXT,
           updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
           deleted    INTEGER NOT NULL DEFAULT 0,
           pushed_at  INTEGER
         );
         CREATE INDEX IF NOT EXISTS idx_cloud_kv_pending ON cloud_kv(pushed_at, updated_at);
         CREATE TABLE IF NOT EXISTS sync_log (
           id         INTEGER PRIMARY KEY AUTOINCREMENT,
           ts         INTEGER NOT NULL DEFAULT (unixepoch()),
           direction  TEXT NOT NULL,          -- push / pull
           table_name TEXT NOT NULL,
           row_key    TEXT NOT NULL,
           action     TEXT NOT NULL,          -- upsert / delete / skip / conflict
           detail     TEXT DEFAULT ''
         );
         CREATE INDEX IF NOT EXISTS idx_sync_log_ts ON sync_log(ts DESC);"
    ).map_err(|e| format!("创建同步元数据表失败: {}", e))?;

    // 变更捕获触发器：只在非"同步回写"状态下入队，避免云端数据落本地时产生回环。
    // 同步引擎应用云端变更前后调用 set_applying(conn, true/false)。
    let guard = "NOT EXISTS (SELECT 1 FROM sync_state WHERE key='applying' AND value='1')";
    let mut ddl = String::new();
    for (table, keys) in SYNC_TABLES {
        let safe = table.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect::<String>();
        let new_expr = row_expr("new", keys);
        let old_expr = row_expr("old", keys);
        ddl.push_str(&format!(
            "CREATE TRIGGER IF NOT EXISTS sync_cap_i_{safe} AFTER INSERT ON {table} BEGIN \
               INSERT INTO sync_queue(table_name,row_key,op,ts) \
               SELECT '{table}', {new_expr}, 'I', unixepoch() WHERE {guard}; \
             END;
             CREATE TRIGGER IF NOT EXISTS sync_cap_u_{safe} AFTER UPDATE ON {table} BEGIN \
               INSERT INTO sync_queue(table_name,row_key,op,ts) \
               SELECT '{table}', {new_expr}, 'U', unixepoch() WHERE {guard}; \
             END;
             CREATE TRIGGER IF NOT EXISTS sync_cap_d_{safe} AFTER DELETE ON {table} BEGIN \
               INSERT INTO sync_queue(table_name,row_key,op,ts) \
               SELECT '{table}', {old_expr}, 'D', unixepoch() WHERE {guard}; \
             END;",
            safe = safe, table = table, new_expr = new_expr, old_expr = old_expr, guard = guard
        ));
    }
    conn.execute_batch(&ddl).map_err(|e| format!("创建变更捕获触发器失败: {}", e))?;

    // 初始化设备 ID（安装时生成一次，之后不变）
    let _ = get_or_create_device_id(conn)?;
    Ok(())
}

/// 生成主键表达式：多列主键用 ASCII 单元分隔符(31)拼接，避免与普通文本冲突
fn row_expr(alias: &str, keys: &[&str]) -> String {
    keys.iter()
        .map(|k| format!("CAST({}.\"{}\" AS TEXT)", alias, k))
        .collect::<Vec<_>>()
        .join(" || char(31) || ")
}

/// settings 表读写（带事务连接参数）
fn cfg_get(conn: &Connection, key: &str, def: &str) -> String {
    conn.query_row("SELECT value FROM settings WHERE key=?1", params![key], |r| r.get::<_, String>(0))
        .optional()
        .ok()
        .flatten()
        .unwrap_or_else(|| def.to_string())
}

fn cfg_set(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO settings(key,value) VALUES(?1,?2) \
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, value],
    ).map_err(|e| format!("保存配置 {} 失败: {}", key, e))?;
    Ok(())
}

/// 获取 / 创建设备 ID（无外部依赖：时间戳 + 进程号 + 内容哈希）
pub fn get_or_create_device_id(conn: &Connection) -> Result<String, String> {
    if let Ok(id) = conn.query_row(
        "SELECT value FROM sync_state WHERE key='device_id'", [], |r| r.get::<_, String>(0)
    ) {
        return Ok(id);
    }
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let mut h = DefaultHasher::new();
    (nanos, std::process::id()).hash(&mut h);
    let id = format!("{:016x}{:016x}", h.finish(), nanos as u64);
    conn.execute(
        "INSERT OR REPLACE INTO sync_state(key,value) VALUES('device_id',?1)", params![id],
    ).map_err(|e| format!("保存设备ID失败: {}", e))?;
    Ok(id)
}

/// 标记"正在应用云端变更"——触发器据此抑制回环入队
pub fn set_applying(conn: &Connection, on: bool) -> Result<(), String> {
    conn.execute(
        "INSERT INTO sync_state(key,value) VALUES('applying',?1) \
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![if on { "1" } else { "0" }],
    ).map_err(|e| format!("设置同步应用标志失败: {}", e))?;
    Ok(())
}

/// 保存云端连接配置。
/// 约定：password / apiKey 传空字符串表示"不修改已保存的凭据"，避免前端回显明文。
pub fn save_config(conn: &Connection, p: &Value) -> Result<Value, String> {
    let raw_type = p.get("dbType").and_then(|v| v.as_str()).unwrap_or(DB_TYPE_POSTGRES);
    let db_type = parse_db_type(raw_type)?;

    let raw_auth = p.get("authMode").and_then(|v| v.as_str()).unwrap_or(AUTH_PASSWORD);
    let auth_mode = parse_auth_mode(raw_auth)?;

    // REST 网关模式允许不填地址，默认使用官方 API 域名
    let mut host = p.get("host").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if host.is_empty() && auth_mode == AUTH_SQLPUB_API {
        host = "api.sqlpub.com".to_string();
    }
    if host.is_empty() {
        return Err("服务器地址不能为空".to_string());
    }
    if host.len() > 253 {
        return Err("服务器地址过长".to_string());
    }

    let port = p.get("port").and_then(|v| v.as_u64()).unwrap_or(match db_type {
        DB_TYPE_POSTGRES => 5432,
        _ => 3306,
    });
    if port == 0 || port > 65535 {
        return Err("端口必须在 1-65535 之间".to_string());
    }

    let database = p.get("database").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if database.is_empty() {
        return Err("数据库名不能为空".to_string());
    }

    let username = p.get("username").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if auth_mode == AUTH_PASSWORD && username.is_empty() {
        return Err("账号密码模式必须填写用户名".to_string());
    }

    let enabled = p.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
    let auto_sync = p.get("autoSync").and_then(|v| v.as_bool()).unwrap_or(true);
    let interval = p.get("intervalMin").and_then(|v| v.as_u64()).unwrap_or(5).clamp(1, 1440);

    let tx = conn.unchecked_transaction().map_err(|e| format!("开启配置事务失败: {}", e))?;
    cfg_set(&tx, K_DB_TYPE, db_type)?;
    cfg_set(&tx, K_HOST, &host)?;
    cfg_set(&tx, K_PORT, &port.to_string())?;
    cfg_set(&tx, K_DATABASE, &database)?;
    cfg_set(&tx, K_AUTH_MODE, auth_mode)?;
    cfg_set(&tx, K_USERNAME, &username)?;
    cfg_set(&tx, K_ENABLED, if enabled { "1" } else { "0" })?;
    cfg_set(&tx, K_AUTO_SYNC, if auto_sync { "1" } else { "0" })?;
    cfg_set(&tx, K_INTERVAL, &interval.to_string())?;

    // 敏感字段：只在用户显式填入新值时覆盖
    if let Some(v) = p.get("password").and_then(|x| x.as_str()) {
        if !v.is_empty() { cfg_set(&tx, K_PASSWORD, v)?; }
    }
    if let Some(v) = p.get("apiKey").and_then(|x| x.as_str()) {
        if !v.is_empty() { cfg_set(&tx, K_API_KEY, v)?; }
    }
    tx.commit().map_err(|e| format!("提交配置事务失败: {}", e))?;

    get_config(conn)
}

/// 读取配置（敏感字段脱敏，只回传是否已设置）
pub fn get_config(conn: &Connection) -> Result<Value, String> {
    let db_type = cfg_get(conn, K_DB_TYPE, DB_TYPE_POSTGRES);
    let auth_mode = cfg_get(conn, K_AUTH_MODE, AUTH_PASSWORD);
    let default_port = if parse_db_type(&db_type).unwrap_or(DB_TYPE_POSTGRES) == DB_TYPE_POSTGRES { 5432 } else { 3306 };
    let port: u16 = cfg_get(conn, K_PORT, &default_port.to_string()).parse().unwrap_or(default_port);
    let interval: u64 = cfg_get(conn, K_INTERVAL, "5").parse().unwrap_or(5);
    let last_sync: Option<i64> = conn.query_row(
        "SELECT value FROM settings WHERE key=?1", params![K_LAST_SYNC], |r| r.get::<_, String>(0)
    ).optional().ok().flatten().and_then(|s| s.parse().ok());

    Ok(json!({
        "enabled":      cfg_get(conn, K_ENABLED, "0") == "1",
        "dbType":       db_type,
        "host":         cfg_get(conn, K_HOST, ""),
        "port":         port,
        "database":     cfg_get(conn, K_DATABASE, ""),
        "authMode":     auth_mode,
        "username":     cfg_get(conn, K_USERNAME, ""),
        "passwordSet":  !cfg_get(conn, K_PASSWORD, "").is_empty(),
        "apiKeySet":    !cfg_get(conn, K_API_KEY, "").is_empty(),
        "autoSync":     cfg_get(conn, K_AUTO_SYNC, "1") == "1",
        "intervalMin":  interval,
        "deviceId":     get_or_create_device_id(conn)?,
        "lastSyncAt":   last_sync
    }))
}

/// 内部使用：取出连接所需的完整凭据（仅后端同步引擎调用，禁止前端入口暴露）
pub fn connection_credentials(conn: &Connection) -> Result<Value, String> {
    let cfg = get_config(conn)?;
    Ok(json!({
        "dbType":   cfg["dbType"],
        "host":     cfg["host"],
        "port":     cfg["port"],
        "database": cfg["database"],
        "authMode": cfg["authMode"],
        "username": cfg["username"],
        "password": cfg_get(conn, K_PASSWORD, ""),
        "apiKey":   cfg_get(conn, K_API_KEY, "")
    }))
}

/// 首次云同步前的强制本地备份（只做一次）。
/// 与每日 auto_backup 不同：这是数据安全的硬防线——第一次向云端推送之前，
/// 本地必须留下一份可恢复副本。备份失败则中止同步，绝不"裸奔"上传。
pub fn ensure_first_sync_backup(conn: &Connection, data_dir: &Path) -> Result<(), String> {
    if cfg_get(conn, "cloud_first_backup_done", "") == "1" {
        return Ok(());
    }
    // WAL 检查点：把已提交事务写回主库文件，保证复制出来的是一致快照
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .map_err(|e| format!("首次备份前 WAL 检查点失败: {}", e))?;
    let src = data_dir.join("keywords.db");
    if !src.exists() {
        return Err("本地数据库文件不存在，拒绝首次同步".to_string());
    }
    let custom = cfg_get(conn, "backup_path", "");
    let dir = if custom.trim().is_empty() {
        data_dir.join("backups")
    } else {
        PathBuf::from(custom.trim())
    };
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建备份目录失败: {}", e))?;
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let dest = dir.join(format!("backup-before-cloudsync-{}.db", stamp));
    std::fs::copy(&src, &dest).map_err(|e| format!("首次同步前备份失败: {}", e))?;
    cfg_set(conn, "cloud_first_backup_done", "1")?;
    Ok(())
}

/// 查询待推送的变更队列。
/// 安全红线：本机连接配置（cloud_*，含 cloud_password / cloud_api_key）属于设备本地凭据，
/// 绝不允许进入同步队列，否则会把明文口令推到云端。其他个人设置正常同步。
pub fn pending_changes(conn: &Connection, limit: i64) -> Result<Vec<Value>, String> {
    let limit = limit.clamp(1, 10000);
    let mut stmt = conn.prepare(
        "SELECT seq, table_name, row_key, op, ts FROM sync_queue \
         WHERE pushed_at IS NULL \
           AND NOT (table_name='settings' AND substr(row_key,1,6)='cloud_') \
         ORDER BY seq LIMIT ?1"
    ).map_err(|e| format!("查询变更队列失败: {}", e))?;
    let rows = stmt.query_map(params![limit], |r| {
        Ok(json!({
            "seq": r.get::<_, i64>(0)?,
            "table": r.get::<_, String>(1)?,
            "rowKey": r.get::<_, String>(2)?,
            "op": r.get::<_, String>(3)?,
            "ts": r.get::<_, i64>(4)?
        }))
    }).map_err(|e| format!("读取变更队列失败: {}", e))?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| format!("收集变更队列失败: {}", e))
}

/// 将指定 seq 标记为已推送
pub fn mark_pushed(conn: &Connection, seqs: &[i64]) -> Result<(), String> {
    if seqs.is_empty() { return Ok(()); }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    {
        let mut stmt = tx.prepare("UPDATE sync_queue SET pushed_at=unixepoch() WHERE seq=?1")
            .map_err(|e| e.to_string())?;
        for s in seqs {
            stmt.execute(params![s]).map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())
}

/// 记录同步日志（供冲突追溯）
pub fn log_sync(conn: &Connection, direction: &str, table: &str, row_key: &str, action: &str, detail: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO sync_log(direction,table_name,row_key,action,detail) VALUES(?1,?2,?3,?4,?5)",
        params![direction, table, row_key, action, detail],
    ).map_err(|e| format!("写同步日志失败: {}", e))?;
    Ok(())
}

/// 更新最近同步时间
pub fn touch_last_sync(conn: &Connection) -> Result<(), String> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs().to_string();
    cfg_set(conn, K_LAST_SYNC, &now)
}

/// 读取上次成功拉取的时间戳（增量同步水位线）
pub fn last_pull_at(conn: &Connection) -> i64 {
    conn.query_row("SELECT value FROM sync_state WHERE key='last_pull_at'", [], |r| r.get::<_, String>(0))
        .ok().and_then(|s| s.parse().ok()).unwrap_or(0)
}

/// 更新拉取水位线
pub fn set_last_pull_at(conn: &Connection, ts: i64) -> Result<(), String> {
    conn.execute(
        "INSERT INTO sync_state(key,value) VALUES('last_pull_at',?1) \
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![ts.to_string()],
    ).map(|_| ()).map_err(|e| format!("更新同步水位线失败: {}", e))
}

/// 写入 / 更新一条 localStorage 镜像（前端模板等 KV 数据落云端的入口）
pub fn kv_set(conn: &Connection, key: &str, value: &str, apply_from_cloud: bool) -> Result<Value, String> {
    if key.is_empty() || key.len() > 200 {
        return Err("KV 键名长度非法".to_string());
    }
    if apply_from_cloud {
        set_applying(conn, true)?;
    }
    let r = conn.execute(
        "INSERT INTO cloud_kv(key,value,updated_at,deleted,pushed_at) VALUES(?1,?2,unixepoch(),0,NULL) \
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=unixepoch(), \
         deleted=0, pushed_at=NULL",
        params![key, value],
    ).map_err(|e| format!("写入 KV 镜像失败: {}", e));
    if apply_from_cloud {
        let _ = set_applying(conn, false);
    }
    r?;
    Ok(json!({ "ok": true, "key": key }))
}

/// 删除一条 KV 镜像（墓碑：保留记录并置 deleted=1，防止云端旧值复活模板）
pub fn kv_delete(conn: &Connection, key: &str) -> Result<Value, String> {
    conn.execute(
        "UPDATE cloud_kv SET deleted=1, updated_at=unixepoch(), pushed_at=NULL WHERE key=?1",
        params![key],
    ).map_err(|e| format!("删除 KV 镜像失败: {}", e))?;
    Ok(json!({ "ok": true, "key": key }))
}

/// 读取 localStorage 镜像（供前端恢复模板等数据）
pub fn kv_get(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT value FROM cloud_kv WHERE key=?1 AND deleted=0", params![key], |r| r.get::<_, String>(0)
    ).optional().map_err(|e| format!("读取 KV 镜像失败: {}", e))
}

/// 导出全部 KV 镜像（前端"恢复全部模板"用）
pub fn kv_export(conn: &Connection) -> Result<Value, String> {
    let mut stmt = conn.prepare("SELECT key,value FROM cloud_kv WHERE deleted=0 ORDER BY key")
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| Ok(json!({ "key": r.get::<_, String>(0)?, "value": r.get::<_, String>(1)? })))
        .map_err(|e| e.to_string())?;
    let mut map = serde_json::Map::new();
    for row in rows {
        let row = row.map_err(|e| e.to_string())?;
        if let (Some(k), Some(v)) = (row["key"].as_str(), row["value"].as_str()) {
            map.insert(k.to_string(), Value::String(v.to_string()));
        }
    }
    Ok(Value::Object(map))
}

/// 导出 KV 镜像的完整同步状态（供前端回填 localStorage）。
/// 返回 { items: { key: { value, updatedAt } }, deletedKeys: [key...] }。
/// - items 仅含未删除项，带时间戳供前端 LWW 比较（只回填云端更新的）
/// - deletedKeys 是墓碑键，前端据此移除本机已删的模板，避免换机后复活
pub fn kv_export_state(conn: &Connection) -> Result<Value, String> {
    let mut stmt = conn.prepare(
        "SELECT key,value,updated_at FROM cloud_kv WHERE deleted=0 ORDER BY key"
    ).map_err(|e| e.to_string())?;
    let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
    let mut items = serde_json::Map::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let key: String = row.get(0).map_err(|e| e.to_string())?;
        let value: String = row.get(1).map_err(|e| e.to_string())?;
        let updated_at: i64 = row.get(2).map_err(|e| e.to_string())?;
        items.insert(key, json!({ "value": value, "updatedAt": updated_at }));
    }
    drop(rows);
    drop(stmt);

    let mut stmt = conn.prepare(
        "SELECT key FROM cloud_kv WHERE deleted=1 ORDER BY key"
    ).map_err(|e| e.to_string())?;
    let keys = stmt.query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;

    Ok(json!({ "items": Value::Object(items), "deletedKeys": keys }))
}

/// 查询待推送的 KV 变更
pub fn kv_pending(conn: &Connection, limit: i64) -> Result<Vec<Value>, String> {
    let limit = limit.clamp(1, 10000);
    let mut stmt = conn.prepare(
        "SELECT key,value,updated_at,deleted FROM cloud_kv \
         WHERE pushed_at IS NULL ORDER BY updated_at LIMIT ?1"
    ).map_err(|e| e.to_string())?;
    let rows = stmt.query_map(params![limit], |r| Ok(json!({
        "key": r.get::<_, String>(0)?,
        "value": r.get::<_, String>(1)?,
        "updatedAt": r.get::<_, i64>(2)?,
        "deleted": r.get::<_, i64>(3)? != 0
    }))).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

/// 标记 KV 已推送
pub fn kv_mark_pushed(conn: &Connection, keys: &[String]) -> Result<(), String> {
    if keys.is_empty() { return Ok(()); }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    {
        let mut stmt = tx.prepare("UPDATE cloud_kv SET pushed_at=unixepoch() WHERE key=?1")
            .map_err(|e| e.to_string())?;
        for k in keys {
            stmt.execute(params![k]).map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())
}

/// 同步总览状态
pub fn status(conn: &Connection) -> Result<Value, String> {
    let pending: i64 = conn.query_row("SELECT COUNT(*) FROM sync_queue WHERE pushed_at IS NULL", [], |r| r.get(0))
        .unwrap_or(0);
    let kv_pending: i64 = conn.query_row("SELECT COUNT(*) FROM cloud_kv WHERE pushed_at IS NULL", [], |r| r.get(0))
        .unwrap_or(0);
    let log_count: i64 = conn.query_row("SELECT COUNT(*) FROM sync_log", [], |r| r.get(0)).unwrap_or(0);
    let mut cfg = get_config(conn)?;
    if let Some(obj) = cfg.as_object_mut() {
        obj.insert("pendingChanges".to_string(), json!(pending));
        obj.insert("pendingKv".to_string(), json!(kv_pending));
        obj.insert("logCount".to_string(), json!(log_count));
        obj.insert("syncTables".to_string(), json!(SYNC_TABLES.iter().map(|(t, _)| *t).collect::<Vec<_>>()));
        obj.insert("kvPrefixes".to_string(), json!(KV_PREFIXES));
    }
    Ok(cfg)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem_db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        // 建业务表的最小骨架，触发器需要表真实存在
        c.execute_batch(
            "CREATE TABLE filter_words (id INTEGER PRIMARY KEY);
             CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE keywords (id INTEGER PRIMARY KEY);"
        ).unwrap();
        // 测试时只校验语法：用完整 schema 会依赖 db.rs，这里改为直接建同步表
        c.execute_batch(
            "CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE sync_queue (seq INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT NOT NULL,
               row_key TEXT NOT NULL, op TEXT NOT NULL CHECK(op IN ('I','U','D')),
               ts INTEGER NOT NULL DEFAULT (unixepoch()), pushed_at INTEGER);
             CREATE TABLE cloud_kv (key TEXT PRIMARY KEY, value TEXT,
               updated_at INTEGER NOT NULL DEFAULT (unixepoch()), deleted INTEGER NOT NULL DEFAULT 0,
               pushed_at INTEGER);
             CREATE TABLE sync_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL DEFAULT (unixepoch()),
               direction TEXT NOT NULL, table_name TEXT NOT NULL, row_key TEXT NOT NULL,
               action TEXT NOT NULL, detail TEXT DEFAULT '');"
        ).unwrap();
        c
    }

    /// 关键路径测试：init_sync_schema 必须能为全部 11 张表建出 33 个触发器，
    /// 且复合主键拼接语法正确、INSERT/UPDATE/DELETE 都能入队。
    #[test]
    fn init_schema_builds_all_triggers() {
        let c = Connection::open_in_memory().unwrap();
        let mut ddl = String::new();
        for (table, keys) in SYNC_TABLES {
            let cols = keys.iter().map(|k| format!("{} TEXT", k)).collect::<Vec<_>>().join(", ");
            ddl.push_str(&format!("CREATE TABLE {} ({});", table, cols));
        }
        c.execute_batch(&ddl).unwrap();

        init_sync_schema(&c).unwrap();

        let n: i64 = c.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name LIKE 'sync_cap_%'",
            [], |r| r.get(0)
        ).unwrap();
        assert_eq!(n, (SYNC_TABLES.len() * 3) as i64, "每张表应有 I/U/D 三个触发器");

        // 复合主键表：library + category
        c.execute("INSERT INTO filter_categories(library,category) VALUES('通用词库','口语词')", []).unwrap();
        let row: (String, String) = c.query_row(
            "SELECT table_name,row_key FROM sync_queue ORDER BY seq LIMIT 1", [], |r| Ok((r.get(0)?, r.get(1)?))
        ).unwrap();
        assert_eq!(row.0, "filter_categories");
        assert_eq!(row.1, format!("通用词库{}口语词", char::from(31)));

        // DELETE 也应入队
        c.execute("DELETE FROM filter_categories WHERE library='通用词库'", []).unwrap();
        let ops: Vec<String> = c.prepare("SELECT op FROM sync_queue ORDER BY seq")
            .unwrap().query_map([], |r| r.get::<_, String>(0)).unwrap()
            .collect::<Result<Vec<_>, _>>().unwrap();
        assert_eq!(ops, vec!["I", "D"]);
    }

    #[test]
    fn first_sync_backup_is_once_and_creates_file() {
        use std::fs;
        let tmp = std::env::temp_dir().join(format!("kwf_backup_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let db_path = tmp.join("keywords.db");
        let c = Connection::open(&db_path).unwrap();
        c.execute_batch("CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);").unwrap();

        ensure_first_sync_backup(&c, &tmp).unwrap();
        let backup_dir = tmp.join("backups");
        let first: Vec<_> = fs::read_dir(&backup_dir).unwrap()
            .filter_map(|e| e.ok()).collect();
        assert_eq!(first.len(), 1);
        assert!(first[0].file_name().to_string_lossy().starts_with("backup-before-cloudsync-"));

        ensure_first_sync_backup(&c, &tmp).unwrap();
        let second: Vec<_> = fs::read_dir(&backup_dir).unwrap()
            .filter_map(|e| e.ok()).collect();
        assert_eq!(second.len(), 1, "首次同步备份只应执行一次");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parse_types() {
        assert_eq!(parse_db_type("PostgreSQL").unwrap(), DB_TYPE_POSTGRES);
        assert_eq!(parse_db_type("mysql").unwrap(), DB_TYPE_MYSQL);
        assert!(parse_db_type("oracle").is_err());
        assert_eq!(parse_auth_mode("apiKey").unwrap(), AUTH_API_KEY);
        assert_eq!(parse_auth_mode("password").unwrap(), AUTH_PASSWORD);
    }

    /// 安全测试：连接配置（含敏感键）不得进入待同步队列
    #[test]
    fn credentials_never_enter_sync_queue() {
        let c = mem_db();
        c.execute_batch(
            "INSERT INTO sync_queue(table_name,row_key,op) VALUES('settings','cloud_password','U');
             INSERT INTO sync_queue(table_name,row_key,op) VALUES('settings','cloud_api_key','U');
             INSERT INTO sync_queue(table_name,row_key,op) VALUES('settings','app_theme','U');
             INSERT INTO sync_queue(table_name,row_key,op) VALUES('keywords','7','U');"
        ).unwrap();
        let pending = pending_changes(&c, 100).unwrap();
        let keys: Vec<&str> = pending.iter().filter_map(|v| v["rowKey"].as_str()).collect();
        assert!(!keys.contains(&"cloud_password"), "密码键禁止入队");
        assert!(!keys.contains(&"cloud_api_key"), "API key 禁止入队");
        assert!(keys.contains(&"app_theme"), "普通设置应正常同步");
        assert!(keys.contains(&"7"), "业务数据应正常同步");
        assert_eq!(pending.len(), 2);
    }

    #[test]
    fn config_roundtrip_and_redaction() {
        let c = mem_db();
        let saved = save_config(&c, &json!({
            "dbType": "mysql", "host": "db.example.com", "port": 3307,
            "database": "kwdb", "authMode": "api_key", "apiKey": "secret-key-123",
            "enabled": true, "autoSync": false, "intervalMin": 10
        })).unwrap();
        assert_eq!(saved["host"], "db.example.com");
        assert_eq!(saved["port"], 3307);
        assert_eq!(saved["apiKeySet"], true);
        assert!(saved.get("apiKey").is_none(), "配置回传必须脱敏");
        let cred = connection_credentials(&c).unwrap();
        assert_eq!(cred["apiKey"], "secret-key-123");
    }

    #[test]
    fn kv_mirror_and_pending() {
        let c = mem_db();
        kv_set(&c, "kwf_metric_tpls_demo", "[{\"name\":\"模板A\"}]", false).unwrap();
        let v = kv_get(&c, "kwf_metric_tpls_demo").unwrap().unwrap();
        assert!(v.contains("模板A"));
        let p = kv_pending(&c, 10).unwrap();
        assert_eq!(p.len(), 1);
        kv_mark_pushed(&c, &["kwf_metric_tpls_demo".to_string()]).unwrap();
        assert!(kv_pending(&c, 10).unwrap().is_empty());

        // 删除墓碑：记录保留、deleted=1、重新进入待推送
        kv_delete(&c, "kwf_metric_tpls_demo").unwrap();
        assert!(kv_get(&c, "kwf_metric_tpls_demo").unwrap().is_none());
        let p = kv_pending(&c, 10).unwrap();
        assert_eq!(p.len(), 1);
        assert_eq!(p[0]["deleted"], true);
        let exported = kv_export(&c).unwrap();
        assert!(exported.as_object().unwrap().is_empty(), "墓碑不应出现在导出中");
    }

    #[test]
    fn kv_export_state_for_frontend_backfill() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE cloud_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL, \
             deleted INTEGER NOT NULL DEFAULT 0, pushed_at INTEGER);"
        ).unwrap();
        c.execute("INSERT INTO cloud_kv(key,value,updated_at,deleted) VALUES('kwf_metric_tpls_demo','{\"a\":1}',12345,0)", []).unwrap();
        c.execute("INSERT INTO cloud_kv(key,value,updated_at,deleted) VALUES('kwf_col_tpl_old','x',9999,1)", []).unwrap();

        let state = kv_export_state(&c).unwrap();
        let items = state["items"].as_object().unwrap();
        let deleted = state["deletedKeys"].as_array().unwrap();

        assert_eq!(items.len(), 1, "有效项只含未删除的");
        assert_eq!(items["kwf_metric_tpls_demo"]["value"], "{\"a\":1}");
        assert_eq!(items["kwf_metric_tpls_demo"]["updatedAt"], 12345);
        assert_eq!(deleted.len(), 1, "墓碑键单独返回供前端移除");
        assert_eq!(deleted[0], "kwf_col_tpl_old");
    }

    #[test]
    fn triggers_capture_changes() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE filter_words (id INTEGER PRIMARY KEY, word TEXT);
             CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE sync_queue (seq INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT,
               row_key TEXT, op TEXT, ts INTEGER DEFAULT (unixepoch()), pushed_at INTEGER);"
        ).unwrap();
        // 只装 filter_words 的触发器验证入队与回环抑制
        c.execute_batch(
            "CREATE TRIGGER sync_cap_i_filter_words AFTER INSERT ON filter_words BEGIN
               INSERT INTO sync_queue(table_name,row_key,op,ts)
               SELECT 'filter_words', CAST(new.id AS TEXT), 'I', unixepoch()
               WHERE NOT EXISTS (SELECT 1 FROM sync_state WHERE key='applying' AND value='1');
             END;"
        ).unwrap();
        c.execute("INSERT INTO filter_words(id,word) VALUES(1,'测试')", []).unwrap();
        let n: i64 = c.query_row("SELECT COUNT(*) FROM sync_queue", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
        set_applying(&c, true).unwrap();
        c.execute("INSERT INTO filter_words(id,word) VALUES(2,'云端回写')", []).unwrap();
        set_applying(&c, false).unwrap();
        let n: i64 = c.query_row("SELECT COUNT(*) FROM sync_queue", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1, "应用云端变更时不应产生回环入队");
    }
}
