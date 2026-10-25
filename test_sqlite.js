// 临时测试：验证 Electron 内置 Node 是否支持 node:sqlite
console.log('Electron:', process.versions.electron);
console.log('Node:', process.versions.node);
try {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE t(a)');
  db.prepare('INSERT INTO t VALUES(?)').run(42);
  console.log('node:sqlite OK, query result:', db.prepare('SELECT a FROM t').get().a);
} catch (e) {
  console.log('node:sqlite FAIL:', e.message);
}
process.exit(0);