// ============================================================
// 小马过河关键词管理器 - 云端连接适配层（模块 2）
// ------------------------------------------------------------
// 职责：
//   1. 用 sqlx 统一抽象 PostgreSQL / MySQL 两种远端数据库
//   2. 两条鉴权路线：
//      - password：用户名 + 密码直连（wire protocol）
//      - api_key：把 key 作为口令直连；预留 HTTP 网关模式接口位
//   3. 云端 schema 初始化（user_id 隔离 + 墓碑 + 时间戳）
//   4. 连接测试（凭据由 command 层从本地库同步取出后传入）
//
// 安全：
//   - 凭据由内部 sync::connection_credentials() 读取，禁止前端直接传明文
//   - 任何日志/错误都不打印口令或 key（sanitize_db_err）
//   - 连接串只在内存临时构造，用完即弃，不落盘
// ============================================================

use sqlx::Row;
use std::str::FromStr;

use crate::sync::{parse_auth_mode, parse_db_type, AUTH_API_KEY, DB_TYPE_MYSQL, DB_TYPE_POSTGRES};

const CONNECT_TIMEOUT_SEC: u64 = 8;

// ============================================================
// REST 网关：API Key 走 HTTP API（POST /query + /execute）
// 官方文档：https://sqlpub.com/docs/api
// 与直连模式并存，不改动 RemoteDb 枚举，避免影响现有同步引擎。
// ============================================================

const GATEWAY_DEFAULT_BASE: &str = "https://api.sqlpub.com/api/v1";
const GATEWAY_PAGE_SIZE: u32 = 1000;

/// 网关返回的一行（字段名 → JSON 值）
pub type GatewayRow = serde_json::Map<String, serde_json::Value>;

/// REST 网关客户端。API Key 只保存在内存中，不写日志、不回传前端。
pub struct GatewayClient {
    base_url: String,
    api_key: String,
    database: String,
    pg: bool,
    http: reqwest::Client,
}

impl GatewayClient {
    /// 从统一凭据结构构造。
    /// host 允许填 API 域名或留空；若填的是数据库域名（含 sqlpub.com），自动使用官方 API 地址。
    pub fn from_credentials(c: &serde_json::Value) -> Result<Self, String> {
        let key = c["apiKey"].as_str().unwrap_or("").trim();
        if key.is_empty() {
            return Err("API key 模式未配置授权码".to_string());
        }
        let database = c["database"].as_str().unwrap_or("").trim().to_string();
        if database.is_empty() {
            return Err("数据库名不能为空".to_string());
        }
        let host = c["host"].as_str().unwrap_or("").trim();
        let base_url = if host.starts_with("http://") || host.starts_with("https://") {
            host.trim_end_matches('/').to_string()
        } else if host.is_empty() || host.contains("sqlpub.com") {
            GATEWAY_DEFAULT_BASE.to_string()
        } else {
            format!("https://{}/api/v1", host)
        };
        let db_type = parse_db_type(c["dbType"].as_str().unwrap_or(""))?;
        Ok(Self {
            base_url,
            api_key: key.to_string(),
            database,
            pg: db_type == DB_TYPE_POSTGRES,
            http: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(20))
                .build()
                .map_err(|e| format!("创建 HTTP 客户端失败: {}", e))?,
        })
    }

    pub fn is_pg(&self) -> bool { self.pg }

    fn endpoint(&self, op: &str) -> String {
        if self.pg {
            format!("{}/pgsql/databases/{}/{}", self.base_url, urlencode(&self.database), op)
        } else {
            format!("{}/databases/{}/{}", self.base_url, urlencode(&self.database), op)
        }
    }

    async fn post(&self, op: &str, body: serde_json::Value) -> Result<serde_json::Value, String> {
        let url = self.endpoint(op);
        let resp = self.http.post(&url)
            .bearer_auth(&self.api_key)
            .json(&body)
            .send().await
            .map_err(|e| sanitize_gateway_err(&e.to_string(), &self.api_key))?;
        let status = resp.status();
        let text = resp.text().await
            .map_err(|e| sanitize_gateway_err(&e.to_string(), &self.api_key))?;
        let parsed: serde_json::Value = serde_json::from_str(&text)
            .map_err(|_| format!("网关返回非 JSON 响应（HTTP {}）", status))?;
        if !parsed["success"].as_bool().unwrap_or(false) {
            let msg = parsed["errorMessage"].as_str().unwrap_or("未知错误");
            let code = parsed["errorCode"].as_i64().unwrap_or(0);
            return Err(format!("网关错误 {}: {}", code, msg));
        }
        Ok(parsed)
    }

    /// SELECT 查询（第一页）。SQL 中不要写 LIMIT —— 服务端自动拼接分页。
    pub async fn query(&self, sql: &str) -> Result<Vec<GatewayRow>, String> {
        self.query_page(sql, 1, GATEWAY_PAGE_SIZE).await
    }

    /// 带分页的 SELECT 查询，供同步引擎批量拉取。
    pub async fn query_page(&self, sql: &str, current: u32, page_size: u32) -> Result<Vec<GatewayRow>, String> {
        let current = current.max(1);
        let page_size = page_size.clamp(1, 1000);
        let body = serde_json::json!({ "sql": sql, "current": current, "pageSize": page_size });
        let parsed = self.post("query", body).await?;
        let data = parsed["data"].as_array()
            .ok_or_else(|| "网关查询响应缺少 data 数组".to_string())?;
        Ok(data.iter().filter_map(|v| v.as_object().cloned()).collect())
    }

    /// INSERT / UPDATE / DELETE，返回受影响行数。
    pub async fn execute(&self, sql: &str) -> Result<u64, String> {
        let body = serde_json::json!({ "sql": sql });
        let parsed = self.post("execute", body).await?;
        Ok(parsed["data"]["rowsAffected"].as_u64().unwrap_or(0))
    }
}

