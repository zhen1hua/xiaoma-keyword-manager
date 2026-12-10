// ============================================================
// 小马过河关键词管理器 - Tauri 版应用入口
// 对应 Electron 版 main.js：托盘常驻 + 单实例 + 局域网 + 数据库
// ============================================================
pub mod api;
pub mod db;
pub mod file_parser;
pub mod lan_server;
pub mod matcher;
pub mod pinyin;
pub mod sync;
pub mod sync_cloud;
pub mod sync_engine;

use std::path::PathBuf;
use std::sync::Arc;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, WebviewUrl, WebviewWindowBuilder,
};

use api::AppState;
use db::Db;
use lan_server::LanServer;

/// electronAPI shim 初始化脚本（页面脚本执行前注入）
/// 前端通过 IS_ELECTRON = !!window.electronAPI 判断桌面版，
/// shim 将 electronAPI 方法映射到 Tauri invoke 命令。
/// 采用惰性获取 invoke（页面加载完成时 __TAURI__ 必定就绪）。
const ELECTRON_API_SHIM: &str = r#"(function() {
  function inv() {
    return window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke;
  }
  function call(cmd, args) {
    var fn = inv();
    if (!fn) return Promise.reject(new Error('Tauri API 未就绪'));
    // Tauri 命令返回 Err(String) 时 reject 的值是裸字符串而非 Error 对象，
    // 前端 catch(e) 中 e.message 会是 undefined，统一包装为 Error
    return fn(cmd, args || {}).catch(function(err) {
      throw (typeof err === 'string') ? new Error(err) : err;
    });
  }
  window.electronAPI = {
    invoke: function(action, params) { return call('api_invoke', { action: action, params: params || {} }); },
    saveExport: function(data) { return call('save_export', { csv: data && data.csv, defaultName: data && data.defaultName }); },
    backupDB: function() { return call('backup_db'); },
    restoreDB: function() { return call('restore_db'); },
    lanToggle: function(enable) { return call('lan_toggle', { enable: enable }); },
    lanStatus: function() { return call('lan_status'); },
    setAutoLaunch: function(enable) { return call('set_auto_launch', { enable: enable }); },
    getAutoLaunch: function() { return call('get_auto_launch'); },
    pickFolder: function() { return call('pick_folder'); },
    openBackupFolder: function() { return call('open_backup_folder'); },
    downloadUpdate: function(p) {
      p = p || {};
      return call('download_update', { url: p.url, filename: p.filename || null, expectedSize: p.expectedSize || null });
    },
    openUpdateFolder: function(filename) { return call('open_update_folder', { filename: filename || null }); },
    installUpdate: function(filename) { return call('install_update', { filename: filename || null }); },
    // 云端同步：凭据由后端从本地读取，前端只传非敏感配置项
    syncTestConnection: function() { return call('sync_test_connection'); },
    syncNow: function() { return call('sync_now'); }
  };
})();
"#;

/// 数据目录：打包后放 exe 同级（方便用户备份数据），开发时放项目根目录（与 Electron 版共享 data/）
fn get_data_dir() -> PathBuf {
    let exe = std::env::current_exe().expect("无法获取 exe 路径");
    let exe_dir = exe.parent().expect("无法获取 exe 目录").to_path_buf();
    if cfg!(debug_assertions) {
        // 开发模式：exe 在 tauri-app/src-tauri/target/debug/，向上4级到项目根目录
        let mut root = exe_dir.clone();
        for _ in 0..4 {
            if let Some(p) = root.parent() {
                root = p.to_path_buf();
            }
        }
        root.join("data")
    } else {
        exe_dir.join("data")
    }
}

