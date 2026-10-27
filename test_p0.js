// P0 功能验证脚本（使用独立临时数据库，不影响真实数据）
const dbModule = require('./db');
const fs = require('fs');
const path = require('path');

(async () => {
  const dataDir = path.join(__dirname, 'data_test_p0');

  // 清理上次测试残留，确保全新数据库
  for (const f of ['keywords.db', 'keywords.db-shm', 'keywords.db-wal']) {
    const p = path.join(dataDir, f);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
  const oldBackups = path.join(dataDir, 'backups');
  if (fs.existsSync(oldBackups)) {
    for (const f of fs.readdirSync(oldBackups)) fs.unlinkSync(path.join(oldBackups, f));
  }

  dbModule.init(dataDir);
  dbModule.initMatchWorker(path.join(dataDir, 'keywords.db'));

  // P0-4: 启动自动备份
  const backupDir = path.join(dataDir, 'backups');
  const today = new Date().toISOString().slice(0, 10);
  const backupFile = path.join(backupDir, `backup-${today}.db`);
  console.log('[P0-4] 自动备份:', fs.existsSync(backupFile) ? '✓ 已生成 ' + backupFile : '✗ 未生成');

  // P0-2 + P0-3: 导入统计 + 关键词清洗
  const csv = '关键词,竞争指数,月均搜索指数,市场出价\n'
    + '测试词A,高,1000,1.5\n'
    + '　测试词B　,中,2000,2.0\n'      // 全角空格包裹，应清洗为"测试词B"
    + '测试词  C,低,3000,3.0\n'        // 连续半角空格，应清洗为"测试词 C"
    + ',高,4000,4.0\n'                 // 空关键词，应跳过
    + '测试词A,高,1000,1.5\n';         // 重复词，应跳过
  const r = await dbModule.handleAPI('import', {
    files: [{ filename: 'test_p0.csv', content: csv }]
  });
  console.log('[P0-2] 导入统计:', JSON.stringify({ imported: r.imported, skippedEmpty: r.skippedEmpty, skippedDup: r.skippedDup, totalRows: r.totalRows }));
  const statOk = r.imported === 3 && r.skippedEmpty === 1 && r.skippedDup === 1 && r.totalRows === 5;
  console.log('[P0-2] 期望 imported=3/empty=1/dup=1/total=5:', statOk ? '✓' : '✗');

  // P0-3: 清洗结果
  const list = await dbModule.handleAPI('staging:list', { page: 1, limit: 50, keyword: '测试词' });
  const kws = list.rows.map(x => x.keyword);
  console.log('[P0-3] 清洗后关键词:', JSON.stringify(kws));
  const cleanOk = kws.includes('测试词B') && kws.includes('测试词 C') && kws.includes('测试词A') && !kws.some(k => k.includes('　'));
  console.log('[P0-3] 全角空格清理+连续空格合并:', cleanOk ? '✓' : '✗');

  // P0-4: 重复启动不重复备份
  const beforeMtime = fs.statSync(backupFile).mtimeMs;
  dbModule.init(dataDir);
  dbModule.initMatchWorker(path.join(dataDir, 'keywords.db'));
  const afterMtime = fs.statSync(backupFile).mtimeMs;
  console.log('[P0-4] 重复启动不重复备份:', beforeMtime === afterMtime ? '✓' : '✗');

  console.log('--- P0 后端验证完成 ---');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });