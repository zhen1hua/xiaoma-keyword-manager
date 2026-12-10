// ============================================================
// 小马过河关键词管理器 - 双向增量同步引擎（模块 3）
// ------------------------------------------------------------
// 同步顺序（关键）：先 push 后 pull
//   1. push：本地 sync_queue 变更 → 云端（带本地行快照 payload）
//   2. pull：云端 updated_at > 上次拉取时间 的变更 → 本地
//   3. LWW：后写覆盖，冲突写入 sync_log 可追溯
//
// 云端后端（统一 Backend 抽象）：
//   - Direct：sqlx 直连 PostgreSQL / MySQL（账号密码、API key 当口令）
//   - Gateway：REST 网关（SQLPub API Key，POST /query + /execute）
//
// 身份隔离：
//   user_id = 数据库账号身份（password=用户名；key 模式=key 派生哈希），
//   同一身份的多台设备共享数据；设备 ID 只记录"谁写的"，不用于隔离。
//
// 安全：
//   - 表名必须在 SYNC_TABLES 白名单；列名必须命中表实际 schema
//   - 直连全部参数绑定；网关无参数绑定，所有值必须经 sql_quote 转义
//   - payload 来自本地数据库；云端拉回的数据同样经过列名白名单校验
// ============================================================

use rusqlite::{params, Connection};
use sqlx::Row; // sqlx 的 row.get() 需要该 trait 在作用域
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::path::Path;

use crate::sync::{self, AUTH_API_KEY, AUTH_SQLPUB_API, DB_TYPE_MYSQL, DB_TYPE_POSTGRES, SYNC_TABLES};
use crate::sync_cloud::{ddl_for, sql_quote, GatewayClient, RemoteDb};

const PAGE_SIZE: u32 = 500;
const MAX_PAGES: u32 = 200;

/// 云端隔离身份：由数据库账号派生，不由设备 ID 派生。
/// password 模式直接用用户名；key 模式用 key 的哈希前 16 位（不落明文）。
pub fn cloud_identity(creds: &Value) -> Result<String, String> {
    let mode = creds["authMode"].as_str().unwrap_or("");
    if mode == AUTH_API_KEY || mode == AUTH_SQLPUB_API {
        let key = creds["apiKey"].as_str().unwrap_or("");
        if key.is_empty() {
            return Err("API key 模式未配置授权码".to_string());
        }
        let mut h = std::collections::hash_map::DefaultHasher::new();
        use std::hash::{Hash, Hasher};
        key.hash(&mut h);
        Ok(format!("key_{:016x}", h.finish()))
    } else {
        let u = creds["username"].as_str().unwrap_or("").trim();
        if u.is_empty() {
            return Err("账号密码模式未配置用户名，无法确定云端身份".to_string());
        }
        Ok(u.to_string())
    }
}

/// 把 rusqlite 值转成 JSON
fn sqlite_to_json(v: rusqlite::types::Value) -> Value {
    use rusqlite::types::Value as V;
    match v {
        V::Null => Value::Null,
        V::Integer(i) => json!(i),
        V::Real(f) => json!(f),
        V::Text(s) => Value::String(s),
        V::Blob(b) => json!(b),
    }
}

/// 把 JSON 值转成 rusqlite 参数值
fn json_to_sqlite(v: &Value) -> Result<rusqlite::types::Value, String> {
    use rusqlite::types::Value as V;
    Ok(match v {
        Value::Null => V::Null,
        Value::Bool(b) => V::Integer(if *b { 1 } else { 0 }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() { V::Integer(i) }
            else if let Some(f) = n.as_f64() { V::Real(f) }
            else { return Err("数字超出范围".to_string()); }
        }
        Value::String(s) => V::Text(s.clone()),
        _ => return Err("不支持的字段类型（对象/数组不能直接入库）".to_string()),
    })
}

/// 取表的实际列名集合（用于校验云端 payload 的列，防 SQL 注入）
fn table_columns(conn: &Connection, table: &str) -> Result<HashSet<String>, String> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({})", table))
        .map_err(|e| format!("读取表结构失败: {}", e))?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(1))
        .map_err(|e| format!("读取表结构失败: {}", e))?;
    let mut set = HashSet::new();
    for r in rows { set.insert(r.map_err(|e| e.to_string())?); }
    if set.is_empty() { return Err(format!("表 {} 不存在", table)); }
    Ok(set)
}

/// 校验表名在白名单内
fn check_table(table: &str) -> Result<(), String> {
    if SYNC_TABLES.iter().any(|(t, _)| *t == table) {
        Ok(())
    } else {
        Err(format!("表 {} 不在同步白名单内，拒绝操作", table))
    }
}