/// 云端自动同步调度器：启动后台任务，启用时立即同步一次，之后按配置间隔循环。
/// 每次循环都重新读取配置（用户可能在界面改了间隔/开关），并在同步前确认仍处启用状态。
fn spawn_auto_sync(app: tauri::AppHandle, db: Arc<Db>, data_dir: PathBuf) {
    tauri::async_runtime::spawn(async move {
        // 启动后延迟 3 秒再首同步，避开窗口初始化高峰
        tokio_time_sleep(3).await;
        loop {
            // 所有本地 DB 访问集中在同步闭包内，MutexGuard 绝不跨 await
            let snapshot: Option<(bool, u64, serde_json::Value, String, i64)> = (|| {
                let conn = db.conn.lock().ok()?;
                let enabled = conn.query_row(
                    "SELECT value FROM settings WHERE key='cloud_enabled'", [], |r| r.get::<_, String>(0)
                ).ok().as_deref() == Some("1");
                let interval: u64 = conn.query_row(
                    "SELECT value FROM settings WHERE key='cloud_interval_min'", [], |r| r.get::<_, String>(0)
                ).ok().and_then(|s| s.parse().ok()).unwrap_or(5).clamp(1, 1440);
                let creds = sync::connection_credentials(&conn).ok()?;
                let cfg = sync::get_config(&conn).ok()?;
                let dev = cfg["deviceId"].as_str().unwrap_or("default").to_string();
                let last = sync::last_pull_at(&conn);
                Some((enabled, interval, creds, dev, last))
            })();

            let Some((enabled, interval_min, creds, dev, last)) = snapshot else {
                tokio_time_sleep(60).await;
                continue;
            };

            if enabled {
                match sync_engine::sync_once(&data_dir, &creds, &dev, last).await {
                    Ok(rep) => {
                        eprintln!(
                            "[auto-sync] 完成: push={} pull={} del={} conflict={} errors={}",
                            rep.pushed, rep.pulled, rep.deleted, rep.conflicts, rep.errors.len()
                        );
                        let _ = app.emit("sync-done", rep.to_json());
                    },
                    Err(e) => eprintln!("[auto-sync] 失败: {}", e),
                }
            }
            tokio_time_sleep(interval_min * 60).await;
        }
    });
}

/// 简易异步 sleep（秒），由 tauri 的 tokio 运行时驱动。
async fn tokio_time_sleep(secs: u64) {
    tokio::time::sleep(std::time::Duration::from_secs(secs)).await;
}

/// 托盘"退出"：先做最后一次同步（最多等 10 秒），无论成败都退出。
/// 本地 DB 读取集中在同步闭包内，MutexGuard 不跨 await。
fn exit_sync_then_quit(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let snapshot: Option<(serde_json::Value, String, i64, std::path::PathBuf)> = (|| {
            let state = app.try_state::<AppState>()?;
            let conn = state.db.conn.lock().ok()?;
            let enabled = conn.query_row(
                "SELECT value FROM settings WHERE key='cloud_enabled'", [], |r| r.get::<_, String>(0)
            ).ok().as_deref() == Some("1");
            if !enabled { return None; }
            let creds = sync::connection_credentials(&conn).ok()?;
            let cfg = sync::get_config(&conn).ok()?;
            let dev = cfg["deviceId"].as_str().unwrap_or("default").to_string();
            let last = sync::last_pull_at(&conn);
            Some((creds, dev, last, state.data_dir.clone()))
        })();

        if let Some((creds, dev, last, data_dir)) = snapshot {
            match tokio::time::timeout(
                std::time::Duration::from_secs(10),
                sync_engine::sync_once(&data_dir, &creds, &dev, last),
            ).await {
                Ok(Ok(rep)) => eprintln!(
                    "[exit-sync] 完成: push={} pull={} errors={}",
                    rep.pushed, rep.pulled, rep.errors.len()
                ),
                Ok(Err(e)) => eprintln!("[exit-sync] 失败: {}", e),
                Err(_) => eprintln!("[exit-sync] 超时(10s)，跳过"),
            }
        }
        app.exit(0);
    });
}

