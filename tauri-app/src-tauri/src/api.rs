// ============================================================
// Tauri Command 层：对应 Electron 版 preload.js 的 electronAPI
// 前端通过 invoke('cmd_name', params) 调用
// 重要：所有 command 必须是 async —— Tauri 2 中同步 command 在主线程
// 执行，会阻塞窗口消息循环导致"未响应/漏斗光标"。
// ============================================================
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_dialog::DialogExt;

use crate::db::Db;
use crate::lan_server::LanServer;

/// 全局应用状态（Tauri managed state）
pub struct AppState {
    pub db: Arc<Db>,
    pub lan: Arc<LanServer>,
    pub data_dir: PathBuf,
}

/// 统一 API 入口：对应 electronAPI.invoke(action, params)
/// 使用 spawn_blocking 将耗时的数据库操作放到阻塞线程池，绝不阻塞主线程。
#[tauri::command]
pub async fn api_invoke(
    state: State<'_, AppState>,
    action: String,
    params: Value,
) -> Result<Value, String> {
    let db = state.db.clone();
    let t0 = std::time::Instant::now();
    let action_log = action.clone();
    eprintln!("[api] 开始: {}", action_log);
    let result = tauri::async_runtime::spawn_blocking(move || db.handle_api(&action, &params))
        .await
        .map_err(|e| e.to_string())?;
    eprintln!("[api] 完成: {} ({}ms)", action_log, t0.elapsed().as_millis());
    result
}