/// 按主键条件读取本地行，转成 JSON payload
fn read_row_payload(conn: &Connection, table: &str, row_key: &str) -> Result<Option<Value>, String> {
    check_table(table)?;
    let keys = SYNC_TABLES.iter().find(|(t, _)| *t == table).map(|(_, k)| *k).unwrap_or(&[]);
    let parts: Vec<&str> = row_key.split('\u{1f}').collect();
    if parts.len() != keys.len() {
        return Err(format!("主键数量不匹配: {} 期望 {} 实际 {}", table, keys.len(), parts.len()));
    }
    let where_clause = keys.iter().map(|k| format!("\"{}\" = ?", k)).collect::<Vec<_>>().join(" AND ");
    let sql = format!("SELECT * FROM {} WHERE {}", table, where_clause);
    let mut stmt = conn.prepare(&sql).map_err(|e| format!("读取本地行失败: {}", e))?;
    let cols: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
    let params: Vec<rusqlite::types::Value> = parts.iter()
        .map(|s| rusqlite::types::Value::Text(s.to_string())).collect();
    let mut rows = stmt.query(rusqlite::params_from_iter(params))
        .map_err(|e| format!("读取本地行失败: {}", e))?;
    if let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let mut map = Map::new();
        for (i, col) in cols.iter().enumerate() {
            let v: rusqlite::types::Value = row.get(i).map_err(|e| e.to_string())?;
            map.insert(col.clone(), sqlite_to_json(v));
        }
        Ok(Some(Value::Object(map)))
    } else {
        Ok(None)
    }
}

/// 把云端 payload 写回本地表（INSERT OR REPLACE），列名经过白名单校验
fn write_row_payload(conn: &Connection, table: &str, payload: &Value) -> Result<(), String> {
    check_table(table)?;
    let obj = payload.as_object().ok_or_else(|| "云端 payload 不是对象".to_string())?;
    if obj.is_empty() { return Err("云端 payload 为空".to_string()); }
    let valid = table_columns(&conn, table)?;
    for k in obj.keys() {
        if !valid.contains(k) {
            return Err(format!("云端 payload 含非法列 {}（表 {}），拒绝写入", k, table));
        }
    }
    let cols: Vec<&str> = obj.keys().map(|s| s.as_str()).collect();
    let placeholders = vec!["?"; cols.len()].join(",");
    let sql = format!("INSERT OR REPLACE INTO {} ({}) VALUES ({})", table, cols.join(","), placeholders);
    let values: Vec<rusqlite::types::Value> = obj.values().map(json_to_sqlite).collect::<Result<_, _>>()?;
    conn.execute(&sql, rusqlite::params_from_iter(values))
        .map_err(|e| format!("写入本地行失败: {}", e))?;
    Ok(())
}

/// 按主键删除本地行（主键来自 row_key，列名来自白名单）
fn delete_local_row(conn: &Connection, table: &str, row_key: &str) -> Result<(), String> {
    check_table(table)?;
    let keys = SYNC_TABLES.iter().find(|(t, _)| *t == table).map(|(_, k)| *k).unwrap_or(&[]);
    let parts: Vec<&str> = row_key.split('\u{1f}').collect();
    if parts.len() != keys.len() {
        return Err(format!("删除主键数量不匹配: {}", table));
    }
    let where_clause = keys.iter().map(|k| format!("\"{}\" = ?", k)).collect::<Vec<_>>().join(" AND ");
    let sql = format!("DELETE FROM {} WHERE {}", table, where_clause);
    conn.execute(&sql, rusqlite::params_from_iter(
        parts.iter().map(|s| rusqlite::types::Value::Text(s.to_string()))
    )).map_err(|e| format!("删除本地行失败: {}", e))?;
    Ok(())
}

/// 应用云端下发的 KV 墓碑：保留 deleted=1 的墓碑行而不是物理删除。
/// 关键：前端 applyCloudKv 依赖 kv_export_state 导出的 deletedKeys 去
/// 移除本机 localStorage 里的已删模板；若这里物理删行，墓碑就会丢失，
/// 换机后旧模板会"复活"。带 LWW 条件，避免旧墓碑覆盖本地更新值。
fn apply_incoming_kv_tombstone(conn: &Connection, key: &str, remote_ts: i64) -> Result<usize, rusqlite::Error> {
    conn.execute(
        "INSERT INTO cloud_kv(key,value,updated_at,deleted,pushed_at) VALUES(?1,'',?2,1,unixepoch()) \
         ON CONFLICT(key) DO UPDATE SET \
         deleted=CASE WHEN excluded.updated_at>=cloud_kv.updated_at THEN 1 ELSE cloud_kv.deleted END, \
         updated_at=CASE WHEN excluded.updated_at>=cloud_kv.updated_at THEN excluded.updated_at ELSE cloud_kv.updated_at END, \
         value=CASE WHEN excluded.updated_at>=cloud_kv.updated_at THEN '' ELSE cloud_kv.value END, \
         pushed_at=unixepoch()",
        params![key, remote_ts]
    )
}

// ============================================================
// 统一云端后端：sqlx 直连 / REST 网关
// ============================================================

#[derive(Debug, Clone)]
struct CloudRow {
    table_name: String,
    row_key: String,
    payload: Option<String>,
    deleted: i64,
    updated_at: i64,
}

