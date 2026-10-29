---
name: Tauri迁移进展
description: Electron→Tauri迁移的编译验证结果、Mutex重入死锁修复记录、release构建产物规格、v1.4.0构建状态
type: project
---

Tauri 版本已编译通过并验证运行，1:1 复刻 Electron 版全部功能。当前版本 v1.4.0（2026-10-30 构建成功）。

**编译结果**：cargo check 零错误零警告；release 构建 3m46s，产物 6.7MB（vs Electron 286.7MB）；Release 运行内存 42MB。

**同线程 Mutex 重入死锁修复**（release 启动鼠标漏斗的根因）：
- `conn: Mutex<Connection>` 持锁时调用任何内部再获取 conn 锁的方法都会永久卡死
- 修复策略1：调用前移——将 `promote_sql()` 等调用移到 `conn.lock()` 之前或 `drop(conn)` 之后
- 修复策略2：_conn 变体——为已持锁调用方提供不获取锁的静态方法（`get_table_columns_conn`、`get_filter_cats_conn` 等）
- 已修复9处死锁点：import区域6处、excluded:restore、remove_import_source、staging:promoteIds、keywords:promote、filter:libs:status、filter:list
- **教训**：Rust 的 `Mutex` 不可重入，Electron 的 JS 单线程无此问题，迁移时必须逐段审查持锁区间内的所有 self 方法调用

**数据目录逻辑**：Release 用 exe 同级 `data/`（便携版）；Debug 向上4级到项目根 `data/`（与 Electron 版共享）。

**Why**: 286.7MB→6.7MB 体积优化，便携分发更方便
**How to apply**: 修改 Rust 代码后用 `C:\Users\qjh\.cargo\bin\cargo.exe check` 验证；注意 Mutex 重入和 query_map 闭包借用问题

**运维注意**：单实例插件会检测同 identifier 的已运行实例（含托盘常驻的旧版本），新版本启动时若旧版在托盘运行会静默退出（exit code 0，无任何输出）。测试新构建前必须先 taskkill 旧版本进程。v1.4.0 曾因此误判为"启动即崩溃"。