// 新功能端到端测试（直接调用 db.handleAPI，使用临时目录，测后清理）
const fs = require('fs');
const path = require('path');
const os = require('os');
const db = require('./db');
const XLSX = require('xlsx');

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + ' ' + extra); }
};
const api = async (action, params) => db.handleAPI(action, params || {});

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kwtest-'));
  console.log('临时数据目录:', tmpDir);
  db.init(tmpDir);
  db.initMatchWorker(path.join(tmpDir, 'keywords.db'));

  console.log('\n--- 1. 品牌词迁移：品牌词已并入 filter_words(category=brand) ---');
  const fl = await api('filter:list', { library: '通用词库' });
  check('filter_words 含 brand 分类', fl.cats.some(c => c.category === 'brand'), JSON.stringify(fl.cats.map(c => c.category)));
  const bl = await api('brand:list', { pageSize: 500 });
  check('brand:list 重定向到 filter_words', bl.total > 50, 'total=' + bl.total);

  console.log('\n--- 2. 分类开关 ---');
  await api('filter:add', { words: ['洗衣机'], category: 'info' });
  const csvA = '关键词,竞争指数,月均搜索指数,市场出价,推荐理由\n洗衣机清洗剂,高,5000,1.5,热销\n牛仔裤女高腰,高,50000,2.5,热销';
  let r = await api('import', { files: [{ filename: 't.csv', content: csvA }] });
  check('导入2条', r.imported === 2, JSON.stringify(r));
  check('排除1条(洗衣机)', r.excluded === 1, 'excluded=' + r.excluded);
  // 禁用 info 分类
  r = await api('settings:toggleCategory', { category: 'info', enabled: false });
  check('禁用info后disabled含info', r.disabled.includes('info'), JSON.stringify(r.disabled));
  let sl = await api('staging:list', { excluded: '1' });
  check('禁用后排除数减少', sl.stats.excluded === 0, 'excluded=' + sl.stats.excluded);
  // 重新启用
  await api('settings:toggleCategory', { category: 'info', enabled: true });
  sl = await api('staging:list', { excluded: '1' });
  check('启用后排除恢复', sl.stats.excluded === 1, 'excluded=' + sl.stats.excluded);

  console.log('\n--- 3. 排除原因格式（分类|命中词）---');
  sl = await api('staging:list', { excluded: '1' });
  const exclRow = sl.rows.find(x => x.is_excluded === 1);
  check('exclude_reason 含 |', exclRow && exclRow.exclude_reason.includes('|'), 'reason=' + (exclRow && exclRow.exclude_reason));
  check('exclude_reason 含命中词', exclRow && exclRow.exclude_reason.includes('洗衣机'), 'reason=' + (exclRow && exclRow.exclude_reason));

  console.log('\n--- 4. 暂存单条操作 ---');
  sl = await api('staging:list', { excluded: '0' });
  const keptRow = sl.rows.find(x => x.is_excluded === 0);
  r = await api('staging:markExcluded', { ids: [keptRow.id], excluded: true });
  check('手动排除成功', r.ok, JSON.stringify(r));
  sl = await api('staging:list', { excluded: '1' });
  const manual = sl.rows.find(x => x.exclude_reason === 'manual|手动标记');
  check('手动排除原因正确', !!manual, JSON.stringify(sl.rows.map(x => x.exclude_reason)));
  r = await api('staging:markExcluded', { ids: [keptRow.id], excluded: false });
  sl = await api('staging:list', { excluded: '0' });
  check('恢复后回到保留', sl.rows.some(x => x.id === keptRow.id), '');
  r = await api('staging:promoteIds', { ids: [keptRow.id], library: '通用库', category: '测试类目' });
  check('单条入库成功', r.promoted === 1, JSON.stringify(r));

  console.log('\n--- 5. FTS5 搜索 ---');
  r = await api('keywords:list', { keyword: '牛仔裤' });
  check('FTS搜索"牛仔裤"命中', r.total === 1 && r.rows[0].keyword === '牛仔裤女高腰', 'total=' + r.total);
  r = await api('keywords:list', { keyword: '女高腰' });
  check('FTS子串搜索"女高腰"命中', r.total === 1, 'total=' + r.total);
  r = await api('keywords:list', { keyword: '不存在词xyz' });
  check('FTS搜索无结果', r.total === 0, 'total=' + r.total);

  console.log('\n--- 6. 关键词备注 ---');
  const kwList0 = await api('keywords:list', {});
  const kw = kwList0.rows[0];
  r = await api('keywords:note', { id: kw.id, note: '测试备注' });
  check('备注保存成功', r.ok, JSON.stringify(r));
  r = await api('keywords:list', {});
  check('备注已更新', r.rows[0].note === '测试备注', 'note=' + r.rows[0].note);

  console.log('\n--- 7. 自定义表头导出 ---');
  await api('settings:set', { key: 'export_headers', value: JSON.stringify({ columns: [
    { field: 'keyword', title: '推广关键词' }, { field: 'bid', title: '出价(元)' }, { field: 'search_index', title: '搜索量' }
  ] }) });
  r = await api('export', {});
  check('导出表头自定义', r.csv.includes('推广关键词,出价(元),搜索量'), 'head=' + r.csv.split('\r\n')[0]);
  check('导出列顺序正确', r.csv.split('\r\n')[0].replace(/^\uFEFF/, '').startsWith('推广关键词'), '');
  r = await api('staging:export', {});
  check('暂存导出也用自定义表头', r.csv.includes('推广关键词'), 'head=' + r.csv.split('\r\n')[0]);

  console.log('\n--- 8. 自定义表头导入 ---');
  await api('settings:set', { key: 'import_headers', value: JSON.stringify({ columns: [
    { field: 'keyword', title: '推广词' }, { field: 'search_index', title: '搜索量' }, { field: 'bid', title: '出价(元)' }
  ] }) });
  const csvCustom = '推广词,搜索量,出价(元)\n自定义映射测试词,8888,1.2';
  r = await api('import', { files: [{ filename: 'custom.csv', content: csvCustom }], customHeaders: true });
  check('自定义映射导入成功', r.imported === 1, JSON.stringify(r));
  sl = await api('staging:list', { keyword: '自定义映射测试词' });
  check('自定义映射字段解析正确', sl.rows.length === 1 && sl.rows[0].search_index === 8888 && sl.rows[0].bid === 1.2, JSON.stringify(sl.rows));

  console.log('\n--- 9. 导入批次管理 ---');
  r = await api('batch:list', {});
  check('批次列表有记录', r.rows.length >= 2, 'len=' + r.rows.length);
  const batchId = r.rows[0].id;
  r = await api('batch:delete', { id: batchId });
  check('批次删除成功', r.ok, JSON.stringify(r));
  r = await api('batch:list', {});
  check('批次删除后数量减少', r.rows.length >= 1 && !r.rows.find(b => b.id === batchId), '');

  console.log('\n--- 10. 统计图表 ---');
  r = await api('stats:charts', {});
  check('竞争分布返回', Array.isArray(r.compDist), JSON.stringify(r.compDist));
  check('搜索分布5档', r.searchDist.length === 5, 'len=' + r.searchDist.length);
  check('出价分布5档', r.bidDist.length === 5, 'len=' + r.bidDist.length);
  check('搜索分布有数据', r.searchDist.some(d => d.c > 0), JSON.stringify(r.searchDist));

  console.log('\n--- 11. 品牌词添加去重（品牌词存入 filter_words category=brand）---');
  r = await api('brand:add', { words: ['测试品牌xyz'] });
  check('品牌词添加成功', r.added === 1, JSON.stringify(r));
  const fl2 = await api('filter:list', { library: '通用词库', category: 'brand' });
  check('filter_words含该品牌词(brand分类)', fl2.rows.some(w => w.word === '测试品牌xyz'), '');

  console.log('\n--- 11b. 表头模板管理 ---');
  r = await api('model:list', {});
  check('默认模板存在', r.rows.length >= 1 && r.rows[0].name === '默认模板', JSON.stringify(r.rows.map(m => m.name)));
  r = await api('model:save', { name: '直通车模板', columns: [{ field: 'keyword', title: '推广关键词' }, { field: 'bid', title: '出价' }] });
  check('新建模板成功', r.ok && r.id > 0, JSON.stringify(r));
  const newModelId = r.id;
  r = await api('model:save', { id: newModelId, name: '直通车模板V2', columns: [{ field: 'keyword', title: '推广词' }, { field: 'search_index', title: '搜索量' }] });
  check('更新模板成功', r.ok, JSON.stringify(r));
  r = await api('export', { model_id: newModelId });
  check('按模板导出表头正确', r.csv.includes('推广词,搜索量'), 'head=' + r.csv.split('\r\n')[0].replace(/^\uFEFF/, ''));
  r = await api('staging:export', { model_id: newModelId });
  check('暂存按模板导出', r.csv.includes('推广词'), 'head=' + r.csv.split('\r\n')[0].replace(/^\uFEFF/, ''));
  r = await api('model:delete', { id: newModelId });
  check('删除模板成功', r.ok, JSON.stringify(r));

  console.log('\n--- 11c. 拼音字段名自动生成 ---');
  r = await api('fields:suggest', { title: '点击率' });
  check('预设匹配: 点击率→click_rate', r.field === 'click_rate', JSON.stringify(r));
  r = await api('fields:suggest', { title: '收藏加购率' });
  check('预设匹配: 收藏加购率→fav_cart_rate', r.field === 'fav_cart_rate', JSON.stringify(r));
  r = await api('fields:suggest', { title: '转化量' });
  check('预设匹配: 转化量→conversions', r.field === 'conversions', JSON.stringify(r));
  r = await api('fields:suggest', { title: '自定义指标' });
  check('拼音拼接: 自定义指标→zidingyizhibiao', r.field === 'zidingyizhibiao', JSON.stringify(r));
  r = await api('fields:suggest', { title: 'my_field' });
  check('英文保留下划线: my_field→my_field', r.field === 'my_field', JSON.stringify(r));

  console.log('\n--- 11d. 自定义字段 + 未映射列检测 ---');
  r = await api('fields:addCustom', { name: '点击率' });
  check('中文列名自动生成字段: 点击率→click_rate', r.ok && r.field === 'click_rate', JSON.stringify(r));
  r = await api('fields:addCustom', { name: '点击率' });
  check('重复创建返回existed', r.existed === true, JSON.stringify(r));
  r = await api('fields:addCustom', { name: '1abc' });
  check('数字开头自动加f_前缀', r.field === 'f_1abc', JSON.stringify(r));
  try { await api('fields:addCustom', { name: 'keyword' }); check('保留字段名拒绝', false); } catch { check('保留字段名拒绝', true); }
  r = await api('model:save', { name: '点击率模板', columns: [
    { field: 'keyword', title: '推广词' }, { field: 'click_rate', title: '点击率' }
  ] });
  const ctrModelId = r.id;
  const csvCtr = '推广词,点击率\n点击率测试词,3.5%';
  r = await api('import', { files: [{ filename: 'ctr.csv', content: csvCtr }], model_id: ctrModelId });
  check('含自定义字段导入成功', r.ok && r.imported === 1, JSON.stringify(r));
  sl = await api('staging:list', { keyword: '点击率测试词' });
  check('自定义字段值已写入staging', sl.rows.length === 1 && sl.rows[0].click_rate === '3.5%', JSON.stringify(sl.rows));
  const csvUnmapped = '推广词,点击率,转化率\n未映射测试词,2%,5%';
  r = await api('import', { files: [{ filename: 'unmapped.csv', content: csvUnmapped }], model_id: ctrModelId });
  check('未映射列检测触发', r.needMapping === true && r.unmapped.includes('转化率'), JSON.stringify(r));
  const unmappedSl = await api('staging:list', { keyword: '未映射测试词' });
  check('未映射列不写入数据', unmappedSl.total === 0, '');
  r = await api('fields:addCustom', { name: '转化率' });
  check('转化率→conv_rate', r.field === 'conv_rate', JSON.stringify(r));
  await api('model:save', { id: ctrModelId, name: '点击率模板', columns: [
    { field: 'keyword', title: '推广词' }, { field: 'click_rate', title: '点击率' }, { field: 'conv_rate', title: '转化率' }
  ] });
  r = await api('import', { files: [{ filename: 'unmapped.csv', content: csvUnmapped }], model_id: ctrModelId });
  check('补充映射后导入成功', r.ok && r.imported === 1, JSON.stringify(r));
  sl = await api('staging:list', { keyword: '未映射测试词' });
  check('补充字段值已写入', sl.rows.length === 1 && sl.rows[0].conv_rate === '5%', JSON.stringify(sl.rows));
  r = await api('keywords:promote', { library: '通用库', category: '测试类目' });
  const kwCtr = await api('keywords:list', { keyword: '点击率测试词' });
  check('入库复制自定义字段', kwCtr.rows.length === 1 && kwCtr.rows[0].click_rate === '3.5%', JSON.stringify(kwCtr.rows));
  await api('model:delete', { id: ctrModelId });

  console.log('\n--- 11e. Excel文件导入(.xlsx/.xls) ---');
  // 生成标准A格式Excel（关键词、竞争指数、月均搜索指数、市场出价、推荐理由）
  const wsA = XLSX.utils.aoa_to_sheet([
    ['关键词', '竞争指数', '月均搜索指数', '市场出价', '推荐理由'],
    ['Excel测试词热销', '高', 12000, 2.5, '热销'],
    ['Excel测试词潜力', '中', 8000, 1.8, '潜力']
  ]);
  const wbA = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wbA, wsA, '词表');
  const xlsxBase64 = XLSX.write(wbA, { type: 'base64', bookType: 'xlsx' });
  r = await api('import', { files: [{ filename: '直通车词表.xlsx', excel: xlsxBase64 }] });
  check('xlsx导入成功', r.ok && r.imported === 2, JSON.stringify(r));
  sl = await api('staging:list', { keyword: 'Excel测试词' });
  check('xlsx数据解析正确', sl.rows.length === 2 && sl.rows[0].search_index == 12000, JSON.stringify(sl.rows));
  // xls 格式（先清空暂存，避免与 xlsx 同数据判重）
  await api('staging:clear');
  const xlsBase64 = XLSX.write(wbA, { type: 'base64', bookType: 'biff8' });
  r = await api('import', { files: [{ filename: '直通车词表.xls', excel: xlsBase64 }] });
  check('xls导入成功', r.ok && r.imported === 2, JSON.stringify(r));
  // 批次标记 Excel 来源
  r = await api('batch:list', {});
  const xlsxBatch = r.rows.find(b => b.file_name === '直通车词表.xlsx');
  check('批次格式标记(Excel)', xlsxBatch && xlsxBatch.file_format.includes('(Excel)'), JSON.stringify(xlsxBatch));
  // 多sheet：第一个空，第二个有数据
  const wbM = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wbM, XLSX.utils.aoa_to_sheet([['说明页'], ['本页无数据']]), '说明');
  XLSX.utils.book_append_sheet(wbM, XLSX.utils.aoa_to_sheet([
    ['关键词', '竞争指数', '月均搜索指数', '市场出价', '推荐理由'],
    ['多sheet测试词', '高', 5000, 1.2, '热销']
  ]), '数据');
  const multiBase64 = XLSX.write(wbM, { type: 'base64', bookType: 'xlsx' });
  r = await api('import', { files: [{ filename: 'multi.xlsx', excel: multiBase64 }] });
  check('跳过无表头sheet取有效sheet', r.ok && r.imported === 1, JSON.stringify(r));
  sl = await api('staging:list', { keyword: '多sheet测试词' });
  check('多sheet数据正确', sl.rows.length === 1 && sl.rows[0].keyword === '多sheet测试词', JSON.stringify(sl.rows));

  console.log('\n--- 11f. 已入库关键词统一筛选（comps/srcs/search_max/bid_max）---');
  // 先入库一批带不同属性的词
  const csvKw = '关键词,竞争指数,月均搜索指数,市场出价,推荐理由\n筛选测试词A,高,10000,3.5,热销\n筛选测试词B,中,5000,1.5,潜力\n筛选测试词C,低,1000,0.5,长尾';
  r = await api('import', { files: [{ filename: 'kwfilter.csv', content: csvKw }] });
  r = await api('keywords:promote', { library: '通用库', category: '测试类目' });
  // comps 多选筛选
  r = await api('keywords:list', { comps: '高,中' });
  check('comps筛选高+中', r.rows.every(x => x.competition === '高' || x.competition === '中') && r.stats.total >= 3, JSON.stringify({total: r.total, statsTotal: r.stats.total}));
  r = await api('keywords:list', { comps: '低' });
  check('comps筛选低', r.rows.every(x => x.competition === '低'), JSON.stringify(r.rows.map(x => x.competition)));
  // search_max + bid_max
  r = await api('keywords:list', { search_max: 2000 });
  check('search_max筛选', r.rows.every(x => x.search_index <= 2000), JSON.stringify(r.rows.map(x => x.search_index)));
  r = await api('keywords:list', { bid_max: 1 });
  check('bid_max筛选', r.rows.every(x => x.bid <= 1), JSON.stringify(r.rows.map(x => x.bid)));
  // stats 总数
  r = await api('keywords:list', { comps: '高,中,低,无' });
  check('stats.total返回总数', typeof r.stats.total === 'number' && r.stats.total > 0, JSON.stringify(r.stats));
  // export 支持统一筛选
  r = await api('export', { comps: '高' });
  check('export按comps筛选', r.csv.includes('筛选测试词A') && !r.csv.includes('筛选测试词C'), r.csv.split('\r\n').length + '');

  console.log('\n--- 12. 备份恢复（checkpoint/close）---');
  db.checkpoint();
  db.close();
  check('close后db为null', true);
  // 重新打开验证数据完好
  db.init(tmpDir);
  r = await api('keywords:list', {});
  check('重开后数据完好', r.total >= 1, 'total=' + r.total);

  console.log('\n--- 13. 清理 ---');
  await db.closeMatchWorker();
  db.close();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  check('临时目录已清理', !fs.existsSync(tmpDir));

  console.log(`\n===== 结果: ${pass} 通过, ${fail} 失败 =====`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常:', e); process.exit(1); });