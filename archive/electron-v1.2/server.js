// ============================================================
// 内嵌 HTTP 服务：允许局域网用户通过浏览器同时使用本软件
// 零依赖：仅 Node.js 内置模块 (http / fs / path / os)
// 与 Electron 主进程共享同一个 db.js 实例（单线程串行，无并发冲突）
// ============================================================
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

let server = null;
let dbModule = null;
const PORT = 3456;
let currentPort = PORT; // 实际运行端口（允许用户自定义）

// 获取本机局域网 IP 列表（排除回环和虚拟网卡常见前缀）
function getLanIPs() {
  const ips = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        // 过滤常见虚拟网卡（Hyper-V/VMware/WSL）
        if (!/^(169\.254|172\.17|veth|docker|br-)/.test(iface.address) &&
            !/^(Loopback|vEthernet|VMware|WSL|Docker)/i.test(name)) {
          ips.push(iface.address);
        }
      }
    }
  }
  return ips.length ? ips : ['127.0.0.1'];
}

function start(db, port) {
  port = port || PORT;
  if (server) return Promise.resolve({ ok: true, alreadyRunning: true, running: true, port: currentPort, ips: getLanIPs() });
  currentPort = port;
  dbModule = db;
  const publicDir = path.join(__dirname, 'public');

  server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const pathname = decodeURIComponent(url.pathname);

      // API 路由：/api/:action
      if (pathname.startsWith('/api/')) {
        const action = pathname.slice(5);
        let body = {};
        if (req.method === 'POST') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const raw = Buffer.concat(chunks).toString('utf-8');
          if (raw) { try { body = JSON.parse(raw); } catch { /* 空/损坏 body 用默认 */ } }
        }
        // GET 查询参数也合并进来
        for (const [k, v] of url.searchParams) body[k] = v;

        try {
          const result = await dbModule.handleAPI(action, body);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(result));
        } catch (e) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: e.message }));
        }
        return;
      }

      // 静态文件（仅 public 目录）
      let filePath = pathname === '/' ? '/index.html' : pathname;
      const full = path.join(publicDir, filePath);
      if (!full.startsWith(publicDir)) { res.writeHead(403); res.end('Forbidden'); return; }
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) { res.writeHead(404); res.end('Not Found'); return; }
      const ext = path.extname(full).toLowerCase();
      const mime = {
        '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
        '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
      }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime });
      fs.createReadStream(full).pipe(res);
    } catch (e) {
      if (!res.headersSent) res.writeHead(500);
      res.end('Server Error: ' + e.message);
    }
  });

  return new Promise((resolve) => {
    server.on('error', (e) => {
      server = null;
      resolve({ ok: false, error: e.code === 'EADDRINUSE' ? `端口 ${port} 已被占用` : e.message });
    });
    server.listen(port, '0.0.0.0', () => {
      console.log(`[局域网共享] 已开启，端口 ${port}`);
      resolve({ ok: true, running: true, port, ips: getLanIPs() });
    });
  });
}

function stop() {
  return new Promise((resolve) => {
    if (!server) { resolve({ ok: true }); return; }
    server.close(() => { server = null; console.log('[局域网共享] 已关闭'); resolve({ ok: true }); });
    // 强制断开现有连接，避免 close 卡住
    server.closeAllConnections && server.closeAllConnections();
  });
}

function status() {
  return { running: !!server, port: currentPort, ips: getLanIPs() };
}

module.exports = { start, stop, status, getLanIPs };