/// 保存导出的 CSV 文件（系统保存对话框）：对应 electronAPI.saveExport
#[tauri::command]
pub async fn save_export(
    app: AppHandle,
    csv: String,
    default_name: Option<String>,
) -> Result<Value, String> {
    // 对话框在阻塞线程池中运行，避免阻塞主线程
    let app2 = app.clone();
    let file_path = tauri::async_runtime::spawn_blocking(move || {
        app2.dialog()
            .file()
            .add_filter("CSV 文件", &["csv"])
            .add_filter("所有文件", &["*"])
            .set_file_name(default_name.as_deref().unwrap_or("keywords_export.csv"))
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;
    match file_path {
        Some(fp) => {
            let path = fp.into_path().map_err(|e| e.to_string())?;
            std::fs::write(&path, csv.as_bytes()).map_err(|e| e.to_string())?;
            Ok(json!({ "ok": true, "filePath": path.to_string_lossy() }))
        }
        None => Ok(json!({ "ok": false, "canceled": true })),
    }
}

/// 一键备份数据库：对应 electronAPI.backupDB
#[tauri::command]
pub async fn backup_db(state: State<'_, AppState>, app: AppHandle) -> Result<Value, String> {
    let stamp = chrono::Local::now().format("%Y%m%d").to_string();
    let app2 = app.clone();
    let file_path = tauri::async_runtime::spawn_blocking(move || {
        app2.dialog()
            .file()
            .add_filter("数据库文件", &["db"])
            .add_filter("所有文件", &["*"])
            .set_file_name(format!("关键词库备份_{}.db", stamp))
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;
    match file_path {
        Some(fp) => {
            let path = fp.into_path().map_err(|e| e.to_string())?;
            let path_str = path.to_string_lossy().to_string();
            let db = state.db.clone();
            let data_dir = state.data_dir.clone();
            // checkpoint + 文件复制放到阻塞线程池
            tauri::async_runtime::spawn_blocking(move || {
                db.checkpoint();
                let db_file = data_dir.join("keywords.db");
                std::fs::copy(&db_file, &path).map_err(|e| e.to_string())
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(json!({ "ok": true, "filePath": path_str }))
        }
        None => Ok(json!({ "ok": false, "canceled": true })),
    }
}

/// 从备份恢复数据库：对应 electronAPI.restoreDB
#[tauri::command]
pub async fn restore_db(state: State<'_, AppState>, app: AppHandle) -> Result<Value, String> {
    let app2 = app.clone();
    let file_path = tauri::async_runtime::spawn_blocking(move || {
        app2.dialog()
            .file()
            .add_filter("数据库文件", &["db"])
            .add_filter("所有文件", &["*"])
            .blocking_pick_file()
    })
    .await
    .map_err(|e| e.to_string())?;
    match file_path {
        Some(fp) => {
            let path = fp.into_path().map_err(|e| e.to_string())?;
            let db = state.db.clone();
            let data_dir = state.data_dir.clone();
            let path_str = path.to_string_lossy().to_string();
            let path_clone = path_str.clone();
            tauri::async_runtime::spawn_blocking(move || {
                db.restore_from(&path_clone, &data_dir)
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(json!({ "ok": true, "filePath": path_str }))
        }
        None => Ok(json!({ "ok": false, "canceled": true })),
    }
}

/// 立即执行一次双向同步：凭据从本地读取，前端不传明文
#[tauri::command]
pub async fn sync_now(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    let db = state.db.clone();
    let data_dir = state.data_dir.clone();

    // 同步读取配置/水位线，拿完立即释放 Mutex，绝不跨越 await
    let (creds, device_id, last_pull) = tauri::async_runtime::spawn_blocking(move || {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        let creds = crate::sync::connection_credentials(&conn)?;
        let cfg = crate::sync::get_config(&conn)?;
        let dev = cfg["deviceId"].as_str().unwrap_or("default").to_string();
        let last = crate::sync::last_pull_at(&conn);
        Ok::<_, String>((creds, dev, last))
    }).await.map_err(|e| e.to_string())??;

    let report = crate::sync_engine::sync_once(&data_dir, &creds, &device_id, last_pull).await?;
    let payload = report.to_json();
    // 通知前端：同步完成，把云端 KV 回填到 localStorage 并按需刷新界面
    let _ = app.emit("sync-done", payload.clone());
    Ok(payload)
}

/// 云端连接测试：从本地配置读取凭据（前端不传口令），异步探测远端数据库
#[tauri::command]
pub async fn sync_test_connection(state: State<'_, AppState>) -> Result<Value, String> {
    let db = state.db.clone();
    // 同步读取凭据与设备 ID（拿完立刻释放 Mutex，不跨 await）
    let (creds, user_id) = tauri::async_runtime::spawn_blocking(move || {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        let creds = crate::sync::connection_credentials(&conn)?;
        let cfg = crate::sync::get_config(&conn)?;
        let uid = cfg["deviceId"].as_str().unwrap_or("default").to_string();
        Ok::<_, String>((creds, uid))
    }).await.map_err(|e| e.to_string())??;

    // 真正建连是异步网络 I/O，不阻塞主线程
    // REST 网关（API Key）走 HTTP API；其余走数据库协议直连
    if creds["authMode"].as_str().unwrap_or("") == crate::sync::AUTH_SQLPUB_API {
        return crate::sync_cloud::gateway_test_connection(&creds).await;
    }
    crate::sync_cloud::test_connection(creds, user_id).await
}

/// 局域网共享开关：对应 electronAPI.lanToggle
#[tauri::command]
pub async fn lan_toggle(state: State<'_, AppState>, enable: bool) -> Result<Value, String> {
    if enable {
        let port_str = state.db.get_setting("lan_port", "3456");
        let port: u16 = port_str.parse().unwrap_or(3456);
        let port = if (1024..=65535).contains(&port) {
            port
        } else {
            3456
        };
        let db = state.db.clone();
        let lan = state.lan.clone();
        lan.start(db, port)
    } else {
        state.lan.stop()
    }
}

/// 局域网共享状态：对应 electronAPI.lanStatus
#[tauri::command]
pub async fn lan_status(state: State<'_, AppState>) -> Result<Value, String> {
    Ok(state.lan.status())
}

/// 开机自动启动设置：对应 electronAPI.setAutoLaunch
#[tauri::command]
pub async fn set_auto_launch(app: AppHandle, enable: bool) -> Result<Value, String> {
    use tauri_plugin_autostart::ManagerExt;
    let mgr = app.autolaunch();
    if enable {
        mgr.enable().map_err(|e| e.to_string())?;
    } else {
        mgr.disable().map_err(|e| e.to_string())?;
    }
    let enabled = mgr.is_enabled().map_err(|e| e.to_string())?;
    Ok(json!({ "ok": true, "enabled": enabled }))
}

/// 查询开机自动启动状态：对应 electronAPI.getAutoLaunch
#[tauri::command]
pub async fn get_auto_launch(app: AppHandle) -> Result<Value, String> {
    use tauri_plugin_autostart::ManagerExt;
    let enabled = app.autolaunch().is_enabled().map_err(|e| e.to_string())?;
    Ok(json!({ "enabled": enabled }))
}

/// 获取应用信息（供前端关于弹窗使用）
#[tauri::command]
pub async fn app_info(app: AppHandle) -> Result<Value, String> {
    Ok(json!({ "name": "小马过河关键词管理器", "version": app.package_info().version.to_string() }))
}

/// 选择文件夹（用于自定义备份路径）：对应 electronAPI.pickFolder
#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Result<Value, String> {
    let app2 = app.clone();
    let folder = tauri::async_runtime::spawn_blocking(move || {
        app2.dialog().file().blocking_pick_folder()
    })
    .await
    .map_err(|e| e.to_string())?;
    match folder {
        Some(fp) => {
            let path = fp.into_path().map_err(|e| e.to_string())?;
            Ok(json!({ "ok": true, "path": path.to_string_lossy() }))
        }
        None => Ok(json!({ "ok": false, "canceled": true })),
    }
}

/// 打开备份目录（以 backup_path 设置为准，为空则用数据目录/backups）：对应 electronAPI.openBackupFolder
#[tauri::command]
pub async fn open_backup_folder(state: State<'_, AppState>) -> Result<Value, String> {
    let db = state.db.clone();
    let data_dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let custom = db.get_setting("backup_path", "");
        let dir = if !custom.trim().is_empty() {
            std::path::PathBuf::from(custom.trim())
        } else {
            data_dir.join("backups")
        };
        if !dir.exists() {
            let _ = std::fs::create_dir_all(&dir);
        }
        #[cfg(target_os = "windows")]
        let cmd = "explorer";
        #[cfg(target_os = "macos")]
        let cmd = "open";
        #[cfg(all(unix, not(target_os = "macos")))]
        let cmd = "xdg-open";
        std::process::Command::new(cmd)
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("打开目录失败: {}", e))?;
        Ok(json!({ "ok": true }))
    })
    .await
    .map_err(|e| e.to_string())?
}

// ============================================================
// 更新包下载（只下载到 data/updates/，不安装、不覆盖程序）
// 前端负责检测版本，本命令负责把 exe 落到本地并回报进度。
// 下载走 PowerShell 的 System.Net.WebClient：.NET 会读取 Windows
// 系统代理（WinINet 设置），与浏览器/WebView2 一致；curl.exe 不读
// 系统代理，在需要代理的环境里必然失败，故仅作兜底。
// ============================================================

/// 把前端给的下载地址/文件名收敛成安全的本地文件名
fn sanitize_update_name(filename: Option<&str>, url: &str) -> String {
    let raw = match filename {
        Some(s) if !s.trim().is_empty() => s.trim().to_string(),
        _ => url
            .split('?')
            .next()
            .unwrap_or("")
            .rsplit('/')
            .next()
            .unwrap_or("")
            .to_string(),
    };
    // 只取最后一段，防止 ../ 穿越
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let mut safe: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '(' | ')') {
                c
            } else {
                '_'
            }
        })
        .collect();
    while safe.starts_with('.') {
        safe.remove(0);
    }
    if safe.is_empty() {
        safe = "update.exe".to_string();
    }
    if !safe.to_ascii_lowercase().ends_with(".exe") {
        safe.push_str(".exe");
    }
    safe
}

fn emit_dl(app: &AppHandle, payload: Value) {
    let _ = app.emit("update-dl", payload);
}

/// 创建无窗口（不闪黑框）的命令
fn hidden_cmd(program: &str) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// 跑下载子进程：轮询目标文件大小上报进度，带 15 分钟总超时
fn run_downloader(
    app: &AppHandle,
    mut cmd: std::process::Command,
    part: &Path,
    total: u64,
    err_file: &Path,
) -> Result<(), String> {
    let stderr = std::fs::File::create(err_file).map_err(|e| format!("创建日志失败: {}", e))?;
    cmd.stderr(std::process::Stdio::from(stderr))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null());
    let mut child = cmd.spawn().map_err(|e| format!("启动下载进程失败: {}", e))?;
    let start = std::time::Instant::now();
    let limit = std::time::Duration::from_secs(900);
    let mut last = u64::MAX;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    return Ok(());
                }
                let detail = std::fs::read_to_string(err_file).unwrap_or_default();
                let detail = detail.trim();
                return Err(if detail.is_empty() {
                    format!("下载进程退出码 {:?}", status.code())
                } else {
                    detail.lines().next().unwrap_or(detail).trim().to_string()
                });
            }
            Ok(None) => {}
            Err(e) => {
                let _ = child.kill();
                return Err(format!("等待下载进程失败: {}", e));
            }
        }
        if start.elapsed() > limit {
            let _ = child.kill();
            return Err("下载超时（15 分钟），请检查网络后重试".to_string());
        }
        if let Ok(meta) = std::fs::metadata(part) {
            let n = meta.len();
            if n != last {
                last = n;
                emit_dl(app, json!({ "phase": "progress", "received": n, "total": total }));
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(300));
    }
}

