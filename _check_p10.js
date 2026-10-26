// 创建p10测试xlsx（关键词+指标A+指标B+长文本列）
const XLSX = require('xlsx');
const rows = [['关键词', '指标A', '指标B', '长文本列']];
const longText = '这是一段很长的文本内容用于测试预览截断显示效果我们会把它设置得超过四十个字符以确保前端能正确截断并显示省略号';
for (let i = 1; i <= 12; i++) rows.push([`p10词${i}`, `${i * 10}`, `${i * 100}`, i === 1 ? longText : `短文本${i}`]);
const ws = XLSX.utils.aoa_to_sheet(rows);
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
XLSX.writeFile(wb, 'data/p10_test.xlsx');
const fs = require('fs');
fs.writeFileSync('data/p10_test_b64.txt', fs.readFileSync('data/p10_test.xlsx').toString('base64'));
console.log('已创建 data/p10_test.xlsx (12行, 含长文本列)');