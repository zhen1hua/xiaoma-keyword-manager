// 生成 Tauri 应用图标（深蓝圆底+白点，复刻 Electron 版托盘图标设计）
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// ===== PNG 编码器 =====
function buildPng(width, height, rgba) {
  const crcTable = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ===== 绘制图标像素（深蓝圆底 + 中心白点，带抗锯齿）=====
function drawIcon(S) {
  const px = Buffer.alloc(S * S * 4);
  const cx = (S - 1) / 2, cy = (S - 1) / 2;
  const rOuter = S * 14 / 32;  // 外圆半径（比例同32px版r=14）
  const rInner = S * 6 / 32;   // 内圆半径（比例同32px版r=6）
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const i = (y * S + x) * 4;
      const dx = x - cx, dy = y - cy, dist = Math.sqrt(dx * dx + dy * dy);
      // 外圆抗锯齿
      const outerAa = Math.max(0, Math.min(1, rOuter - dist + 0.5));
      if (outerAa > 0) {
        px[i] = 0x25; px[i + 1] = 0x63; px[i + 2] = 0xeb; px[i + 3] = Math.round(outerAa * 255);
        // 内圆抗锯齿（白色覆盖）
        const innerAa = Math.max(0, Math.min(1, rInner - dist + 0.5));
        if (innerAa > 0) {
          px[i] = 255; px[i + 1] = 255; px[i + 2] = 255;
          px[i + 3] = Math.round(Math.max(outerAa, innerAa) * 255);
        }
      }
    }
  }
  return px;
}

// ===== PNG 包装为 ICO =====
function pngToIco(pngBuf, size) {
  const ico = Buffer.alloc(6 + 16 + pngBuf.length);
  ico.writeUInt16LE(0, 0);   // reserved
  ico.writeUInt16LE(1, 2);   // type: ICO
  ico.writeUInt16LE(1, 4);   // count: 1
  ico[6] = size >= 256 ? 0 : size;  // width
  ico[7] = size >= 256 ? 0 : size;  // height
  ico[8] = 0;                // colors
  ico[9] = 0;                // reserved
  ico.writeUInt16LE(1, 10);  // planes
  ico.writeUInt16LE(32, 12); // bitcount
  ico.writeUInt32LE(pngBuf.length, 14); // size
  ico.writeUInt32LE(22, 18); // offset
  pngBuf.copy(ico, 22);
  return ico;
}

// ===== 生成所有图标 =====
const iconDir = path.join(__dirname, '..', 'src-tauri', 'icons');
fs.mkdirSync(iconDir, { recursive: true });

// 32x32 托盘图标 PNG
const png32 = buildPng(32, 32, drawIcon(32));
fs.writeFileSync(path.join(iconDir, 'tray-32.png'), png32);
console.log('✓ tray-32.png');

// 128x128 PNG (Tauri 需要)
const png128 = buildPng(128, 128, drawIcon(128));
fs.writeFileSync(path.join(iconDir, '128x128.png'), png128);
console.log('✓ 128x128.png');

// 256x256 PNG
const png256 = buildPng(256, 256, drawIcon(256));
fs.writeFileSync(path.join(iconDir, 'icon.png'), png256);
console.log('✓ icon.png (256x256)');

// ICO (256x256 PNG inside)
const ico = pngToIco(png256, 256);
fs.writeFileSync(path.join(iconDir, 'icon.ico'), ico);
console.log('✓ icon.ico');