/// 主策略：PowerShell + .NET WebClient（跟随系统代理）
fn download_via_powershell(
    app: &AppHandle,
    url: &str,
    dest: &Path,
    err_file: &Path,
    total: u64,
) -> Result<(), String> {
    let q = |s: &str| s.replace('\'', "''");
    let script = format!(
        "$ErrorActionPreference='Stop'\n\
         $ProgressPreference='SilentlyContinue'\n\
         $wc=$null\n\
         try {{\n\
           $wc=New-Object System.Net.WebClient\n\
           $wc.Headers.Add('User-Agent','XiaomaKeywordUpdater/1.0')\n\
           $wc.DownloadFile('{url}','{dest}')\n\
         }} catch {{\n\
           [IO.File]::WriteAllText('{err}', $_.Exception.ToString())\n\
           exit 1\n\
         }} finally {{ if ($wc) {{ $wc.Dispose() }} }}\n\
         exit 0",
        url = q(url),
        dest = q(&dest.to_string_lossy()),
        err = q(&err_file.to_string_lossy()),
    );
    let mut cmd = hidden_cmd("powershell.exe");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        &script,
    ]);
    run_downloader(app, cmd, dest, total, err_file).map_err(|e| format!("PowerShell: {}", e))
}

/// 兜底策略：系统自带 curl.exe（不读系统代理，仅在直连可用时成功）
fn download_via_curl(url: &str, dest: &Path, err_file: &Path, app: &AppHandle, total: u64) -> Result<(), String> {
    let mut cmd = hidden_cmd("curl.exe");
    cmd.args([
        "-L",
        "--fail",
        "--silent",
        "--show-error",
        "--connect-timeout",
        "20",
        "--max-time",
        "840",
        "-A",
        "XiaomaKeywordUpdater/1.0",
        "-o",
    ])
    .arg(dest)
    .arg(url);
    run_downloader(app, cmd, dest, total, err_file).map_err(|e| format!("curl: {}", e))
}

