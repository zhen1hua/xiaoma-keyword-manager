// ============================================================
// 局域网 HTTP 服务：允许局域网用户通过浏览器同时使用本软件
// 对应 Electron 版 server.js，使用 tiny_http 零依赖实现
// 与主进程共享同一个 Db 实例（Mutex 串行，无并发冲突）
// ============================================================
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use crate::db::Db;

/// 嵌入前端静态文件（局域网模式从内存提供，打包后无磁盘依赖）
const INDEX_HTML: &str = include_str!("../../../public/index.html");
const HELP_HTML: &str = include_str!("../../../public/help.html");

pub struct LanServer {
    inner: Mutex<LanInner>,
}

struct LanInner {
    server: Option<Arc<tiny_http::Server>>,
    running: Arc<AtomicBool>,
    port: u16,
    /// 服务线程句柄：stop 时 join 等待线程退出，确保端口释放
    thread_handle: Option<std::thread::JoinHandle<()>>,
}

/// 获取本机局域网 IP 列表（枚举所有网卡，过滤虚拟网卡和回环地址）
fn get_lan_ips() -> Vec<String> {
    let mut ips: Vec<String> = Vec::new();
    // 方法1：UDP 连接法获取主网卡 IP（最可靠）
    if let Ok(addr) = std::net::UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| { s.connect("8.8.8.8:80")?; s.local_addr() })
    {
        if let std::net::IpAddr::V4(v4) = addr.ip() {
            let ip = v4.to_string();
            if is_lan_ip(&ip) { ips.push(ip); }
        }
    }
    // 方法2：调用 ipconfig 枚举所有网卡 IPv4 地址（补充多网卡场景）
    // 注意：GUI 程序调用控制台程序时 Windows 会创建新控制台窗口（黑窗口一闪而过），
    // 必须设置 CREATE_NO_WINDOW 标志抑制窗口创建
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let mut c = std::process::Command::new("ipconfig");
        c.creation_flags(CREATE_NO_WINDOW);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = std::process::Command::new("ipconfig");
    if let Ok(output) = cmd.output() {
        let text = String::from_utf8_lossy(&output.stdout);
        let mut skip_section = false;
        for line in text.lines() {
            // 适配器标题行（无缩进），按名称过滤虚拟网卡
            if !line.starts_with(' ') && !line.starts_with('\t') {
                let lower = line.to_lowercase();
                skip_section = lower.contains("vethernet") || lower.contains("vmware")
                    || lower.contains("wsl") || lower.contains("docker") || lower.contains("loopback");
                continue;
            }
            let trimmed = line.trim();
            if skip_section { continue; }
            if !trimmed.to_lowercase().contains("ipv4") { continue; }
            if let Some(after_colon) = trimmed.split(':').nth(1) {
                // 去除可能的 "(首选)"/"(Preferred)" 后缀
                let candidate = after_colon.split('(').next().unwrap_or("").trim();
                if let Ok(v4) = candidate.parse::<std::net::Ipv4Addr>() {
                    let ip = v4.to_string();
                    if is_lan_ip(&ip) && !ips.contains(&ip) { ips.push(ip); }
                }
            }
        }
    }
    if ips.is_empty() { ips.push("127.0.0.1".to_string()); }
    ips
}

/// 判断是否为局域网 IP（排除回环、APIPA、组播、Docker 等非局域网地址）
fn is_lan_ip(ip: &str) -> bool {
    if ip.starts_with("127.") { return false; }
    if ip.starts_with("169.254.") { return false; }
    if ip.starts_with("224.") || ip.starts_with("239.") { return false; }
    if ip.starts_with("255.") { return false; }
    if ip == "0.0.0.0" { return false; }
    if ip.starts_with("172.17.") { return false; } // Docker 默认网桥
    true
}

fn json_header() -> tiny_http::Header {
    tiny_http::Header::from_bytes(
        &b"Content-Type"[..],
        &b"application/json; charset=utf-8"[..],
    )
    .expect("静态头构造不会失败")
}

fn html_header() -> tiny_http::Header {
    tiny_http::Header::from_bytes(
        &b"Content-Type"[..],
        &b"text/html; charset=utf-8"[..],
    )
    .expect("静态头构造不会失败")
}

