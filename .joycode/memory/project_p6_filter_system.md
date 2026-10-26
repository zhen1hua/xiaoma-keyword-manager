---
name: P6过滤词体系设计
description: 过滤词对已入库词生效机制、转移/恢复/豁免、两级类目多选、匹配引擎重写、隐形库修复的设计决策
type: project
---

P6(7df470d)+P6-fix(f30eb24)过滤词体系核心设计：

1. 命中过滤词的已入库词转移到 excluded_keywords 表（不删除）；恢复手动操作，恢复后标记 exempt_exclude=1 豁免后续自动转移。
2. 两级类目多选：前端只操作类目级屏蔽 disabled_filter_cats（"词库|类目"），词库复选框=批量快捷操作；状态统一由 filter:libs:status 获取。
3. 匹配引擎：Map+子串枚举替代大alternation正则（上万词正则退化卡死）；SQL按reason分组IN分批500+事务。
4. filter:import 必须自动注册新库到 filter_libraries，否则隐形库（界面不显示但过滤词静默生效）。

**Why:** 用户反馈大量过滤词导入极卡+重开丢数据；两级类目为明确需求；隐形库在性能测试中发现。
**How to apply:** 保持豁免标记语义；新过滤词来源必须注册库；匹配逻辑不可回退正则；删库/类目须清理 disabled_filter_cats。