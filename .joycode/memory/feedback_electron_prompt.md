---
name: Electron禁用prompt
description: Electron中window.prompt()被禁用静默返回undefined，必须用自定义弹窗替代
type: feedback
---

Electron 中 `window.prompt()` 被禁用，调用时静默返回 undefined（不报错），导致按钮点击"没反应"。

**Why:** 2026-10-25 用户反馈"新增词库点击后没反应"，根因是 addKwLibrary 用了 prompt()。confirm() 和 alert() 在 Electron 中正常工作，仅 prompt() 被禁用。

**How to apply:** 在此项目（及任何 Electron 项目）中需要用户输入文本时，一律用 showInputDialog 自定义弹窗（public/index.html 已有通用实现），绝不使用 prompt()。新写交互代码前先检查是否误用 prompt。