- [用户角色](user_role.md) — 用户从事淘宝直通车推广运营，需要筛选和管理推广关键词

- [桌面版迁移决策](project_electron_migration.md) — Electron桌面应用架构、导入向导、词库管理、字段中文化、过滤词库多库化、指标筛选、词库类目等关键数据设计

- [Electron禁用prompt](feedback_electron_prompt.md) — Electron中window.prompt()被禁用静默返回undefined，必须用自定义弹窗替代

- [JS初始化崩溃排查方法](feedback_js_init_crash.md) — 遇到"多个功能同时失效"时优先检查初始化是否被运行时异常中断，用CDP远程调试捕获异常

- [P6过滤词体系设计](project_p6_filter_system.md) — 过滤词转移/恢复/豁免、两级类目多选、AC自动机+Worker性能架构、迁移智能双模式、UI主题变量化的设计决策

- [列表加载函数必须接收page参数](feedback_list_load_page_param.md) — renderPager通过fn(page)调用列表加载函数，不接收page参数会导致翻页/跳转按钮全部失效

- [向导式筛选体系](project_p7_progressive_filter.md) — 六步向导筛选+模板/记忆/工作台三大辅助功能的实现架构

- [永久忽略误报文件](feedback_ignore_false_files.md) — 关键词过滤器.html和test_csv_debug.js是系统误报，永久忽略不要再检查

- [打包与数据保护设计](project_packaging_data_protection.md) — electron-packager免安装打包、跳过预设词、防覆盖用户数据三重保障、局域网端口自定义

- [托盘常驻+开机自启+局域网自动开启](project_tray_autostart_lan.md) — 关闭/最小化均隐藏到系统托盘、退出仅托盘右键、开机自启、局域网默认自动开启的设计决策

- [版本迭代与更新日志规则](feedback_version_iteration.md) — 版本号按更新大小自动迭代（小更新迭代小版本、大更新迭代大版本），更新日志写在软件内关于弹窗，不追溯历史记录

- [Tauri迁移进展](project_tauri_migration.md) — Electron→Tauri迁移的编译验证结果、Mutex重入死锁修复记录、release构建产物规格、v1.4.0构建状态

- [Rust Mutex不可重入死锁](feedback_mutex_deadlock.md) — Db结构体的conn Mutex不可重入，持有锁时调用get_setting等也需要锁的方法会导致死锁，应用启动时挂起无响应

- [v1.3.0后计划改进项](project_planned_improvements.md) — 2026-10-30讨论确认的7条待完善功能，从使用者（直通车运营）角度提出，等后续版本实现