/// 下载更新包到 <数据目录>/updates/，只下载不安装。
/// 立即返回 {started:true}，进度与结果通过 update-dl 事件推送：
///   {phase:"start"|"progress"|"done"|"error", received, total, path, filename, message}
#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    filename: Option<String>,
    expected_size: Option<u64>,
) -> Result<Value, String> {
    let url = url.trim().to_string();
    if !url.starts_with("https://") {
        return Err("更新地址必须以 https:// 开头".to_string());
    }
    let total = expected_size.unwrap_or(0);
    let dir = state.data_dir.join("updates");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建更新目录失败: {}", e))?;
    let name = sanitize_update_name(filename.as_deref(), &url);
    let final_path = dir.join(&name);
    let part = dir.join(format!("{}.part", name));
    let err_file = dir.join(format!("{}.log", name));

    // 已经下过且大小对得上 → 直接复用，不重复耗流量
    if let Ok(meta) = std::fs::metadata(&final_path) {
        if total > 0 && meta.len() == total {
            return Ok(json!({
                "ok": true, "started": false, "cached": true,
                "path": final_path.to_string_lossy(), "size": meta.len(),
                "dir": dir.to_string_lossy(), "filename": name,
            }));
        }
    }
    let _ = std::fs::remove_file(&part);
    let _ = std::fs::remove_file(&final_path);
    let dir_str = dir.to_string_lossy().to_string();

    emit_dl(
        &app,
        json!({ "phase": "start", "received": 0, "total": total,
                "dir": dir_str, "filename": name }),
    );

    let app2 = app.clone();
    let dir_for_thread = dir_str.clone();
    let (url2, part2, err2, final2, name2) =
        (url.clone(), part.clone(), err_file.clone(), final_path.clone(), name.clone());
    std::thread::spawn(move || {
        let attempt = download_via_powershell(&app2, &url2, &part2, &err2, total)
            .or_else(|e1| download_via_curl(&url2, &part2, &err2, &app2, total).map_err(|e2| format!("{}；{}", e1, e2)));
        match attempt {
            Ok(()) => {
                let got = std::fs::metadata(&part2).map(|m| m.len()).unwrap_or(0);
                if got == 0 {
                    let _ = std::fs::remove_file(&part2);
                    emit_dl(&app2, json!({ "phase": "error", "message": "下载到的文件为空，请稍后重试" }));
                    return;
                }
                if total > 0 && got != total {
                    let _ = std::fs::remove_file(&part2);
                    emit_dl(&app2, json!({
                        "phase": "error",
                        "message": format!("文件不完整（应为 {} 字节，实收 {} 字节），可能被网络或代理中断，请重试", total, got),
                    }));
                    return;
                }
                let _ = std::fs::remove_file(&final2);
                if let Err(e) = std::fs::rename(&part2, &final2) {
                    let _ = std::fs::remove_file(&part2);
                    emit_dl(&app2, json!({ "phase": "error", "message": format!("保存失败: {}", e) }));
                    return;
                }
                let _ = std::fs::remove_file(&err2);
                emit_dl(&app2, json!({
                    "phase": "done", "received": got, "total": got,
                    "path": final2.to_string_lossy(), "filename": name2, "dir": dir_for_thread,
                }));
            }
            Err(msg) => {
                let _ = std::fs::remove_file(&part2);
                emit_dl(&app2, json!({ "phase": "error", "message": msg }));
            }
        }
    });

    Ok(json!({
        "ok": true, "started": true, "cached": false,
        "dir": dir_str, "filename": name,
    }))
}

