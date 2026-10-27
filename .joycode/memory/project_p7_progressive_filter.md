---
name: 向导式筛选体系
description: 六步向导筛选+模板/记忆/工作台三大辅助功能的实现架构
type: project
---

六步向导：①去重 ②过滤词库 ③词根 ④指标(含词长) ⑤精挑 ⑥入库。每步可跳过，任何一步可入库。

**Why:** 数据量大（几十万级），线性向导比分面/漏斗更符合逐步缩小范围的心智模型。

**How to apply:**
- `wizardState={active,step,dedup,excludeRoots,includeRoots,bidMax}`；`wizardParams()` 步骤条件叠加（step>=1:hide_existing, >=3:roots, >=4:metrics）
- 词根/出价在步骤4+从wizardState读（DOM已消失）；oninput实时同步wizardState
- 控件前缀'wz'复用指标系统；右键词根向导模式写wizardState；入库模式'wizardFiltered'
- **模板/记忆/工作台**：`captureWizardConfigSync/Full` 捕获（Full含过滤分类）；`restoreWizardConfig` 恢复
- 记忆：`kwf_wizard_memory` 单槽自动，进入恢复/退出保存
- 模板：`kwf_wizard_templates` 多槽命名，应用后跳步骤5
- 工作台：`kwf_wizard_workbench` 多槽（step+config+resultCount），任意步骤可存
- 后端 `filter:cats:setDisabled` 批量设置过滤分类（避免逐个toggle重复recompute）
- removeRootChip 'wz'前缀需同步wizardState+debounceStaging（原错误调debounceKeywords）