// 端到端测试脚本（运行后自动清理测试数据）
const BASE = 'http://localhost:3456';
const api = async (p, opts = {}) => {
  const res = await fetch(BASE + '/api/' + p, {
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  return { status: res.status, data };
};
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + ' ' + extra); }
};

(async () => {
  console.log('--- 1. 导入CSV（格式A：系统推荐词）---');
  const csvA = '关键词,竞争指数,月均搜索指数,市场出价,推荐理由\n牛仔裤女高腰,高,50000,2.5,热销|高转化\n优衣库牛仔裤,中,30000,1.8,品牌词\n怎么洗牛仔裤,低,5000,0.5,疑问词\n直筒牛仔裤女,高,80000,3.2,热销';
  let r = await api('import', { method: 'POST', body: { filename: 'test_a.csv', content: csvA } });
  check('导入4条', r.data.imported === 4, JSON.stringify(r.data));

  console.log('--- 2. 导入CSV（格式B：相关词）---');
  const csvB = '关键词,竞争指数,月均搜索指数,市场出价,来源\n阔腿牛仔裤,高,60000,2.8,上游\n拖地裤女,中,20000,1.5,下游';
  r = await api('import', { method: 'POST', body: { filename: 'test_b.csv', content: csvB } });
  check('导入2条', r.data.imported === 2, JSON.stringify(r.data));

  console.log('--- 3. 暂存查询 + 排除标记 ---');
  r = await api('staging?page=1&limit=100');
  check('暂存共6条', r.data.stats.total === 6, 'total=' + r.data.stats.total);
  check('排除3条(优衣库+怎么洗+拖地)', r.data.stats.excluded === 3, 'excluded=' + r.data.stats.excluded);
  check('保留3条', r.data.stats.kept === 3, 'kept=' + r.data.stats.kept);
  check('source字段映射', r.data.rows.some(x => x.source === '上游'), 'rows=' + JSON.stringify(r.data.rows.map(x => x.source)));
  check('tags逗号分隔', r.data.rows.some(x => x.tags === '热销,高转化'), 'tags=' + JSON.stringify(r.data.rows.map(x => x.tags)));

  console.log('--- 4. 暂存筛选：仅保留词 ---');
  r = await api('staging?excluded=0&page=1&limit=100');
  check('保留词3条', r.data.total === 3, 'total=' + r.data.total);
  check('无排除词', r.data.rows.every(x => x.is_excluded === 0), '');

  console.log('--- 5. 暂存筛选：竞争多选 ---');
  r = await api('staging?excluded=all&comps=高&page=1&limit=100');
  check('高竞争3条', r.data.total === 3, 'total=' + r.data.total);

  console.log('--- 6. 入库 ---');
  r = await api('keywords/promote', { method: 'POST' });
  check('入库3条', r.data.promoted === 3, JSON.stringify(r.data));
  r = await api('keywords/promote', { method: 'POST' });
  check('重复入库跳过3条', r.data.promoted === 0 && r.data.skipped === 3, JSON.stringify(r.data));

  console.log('--- 7. 主表查询 ---');
  r = await api('keywords?page=1&limit=100');
  check('主表3条', r.data.total === 3, 'total=' + r.data.total);
  check('created_at已格式化', r.data.rows[0].created_at.includes('/') || r.data.rows[0].created_at.includes('-'), 'created_at=' + r.data.rows[0].created_at);
  check('source映射', r.data.rows.some(x => x.source === '上游'), '');

  console.log('--- 8. 品牌词库 ---');
  r = await api('brand-words', { method: 'POST', body: { words: ['only', 'veromoda'] } });
  check('添加2条品牌词', r.data.added === 2 && r.data.duplicates === 0, JSON.stringify(r.data));
  r = await api('brand-words', { method: 'POST', body: { words: ['only'] } });
  check('重复品牌词跳过', r.data.added === 0 && r.data.duplicates === 1, JSON.stringify(r.data));
  r = await api('brand-words?keyword=veromoda');
  check('品牌词搜索', r.data.total === 1 && r.data.rows[0].word === 'veromoda', JSON.stringify(r.data));
  // 添加品牌词后，含品牌词的暂存词应被排除
  r = await api('staging?excluded=1&page=1&limit=100');
  check('排除数含品牌词', r.data.stats.excluded >= 2, 'excluded=' + r.data.stats.excluded);

  console.log('--- 9. 过滤词库 ---');
  r = await api('filter-words');
  check('预设225+条', r.data.total >= 225, 'total=' + r.data.total);
  check('返回cats统计', Array.isArray(r.data.cats) && r.data.cats.length >= 5, '');
  r = await api('filter-words', { method: 'POST', body: { words: ['测试排除词'], category: 'custom' } });
  check('添加过滤词', r.data.added === 1, JSON.stringify(r.data));

  console.log('--- 10. 统计 ---');
  r = await api('stats');
  check('stats下划线字段', r.data.brand_words !== undefined && r.data.filter_words !== undefined, JSON.stringify(r.data));
  check('主表3条', r.data.keywords === 3, 'keywords=' + r.data.keywords);

  console.log('--- 11. 导出CSV ---');
  r = await api('export');
  // 注：fetch text() 会自动剥离 UTF-8 BOM，故仅验证表头与内容
  check('导出CSV含表头和数据', typeof r.data === 'string' && r.data.includes('关键词,竞争指数') && r.data.includes('牛仔裤女高腰'), 'head=' + (typeof r.data === 'string' ? r.data.slice(0, 30) : ''));

  console.log('--- 12. 删除主表关键词 ---');
  r = await api('keywords?page=1&limit=100');
  const ids = r.data.rows.map(x => x.id);
  r = await api('keywords', { method: 'DELETE', body: { ids } });
  check('删除3条', r.status === 200, '');
  r = await api('keywords?page=1&limit=100');
  check('主表清空', r.data.total === 0, '');

  console.log('--- 13. 清空暂存 ---');
  r = await api('staging/clear', { method: 'POST' });
  r = await api('staging?page=1&limit=100');
  check('暂存清空', r.data.stats.total === 0, '');

  console.log('--- 14. 清理测试词库 ---');
  r = await api('brand-words?keyword=veromoda');
  if (r.data.rows.length) await api('brand-words', { method: 'DELETE', body: { ids: [r.data.rows[0].id] } });
  r = await api('brand-words?keyword=only');
  if (r.data.rows.length) await api('brand-words', { method: 'DELETE', body: { ids: r.data.rows.map(x => x.id) } });
  r = await api('filter-words');
  const tw = r.data.rows.find(x => x.word === '测试排除词');
  if (tw) await api('filter-words', { method: 'DELETE', body: { ids: [tw.id] } });
  check('清理完成', true);

  console.log(`\n===== 结果: ${pass} 通过, ${fail} 失败 =====`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常:', e); process.exit(1); });