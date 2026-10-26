// 清理p8测试数据
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const db = new DatabaseSync(path.join(__dirname, 'data', 'keywords.db'));
const r1 = db.prepare(`DELETE FROM staging WHERE keyword LIKE 'p8测试词%'`).run();
console.log('删除staging测试词:', r1.changes, '条');
const r2 = db.prepare(`DELETE FROM import_batches WHERE file_name = 'p8_test.xlsx'`).run();
console.log('删除测试批次:', r2.changes, '条');
// 查看现有自定义字段（一级/二级/三级类目可能已创建，保留供用户复用）
const cols = db.prepare(`SELECT name FROM pragma_table_info('staging')`).all();
const custom = cols.map(c => c.name).filter(n => !['id','keyword','keyword_lower','competition','search_index','bid','tags','source_type','source_file','source_platform','batch_id','is_excluded','exclude_reason','created_at'].includes(n));
console.log('当前自定义字段:', custom.join(', ') || '(无)');
db.close();