#[derive(Debug, Clone)]
struct CloudKv {
    key: String,
    value: Option<String>,
    deleted: i64,
    updated_at: i64,
}

enum Backend {
    Direct(RemoteDb),
    Gateway(GatewayClient),
}

/// 网关模式专用：生成带 LWW 条件的行 upsert SQL（所有值已 sql_quote）
fn upsert_row_sql(dialect: &str, u: &str, t: &str, k: &str, p: &str, d: i64, ts: i64, dev: &str) -> String {
    let vals = format!("{},{},{},{},{},{},{}", u, t, k, p, d, ts, dev);
    if dialect == DB_TYPE_POSTGRES {
        format!("INSERT INTO kwf_cloud_rows(user_id,table_name,row_key,payload,deleted,updated_at,device_id) \
                 VALUES({}) ON CONFLICT(user_id,table_name,row_key) DO UPDATE SET \
                   payload=EXCLUDED.payload, deleted=EXCLUDED.deleted, \
                   updated_at=EXCLUDED.updated_at, device_id=EXCLUDED.device_id \
                 WHERE EXCLUDED.updated_at >= kwf_cloud_rows.updated_at", vals)
    } else {
        format!("INSERT INTO kwf_cloud_rows(user_id,table_name,row_key,payload,deleted,updated_at,device_id) \
                 VALUES({}) ON DUPLICATE KEY UPDATE \
                   payload=IF(VALUES(updated_at)>=kwf_cloud_rows.updated_at,VALUES(payload),kwf_cloud_rows.payload), \
                   deleted=IF(VALUES(updated_at)>=kwf_cloud_rows.updated_at,VALUES(deleted),kwf_cloud_rows.deleted), \
                   updated_at=GREATEST(VALUES(updated_at),kwf_cloud_rows.updated_at), \
                   device_id=IF(VALUES(updated_at)>=kwf_cloud_rows.updated_at,VALUES(device_id),kwf_cloud_rows.device_id)", vals)
    }
}

/// 网关模式专用：生成带 LWW 条件的 KV upsert SQL（所有值已 sql_quote）
fn upsert_kv_sql(dialect: &str, u: &str, k: &str, v: &str, d: i64, ts: i64, dev: &str) -> String {
    let vals = format!("{},{},{},{},{},{}", u, k, v, d, ts, dev);
    if dialect == DB_TYPE_POSTGRES {
        format!("INSERT INTO kwf_cloud_kv(user_id,kv_key,kv_value,deleted,updated_at,device_id) \
                 VALUES({}) ON CONFLICT(user_id,kv_key) DO UPDATE SET \
                   kv_value=EXCLUDED.kv_value, deleted=EXCLUDED.deleted, \
                   updated_at=EXCLUDED.updated_at, device_id=EXCLUDED.device_id \
                 WHERE EXCLUDED.updated_at >= kwf_cloud_kv.updated_at", vals)
    } else {
        format!("INSERT INTO kwf_cloud_kv(user_id,kv_key,kv_value,deleted,updated_at,device_id) \
                 VALUES({}) ON DUPLICATE KEY UPDATE \
                   kv_value=IF(VALUES(updated_at)>=kwf_cloud_kv.updated_at,VALUES(kv_value),kwf_cloud_kv.kv_value), \
                   deleted=IF(VALUES(updated_at)>=kwf_cloud_kv.updated_at,VALUES(deleted),kwf_cloud_kv.deleted), \
                   updated_at=GREATEST(VALUES(updated_at),kwf_cloud_kv.updated_at), \
                   device_id=IF(VALUES(updated_at)>=kwf_cloud_kv.updated_at,VALUES(device_id),kwf_cloud_kv.device_id)", vals)
    }
}

impl Backend {
    async fn connect(creds: &Value) -> Result<Self, String> {
        if creds["authMode"].as_str().unwrap_or("") == AUTH_SQLPUB_API {
            return Ok(Backend::Gateway(GatewayClient::from_credentials(creds)?));
        }
        Ok(Backend::Direct(RemoteDb::connect(creds).await?))
    }

