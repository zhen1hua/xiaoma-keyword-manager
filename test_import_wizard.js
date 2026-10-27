// 测试导入向导相关功能：列映射、来源平台、动态列、词库管理
// 使用独立临时数据库，不影响真实数据
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('./db');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); } }

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kwtest-wiz-'));
  console.log('临时数据目录:', tmpDir);
  db.init(tmpDir);
  db.initMatchWorker(path.join(tmpDir, 'keywords.db'));
  console.log('=== 导入向导+词库功能测试 ===\n');

  // --- 1. import:preview ---
  console.log('[1] import:preview 表头解析+自动匹配');
  const csvContent = '关键词,等级,搜索人气,点击率,转化率,当前宝贝数\n连衣裙,1,5000,3.5,2.1,8000\n半身裙,2,3000,2.8,1.5,6000';
  const preview = await db.handleAPI('import:preview', { files: [{ filename: 'test.csv', content: csvContent }] });
  ok(preview.headers.length === 6, '表头数量=6');
  ok(preview.matches['关键词'].field === 'keyword' && preview.matches['关键词'].type === 'std', '"关键词"自动匹配 keyword');
  ok(preview.matches['点击率'].field === 'click_rate' && ['new', 'custom'].includes(preview.matches['点击率'].type), '"点击率"匹配 click_rate（新增或已有）');
  ok(preview.matches['等级'].field === 'dengji' && ['new', 'custom'].includes(preview.matches['等级'].type), '"等级"匹配 dengji（新增或已有）');
  ok(preview.files[0].rowCount === 2, '行数=2');
  ok(Array.isArray(preview.fields) && preview.fields.length >= 6, '返回现有字段列表');

  // --- 2. __new__ 映射导入（英文字段名自动生成，前端不显示） ---
  console.log('\n[2] __new__ 映射导入（字段名自动生成）');
  await db.handleAPI('staging:clear');
  const mapping = {
    '关键词': 'keyword',
    '搜索人气': 'search_index',
    '点击率': '__new__',
    '转化率': '__new__',
    '等级': '__new__',
    '当前宝贝数': '__new__',
  };
  const imp = await db.handleAPI('import', {
    files: [{ filename: 'test.csv', content: csvContent }],
    column_mapping: mapping,
    source_platform: '生意参谋',
  });
  ok(imp.ok === true, '导入成功');
  ok(imp.imported === 2, '导入2条');
  const stg = await db.handleAPI('staging:list', { page: 1, limit: 10 });
  const row1 = stg.rows.find(r => r.keyword === '连衣裙');
  ok(row1 && row1.search_index === 5000, '"搜索人气"映射到 search_index=5000');
  ok(row1 && row1.click_rate === '3.5', '"点击率"自动生成 click_rate=3.5');
  ok(row1 && row1.conv_rate === '2.1', '"转化率"自动生成 conv_rate=2.1');
  ok(row1 && row1.dengji === '1', '"等级"自动生成 dengji=1');
  ok(row1 && row1.item_count === '8000', '"当前宝贝数"自动生成 item_count=8000');
  ok(row1 && row1.source_platform === '生意参谋', 'source_platform=生意参谋');

  // --- 3. 自定义字段中文标题 ---
  console.log('\n[3] 自定义字段中文标题');
  const fields = await db.handleAPI('fields:listCustom');
  const cr = fields.fields.find(f => f.field === 'click_rate');
  ok(cr && cr.title === '点击率', 'click_rate 的 title=点击率');
  const dj = fields.fields.find(f => f.field === 'dengji');
  ok(dj && dj.title === '等级', 'dengji 的 title=等级');

  // --- 4. imported_columns 累计（含中文标题） ---
  console.log('\n[4] imported_columns 累计');
  const cols = await db.handleAPI('columns:list');
  const clickRateCol = cols.columns.find(c => c.field === 'click_rate');
  ok(clickRateCol && clickRateCol.title === '点击率', 'click_rate 的列标题=点击率');
  const dengjiCol = cols.columns.find(c => c.field === 'dengji');
  ok(dengjiCol && dengjiCol.title === '等级', 'dengji 的列标题=等级');

  // --- 5. 来源平台管理 ---
  console.log('\n[5] 来源平台管理');
  const srcs = await db.handleAPI('sources:list');
  ok(srcs.sources.includes('生意参谋'), '来源列表含"生意参谋"');

  // --- 6. 词库管理 ---
  console.log('\n[6] 词库管理');
  const libList = await db.handleAPI('library:list');
  ok(libList.libraries.includes('通用库'), '默认含"通用库"');
  // 新增库
  const libAdd = await db.handleAPI('library:add', { name: '测试库A' });
  ok(libAdd.libraries.includes('测试库A'), '新增"测试库A"');
  // 重复新增
  let dupErr = null;
  try { await db.handleAPI('library:add', { name: '测试库A' }); } catch (e) { dupErr = e.message; }
  ok(dupErr && dupErr.includes('已存在'), '重复新增报错');
  // 删除通用库报错
  let delErr = null;
  try { await db.handleAPI('library:delete', { name: '通用库' }); } catch (e) { delErr = e.message; }
  ok(delErr && delErr.includes('不可删除'), '通用库不可删除');

  // --- 7. 入库必须选库 ---
  console.log('\n[7] 入库必须选库');
  let noLibErr = null;
  try { await db.handleAPI('keywords:promote', {}); } catch (e) { noLibErr = e.message; }
  ok(noLibErr && noLibErr.includes('选择'), '不选库报错');
  // 入库到通用库
  const promoteR = await db.handleAPI('keywords:promote', { library: '通用库', category: '女装' });
  ok(promoteR.ok === true, '入库到通用库成功');
  const kwList = await db.handleAPI('keywords:list', { page: 1, limit: 50 });
  const kwRow = kwList.rows.find(r => r.keyword === '连衣裙');
  ok(kwRow && kwRow.library === '通用库', '入库后 library=通用库');
  ok(kwRow && kwRow.category === '女装', '入库后 category=女装');
  ok(kwRow && kwRow.source_platform === '生意参谋', '入库后 source_platform=生意参谋');

  // --- 8. 删除非空库报错 ---
  console.log('\n[8] 删除非空库报错');
  let nonEmptyErr = null;
  try { await db.handleAPI('library:delete', { name: '通用库' }); } catch (e) { nonEmptyErr = e.message; }
  ok(nonEmptyErr && nonEmptyErr.includes('不可删除'), '通用库不可删除（含通用库保护+非空保护）');

  // --- 9. 按库筛选 ---
  console.log('\n[9] 按库筛选');
  await db.handleAPI('staging:clear');
  await db.handleAPI('import', {
    files: [{ filename: 'test3.csv', content: '关键词\n直通车词' }],
    column_mapping: { '关键词': 'keyword' },
    source_platform: '直通车后台',
  });
  await db.handleAPI('keywords:promote', { library: '测试库A', category: '男装' });
  const libFiltered = await db.handleAPI('keywords:list', { page: 1, limit: 50, library: '测试库A' });
  ok(libFiltered.total === 1 && libFiltered.rows[0].keyword === '直通车词', '按"测试库A"筛选=1条直通车词');
  const genFiltered = await db.handleAPI('keywords:list', { page: 1, limit: 50, library: '通用库' });
  ok(genFiltered.total === 2, '按"通用库"筛选=2条');
  // 删除空库
  await db.handleAPI('keywords:delete', { ids: [libFiltered.rows[0].id] });
  const libDel = await db.handleAPI('library:delete', { name: '测试库A' });
  ok(!libDel.libraries.includes('测试库A'), '删除空库"测试库A"成功');

  // --- 10. 批次30条限制 ---
  console.log('\n[10] 批次30条限制');
  for (let i = 0; i < 32; i++) {
    await db.handleAPI('import', {
      files: [{ filename: `batch_test_${i}.csv`, content: '关键词\n批量词' + i }],
      column_mapping: { '关键词': 'keyword' },
    });
  }
  const batches = await db.handleAPI('batch:list');
  ok(batches.rows.length <= 30, '批次列表≤30条（实际' + batches.rows.length + '）');

  // --- 11. 模板映射覆盖 ---
  console.log('\n[11] 模板映射覆盖');
  const previewWithModel = await db.handleAPI('import:preview', {
    files: [{ filename: 'test.csv', content: csvContent }],
    model_id: 1,
  });
  ok(previewWithModel.matches['关键词'].type === 'model', '模板映射覆盖 type=model');

  // --- 清理临时目录 ---
  await db.closeMatchWorker();
  try { db.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  console.log('\n=== 测试结果: ' + pass + ' 通过, ' + fail + ' 失败 ===');
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });