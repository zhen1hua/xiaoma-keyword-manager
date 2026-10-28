---
name: 打包与数据保护设计
description: electron-packager免安装打包、跳过预设词、防覆盖用户数据三重保障、局域网端口自定义
type: project
---

electron-packager 打包为免安装目录版（`npm run pack`）。

**防覆盖用户数据三重保障：** ①package.json `--ignore="^data|..."` 排除数据目录（正则不能用 `^data`，`^` 经 npm scripts/cmd.exe 传递会失效，必须用无锚点 `data`） ②after-pack.js 强制删除两处 data/（exe同级 + resources/app/data 源码复制位置，双保险）③解压覆盖时新包无 data/ 故不碰旧数据。

**Why:** 用户以覆盖解压方式更新软件，若包内含 db 文件会覆盖用户词库数据。
**How to apply:** 打包相关改动必须保持这三重保障；数据目录在 exe 同级 `data/`（便携设计）。

打包版跳过预设过滤词初始化：`init(dataDir, {skipDefaults: app.isPackaged})`，开发版保留预设便于测试。

局域网共享端口可自定义：settings 表 `lan_port`（默认3456），前端端口输入框，运行中改端口自动重启共享。