/// SQL 字符串字面量转义。
/// REST 网关没有参数绑定，所有外部值写入 SQL 前必须经过此函数。
pub fn sql_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        match ch {
            '\0'     => out.push_str("\\0"),
            '\n'     => out.push_str("\\n"),
            '\r'     => out.push_str("\\r"),
            '\\'     => out.push_str("\\\\"),
            '\''     => out.push_str("''"),
            '"'      => out.push_str("\\\""),
            '\u{1a}' => out.push_str("\\Z"),
            _        => out.push(ch),
        }
    }
    out.push('\'');
    out
}

/// 网关错误脱敏：确保 API Key 不出现在错误文本中
fn sanitize_gateway_err(e: &str, key: &str) -> String {
    let mut s = e.to_string();
    if !key.is_empty() {
        s = s.replace(key, "[REDACTED]");
    }
    s.chars().take(300).collect()
}

/// 云端统一连接句柄（PG / MySQL 二选一）
pub enum RemoteDb {
    Postgres(sqlx::PgPool),
    Mysql(sqlx::MySqlPool),
}

/// 解析并校验连接凭据 → (方言, 用户, 口令)。纯同步，便于单测。
fn resolve_credentials(c: &serde_json::Value) -> Result<(&'static str, String, String), String> {
    let db_type = parse_db_type(c["dbType"].as_str().unwrap_or(""))?;
    let auth_mode = parse_auth_mode(c["authMode"].as_str().unwrap_or(""))?;
    let host = c["host"].as_str().unwrap_or("").trim();
    let port = c["port"].as_u64().unwrap_or(0) as u16;
    let database = c["database"].as_str().unwrap_or("").trim();
    let username = c["username"].as_str().unwrap_or("").trim();
    let password = c["password"].as_str().unwrap_or("");
    let api_key = c["apiKey"].as_str().unwrap_or("");

    if host.is_empty() || port == 0 || database.is_empty() {
        return Err("云端连接配置不完整，请先在设置中填写服务器地址、端口与数据库名".to_string());
    }

    // 两条鉴权路线：password 用用户名+密码；api_key 把 key 作为口令
    let (user, pass) = if auth_mode == AUTH_API_KEY {
        if api_key.is_empty() {
            return Err("API key 模式未配置授权码".to_string());
        }
        let u = if username.is_empty() { "__apikey__".to_string() } else { username.to_string() };
        (u, api_key.to_string())
    } else {
        if username.is_empty() {
            return Err("账号密码模式未配置用户名".to_string());
        }
        (username.to_string(), password.to_string())
    };
    Ok((db_type, user, pass))
}