/// 弹出主窗口（显示 + 取消最小化 + 聚焦）
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// 首次隐藏到托盘时显示系统通知，让用户知道软件仍在后台运行
fn show_tray_hint_once(window: &tauri::WebviewWindow, has_shown: &std::sync::atomic::AtomicBool) {
    use std::sync::atomic::Ordering;
    if has_shown.swap(true, Ordering::SeqCst) { return; }
    use tauri_plugin_notification::NotificationExt;
    let _ = window.app_handle().notification()
        .builder()
        .title("小马过河关键词管理器仍在运行")
        .body("软件已最小化到系统托盘，双击托盘图标可重新打开。如需完全退出，请右键托盘图标选择\"退出\"。")
        .show();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // 第二个实例启动时：把可能隐藏在托盘的主窗口弹出来
            show_main_window(app);
        }))
        .setup(|app| {
            // ===== 数据库初始化 =====
            eprintln!("[setup] 开始数据库初始化...");
            let t0 = std::time::Instant::now();
            let data_dir = get_data_dir();
            // 清理上次"立即安装"可能留下的 exe.old / exe.new 与半截下载包
            api::cleanup_update_leftovers(&data_dir);
            let is_packaged = !cfg!(debug_assertions);
            let db = Db::init(&data_dir, is_packaged).expect("数据库初始化失败");
            eprintln!("[setup] Db::init 完成, 耗时 {}ms", t0.elapsed().as_millis());
            let db = Arc::new(db);

            // 每日自动备份（保留天数由用户设置，默认7天）
            let t1 = std::time::Instant::now();
            db.auto_backup();
            eprintln!("[setup] auto_backup 完成, 耗时 {}ms", t1.elapsed().as_millis());

            // ===== 局域网服务 =====
            let lan = Arc::new(LanServer::new());
            // 局域网自动开启（用户设置 lan_auto_start = '1' 时）
            if db.get_setting("lan_auto_start", "0") == "1" {
                let port_str = db.get_setting("lan_port", "3456");
                let port: u16 = port_str.parse().unwrap_or(3456);
                let port = if (1024..=65535).contains(&port) { port } else { 3456 };
                let _ = lan.start(db.clone(), port);
            }

            // ===== 注册全局状态 =====
            app.manage(AppState {
                db: db.clone(),
                lan: lan.clone(),
                data_dir: data_dir.clone(),
            });

            // ===== 云端同步：启动时 + 定时自动同步 =====
            spawn_auto_sync(app.handle().clone(), db.clone(), data_dir.clone());

            // ===== 创建主窗口（带 electronAPI shim）=====
            eprintln!("[setup] 开始创建窗口...");
            let t2 = std::time::Instant::now();
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
                .title(format!("小马过河关键词管理器 v{}", app.package_info().version))
                .inner_size(1280.0, 860.0)
                .min_inner_size(960.0, 640.0)
                .center()
                .visible(true)
                // 本机环境下 Chromium 的沙箱无法建立，GPU 进程启动即崩溃，窗口停在白屏。
                // 实测：仅加 --disable-gpu-sandbox 仍白屏，必须整体关闭沙箱才能渲染。
                // 注意 additional_browser_args 会覆盖 wry 的默认参数，需手动补回
                // --disable-features，否则 Windows 会用系统 UI 接管部分区域。
                .additional_browser_args(
                    "--no-sandbox \
                     --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection",
                )
                .initialization_script(ELECTRON_API_SHIM)
                .on_navigation(|url| {
                    // 安全防护：拦截外部导航（如拖拽文件到窗口导致页面被替换为文件内容）
                    // 仅允许应用内部页面（tauri 协议、localhost、index.html、help.html）
                    let s = url.as_str();
                    let host = url.host_str().unwrap_or("");
                    url.scheme() == "tauri"
                        || host == "localhost"
                        || host == "tauri.localhost"
                        || s.ends_with("index.html")
                        || s.ends_with("help.html")
                })
                .build()?;
            eprintln!("[setup] 窗口创建完成, 耗时 {}ms", t2.elapsed().as_millis());

            // ===== 系统托盘 =====
            let show_item = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(
                app,
                "quit",
                "退出小马过河关键词管理器",
                true,
                None::<&str>,
            )?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let tray_icon =
                tauri::image::Image::from_bytes(include_bytes!("../icons/tray-32.png"))
                    .expect("托盘图标加载失败");

            TrayIconBuilder::with_id("main-tray")
                .icon(tray_icon)
                .tooltip("小马过河关键词管理器（双击打开）")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    "quit" => exit_sync_then_quit(app.clone()),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: tauri::tray::MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                })
                .build(app)?;

            // ===== 窗口事件：关闭/最小化 → 隐藏到托盘 =====
            let win_clone = window.clone();
            let has_shown_tray_hint = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let hint_clone = has_shown_tray_hint.clone();
            window.on_window_event(move |event| {
                match event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        // 关闭按钮 → 隐藏到托盘（仅托盘"退出"时真正关闭）
                        api.prevent_close();
                        let _ = win_clone.hide();
                        show_tray_hint_once(&win_clone, &hint_clone);
                    }
                    tauri::WindowEvent::Resized(_) => {
                        // 最小化 → 隐藏到托盘（Windows 下最小化触发 Resized 事件）
                        if win_clone.is_minimized().unwrap_or(false) {
                            let _ = win_clone.hide();
                            show_tray_hint_once(&win_clone, &hint_clone);
                        }
                    }
                    _ => {}
                }
            });

            eprintln!("[setup] 全部完成, 总耗时 {}ms", t0.elapsed().as_millis());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            api::api_invoke,
            api::save_export,
            api::backup_db,
            api::restore_db,
            api::lan_toggle,
            api::lan_status,
            api::set_auto_launch,
            api::get_auto_launch,
            api::app_info,
            api::pick_folder,
            api::open_backup_folder,
            api::download_update,
            api::open_update_folder,
            api::install_update,
            api::sync_test_connection,
            api::sync_now,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}