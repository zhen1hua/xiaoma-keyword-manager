---
name: JS初始化崩溃排查方法
description: 遇到"多个功能同时失效"时优先检查初始化是否被运行时异常中断，用CDP远程调试捕获异常
type: feedback
---

当用户反馈"多个功能同时失效"（如侧边栏无法点击、按钮无响应、下拉框异常）时，优先怀疑 JS 初始化被运行时异常中断，而非逐个功能排查。

**Why:** 本项目已两次出现同一模式：代码重构后遗留对已删除 DOM 元素的引用（如 `$(pf+'CompHigh')` 返回 null 后访问 `.checked`），在初始化阶段抛出 TypeError，导致后续所有初始化代码不执行。表面现象是"什么都没修好"，实际是同一根因。

**How to apply:**
1. 不要只做语法检查（new Function 通过不代表运行时无错）
2. 用 Electron 远程调试：`electron . --remote-debugging-port=9222`，Node 脚本通过 WebSocket 连 CDP，`Runtime.enable` + `Page.reload` 捕获 `Runtime.exceptionThrown`
3. 也可 CDP 直接调用 `refreshKwLibraries()` 验证——手动成功但页面没渲染 = 初始化被中断
4. 修改 UI 结构后，必须 grep 检查所有旧元素 ID 引用是否清除