impl RemoteDb {
    /// 按传入凭据建立连接并做一次存活探测
    pub async fn connect(c: &serde_json::Value) -> Result<Self, String> {
        let (db_type, user, pass) = resolve_credentials(c)?;
        let host = c["host"].as_str().unwrap_or("").trim().to_string();
        let port = c["port"].as_u64().unwrap_or(0) as u16;
        let database = c["database"].as_str().unwrap_or("").trim().to_string();

        match db_type {
            DB_TYPE_POSTGRES => {
                // PG 的连接超时由 URL 参数 connect_timeout 控制（秒）
                let url = format!(
                    "postgres://{}:{}@{}:{}/{}?connect_timeout={}",
                    urlencode(&user), urlencode(&pass), host, port, urlencode(&database), CONNECT_TIMEOUT_SEC
                );
                let opts = sqlx::postgres::PgConnectOptions::from_str(&url)
                    .map_err(|e| format!("PostgreSQL 连接参数错误: {}", e))?;
                let pool = sqlx::PgPool::connect_with(opts).await
                    .map_err(|e| format!("连接 PostgreSQL 失败: {}", sanitize_db_err(&e)))?;
                sqlx::query("SELECT 1").fetch_one(&pool).await
                    .map_err(|e| format!("PostgreSQL 存活探测失败: {}", sanitize_db_err(&e)))?;
                Ok(RemoteDb::Postgres(pool))
            }
            DB_TYPE_MYSQL => {
                // MySQL 用 URL 形式携带连接参数（含 connect_timeout 秒）
                let url = format!(
                    "mysql://{}:{}@{}:{}/{}?connect_timeout={}",
                    urlencode(&user), urlencode(&pass), host, port, urlencode(&database), CONNECT_TIMEOUT_SEC
                );
                let opts = sqlx::mysql::MySqlConnectOptions::from_str(&url)
                    .map_err(|e| format!("MySQL 连接参数错误: {}", e))?;
                let pool = sqlx::MySqlPool::connect_with(opts).await
                    .map_err(|e| format!("连接 MySQL 失败: {}", sanitize_db_err(&e)))?;
                sqlx::query("SELECT 1").fetch_one(&pool).await
                    .map_err(|e| format!("MySQL 存活探测失败: {}", sanitize_db_err(&e)))?;
                Ok(RemoteDb::Mysql(pool))
            }
            _ => unreachable!(),
        }
    }

    /// 云端 schema 初始化：所有表带 user_id 隔离、updated_at 时间戳、deleted 墓碑
    pub async fn ensure_schema(&self, user_id: &str) -> Result<(), String> {
        if user_id.trim().is_empty() {
            return Err("user_id 不能为空".to_string());
        }
        let ddl = ddl_for(match self { RemoteDb::Postgres(_) => DB_TYPE_POSTGRES, _ => DB_TYPE_MYSQL }, false);
        match self {
            RemoteDb::Postgres(pool) => {
                for stmt in ddl {
                    sqlx::query(&stmt).execute(pool).await
                        .map_err(|e| format!("初始化 PostgreSQL 云端表失败: {}", sanitize_db_err(&e)))?;
                }
            }
            RemoteDb::Mysql(pool) => {
                for stmt in ddl {
                    sqlx::query(&stmt).execute(pool).await
                        .map_err(|e| format!("初始化 MySQL 云端表失败: {}", sanitize_db_err(&e)))?;
                }
            }
        }
        Ok(())
    }

    /// 版本探测（连接测试时展示给前端）
    pub async fn server_version(&self) -> Result<String, String> {
        match self {
            RemoteDb::Postgres(pool) => {
                let r = sqlx::query("SELECT version() AS v").fetch_one(pool).await
                    .map_err(|e| sanitize_db_err(&e))?;
                Ok(r.get::<String, _>("v"))
            }
            RemoteDb::Mysql(pool) => {
                let r = sqlx::query("SELECT VERSION() AS v").fetch_one(pool).await
                    .map_err(|e| sanitize_db_err(&e))?;
                Ok(r.get::<String, _>("v"))
            }
        }
    }

    /// 当前连接的方言
    pub fn dialect(&self) -> &'static str {
        match self { RemoteDb::Postgres(_) => DB_TYPE_POSTGRES, _ => DB_TYPE_MYSQL }
    }
}

