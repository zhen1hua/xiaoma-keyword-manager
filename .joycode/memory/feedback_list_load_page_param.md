---
name: 列表加载函数必须接收page参数
description: renderPager通过fn(page)调用列表加载函数，不接收page参数会导致翻页/跳转按钮全部失效
type: feedback
---

所有被 renderPager 引用的列表加载函数必须接收 page 参数：loadStaging(page)/loadKeywords(page)/loadFilters(page)/loadEffect(page)/loadExcludedKw(page)，函数开头 `if (page) xxxPage = page;`。

**Why:** renderPager 生成的上一页/下一页/跳转按钮均通过 `(fn.name)(页码)` 调用。若函数不接收参数（如原 loadFilters()），点击按钮时参数被忽略，仍用全局页码变量（始终为1），表现为"下一页点了没反应"。P6-49 因此被用户报bug。
**How to apply:** 新增列表页时，加载函数必须接收page参数并赋值给全局页码变量；onPageSizeChange 传1、debounceResize 传当前页码。CDP验证分页必须实际点击按钮验证页码变量变化，不能只看渲染。