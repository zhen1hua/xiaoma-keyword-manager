// 打包后清理脚本：删除非必要文件，减小体积（由 npm run pack 串联调用）
// 用法: node scripts/after-pack.js [输出目录]（默认 dist/小马过河关键词管理器-win32-x64）
const fs = require('fs');
const path = require('path');

const appDir = process.argv[2] || path.join(__dirname, '..', 'dist', '小马过河关键词管理器-win32-x64');
if (!fs.existsSync(appDir)) { console.error('输出目录不存在:', appDir); process.exit(1); }

let savedMB = 0;
const del = (p) => {
  const full = path.join(appDir, p);
  if (fs.existsSync(full)) {
    const size = fs.statSync(full).size;
    fs.unlinkSync(full);
    savedMB += size / 1024 / 1024;
    console.log(`[清理] 删除 ${p} (${(size / 1024 / 1024).toFixed(1)}MB)`);
  }
};

// 1. locales：只保留中文和英文（省约48MB）
const localesDir = path.join(appDir, 'locales');
if (fs.existsSync(localesDir)) {
  const keep = new Set(['zh-CN.pak', 'en-US.pak']);
  let removed = 0;
  for (const f of fs.readdirSync(localesDir)) {
    if (!keep.has(f)) { savedMB += fs.statSync(path.join(localesDir, f)).size / 1024 / 1024; fs.unlinkSync(path.join(localesDir, f)); removed++; }
  }
  console.log(`[清理] locales: 删除 ${removed} 个语言包，保留 zh-CN/en-US`);
}

// 2. Chromium 许可证文件（省约5MB）
del('LICENSES.chromium.html');

// 3. WebGPU 着色器编译器（纯 UI 应用不用 WebGPU，省约25MB）
del('dxcompiler.dll');

// 4. Vulkan 软件渲染回退（有 GPU 的机器用不到，省约6MB）
del('vk_swiftshader.dll');
del('vulkan-1.dll');
del('vk_swiftshader_icd.json');

// 5. d3dcompiler_47.dll 保留（ANGLE 渲染需要，防无 GPU 机器异常）

// 6. 数据保护（关键！）：强制删除输出目录中的 data 目录
//    确保打包产物绝不包含数据库文件，用户解压覆盖新版本时不会覆盖已有数据
//    （package.json 的 --ignore 已排除 data，此处为双保险）
//    注意：data 可能出现在两处——exe 同级（极少见）和 resources/app/data（源码复制位置）
const dataDirs = [
  path.join(appDir, 'data'),
  path.join(appDir, 'resources', 'app', 'data')
];
for (const dataDir of dataDirs) {
  if (fs.existsSync(dataDir)) {
  let dataFiles = 0;
  const rmDir = (d) => {
    for (const f of fs.readdirSync(d)) {
      const full = path.join(d, f);
      if (fs.statSync(full).isDirectory()) rmDir(full);
      else { fs.unlinkSync(full); dataFiles++; }
    }
    fs.rmdirSync(d);
  };
  rmDir(dataDir);
  console.log(`[数据保护] 已删除 ${path.relative(appDir, dataDir)} (${dataFiles} 个文件) —— 确保不覆盖用户数据`);
  }
}
if (!fs.existsSync(path.join(appDir, 'resources', 'app', 'data')) && !fs.existsSync(path.join(appDir, 'data'))) {
  console.log('[数据保护] 打包产物无 data/，用户数据安全 ✓');
}

console.log(`[清理] 完成，共节省 ${savedMB.toFixed(1)}MB`);