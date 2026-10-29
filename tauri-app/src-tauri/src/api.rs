// ============================================================
// Tauri Command 层：对应 Electron 版 preload.js 的 electronAPI
// 前端通过 invoke('cmd_name', params) 调用
// 重要：所有 command 必须是 async —— Tauri 2 中同步 command 在主线程
// 执行，会阻塞窗口消息循环导致"未响应/漏斗光标"。
// ============================================================
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};
use tauri::{AppHandle, State};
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