/// 打开更新包所在目录（data/updates）。
/// 用 explorer <目录> 而不是 /select,<文件>：后者在 Win11 的多标签资源管理器里
/// 经常被解析成"新开标签后又回落"，实测无窗口出现，可靠性差。
#[tauri::command]
pub async fn open_update_folder(
    state: State<'_, AppState>,
    filename: Option<String>,
) -> Result<Value, String> {
    let _ = filename; // 仅用于前端定位，这里只打开目录
    let dir = state.data_dir.join("updates");
    if !dir.exists() {
        let _ = std::fs::create_dir_all(&dir);
    }
    #[cfg(target_os = "windows")]
    let program = "explorer";
    #[cfg(target_os = "macos")]
    let program = "open";
    #[cfg(all(unix, not(target_os = "macos")))]
    let program = "xdg-open";

    // 与 open_backup_folder 一致：普通 spawn，explorer 自己负责前台
    std::process::Command::new(program)
        .arg(&dir)
        .spawn()
        .map_err(|e| format!("打开目录失败: {}", e))?;
    Ok(json!({ "ok": true, "dir": dir.to_string_lossy() }))
}

// ============================================================
// 立即安装更新包：替换当前 exe 并重启
// Windows 不允许覆盖正在运行的 exe，但允许 rename。因此流程为：
//   1) 更新包复制到程序目录（同卷）<exe>.<pid>.new
//   2) 把正在运行的自己 rename 成 <exe>.<pid>.old（失败即回滚）
//   3) 交给替换器（PowerShell，-EncodedCommand 避免中文路径/引号编码问题）：
//      等本进程退出 → <exe>.<pid>.new 移成 <exe>（带重试）→ 启动新程序 → 删备份
//      换不成功就把备份改回去，保证 exe 路径始终有可执行文件
//   4) 1.2 秒后本进程退出（先让前端画出"正在重启"）
// 新版本启动时会清掉所有 <exe>.*.new / <exe>.*.old 残留。
// ============================================================