impl LanServer {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(LanInner {
                server: None,
                running: Arc::new(AtomicBool::new(false)),
                port: 3456,
                thread_handle: None,
            }),
        }
    }

    /// 启动局域网服务（已运行则返回 alreadyRunning）
    pub fn start(&self, db: Arc<Db>, port: u16) -> Result<Value, String> {
        let mut inner = self.inner.lock().unwrap();
        if inner.server.is_some() {
            return Ok(json!({
                "ok": true, "alreadyRunning": true, "running": true,
                "port": inner.port, "ips": get_lan_ips()
            }));
        }
        // 绑定端口（带重试）：stop() 后 tiny_http 内部 accept 线程退出是异步的，
        // 端口释放有微小延迟，重试确保关闭后立即重启也能成功
        let server = {
            let mut result = None;
            for attempt in 0..20 {
                match tiny_http::Server::http(format!("0.0.0.0:{}", port)) {
                    Ok(s) => { result = Some(s); break; }
                    Err(_) => {
                        if attempt < 19 {
                            std::thread::sleep(std::time::Duration::from_millis(50));
                        }
                    }
                }
            }
            match result {
                Some(s) => s,
                None => return Err(format!("端口 {} 已被占用", port)),
            }
        };
        let server = Arc::new(server);
        let running = Arc::new(AtomicBool::new(true));
        inner.server = Some(server.clone());
        inner.running = running.clone();
        inner.port = port;
        drop(inner); // 释放锁后再启动线程

        let handle = std::thread::spawn(move || {
            loop {
                match server.recv() {
                    Ok(request) => {
                        // 收到请求后先检查运行标志（stop 时用 HTTP 唤醒请求触发）
                        if !running.load(Ordering::Relaxed) {
                            break;
                        }
                        handle_request(request, &db);
                    }
                    Err(_) => break,
                }
            }
        });

        let mut inner = self.inner.lock().unwrap();
        inner.thread_handle = Some(handle);

        Ok(json!({ "ok": true, "running": true, "port": port, "ips": get_lan_ips() }))
    }

    /// 停止局域网服务
    pub fn stop(&self) -> Result<Value, String> {
        let mut inner = self.inner.lock().unwrap();
        let port = inner.port;
        if let Some(server) = inner.server.take() {
            inner.running.store(false, Ordering::Relaxed);
            // 使用 tiny_http 官方 unblock() 唤醒阻塞的 recv()（发送空 TCP 连接或
            // 不完整 HTTP 请求都无法让 recv() 返回，unblock() 向消息队列发送
            // 唤醒信号使 recv() 返回 Err("thread unblocked")，工作线程随之退出）
            server.unblock();
            // drop(server) 此时不会触发 Server::drop()（工作线程还持有一份 Arc），
            // 但 unblock() 已让 recv() 返回，工作线程会退出并 drop 最后一份 Arc
            let handle = inner.thread_handle.take();
            drop(inner);
            // join 等待工作线程退出：线程退出时 drop Arc<Server> 触发 Server::drop()，
            // Server::drop() 设置 close=true 并唤醒内部 accept 线程退出、释放端口
            if let Some(h) = handle {
                let _ = h.join();
            }
            // 工作线程已退出，server 变量持有最后一份 Arc。
            // drop(server) 触发 Server::drop()：close.store(true) + connect(listening_addr)。
            // 但 listening_addr 是 "0.0.0.0:port"，Windows 上 connect("0.0.0.0:port")
            // 可能失败，导致 accept 线程永远不被唤醒、端口永不释放。
            // 因此 drop 后主动连接 127.0.0.1:port 确保唤醒 accept 线程，
            // 它下次循环检查 close=true 即退出并释放端口。
            drop(server);
            let _ = std::net::TcpStream::connect(format!("127.0.0.1:{}", port));
        }
        Ok(json!({ "ok": true }))
    }

    /// 查询局域网服务状态
    pub fn status(&self) -> Value {
        let inner = self.inner.lock().unwrap();
        json!({
            "running": inner.server.is_some(),
            "port": inner.port,
            "ips": get_lan_ips()
        })
    }
}

/// 处理单个 HTTP 请求（API 路由 + 静态文件）
fn handle_request(mut request: tiny_http::Request, db: &Db) {
    let url = request.url().to_string();
    let method = request.method().as_str().to_string();

    // 解析 path 与 query
    let (raw_path, query) = match url.find('?') {
        Some(i) => (&url[..i], &url[i + 1..]),
        None => (&url[..], ""),
    };
    let path = percent_decode(raw_path);

    // ===== API 路由：/api/:action =====
    if let Some(action) = path.strip_prefix("/api/") {
        if action.is_empty() {
            let _ = request.respond(
                tiny_http::Response::from_string("{\"error\":\"缺少操作名\"}")
                    .with_header(json_header()),
            );
            return;
        }
        let mut body: Value = json!({});
        // POST body
        if method == "POST" {
            let mut content = String::new();
            let _ = request.as_reader().read_to_string(&mut content);
            if !content.is_empty() {
                body = serde_json::from_str(&content).unwrap_or(json!({}));
            }
        }
        // GET 查询参数合并
        if !query.is_empty() {
            if let Some(obj) = body.as_object_mut() {
                for pair in query.split('&') {
                    let mut kv = pair.splitn(2, '=');
                    let k = percent_decode(kv.next().unwrap_or(""));
                    let v = percent_decode(kv.next().unwrap_or(""));
                    if !k.is_empty() {
                        obj.insert(k, Value::String(v));
                    }
                }
            }
        }
        let result = db.handle_api(action, &body);
        let response_body = match result {
            Ok(v) => v.to_string(),
            Err(e) => json!({ "error": e }).to_string(),
        };
        let _ = request.respond(
            tiny_http::Response::from_string(response_body).with_header(json_header()),
        );
        return;
    }

    // ===== 静态文件（仅内嵌的 index.html / help.html）=====
    let file_path = if path == "/" { "/index.html" } else { path.as_str() };
    let (content, mime) = match file_path {
        "/index.html" => (INDEX_HTML, "text/html; charset=utf-8"),
        "/help.html" => (HELP_HTML, "text/html; charset=utf-8"),
        _ => {
            let _ = request.respond(
                tiny_http::Response::from_string("Not Found")
                    .with_status_code(404)
                    .with_header(html_header()),
            );
            return;
        }
    };
    let header = tiny_http::Header::from_bytes(&b"Content-Type"[..], mime.as_bytes())
        .expect("静态头构造不会失败");
    let _ = request.respond(tiny_http::Response::from_string(content).with_header(header));
}

/// URL 百分号解码（+ → 空格，%XX → 字节）
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut result = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(b) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                result.push(b);
                i += 3;
                continue;
            }
        }
        if bytes[i] == b'+' {
            result.push(b' ');
        } else {
            result.push(bytes[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&result).to_string()
}