---
name: 托盘常驻+开机自启+局域网自动开启
description: 关闭/最小化均隐藏到系统托盘、退出仅托盘右键、开机自启、局域网默认自动开启的设计决策
type: project
---

四项系统级功能设计决策（2026-10 实现）：
1. **托盘常驻**：窗口最小化和关闭按钮均隐藏到系统托盘（preventDefault + hide），退出仅允许从托盘右键菜单。托盘图标用 zlib 运行时生成 PNG（不依赖外部图标文件，打包后同样可用）。
2. **开机自启**：`app.setLoginItemSettings({ openAtLogin })`，前端复选框在局域网卡片内，状态从系统注册表读取（非 settings 表）。
3. **局域网默认关闭**（2026-10-28 变更）：settings 表 `lan_auto_start` 默认 '0'，需用户在设置中手动开启"启动时自动开启共享"后才会在 whenReady 中自动 `lanServer.start`。
4. **单实例锁**：`app.requestSingleInstanceLock()`，第二个实例启动时自动退出并输出日志，已运行实例收到 `second-instance` 事件后调用 `showMainWindow()` 从托盘弹出窗口。whenReady 回调开头有 `if (!gotTheLock) return` 双重保险。

**Why:** 用户要求软件像常驻工具一样后台运行，关闭按钮不能误退出；局域网共享是核心使用场景应默认就绪；多实例会抢数据库锁和端口，必须禁止。
**How to apply:** 修改退出/窗口行为时必须保持 isQuitting 标志机制；托盘图标勿改为外部文件引用（打包路径问题）；window-all-closed 必须保持空实现（否则托盘常驻失效）；requestSingleInstanceLock 必须在 whenReady 之前调用。