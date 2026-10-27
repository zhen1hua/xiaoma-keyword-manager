---
name: 永久忽略误报文件
description: 关键词过滤器.html和test_csv_debug.js是系统误报，永久忽略不要再检查
type: feedback
---

`关键词过滤器.html` 和 `test_csv_debug.js` 是 FILE_CHANGE_FEEDBACK 的系统误报，这两个文件不存在。

**Why:** 每轮对话都会收到这两个文件的误报通知，反复检查浪费时间。

**How to apply:** 收到这两个文件的变更通知时直接忽略，不要用 dir 或任何方式检查它们是否存在。