    fn dialect(&self) -> &'static str {
        match self {
            Backend::Direct(d) => d.dialect(),
            Backend::Gateway(g) => if g.is_pg() { DB_TYPE_POSTGRES } else { DB_TYPE_MYSQL },
        }
    }

    async fn ensure_schema(&self, user_id: &str) -> Result<(), String> {
        match self {
            Backend::Direct(d) => d.ensure_schema(user_id).await,
            Backend::Gateway(g) => {
                if user_id.trim().is_empty() { return Err("user_id 不能为空".to_string()); }
                for stmt in ddl_for(self.dialect(), false) {
                    if let Err(e) = g.execute(&stmt).await {
                        // MySQL 1050 / "already exists" 为幂等重复建表，忽略
                        if !e.contains("1050") && !e.contains("already exists") {
                            return Err(e);
                        }
                    }
                }
                Ok(())
            }
        }
    }

    async fn push_row(&self, user_id: &str, table: &str, row_key: &str,
                      payload: &str, deleted: i64, ts: i64, device_id: &str) -> Result<(), String> {
        match self {
            Backend::Direct(RemoteDb::Postgres(pool)) => sqlx::query(
                "INSERT INTO kwf_cloud_rows(user_id,table_name,row_key,payload,deleted,updated_at,device_id) \
                 VALUES($1,$2,$3,$4,$5,$6,$7) \
                 ON CONFLICT(user_id,table_name,row_key) DO UPDATE SET \
                   payload=EXCLUDED.payload, deleted=EXCLUDED.deleted, \
                   updated_at=EXCLUDED.updated_at, device_id=EXCLUDED.device_id \
                 WHERE EXCLUDED.updated_at >= kwf_cloud_rows.updated_at"
            ).bind(user_id).bind(table).bind(row_key).bind(payload)
             .bind(deleted).bind(ts).bind(device_id).execute(pool).await
             .map(|_| ()).map_err(|e| e.to_string()),
            Backend::Direct(RemoteDb::Mysql(pool)) => sqlx::query(
                "INSERT INTO kwf_cloud_rows(user_id,table_name,row_key,payload,deleted,updated_at,device_id) \
                 VALUES(?,?,?,?,?,?,?) \
                 ON DUPLICATE KEY UPDATE \
                   payload=IF(VALUES(updated_at)>=kwf_cloud_rows.updated_at,VALUES(payload),kwf_cloud_rows.payload), \
                   deleted=IF(VALUES(updated_at)>=kwf_cloud_rows.updated_at,VALUES(deleted),kwf_cloud_rows.deleted), \
                   updated_at=GREATEST(VALUES(updated_at),kwf_cloud_rows.updated_at), \
                   device_id=IF(VALUES(updated_at)>=kwf_cloud_rows.updated_at,VALUES(device_id),kwf_cloud_rows.device_id)"
            ).bind(user_id).bind(table).bind(row_key).bind(payload)
             .bind(deleted).bind(ts).bind(device_id).execute(pool).await
             .map(|_| ()).map_err(|e| e.to_string()),
            Backend::Gateway(g) => {
                let sql = upsert_row_sql(self.dialect(), &sql_quote(user_id), &sql_quote(table),
                    &sql_quote(row_key), &sql_quote(payload), deleted, ts, &sql_quote(device_id));
                g.execute(&sql).await.map(|_| ())
            }
        }
    }

    async fn push_kv(&self, user_id: &str, key: &str, value: &str,
                     deleted: i64, ts: i64, device_id: &str) -> Result<(), String> {
        match self {
            Backend::Direct(RemoteDb::Postgres(pool)) => sqlx::query(
                "INSERT INTO kwf_cloud_kv(user_id,kv_key,kv_value,deleted,updated_at,device_id) \
                 VALUES($1,$2,$3,$4,$5,$6) \
                 ON CONFLICT(user_id,kv_key) DO UPDATE SET \
                   kv_value=EXCLUDED.kv_value, deleted=EXCLUDED.deleted, \
                   updated_at=EXCLUDED.updated_at, device_id=EXCLUDED.device_id \
                 WHERE EXCLUDED.updated_at >= kwf_cloud_kv.updated_at"
            ).bind(user_id).bind(key).bind(value).bind(deleted).bind(ts).bind(device_id)
             .execute(pool).await.map(|_| ()).map_err(|e| e.to_string()),
            Backend::Direct(RemoteDb::Mysql(pool)) => sqlx::query(
                "INSERT INTO kwf_cloud_kv(user_id,kv_key,kv_value,deleted,updated_at,device_id) \
                 VALUES(?,?,?,?,?,?) \
                 ON DUPLICATE KEY UPDATE \
                   kv_value=IF(VALUES(updated_at)>=kwf_cloud_kv.updated_at,VALUES(kv_value),kwf_cloud_kv.kv_value), \
                   deleted=IF(VALUES(updated_at)>=kwf_cloud_kv.updated_at,VALUES(deleted),kwf_cloud_kv.deleted), \
                   updated_at=GREATEST(VALUES(updated_at),kwf_cloud_kv.updated_at), \
                   device_id=IF(VALUES(updated_at)>=kwf_cloud_kv.updated_at,VALUES(device_id),kwf_cloud_kv.device_id)"
            ).bind(user_id).bind(key).bind(value).bind(deleted).bind(ts).bind(device_id)
             .execute(pool).await.map(|_| ()).map_err(|e| e.to_string()),
            Backend::Gateway(g) => {
                let sql = upsert_kv_sql(self.dialect(), &sql_quote(user_id), &sql_quote(key),
                    &sql_quote(value), deleted, ts, &sql_quote(device_id));
                g.execute(&sql).await.map(|_| ())
            }
        }
    }

    async fn pull_rows_page(&self, user_id: &str, last_pull: i64, device_id: &str,
                            page: u32, page_size: u32) -> Result<Vec<CloudRow>, String> {
        let offset = page.saturating_sub(1) * page_size;
        match self {
            Backend::Direct(RemoteDb::Postgres(pool)) => {
                let rows = sqlx::query(
                    "SELECT table_name,row_key,payload,deleted,updated_at FROM kwf_cloud_rows \
                     WHERE user_id=$1 AND updated_at>$2 AND device_id<>$3 \
                     ORDER BY updated_at LIMIT $4 OFFSET $5"
                ).bind(user_id).bind(last_pull).bind(device_id)
                 .bind(page_size as i64).bind(offset as i64)
                 .fetch_all(pool).await.map_err(|e| e.to_string())?;
                Ok(rows.iter().map(|r| CloudRow {
                    table_name: r.get::<String, _>("table_name"),
                    row_key: r.get::<String, _>("row_key"),
                    payload: r.get::<Option<String>, _>("payload"),
                    deleted: r.get::<i64, _>("deleted"),
                    updated_at: r.get::<i64, _>("updated_at"),
                }).collect())
            }
            Backend::Direct(RemoteDb::Mysql(pool)) => {
                let rows = sqlx::query(
                    "SELECT table_name,row_key,payload,deleted,updated_at FROM kwf_cloud_rows \
                     WHERE user_id=? AND updated_at>? AND device_id<>? \
                     ORDER BY updated_at LIMIT ? OFFSET ?"
                ).bind(user_id).bind(last_pull).bind(device_id)
                 .bind(page_size as i64).bind(offset as i64)
                 .fetch_all(pool).await.map_err(|e| e.to_string())?;
                Ok(rows.iter().map(|r| CloudRow {
                    table_name: r.get::<String, _>("table_name"),
                    row_key: r.get::<String, _>("row_key"),
                    payload: r.get::<Option<String>, _>("payload"),
                    deleted: r.get::<i64, _>("deleted"),
                    updated_at: r.get::<i64, _>("updated_at"),
                }).collect())
            }
            Backend::Gateway(g) => {
                let sql = format!(
                    "SELECT table_name,row_key,payload,deleted,updated_at FROM kwf_cloud_rows \
                     WHERE user_id={} AND updated_at>{} AND device_id<>{} ORDER BY updated_at",
                    sql_quote(user_id), last_pull, sql_quote(device_id)
                );
                let rows = g.query_page(&sql, page, page_size).await?;
                Ok(rows.iter().map(|r| CloudRow {
                    table_name: r.get("table_name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    row_key: r.get("row_key").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    payload: r.get("payload").and_then(|v| v.as_str()).map(|s| s.to_string()),
                    deleted: r.get("deleted").and_then(|v| v.as_i64()).unwrap_or(0),
                    updated_at: r.get("updated_at").and_then(|v| v.as_i64()).unwrap_or(0),
                }).collect())
            }
        }
    }

    async fn pull_kv_page(&self, user_id: &str, last_pull: i64, device_id: &str,
                          page: u32, page_size: u32) -> Result<Vec<CloudKv>, String> {
        let offset = page.saturating_sub(1) * page_size;
        match self {
            Backend::Direct(RemoteDb::Postgres(pool)) => {
                let rows = sqlx::query(
                    "SELECT kv_key,kv_value,deleted,updated_at FROM kwf_cloud_kv \
                     WHERE user_id=$1 AND updated_at>$2 AND device_id<>$3 \
                     ORDER BY updated_at LIMIT $4 OFFSET $5"
                ).bind(user_id).bind(last_pull).bind(device_id)
                 .bind(page_size as i64).bind(offset as i64)
                 .fetch_all(pool).await.map_err(|e| e.to_string())?;
                Ok(rows.iter().map(|r| CloudKv {
                    key: r.get::<String, _>("kv_key"),
                    value: r.get::<Option<String>, _>("kv_value"),
                    deleted: r.get::<i64, _>("deleted"),
                    updated_at: r.get::<i64, _>("updated_at"),
                }).collect())
            }
            Backend::Direct(RemoteDb::Mysql(pool)) => {
                let rows = sqlx::query(
                    "SELECT kv_key,kv_value,deleted,updated_at FROM kwf_cloud_kv \
                     WHERE user_id=? AND updated_at>? AND device_id<>? \
                     ORDER BY updated_at LIMIT ? OFFSET ?"
                ).bind(user_id).bind(last_pull).bind(device_id)
                 .bind(page_size as i64).bind(offset as i64)
                 .fetch_all(pool).await.map_err(|e| e.to_string())?;
                Ok(rows.iter().map(|r| CloudKv {
                    key: r.get::<String, _>("kv_key"),
                    value: r.get::<Option<String>, _>("kv_value"),
                    deleted: r.get::<i64, _>("deleted"),
                    updated_at: r.get::<i64, _>("updated_at"),
                }).collect())
            }
            Backend::Gateway(g) => {
                let sql = format!(
                    "SELECT kv_key,kv_value,deleted,updated_at FROM kwf_cloud_kv \
                     WHERE user_id={} AND updated_at>{} AND device_id<>{} ORDER BY updated_at",
                    sql_quote(user_id), last_pull, sql_quote(device_id)
                );
                let rows = g.query_page(&sql, page, page_size).await?;
                Ok(rows.iter().map(|r| CloudKv {
                    key: r.get("kv_key").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    value: r.get("kv_value").and_then(|v| v.as_str()).map(|s| s.to_string()),
                    deleted: r.get("deleted").and_then(|v| v.as_i64()).unwrap_or(0),
                    updated_at: r.get("updated_at").and_then(|v| v.as_i64()).unwrap_or(0),
                }).collect())
            }
        }
    }
}

