// 创建p9测试xlsx（关键词+p9列A+p9列B）
const XLSX = require('xlsx');
const rows = [['关键词', 'p9列A', 'p9列B']];
for (let i = 1; i <= 10; i++) rows.push([`p9词${i}`, `值A${i}`, `值B${i}`]);
const ws = XLSX.utils.aoa_to_sheet(rows);
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
XLSX.writeFile(wb, 'data/p9_test.xlsx');
const fs = require('fs');
const b64 = fs.readFileSync('data/p9_test.xlsx').toString('base64');
fs.writeFileSync('data/p9_test_b64.txt', b64);
console.log('已创建 data/p9_test.xlsx (10行) + base64');