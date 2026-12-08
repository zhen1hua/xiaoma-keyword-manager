# 小马过河关键词管理器

淘宝直通车推广关键词的筛选与管理桌面工具，当前版本 **v1.4.0**。

软件从 Electron 架构迁移而来，目前仅维护 **Tauri 2 + Rust** 版本；前端是单文件 HTML，通过注入 `electronAPI` 兼容层复用原有页面代码。

## 界面预览

**筛选工作台** — 关键词导入、筛选条件配置与三步引导式筛选：

![筛选工作台](screenshots/01-filter-workbench.png)

**已入库关键词** — 多词库管理、批量操作与导出：

![已入库关键词](screenshots/02-keyword-library.png)

**备份恢复与局域网共享** — 自动备份策略、手动备份/恢复与多用户访问设置：

![备份与局域网共享](screenshots/03-backup-and-lan.png)

> 说明：截图展示的是前端页面在浏览器中的渲染效果（无真实数据）。桌面版本地运行时由 Tauri 注入 `electronAPI` 兼容层，功能与截图一致。

## 主要功能

- 关键词导入：支持 `.csv` / `.xlsx` / `.xls` / `.txt`，多文件批量识别与列名映射
- 词库管理：多词库、词库类目、关键词移动与回收站恢复
- 过滤词体系：多过滤词库、两级类目、排除原因标记、推荐词包一键导入
- 筛选工作台：六步向导式筛选、指标模板、表头/字段模板管理
- 效果数据：点击率、收藏、加购、ROI 等报表字段回填，关键词长度分布图与 TOP 榜
- 数据管理：一键备份/恢复、自动备份、自定义备份路径
- 桌面集成：系统托盘常驻、开机自启、局域网多用户共享（默认关闭）

## 技术架构

| 层 | 实现 |
| --- | --- |
| 桌面壳 | Tauri 2（Rust 1.77+），托盘、单实例、开机自启、对话框插件 |
| 后端 | `tauri-app/src-tauri/src/`：数据库、API、匹配、文件解析、拼音、局域网服务 |
| 数据库 | SQLite（rusqlite，bundled），FTS5 trigram 全文检索 |
| 文件解析 | calamine（Excel） |
| 局域网 | tiny_http，内嵌前端页面，默认端口 3456 |
| 前端 | `public/index.html`、`public/help.html`，原生 JS 单文件，无构建步骤 |
| 兼容层 | 启动时注入 `electronAPI` shim，将调用映射到 Tauri `invoke` 命令 |

## 目录结构

```
├── public/                  # 前端页面（Tauri 与测试共用）
│   ├── index.html
│   └── help.html
├── scripts/                 # 基于 CDP 的端到端/冒烟/单元测试脚本
├── tauri-app/
│   ├── src-tauri/
│   │   ├── src/             # Rust 后端模块
│   │   ├── capabilities/    # Tauri 权限配置
│   │   ├── icons/           # 应用与托盘图标
│   │   ├── tauri.conf.json  # 应用配置（frontendDist 指向 ../../public）
│   │   └── Cargo.toml
│   ├── scripts/             # 诊断与图标生成脚本
│   └── 构建release.bat      # Windows 下的 release 构建脚本（需按本机 Cargo 路径修改）
└── README.md
```

## 构建与运行

前置条件：Rust 1.77+、Tauri 2 系统依赖、WebView2 Runtime。

```bash
cd tauri-app/src-tauri
cargo build --release
```

产物位于 `tauri-app/src-tauri/target/release/`。Windows 下也可使用 `tauri-app/构建release.bat`，使用前请把脚本里的 Cargo 路径改为本机实际路径。

- 发布版数据目录：exe 同级的 `data/`，便于用户整体备份
- 开发版数据目录：项目根目录 `data/`
- 前端无需 `npm install` 或构建步骤，Tauri 在编译期嵌入 `public/`

## 测试

`scripts/` 下的测试通过 CDP 连接运行中的窗口：

```bash
node scripts/smoke-test.js
node scripts/unit-test.js
node scripts/integration-test.js
node scripts/e2e-test.js
```

注意：WebView2 Runtime 150+ 的安全加固会忽略 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`，导致 `--remote-debugging-port` 不生效。若需 CDP 测试，请使用支持该参数的运行时版本，或在应用中显式启用 DevTools。

## 已知限制

### WebView2 150+ 环境下的窗口白屏

在 WebView2 Runtime 151 上实测：程序能正常启动并完成数据库初始化，但窗口内容空白。

根因位于依赖链上游，而非本项目代码：

- `webview2-com` 的 `wait_with_pump` 使用 `GetMessage` / `DispatchMessage` 这套 **Win32 消息泵**，它只派发窗口消息，不派发 COM 回调。COM STA 无法重入，`CreateCoreWebView2Environment` / `CreateCoreWebView2Controller` 的完成回调便永远无法投递。
- x64 上原本大多"碰巧可用"，因为 WebView2 会借用窗口消息投递 RPC；WebView2 150+ 改变了投递方式后，问题变为确定性复现。
- 另需注意：不要在 `setup()` 中同步调用 `WebviewWindowBuilder::build()`。窗口创建消息需由主线程事件循环处理，而 `setup()` 正阻塞主线程，此时拿到的 HWND 无效（WebView2 报 `0x80070578`）。

跟踪与规避：

- 上游 issue：[wry #1665](https://github.com/tauri-apps/wry/issues/1665)、[#1666](https://github.com/tauri-apps/wry/issues/1666)；修复方向是改用 `CoWaitForMultipleHandles(COWAIT_DISPATCH_CALLS | COWAIT_DISPATCH_WINDOW_MESSAGES)`。
- 规避方式：使用 WebView2 Runtime 150 以下版本，或等待 wry 合并修复后升级依赖。
- 本项目未内置 wry 补丁副本，以避免增加后续升级的维护成本。

### 其他

- 旧版 Electron 实现不再维护，仅保留在 Git 历史中。

## 许可证

[MIT](LICENSE) © 2026 zhen1hua
