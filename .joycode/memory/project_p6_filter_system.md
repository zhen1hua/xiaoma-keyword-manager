---
name: P6过滤词体系设计
description: 过滤词转移/恢复/豁免、两级类目多选、AC自动机+Worker性能架构、隐形库修复、整库迁移的设计决策
type: project
---

P6(7df470d)+P6-fix(f30eb24)+P6-arch(2e39b76)过滤词体系核心设计：

1. 命中过滤词的已入库词转移到 excluded_keywords 表（不删除）；恢复手动操作，恢复后标记 exempt_exclude=1 豁免后续自动转移。
2. 两级类目多选：前端只操作类目级屏蔽 disabled_filter_cats（"词库|类目"），词库复选框=批量快捷操作；状态统一由 filter:libs:status 获取。
3. 性能架构（AC自动机+Worker）：ac.js 实现 Aho-Corasick（匹配O(文本长度)与过滤词数无关）；match-worker.js Worker线程常驻引擎（只读DB构建+批量匹配）；toggle不重建引擎（Worker内按disabled过滤命中），仅过滤词增删标记engineDirty重建；recomputeExcluded为async+并发锁。
4. filter:import 必须自动注册新库到 filter_libraries（否则隐形库）；filter:list 必须分页（pageSize默认200）或catsOnly，禁止全量返回26万+行。
5. 词库迁移是整库对倒（filter:move/keywords:move 的 fromLibrary 模式），不是逐词勾选——用户明确要求：库内词太多无法一次性勾选才需要迁移功能；目标类目可选"保留原类目"（空category，源库类目自动注册到目标库）或指定/新建类目；迁移后必须 markEngineDirty+recomputeExcluded。

**Why:** 用户26.7万过滤词极卡几乎没法用，要求百万级毫秒响应。实测toggle 900ms→8ms、filter:list 6.3s→46ms。迁移功能因"词太多无法勾选"而设计为库对库对倒（用户反馈纠正了最初逐词勾选方案）。
**How to apply:** 匹配逻辑改动不可回退子串枚举/正则；新过滤词来源必须注册库+标记dirty；filter:list类查询必须分页；引擎只在Worker内构建，主进程禁止全量读filter_words构建引擎；迁移/批量移动类功能默认整库维度，不要依赖前端勾选。