/// 同步结果统计
#[derive(Debug, Default)]
pub struct SyncReport {
    pub pushed: usize,
    pub pulled: usize,
    pub deleted: usize,
    pub conflicts: usize,
    pub errors: Vec<String>,
}

impl SyncReport {
    pub fn to_json(&self) -> Value {
        json!({
            "ok": self.errors.is_empty(),
            "pushed": self.pushed,
            "pulled": self.pulled,
            "deleted": self.deleted,
            "conflicts": self.conflicts,
            "errors": self.errors
        })
    }
}

/// 分页拉取全部（避免单次查询过大，也兼容网关 pageSize 限制）
async fn pull_all_rows(backend: &Backend, user_id: &str, last_pull: i64, device_id: &str,
                       report: &mut SyncReport) -> Vec<CloudRow> {
    let mut all = Vec::new();
    for page in 1..=MAX_PAGES {
        match backend.pull_rows_page(user_id, last_pull, device_id, page, PAGE_SIZE).await {
            Ok(rows) => {
                let more = rows.len() as u32 == PAGE_SIZE;
                all.extend(rows);
                if !more { break; }
            }
            Err(e) => { report.errors.push(format!("拉取云端数据失败: {}", e)); break; }
        }
    }
    all
}

async fn pull_all_kv(backend: &Backend, user_id: &str, last_pull: i64, device_id: &str,
                     report: &mut SyncReport) -> Vec<CloudKv> {
    let mut all = Vec::new();
    for page in 1..=MAX_PAGES {
        match backend.pull_kv_page(user_id, last_pull, device_id, page, PAGE_SIZE).await {
            Ok(rows) => {
                let more = rows.len() as u32 == PAGE_SIZE;
                all.extend(rows);
                if !more { break; }
            }
            Err(e) => { report.errors.push(format!("拉取云端 KV 失败: {}", e)); break; }
        }
    }
    all
}

