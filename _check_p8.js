// 测试解析 TOP20万词表PC.xlsx
const XLSX = require('xlsx');
const fs = require('fs');
const path = 'D:\\软件\\自制软件\\临时文件\\TOP20万词表PC.xlsx';
console.log('文件大小:', fs.statSync(path).size, '字节');
const t0 = Date.now();
const buf = fs.readFileSync(path);
console.log('读取耗时:', Date.now() - t0, 'ms');
const t1 = Date.now();
const wb = XLSX.read(buf, { type: 'buffer' });
console.log('XLSX.read 耗时:', Date.now() - t1, 'ms');
console.log('SheetNames:', wb.SheetNames);
for (const name of wb.SheetNames) {
  const ws = wb.Sheets[name];
  if (!ws || !ws['!ref']) { console.log(name, ': 空 sheet'); continue; }
  const t2 = Date.now();
  const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' });
  console.log(name, ': sheet_to_json 耗时', Date.now() - t2, 'ms, 行数', aoa.length, '首行', JSON.stringify(aoa[0]));
}