/// PowerShell -EncodedCommand 需要 UTF-16LE 的 Base64
fn b64_utf16le(s: &str) -> String {
    let mut bytes: Vec<u8> = Vec::with_capacity(s.len() * 2);
    for u in s.encode_utf16() {
        bytes.push((u & 0xff) as u8);
        bytes.push((u >> 8) as u8);
    }
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

/// 程序目录下的临时文件路径：<exe名>.<tag>
/// 用带 pid/时间戳的 tag 命名，避免两次安装互相踩（旧脚本删新脚本的备份）
fn exe_sidecar(exe: &Path, tag: &str) -> Result<PathBuf, String> {
    let dir = exe.parent().ok_or("无法获取程序目录")?;
    let name = exe.file_name().ok_or("无法获取程序文件名")?.to_string_lossy().to_string();
    Ok(dir.join(format!("{}.{}", name, tag)))
}

/// 启动时清理上次更新可能留下的残留（新版本自愈）
pub fn cleanup_update_leftovers(data_dir: &Path) {
    if let Ok(cur) = std::env::current_exe() {
        if let Some(dir) = cur.parent() {
            let exe_name = cur
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            let prefix = format!("{}.", exe_name);
            if let Ok(rd) = std::fs::read_dir(dir) {
                for e in rd.flatten() {
                    let p = e.path();
                    let fname = p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                    if fname.starts_with(&prefix)
                        && (fname.ends_with(".new") || fname.ends_with(".old"))
                    {
                        let _ = std::fs::remove_file(&p);
                    }
                }
            }
        }
    }
    if let Ok(rd) = std::fs::read_dir(data_dir.join("updates")) {
        for e in rd.flatten() {
            let p = e.path();
            let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("");
            if ext.eq_ignore_ascii_case("part") || ext.eq_ignore_ascii_case("log") {
                let _ = std::fs::remove_file(&p);
            }
        }
    }
}

/// 安装更新包并重启程序。只接受 data/updates/ 下的 .exe。
#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    state: State<'_, AppState>,
    filename: String,
) -> Result<Value, String> {
    let name = sanitize_update_name(Some(&filename), "");
    if !name.to_ascii_lowercase().ends_with(".exe") {
        return Err("更新包必须是 .exe".to_string());
    }
    let pkg = state.data_dir.join("updates").join(&name);
    let pkg_len = std::fs::metadata(&pkg)
        .map_err(|_| "找不到已下载的更新包，请重新下载".to_string())?
        .len();
    // 低于 256KB 基本不可能是本程序，防误装
    if pkg_len < 256 * 1024 {
        return Err("更新包大小异常（可能是下载未完成），请重新下载".to_string());
    }

    let cur = std::env::current_exe().map_err(|e| format!("无法获取当前程序路径: {}", e))?;
    // tag 带 pid，保证两次安装不会互相删对方的中间文件
    let tag = std::process::id().to_string();
    let staging = exe_sidecar(&cur, &format!("{}.new", tag))?;
    let backup = exe_sidecar(&cur, &format!("{}.old", tag))?;

    // 0) 顺手清掉历史残留（上次异常中断留下的），避免同时存在多个 .new/.old
    if let Some(dir) = cur.parent() {
        let exe_name = cur.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        let prefix = format!("{}.", exe_name);
        if let Ok(rd) = std::fs::read_dir(dir) {
            for e in rd.flatten() {
                let p = e.path();
                let fname = p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                if fname.starts_with(&prefix) && (fname.ends_with(".new") || fname.ends_with(".old")) {
                    let _ = std::fs::remove_file(&p);
                }
            }
        }
    }

    // 1) 先复制到程序目录：同卷 + 写入失败能当场报错（目录只读/被杀软拦）
    std::fs::copy(&pkg, &staging)
        .map_err(|e| format!("复制更新包到程序目录失败（目录可能不可写）: {}", e))?;
    match std::fs::metadata(&staging) {
        Ok(m) if m.len() == pkg_len => {}
        Ok(m) => {
            let _ = std::fs::remove_file(&staging);
            return Err(format!("复制后大小不一致（{} != {}）", m.len(), pkg_len));
        }
        Err(e) => {
            let _ = std::fs::remove_file(&staging);
            return Err(format!("校验更新包失败: {}", e));
        }
    }

    // 2) 把自己改名让位（运行中的 exe 可以 rename，不可以覆盖）
    if let Err(e) = std::fs::rename(&cur, &backup) {
        let _ = std::fs::remove_file(&staging);
        return Err(format!("无法备份当前程序（可能被杀毒软件锁定）: {}", e));
    }

    // 3) 替换器：等本进程退出 → 换文件（带重试）→ 启动新程序 → 清理备份。
    //    任何一步失败都必须让 exe 路径上有可执行文件，否则用户就"没有程序了"。
    let q = |s: &str| s.replace('\'', "''");
    let script = format!(
        "$ErrorActionPreference='SilentlyContinue'\n\
         $target='{target}'\n\
         $staging='{staging}'\n\
         $backup='{backup}'\n\
         $updPid={pid}\n\
         for($i=0;$i -lt 240;$i++){{ if(-not (Get-Process -Id $updPid -ErrorAction SilentlyContinue)){{break}}; Start-Sleep -Milliseconds 250 }}\n\
         Start-Sleep -Milliseconds 600\n\
         $ok=$false\n\
         for($i=0;$i -lt 30;$i++){{\n\
           if(Test-Path -LiteralPath $target){{ $ok=$true; break }}\n\
           if(-not (Test-Path -LiteralPath $staging)){{ break }}\n\
           Move-Item -LiteralPath $staging -Destination $target -Force\n\
           if(Test-Path -LiteralPath $target){{ $ok=$true; break }}\n\
           Start-Sleep -Milliseconds 500\n\
         }}\n\
         if(-not $ok){{\n\
           if(-not (Test-Path -LiteralPath $target)){{\n\
             if(Test-Path -LiteralPath $backup){{ Move-Item -LiteralPath $backup -Destination $target -Force }}\n\
             elseif(Test-Path -LiteralPath $staging){{ Move-Item -LiteralPath $staging -Destination $target -Force }}\n\
           }}\n\
         }}\n\
         if(Test-Path -LiteralPath $target){{\n\
           Start-Process -FilePath $target\n\
           Start-Sleep -Seconds 4\n\
           if($ok){{ Remove-Item -LiteralPath $backup -Force }}\n\
         }}",
        target = q(&cur.to_string_lossy()),
        staging = q(&staging.to_string_lossy()),
        backup = q(&backup.to_string_lossy()),
        pid = std::process::id(),
    );
    let mut cmd = hidden_cmd("powershell.exe");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        &b64_utf16le(&script),
    ]);
    if let Err(e) = cmd.spawn() {
        // 回滚：恢复原文件名，删掉临时包，程序继续可用
        let _ = std::fs::rename(&backup, &cur);
        let _ = std::fs::remove_file(&staging);
        return Err(format!("启动替换进程失败: {}", e));
    }

    // 4) 稍候退出，让前端先把"正在重启"画出来
    let target = cur.to_string_lossy().to_string();
    let app2 = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(1200));
        app2.exit(0);
    });
    Ok(json!({ "ok": true, "restarting": true, "target": target }))
}