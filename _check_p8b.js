// 创建小测试xlsx（模拟TOP20万词表结构：关键词+一级类目+二级类目+三级类目）
const XLSX = require('xlsx');
const rows = [['关键词', '一级类目', '二级类目', '三级类目']];
for (let i = 1; i <= 30; i++) rows.push([`p8测试词${i}`, '女装', '牛仔裤', '紧身裤']);
const ws = XLSX.utils.aoa_to_sheet(rows);
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, ws, 'PC');
XLSX.writeFile(wb, 'data/p8_test.xlsx');
console.log('已创建 data/p8_test.xlsx, 30行数据');

// 读回转base64供CDP测试参考
const fs = require('fs');
const buf = fs.readFileSync('data/p8_test.xlsx');
const b64 = buf.toString('base64');
console.log('base64长度:', b64.length);
fs.writeFileSync('data/p8_test_b64.txt', b64);
console.log('已保存base64到 data/p8_test_b64.txt');