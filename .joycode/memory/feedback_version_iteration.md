---
name: 版本迭代与更新日志规则
description: 版本号按更新大小自动迭代（小更新迭代小版本、大更新迭代大版本），更新日志写在软件内关于弹窗，不追溯历史记录
type: feedback
---

每次完成功能修改并打包前，自动根据更新大小迭代版本号：小更新（UI微调、小bug修复）迭代小版本（如 1.1→1.2），大更新（新功能模块、架构调整）迭代大版本（如 1.x→2.0）。

**Why:** 用户希望版本号能反映更新规模，且更新记录对用户可见，无需外部文档。

**How to apply:** 打包前同步修改 package.json 的 version、index.html 中 appInfoCache 默认版本、aboutVer/aboutVer2 初始值，并在 index.html 的 APP_CHANGELOG 数组头部追加本次更新记录（含 version、date、changes 列表）。历史版本记录不追溯，只从 v1.1.0 起记录。