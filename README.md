# 小马过河关键词管理器

淘宝直通车推广关键词的筛选与管理桌面工具，当前版本 **v1.4.4**。

软件从 Electron 架构迁移而来，目前仅维护 **Tauri 2 + Rust** 版本；前端是单文件 HTML，通过注入 `electronAPI` 兼容层复用原有页面代码。

## 下载

Windows x64，两种装法功能完全一致（Win10/11 自带 WebView2 Runtime，老系统需先安装）：

**① 安装版**（推荐，自动建开始菜单快捷方式、可在「应用和功能」卸载）

**[⬇ xiaoma-keyword-manager_v1.4.4_windows-x64_setup.exe](https://github.com/zhen1hua/xiaoma-keyword-manager/releases/download/v1.4.4/xiaoma-keyword-manager_v1.4.4_windows-x64_setup.exe)** · 2.5 MB

**② 免安装版**（解压后双击运行，数据放在 exe 同级 `data/`）

**[⬇ xiaoma-keyword-manager_v1.4.4_windows-x64.exe](https://github.com/zhen1hua/xiaoma-keyword-manager/releases/download/v1.4.4/xiaoma-keyword-manager_v1.4.4_windows-x64.exe)** · 6.5 MB

历史版本见 [Releases](https://github.com/zhen1hua/xiaoma-keyword-manager/releases)。

```
免安装版 SHA256: 9c3f98437b10ac0f07a7bb5575dc27222ee054742994476ceec29cee50e1f16c
安装包   SHA256: e31279060127158a0f8796d311634114caa090e8cc3d00a4b706a55d64786e35
```

> v1.4.1 起程序内置更新检查；v1.4.2 起更新源指向 GitHub 且可自行配置；v1.4.3 起可一键下载更新包；**v1.4.4 起下载完成即可「立即安装」自动替换并重启**。

安装版卸载时**只删程序，保留 `data/` 里的关键词数据**；要彻底清除需手动删掉安装目录。

首次运行会在 exe 同级目录自动创建 `data/`（数据库与备份），整体拷贝该目录即可迁移数据。

## 界面预览

**筛选工作台**（桌面版实机截图）— 关键词导入、筛选条件配置与三步引导式筛选：

![筛选工作台](docs/screenshots/01-main-window.png)

**已入库关键词** — 多词库管理、批量操作与导出：

![已入库关键词](docs/screenshots/02-keyword-library.png)

**备份恢复与局域网共享** — 自动备份策略、手动备份/恢复与多用户访问设置：

![备份与局域网共享](docs/screenshots/03-backup-and-lan.png)

> 说明：第一张是桌面版在本机运行的实机截图（空库首次启动状态）；后两张取自同一份前端页面在浏览器中的渲染结果，与桌面版共用同一套代码，功能一致。

## 主要功能

- 关键词导入：支持 `.csv` / `.xlsx` / `.xls` / `.txt`，多文件批量识别与列名映射
- 词库管理：多词库、词库类目、关键词移动与回收站恢复
- 过滤词体系：多过滤词库、两级类目、排除原因标记、推荐词包一键导入
- 筛选工作台：六步向导式筛选、指标模板、表头/字段模板管理
- 效果数据：点击率、收藏、加购、ROI 等报表字段回填，关键词长度分布图与 TOP 榜
- 数据管理：一键备份/恢复、自动备份、自定义备份路径
- 桌面集成：系统托盘常驻、开机自启、局域网多用户共享（默认关闭）
- 更新检查、下载与安装：启动后静默检查新版本，`关于` 弹窗内可手动检查、一键下载更新包到 `data/updates/`（带进度与路径），并可直接「立即安装」自动替换程序并重启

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
├── docs/                    # 文档与界面截图
│   ├── B站宣传稿.md
│   └── screenshots/         # README 界面预览引用的图片
├── tauri-app/
│   ├── src-tauri/
│   │   ├── src/             # Rust 后端模块
│   │   ├── capabilities/    # Tauri 权限配置
│   │   ├── icons/           # 应用与托盘图标
│   │   ├── tauri.conf.json  # 应用配置（frontendDist 指向 ../../public）
│   │   └── Cargo.toml
│   ├── scripts/             # 诊断与图标生成脚本
│   └── 构建release.bat      # Windows 下的 release 构建脚本（需按本机 Cargo 路径修改）
├── data/                    # 运行时数据（数据库与每日备份，迁移软件时整体拷贝）
├── _archive/                # 历史归档（不参与构建）
│   ├── electron-v1.2/       # 旧版 Electron 实现（已被 Tauri 版取代）
│   └── dist-data-backup/    # Electron 时代的数据快照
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

## 发布与更新检查

发版流程：改版本号（`Cargo.toml` / `tauri.conf.json`）→ `cargo build --release` → 把 exe 放到 `releases/` → 推送标签。

```bash
git tag v1.4.4 && git push origin v1.4.4
```

标签推送后由 `.github/workflows/release.yml` 自动完成两件事：创建 GitHub Release 并附加 `releases/` 下的 exe、同步仓库根目录的 `version.json`。

应用侧的更新检查在 `public/index.html`（`checkUpdate`），**双源**读取，任一可用即可：

| 顺序 | 来源 | 说明 |
| --- | --- | --- |
| 1 | `raw.githubusercontent.com/.../main/version.json` | 主源，CDN 直出、无鉴权、无速率限制 |
| 2 | `api.github.com/.../releases/latest` | 备用源，部分网络或系统代理会把该域名拦成 403 |

两源都会请求并取其中**最高版本**，避免 `version.json` 同步滞后导致漏报。失败时静默（启动检查不打扰，`关于` 内显示具体错误并可点重试）。

**更新包下载**（v1.4.3 起）：`关于 → 更新包` 行提供「下载更新包」按钮，后端命令 `download_update` 把 exe 落到 `<数据目录>/updates/`，先写 `.part` 再改名，校验文件大小后通过 `update-dl` 事件回报 `start / progress / done / error`。下载交给 `System.Net.WebClient`（.NET 会读取 Windows 系统代理，与 WebView2 行为一致）；`curl.exe` 不读系统代理，只在直连可用时作为兜底。总超时 15 分钟，中断或文件不完整会明确提示并可重试。

**立即安装**（v1.4.4 起）：下载完成后出现「立即安装」，确认后由后端 `install_update` 完成替换并重启。Windows 不允许覆盖正在运行的 exe、但允许改名，因此流程是：更新包复制到程序目录 → 把自己改名成 `<exe>.<pid>.old` → 替换器（PowerShell `-EncodedCommand`，避免中文路径编码问题）等本进程退出后把 `<exe>.<pid>.new` 移成 `<exe>`（带重试）→ 启动新程序 → 删备份。**任何一步失败都会把备份改回去**，保证 exe 路径上始终有可执行文件；新版本启动时还会清掉残留的 `.new` / `.old`。关键词数据在 `data/` 目录，全程不受影响。若程序装在受保护目录（如 Program Files），复制阶段会失败并给出提示，此时手动替换 exe 即可。

**更新源可改**：`关于 → 更新地址` 右侧的 ⚙ 可把源改到自己的 fork 或镜像仓库（填 `owner/repo`，也可直接粘贴 GitHub 链接），留空恢复官方仓库。配置存在 `localStorage` 的 `app_update_repo`，两个源的地址都由它派生，不带任何第三方网盘地址。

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

### 部分环境下窗口白屏（Chromium 沙箱无法建立）

**现象**：程序正常启动、托盘图标出现、数据库初始化完成（调试日志能看到 `[setup] Db::init 完成`），但窗口内容一片空白。

**根因**：宿主机的安全软件或系统策略拦截了 Chromium 的沙箱，渲染进程起不来，页面停在空白画布。同机 Electron 版（同样的 Chromium 内核）会直接报错：

```
FATAL: GPU process isn't usable. Goodbye.
```

**实测结论**：只加 `--disable-gpu-sandbox` **仍然白屏**，说明问题不在 GPU 沙箱这一项，而是整体沙箱建立失败；必须整体关闭沙箱（`--no-sandbox`）才能正常渲染。

**规避**：建窗时传入 `--no-sandbox`。注意 `additional_browser_args` 会整体覆盖 wry 的默认值，需手动补回 `--disable-features`：

```rust
WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
    .title("小马过河关键词管理器")
    .inner_size(1280.0, 860.0)
    .visible(true)
    .additional_browser_args(
        "--no-sandbox \
         --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection",
    )
```

**安全影响**：`--no-sandbox` 会关闭 Chromium 的进程级沙箱。本应用只渲染随包分发的本地页面（`tauri://` 协议，且 `on_navigation` 拦截一切外部跳转），不加载远程内容，风险可控；但如果你的环境没有这类拦截问题，建议删掉这一行，恢复默认沙箱。

### 其他

- 旧版 Electron 实现不再维护，仅保留在 Git 历史中。

## 许可证

[MIT](LICENSE) © 2026 zhen1hua
