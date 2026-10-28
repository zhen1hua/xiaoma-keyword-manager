---
name: 桌面版迁移决策
description: Electron桌面应用架构、导入向导、词库管理、字段中文化、过滤词库多库化、指标筛选、词库类目等关键数据设计
type: project
---

Electron 桌面应用（2026-10）。架构：main.js + preload.js + db.js(handleAPI) + public/index.html。Electron v45，node:sqlite。软件名"小马过河关键词管理器"（原名关键词管理器/直通车关键词过滤器，v1.2.0起更名）。

**基础设计：** settings 表存配置；exclude_reason 格式 `分类|命中词`；FTS5 trigram；表头模板 header_models；pinyin.js 中文列名→英文字段名；导入向导 import:preview→向导→import；字段中文化；kw_libraries 词库管理；Electron 禁用 prompt() 用 showInputDialog；批次限30条。

**过滤词库多库化（2026-10-26）：** 品牌词并入 filter_words(category='brand')；filter_words 加 library 列；filter_libraries setting 存库列表；侧边栏按库子菜单；向导字段下拉可搜索。

**筛选增强（2026-10-26）：** 指标模板+筛选指标移到面板前部；竞争指数(枚举型)+搜索指数(数值型)收入指标下拉；指标筛选存 `kwf_metrics_<pf>`/`kwf_metric_vals_<pf>`/`kwf_metric_tpls_<pf>`；下拉高度自适应可见区域；db.js getTableColumns PRAGMA 校验+metric_filters JSON。

**词库类目（2026-10-26）：** keywords 表加 category 列；`kw_lib_categories` setting 存各库类目；API library:cat:add/delete、keywords:move；关键词页面类目tab+新建类目+移到类目；入库弹窗可选类目。