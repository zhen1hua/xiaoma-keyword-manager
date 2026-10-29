---
name: Rust Mutex不可重入死锁
description: Db结构体的conn Mutex不可重入，持有锁时调用get_setting等也需要锁的方法会导致死锁，应用启动时挂起无响应
type: feedback
---

Db结构体的 `conn: Mutex<Connection>` 不可重入。任何先 `self.conn.lock()` 再调用 `self.get_setting()` / `self.get_backup_dir()` 等内部也锁 conn 的方法，都会死锁。

**Why:** 2026-10-29 实现 auto_backup 改造时，`auto_backup()` 先锁 conn 再调 `get_backup_dir()`（内部调 `get_setting()` 再锁 conn），导致应用启动时在 `Db::init()` 中死锁，窗口创建但主线程无响应（Responding: False），WebView2 不启动，内存停在 ~29MB。

**How to apply:** 在 db.rs 中写新方法时，如果需要同时用 conn 和读 settings，必须在 `conn.lock()` 之前先调用 `get_setting` / `get_backup_dir` 等方法，拿到配置后再锁 conn。排查特征：应用启动卡死、窗口标题为 identifier-siw、无 WebView2 进程、内存 ~29MB。