/// 执行一次完整双向同步。
/// 自主打开独立 SQLite 连接（WAL 模式支持并发），避免持有全局 Mutex 跨越 await。
pub async fn sync_once(data_dir: &Path, creds: &Value, device_id: &str, last_pull: i64) -> Result<SyncReport, String> {
    let user_id = cloud_identity(creds)?;
    let backend = Backend::connect(creds).await?;
    backend.ensure_schema(&user_id).await?;

    let conn = Connection::open(data_dir.join("keywords.db"))
        .map_err(|e| format!("打开本地数据库失败: {}", e))?;
    conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(|e| e.to_string())?;
    // 数据安全硬防线：首次同步前必须先本地备份，失败则直接中止，不上传
    sync::ensure_first_sync_backup(&conn, data_dir)?;

    let mut report = SyncReport::default();

    // ===== 1. PUSH：本地变更 → 云端 =====
    let pending = sync::pending_changes(&conn, 5000)?;
    let mut pushed_seqs: Vec<i64> = Vec::new();
    for change in pending {
        let seq = change["seq"].as_i64().unwrap_or(0);
        let table = change["table"].as_str().unwrap_or("");
        let row_key = change["rowKey"].as_str().unwrap_or("");
        let ts = change["ts"].as_i64().unwrap_or(0);
        let op = change["op"].as_str().unwrap_or("");

        let (payload, deleted) = if op == "D" {
            (Value::Null, 1i64)
        } else {
            match read_row_payload(&conn, table, row_key) {
                Ok(Some(p)) => (p, 0i64),
                Ok(None) => (Value::Null, 1i64),
                Err(e) => { report.errors.push(format!("读取 {} 失败: {}", table, e)); continue; }
            }
        };
        let payload_str = payload.to_string();
        match backend.push_row(&user_id, table, row_key, &payload_str, deleted, ts, device_id).await {
            Ok(_) => { pushed_seqs.push(seq); report.pushed += 1; }
            Err(e) => report.errors.push(format!("推送 {} 失败: {}", table, e)),
        }
    }
    let _ = sync::mark_pushed(&conn, &pushed_seqs);

    // ===== 1b. PUSH KV：localStorage 模板等 =====
    let kv_pending = sync::kv_pending(&conn, 5000)?;
    let mut pushed_keys: Vec<String> = Vec::new();
    for kv in kv_pending {
        let key = kv["key"].as_str().unwrap_or("");
        let value = kv["value"].as_str().unwrap_or("");
        let updated = kv["updatedAt"].as_i64().unwrap_or(0);
        let deleted: i64 = if kv["deleted"].as_bool().unwrap_or(false) { 1 } else { 0 };
        match backend.push_kv(&user_id, key, value, deleted, updated, device_id).await {
            Ok(_) => { pushed_keys.push(key.to_string()); report.pushed += 1; }
            Err(e) => report.errors.push(format!("推送 KV {} 失败: {}", key, e)),
        }
    }
    let _ = sync::kv_mark_pushed(&conn, &pushed_keys);

    // ===== 2. PULL：云端变更 → 本地 =====
    let cloud_rows = pull_all_rows(&backend, &user_id, last_pull, device_id, &mut report).await;
    let _ = sync::set_applying(&conn, true);
    for row in cloud_rows {
        if let Err(e) = check_table(&row.table_name) {
            report.errors.push(e);
            continue;
        }
        let local_newer: i64 = conn.query_row(
            "SELECT MAX(ts) FROM sync_queue WHERE table_name=?1 AND row_key=?2",
            params![&row.table_name, &row.row_key], |r| r.get::<_, Option<i64>>(0)
        ).unwrap_or(None).unwrap_or(0);
        if local_newer > row.updated_at {
            report.conflicts += 1;
            let _ = sync::log_sync(&conn, "pull", &row.table_name, &row.row_key, "conflict",
                &format!("本地 ts={} 晚于云端 ts={}，保留本地", local_newer, row.updated_at));
            continue;
        }
        let result = if row.deleted == 1 {
            delete_local_row(&conn, &row.table_name, &row.row_key).map(|_| { report.deleted += 1; })
        } else {
            let p: Value = row.payload.as_deref()
                .and_then(|s| serde_json::from_str(s).ok())
                .unwrap_or(Value::Null);
            write_row_payload(&conn, &row.table_name, &p).map(|_| { report.pulled += 1; })
        };
        match result {
            Ok(_) => {
                let action = if row.deleted == 1 { "delete" } else { "upsert" };
                let _ = sync::log_sync(&conn, "pull", &row.table_name, &row.row_key, action,
                    &format!("云端 ts={}", row.updated_at));
            }
            Err(e) => report.errors.push(e),
        }
    }
    let _ = sync::set_applying(&conn, false);

    // ===== 2b. PULL KV =====
    let cloud_kv = pull_all_kv(&backend, &user_id, last_pull, device_id, &mut report).await;
    let _ = sync::set_applying(&conn, true);
    for row in cloud_kv {
        let local_newer: i64 = conn.query_row(
            "SELECT MAX(updated_at) FROM cloud_kv WHERE key=?1", params![row.key],
            |r| r.get::<_, Option<i64>>(0)
        ).unwrap_or(None).unwrap_or(0);
        if local_newer > row.updated_at {
            report.conflicts += 1;
            let _ = sync::log_sync(&conn, "pull", "kv", &row.key, "conflict",
                &format!("本地 ts={} 晚于云端 ts={}，保留本地", local_newer, row.updated_at));
            continue;
        }
        let result = if row.deleted == 1 {
            apply_incoming_kv_tombstone(&conn, &row.key, row.updated_at)
                .map(|_| { report.deleted += 1; })
        } else {
            conn.execute(
                "INSERT INTO cloud_kv(key,value,updated_at,deleted,pushed_at) VALUES(?1,?2,?3,0,unixepoch()) \
                 ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, \
                 deleted=0, pushed_at=unixepoch()",
                params![&row.key, &row.value.unwrap_or_default(), &row.updated_at]
            ).map(|_| { report.pulled += 1; })
        };
        if let Err(e) = result {
            report.errors.push(format!("应用 KV {} 失败: {}", row.key, e));
        } else {
            let _ = sync::log_sync(&conn, "pull", "kv", &row.key,
                if row.deleted == 1 { "delete" } else { "upsert" }, &format!("云端 ts={}", row.updated_at));
        }
    }
    let _ = sync::set_applying(&conn, false);

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs() as i64;
    let _ = sync::set_last_pull_at(&conn, now);
    let _ = sync::touch_last_sync(&conn)?;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_differs_by_mode() {
        let pw = json!({"authMode":"password","username":"alice","password":"pw"});
        assert_eq!(cloud_identity(&pw).unwrap(), "alice");

        let key = json!({"authMode":"api_key","apiKey":"abc123"});
        let id = cloud_identity(&key).unwrap();
        assert!(id.starts_with("key_"), "API key 身份应带前缀: {}", id);
        assert!(!id.contains("abc123"), "身份不得包含明文 key");
        assert_eq!(id, cloud_identity(&key).unwrap(), "同一 key 身份应稳定");

        let gw = json!({"authMode":"sqlpub_api","apiKey":"abc123"});
        assert_eq!(cloud_identity(&gw).unwrap(), id, "网关模式与直连 key 模式应共享身份");

        let key2 = json!({"authMode":"api_key","apiKey":"different"});
        assert_ne!(id, cloud_identity(&key2).unwrap(), "不同 key 应隔离");

        assert!(cloud_identity(&json!({"authMode":"password","username":""})).is_err());
    }

    #[test]
    fn table_whitelist_enforced() {
        assert!(check_table("keywords").is_ok());
        assert!(check_table("settings").is_ok());
        assert!(check_table("kwf_cloud_rows").is_err(), "云端内部表禁止作为同步表");
        assert!(check_table("keywords; DROP TABLE keywords").is_err());
    }

    #[test]
    fn gateway_upsert_sql_is_quoted_and_lww() {
        let u = sql_quote("user'1");
        let t = sql_quote("keywords");
        let k = sql_quote("a\u{1f}b");
        let p = sql_quote(r#"{"k":"'; DROP TABLE x; --"}"#);
        let dev = sql_quote("dev-1");
        let sql = upsert_row_sql(DB_TYPE_MYSQL, &u, &t, &k, &p, 1, 123, &dev);
        assert!(sql.contains("user''1"), "用户 ID 必须转义");
        assert!(sql.contains("''; DROP TABLE"), "payload 单引号必须翻倍");
        assert!(sql.contains("GREATEST"), "MySQL 分支必须有 LWW 保护");
        assert!(sql.contains(&sql_quote("a\u{1f}b")), "row_key 必须完整转义后写入");

        let pg = upsert_row_sql(DB_TYPE_POSTGRES, &u, &t, &k, &p, 1, 123, &dev);
        assert!(pg.contains("ON CONFLICT"), "PG 分支必须使用 ON CONFLICT");
        assert!(pg.contains("WHERE EXCLUDED.updated_at >="), "PG 分支必须有 LWW 条件");
    }

    #[test]
    fn payload_roundtrip_and_injection_blocked() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE keywords (id INTEGER PRIMARY KEY, keyword TEXT, bid REAL);").unwrap();
        let payload = json!({"id": 7, "keyword": "测试词", "bid": 1.25});
        write_row_payload(&c, "keywords", &payload).unwrap();
        let back = read_row_payload(&c, "keywords", "7").unwrap().unwrap();
        assert_eq!(back["keyword"], "测试词");
        assert_eq!(back["bid"], 1.25);

        let evil = json!({"id": 8, "keyword": "x", "1=1": "inject"});
        assert!(write_row_payload(&c, "keywords", &evil).is_err());
        c.execute_batch("CREATE TABLE filter_categories (library TEXT, category TEXT, sort_order INT);").unwrap();
        c.execute("INSERT INTO filter_categories VALUES('通用词库','口语词',1)", []).unwrap();
        let back = read_row_payload(&c, "filter_categories", "通用词库\u{1f}口语词").unwrap().unwrap();
        assert_eq!(back["sort_order"], 1);
        delete_local_row(&c, "filter_categories", "通用词库\u{1f}口语词").unwrap();
        let n: i64 = c.query_row("SELECT COUNT(*) FROM filter_categories", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    fn incoming_kv_tombstone_kept_for_frontend_backfill() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE cloud_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, \
             updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, pushed_at INTEGER);"
        ).unwrap();
        // 本机此前有一个有效模板
        c.execute("INSERT INTO cloud_kv(key,value,updated_at,deleted) \
                   VALUES('kwf_metric_tpls_x','{\"v\":1}',100,0)", []).unwrap();

        // 云端下发更晚的墓碑
        apply_incoming_kv_tombstone(&c, "kwf_metric_tpls_x", 200).unwrap();

        // 行必须保留为 deleted=1，而不是被物理删除
        let deleted: i64 = c.query_row(
            "SELECT deleted FROM cloud_kv WHERE key='kwf_metric_tpls_x'", [], |r| r.get(0)
        ).unwrap();
        assert_eq!(deleted, 1, "墓碑必须保留为 deleted=1 行，供 kv_export_state 导出");

        let state = crate::sync::kv_export_state(&c).unwrap();
        let dk = state["deletedKeys"].as_array().unwrap();
        assert!(dk.iter().any(|x| x.as_str() == Some("kwf_metric_tpls_x")),
            "前端必须能拿到被删模板的 key 才能从 localStorage 移除");
        assert!(state["items"].as_object().unwrap().get("kwf_metric_tpls_x").is_none());

        // 旧墓碑（ts 更小）不得覆盖本地更新的有效值
        c.execute("UPDATE cloud_kv SET deleted=0, value='{\"v\":9}', updated_at=500 \
                   WHERE key='kwf_metric_tpls_x'", []).unwrap();
        apply_incoming_kv_tombstone(&c, "kwf_metric_tpls_x", 300).unwrap();
        let (deleted, value, ts): (i64, String, i64) = c.query_row(
            "SELECT deleted,value,updated_at FROM cloud_kv WHERE key='kwf_metric_tpls_x'",
            [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        ).unwrap();
        assert_eq!(deleted, 0, "旧墓碑不能删除本地更新值");
        assert_eq!(value, "{\"v\":9}");
        assert_eq!(ts, 500);
    }
}
