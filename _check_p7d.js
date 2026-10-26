// 插入被过滤词测试数据（分页测试用，测后清理）
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const db = new DatabaseSync(path.join(__dirname, 'data', 'keywords.db'));
// 查表结构
const cols = db.prepare('PRAGMA table_info(excluded_keywords)').all();
console.log('excluded_keywords 列:', cols.map(c => c.name + (c.notnull ? '(必填)' : '')).join(', '));
// 查当前总数
const cur = db.prepare('SELECT COUNT(*) AS c FROM excluded_keywords').get();
console.log('当前被过滤词总数:', cur.c);
// 插入12条测试数据
const ins = db.prepare(`INSERT INTO excluded_keywords (keyword, keyword_lower, library, category, exclude_reason, excluded_at) VALUES (?, ?, ?, ?, ?, ?)`);
const now = Math.floor(Date.now() / 1000);
db.prepare('BEGIN').run();
for (let i = 1; i <= 12; i++) {
  ins.run('p7test词' + i, 'p7test词' + i, '通用库', 'p7测试类目', 'brand|p7test', now);
}
db.prepare('COMMIT').run();
const after = db.prepare('SELECT COUNT(*) AS c FROM excluded_keywords').get();
console.log('插入后总数:', after.c, '(新增12条 p7test词1~12)');
db.close();