---
name: P6过滤词体系设计
description: 过滤词转移/恢复/豁免、两级类目多选、AC自动机+Worker性能架构、迁移智能双模式、UI主题变量化的设计决策
type: project
---

P6过滤词体系核心设计：

1. 命中过滤词的已入库词转移 excluded_keywords 表（不删除）；恢复手动，恢复后 exempt_exclude=1 豁免自动转移。
2. 两级类目多选：只操作类目级 disabled_filter_cats，词库复选框=批量快捷；状态由 filter:libs:status 获取。
3. 性能（AC自动机+Worker）：ac.js 匹配O(文本长度)；match-worker.js Worker常驻引擎；toggle不重建引擎，仅过滤词增删标engineDirty重建；recomputeExcluded async+并发锁。
4. filter:import 必须注册新库到 filter_libraries（防隐形库）；filter:list 必须分页或catsOnly。
5. 迁移智能双模式（filter:move/keywords:move）：有勾选→ids迁选中；无勾选→fromLibrary+fromCategory类目级。目标类目必填。
6. 关键词强制类目：promote/promoteIds/move 校验 category 非空；入库弹窗无"未分类"有新建类目框。
7. 前端类目显示统一 catDisplay（CATS[字段名]||原名），禁英文字段名外露。
8. UI主题变量化：颜色全走CSS变量，body[data-theme]切5套主题，侧边栏下拉+localStorage持久化；禁硬编码颜色。
9. 列表分页统一：pageSettings自适应+每页条数下拉+renderPager，过滤词库与已入库一致。

**Why:** 26.7万过滤词要求毫秒响应（toggle 900ms→8ms）。迁移经三次反馈纠正：逐词勾选→整库→类目级→ids双模式。
**How to apply:** 匹配不可回退正则；新过滤词来源必须注册库+标dirty；filter:list必须分页；引擎只在Worker构建；类目UI必须catDisplay中文+category必填；颜色用CSS变量。