/// 云端表结构（PG/MySQL 通用子集）。
/// 设计要点：
///   - 业务表按本地表名存 JSON payload，避免为 11 张表维护两套 schema
///   - user_id 参与主键，物理隔离多用户数据
///   - updated_at 用于 LWW；deleted=1 为墓碑，防止删除后被旧变更复活
/// 参数 `include_index`：MySQL 8 不支持 CREATE INDEX IF NOT EXISTS，
///   首次建表时传 true 忽略重复错误；常规幂等调用传 false。
pub fn ddl_for(dialect: &str, _include_index: bool) -> Vec<String> {
    let if_ne = if dialect == DB_TYPE_MYSQL { "" } else { "IF NOT EXISTS " };
    let serial = if dialect == DB_TYPE_POSTGRES { "BIGSERIAL" } else { "BIGINT AUTO_INCREMENT" };
    vec![
        format!(
            "CREATE TABLE {if_ne}kwf_cloud_rows (
               user_id    VARCHAR(128) NOT NULL,
               table_name VARCHAR(64)  NOT NULL,
               row_key    VARCHAR(512) NOT NULL,
               payload    TEXT,
               deleted    INTEGER NOT NULL DEFAULT 0,
               updated_at BIGINT  NOT NULL,
               device_id  VARCHAR(64) NOT NULL DEFAULT '',
               PRIMARY KEY (user_id, table_name, row_key)
             )"
        ),
        format!(
            "CREATE TABLE {if_ne}kwf_cloud_kv (
               user_id    VARCHAR(128) NOT NULL,
               kv_key     VARCHAR(256) NOT NULL,
               kv_value   TEXT,
               deleted    INTEGER NOT NULL DEFAULT 0,
               updated_at BIGINT  NOT NULL,
               device_id  VARCHAR(64) NOT NULL DEFAULT '',
               PRIMARY KEY (user_id, kv_key)
             )"
        ),
        format!(
            "CREATE TABLE {if_ne}kwf_cloud_sync_log (
               id         {serial} PRIMARY KEY,
               user_id    VARCHAR(128) NOT NULL,
               ts         BIGINT NOT NULL,
               direction  VARCHAR(16) NOT NULL,
               table_name VARCHAR(64) NOT NULL,
               row_key    VARCHAR(512) NOT NULL,
               action     VARCHAR(32) NOT NULL,
               detail     TEXT
             )"
        ),
    ]
}

/// URL 编码（连接串专用，避免口令中的 @ : / 破坏 URL）
fn urlencode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// 数据库错误脱敏：sqlx 可能把连接串（含口令）带进错误，
/// 统一抹掉 scheme://user:pass@host 中的凭据部分。
fn sanitize_db_err(e: &dyn std::fmt::Display) -> String {
    let s = e.to_string();
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let rest = &s[i..];
        if rest.starts_with("postgres://") || rest.starts_with("mysql://") || rest.starts_with("postgresql://") {
            let prefix_len = if rest.starts_with("postgresql://") { 13 } else if rest.starts_with("postgres://") { 11 } else { 8 };
            out.push_str(&rest[..prefix_len]);
            i += prefix_len;
            // 跳过凭据直到 @
            while i < bytes.len() && bytes[i] != b'@' { i += 1; }
            if i < bytes.len() { out.push('@'); i += 1; }
            continue;
        }
        let ch = rest.chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out.chars().take(300).collect()
}

/// 连接测试（供 command 层调用，凭据由后端传入）
/// 返回给前端的结果不含任何凭据。
pub async fn test_connection(creds: serde_json::Value, user_id: String) -> Result<serde_json::Value, String> {
    let db = RemoteDb::connect(&creds).await?;
    let version = db.server_version().await.unwrap_or_default();
    db.ensure_schema(&user_id).await?;
    Ok(serde_json::json!({
        "ok": true,
        "version": version,
        "dbType": creds["dbType"],
        "authMode": creds["authMode"],
        "userScope": user_id,
        "schemaReady": true
    }))
}

