// 清理被过滤词测试数据
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const db = new DatabaseSync(path.join(__dirname, 'data', 'keywords.db'));
// 删除 p7 测试数据 + movetest 残留
const r1 = db.prepare(`DELETE FROM excluded_keywords WHERE keyword LIKE 'p7test词%'`).run();
console.log('删除 p7test 测试数据:', r1.changes, '条');
const r2 = db.prepare(`DELETE FROM excluded_keywords WHERE category = 'movetest源类目'`).run();
console.log('删除 movetest 残留数据:', r2.changes, '条');
const after = db.prepare('SELECT COUNT(*) AS c FROM excluded_keywords').get();
console.log('清理后被过滤词总数:', after.c);
db.close();