/// REST 网关模式连接测试：只读探测版本，不建表、不写数据。
/// 返回的 JSON 不含 API Key。
pub async fn gateway_test_connection(creds: &serde_json::Value) -> Result<serde_json::Value, String> {
    let gw = GatewayClient::from_credentials(creds)?;
    let rows = gw.query("SELECT VERSION() AS v").await?;
    let version = rows.first()
        .and_then(|r| r.get("v"))
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();
    Ok(serde_json::json!({
        "ok": true,
        "version": version,
        "dbType": creds["dbType"],
        "authMode": creds["authMode"],
        "mode": "rest_gateway",
        "schemaReady": false
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ddl_is_user_isolated_and_has_tombstone() {
        for dialect in [DB_TYPE_POSTGRES, DB_TYPE_MYSQL] {
            let ddl = ddl_for(dialect, false).join("\n");
            assert!(ddl.contains("user_id"), "必须按 user_id 隔离");
            assert!(ddl.contains("deleted"), "必须有墓碑字段");
            assert!(ddl.contains("updated_at"), "必须有时间戳字段");
            assert!(ddl.contains("PRIMARY KEY (user_id"), "user_id 必须参与主键");
        }
        assert!(ddl_for(DB_TYPE_POSTGRES, false)[2].contains("BIGSERIAL"));
        assert!(ddl_for(DB_TYPE_MYSQL, false)[2].contains("AUTO_INCREMENT"));
    }

    #[test]
    fn urlencode_escapes_credentials() {
        assert_eq!(urlencode("p@ss:w/rd"), "p%40ss%3Aw%2Frd");
        assert_eq!(urlencode("Abc_123-."), "Abc_123-.");
    }

    #[test]
    fn db_error_redacts_password() {
        let secret = "super_secret_123";
        let e = format!("error connecting to postgres://admin:{}@db.example.com:5432/kwdb: timeout", secret);
        let cleaned = sanitize_db_err(&e);
        assert!(!cleaned.contains(secret), "错误信息不得泄露口令");
        assert!(cleaned.contains("db.example.com"), "应保留主机便于排障");
    }

    #[test]
    fn sql_quote_escapes_injection() {
        assert_eq!(sql_quote("a'b"), "'a''b'");
        assert_eq!(sql_quote("a\\b"), "'a\\\\b'");
        assert_eq!(sql_quote("a\nb"), "'a\\nb'");
        let payload = r#"{"k":"'; DROP TABLE x; --"}"#;
        let q = sql_quote(payload);
        assert!(q.starts_with('\'') && q.ends_with('\''));
        assert!(q.contains("''; DROP TABLE"), "单引号必须翻倍转义: {}", q);
    }

    #[test]
    fn gateway_base_url_resolution() {
        let mk = |host: &str| serde_json::json!({
            "dbType": "mysql", "database": "zhen1hua", "apiKey": "k", "host": host
        });
        assert_eq!(GatewayClient::from_credentials(&mk("")).unwrap().base_url, GATEWAY_DEFAULT_BASE);
        assert_eq!(GatewayClient::from_credentials(&mk("mysql4.sqlpub.com")).unwrap().base_url, GATEWAY_DEFAULT_BASE);
        assert_eq!(GatewayClient::from_credentials(&mk("db.example.com")).unwrap().base_url, "https://db.example.com/api/v1");
        assert_eq!(GatewayClient::from_credentials(&mk("https://gw.example.com/v1/")).unwrap().base_url, "https://gw.example.com/v1");
    }

    #[test]
    fn gateway_error_redacts_api_key() {
        let key = "secret-key-abc";
        let s = sanitize_gateway_err("failed with secret-key-abc in header", key);
        assert!(!s.contains(key), "错误文本不得泄露 key");
        assert!(s.contains("[REDACTED]"));
    }

    #[test]
    fn credential_resolution_both_modes() {
        // API key 模式：key 作为口令，用户名缺省用占位符
        let c = serde_json::json!({
            "dbType": "postgres", "host": "127.0.0.1", "port": 5432,
            "database": "kwdb", "authMode": "api_key", "username": "", "apiKey": "key123"
        });
        let (dialect, user, pass) = resolve_credentials(&c).unwrap();
        assert_eq!(dialect, DB_TYPE_POSTGRES);
        assert_eq!(user, "__apikey__");
        assert_eq!(pass, "key123");

        // 账号密码模式
        let c2 = serde_json::json!({
            "dbType": "mysql", "host": "h", "port": 3306, "database": "d",
            "authMode": "password", "username": "alice", "password": "pw"
        });
        let (dialect, user, pass) = resolve_credentials(&c2).unwrap();
        assert_eq!(dialect, DB_TYPE_MYSQL);
        assert_eq!(user, "alice");
        assert_eq!(pass, "pw");

        // 空 key 必须报错
        let c3 = serde_json::json!({
            "dbType": "postgres", "host": "h", "port": 5432, "database": "d",
            "authMode": "api_key", "apiKey": ""
        });
        assert!(resolve_credentials(&c3).unwrap_err().contains("API key"));
        // 缺少主机必须报错
        let c4 = serde_json::json!({
            "dbType": "postgres", "port": 5432, "database": "d",
            "authMode": "password", "username": "a", "password": "p"
        });
        assert!(resolve_credentials(&c4).unwrap_err().contains("配置不完整"));
    }
}
