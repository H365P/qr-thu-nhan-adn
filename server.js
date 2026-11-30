const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const QRCode = require('qrcode');
const db = require('./db');

function getLanIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    if (/vEthernet|Loopback/i.test(name)) continue;
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal && !net.address.startsWith('169.254.')) {
        return net.address;
      }
    }
  }
  return '127.0.0.1';
}

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const GUIDE_HTML_PATH = path.join(ROOT, 'public', 'guide.html');
const ADMIN_HTML_PATH = path.join(ROOT, 'public', 'admin.html');
const MEDIA_DIR = path.join(ROOT, 'public', 'media');
const MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.svg': 'image/svg+xml'
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    // 0. Static media files with Range support for video streaming
    if (req.method === 'GET' && pathname.startsWith('/media/')) {
      const safeName = path.basename(decodeURIComponent(pathname.slice('/media/'.length)));
      const filePath = path.join(MEDIA_DIR, safeName);
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        res.writeHead(404);
        return res.end('Media not found');
      }
      const stat = fs.statSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const range = req.headers.range;

      if (range) {
        const [startStr, endStr] = range.replace(/bytes=/, '').split('-');
        const start = parseInt(startStr, 10);
        const end = endStr ? parseInt(endStr, 10) : Math.min(start + 1024 * 1024 - 1, stat.size - 1);
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Content-Type': contentType
        });
        return fs.createReadStream(filePath, { start, end }).pipe(res);
      }

      res.writeHead(200, {
        'Content-Length': stat.size,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes'
      });
      return fs.createReadStream(filePath).pipe(res);
    }

    // 1. Scan endpoint: /q/:code
    if (req.method === 'GET' && pathname.startsWith('/q/')) {
      const code = decodeURIComponent(pathname.slice(3)).trim();
      if (!code) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Thiếu mã biển');
      }

      const sign = await db.recordScan(code, req.headers['user-agent'] || '');
      const config = await db.getConfig();
      const locationText = sign && sign.address ? ` • ${sign.address}` : '';
      let html = fs.readFileSync(GUIDE_HTML_PATH, 'utf8');
      html = html
        .replace('{{TITLE}}', escapeHtml(config.title || 'Hướng dẫn đăng ký'))
        .replace('{{SUBTITLE}}', escapeHtml(config.subtitle || ''))
        .replace('{{HOTLINE}}', escapeHtml(config.hotline || '1900 0368'))
        .replace('{{SIGN_CODE}}', escapeHtml(code))
        .replace('{{LOCATION_TEXT}}', escapeHtml(locationText))
        .replace('{{CONFIG_JSON}}', JSON.stringify(config));

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    // 2. Admin UI
    if (req.method === 'GET' && (pathname === '/' || pathname === '/admin')) {
      const html = fs.readFileSync(ADMIN_HTML_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    // 2.5 Test QR sheet (10 codes DLK-001 .. DLK-010)
    if (req.method === 'GET' && pathname === '/test-qr') {
      const lanIp = getLanIp();
      const hostHeader = req.headers.host || `localhost:${PORT}`;
      const proto = req.headers['x-forwarded-proto'] || (hostHeader.includes('trycloudflare.com') || hostHeader.includes('onrender.com') ? 'https' : 'http');
      const scanBase = hostHeader.startsWith('localhost') || hostHeader.startsWith('127.0.0.1')
        ? `http://${lanIp}:${PORT}/q`
        : `${proto}://${hostHeader}/q`;

      const codes = Array.from({ length: 10 }, (_, i) => `DLK-${String(i + 1).padStart(3, '0')}`);
      const cards = await Promise.all(codes.map(async (code) => {
        const targetUrl = `${scanBase}/${code}`;
        const svg = await QRCode.toString(targetUrl, {
          type: 'svg',
          errorCorrectionLevel: 'Q',
          margin: 4,
          color: { dark: '#000000', light: '#FFFFFF' }
        });
        return `
          <div class="qr-card">
            <div class="qr-box">${svg}</div>
            <div class="qr-caption">Quét mã để xem hướng dẫn đăng ký</div>
            <div class="qr-code">${code}</div>
            <a class="qr-link" href="/q/${code}" target="_blank">Mở thử trên máy</a>
          </div>`;
      }));

      const html = `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Bộ 10 mã QR Test (DLK-001 → DLK-010)</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif; background: #f8fafc; margin: 0; padding: 20px; color: #0f172a; }
    .top { max-width: 1200px; margin: 0 auto 18px; display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; }
    .top h1 { margin: 0; font-size: 18px; }
    .note { font-size: 13px; color: #475569; margin-top: 4px; }
    .btn { display: inline-block; padding: 8px 14px; background: #991b1b; color: #fff; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 13px; }
    .grid { max-width: 1200px; margin: 0 auto; display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 16px; }
    .qr-card { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px; text-align: center; }
    .qr-box svg { width: 100%; height: auto; display: block; }
    .qr-caption { font-size: 11px; font-weight: 600; color: #334155; margin-top: 6px; }
    .qr-code { font-family: Consolas, monospace; font-size: 18px; font-weight: 700; color: #991b1b; margin: 4px 0 8px; }
    .qr-link { font-size: 12px; color: #2563eb; text-decoration: none; }
    .qr-link:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="top">
    <div>
      <h1>Bộ 10 mã QR Test quét trực tiếp (EC=Q, Quiet Zone=4 module)</h1>
      <div class="note">URL trong QR: <code>${scanBase}/DLK-001..010</code></div>
    </div>
    <a class="btn" href="/admin" target="_blank">Mở trang Admin xem số liệu nhảy</a>
  </div>
  <div class="grid">${cards.join('')}</div>
</body>
</html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    // 3. Stats API
    if (req.method === 'GET' && pathname === '/api/stats') {
      const [signs, config] = await Promise.all([db.getAllSigns(), db.getConfig()]);
      const summary = {
        total: signs.length,
        totalScans: signs.reduce((acc, s) => acc + (s.scans || 0), 0),
        located: signs.filter((s) => Boolean(s.address && s.address.trim())).length,
        installed: signs.filter((s) => s.status === 'Đã lắp đặt').length,
        storageMode: db.isPostgres() ? 'PostgreSQL (Bền vững)' : 'Local JSON'
      };
      return sendJson(res, 200, { summary, signs, config });
    }

    // 4. Add batch of new signs (for future provinces/batches without losing old data)
    if (req.method === 'POST' && pathname === '/api/signs/batch') {
      const body = await readBody(req);
      if (!body.provinceCode || !body.provinceName || !body.count) {
        return sendJson(res, 400, { error: 'Thiếu mã tỉnh, tên tỉnh hoặc số lượng' });
      }
      const hostHeader = req.headers.host || `localhost:${PORT}`;
      const proto = req.headers['x-forwarded-proto'] || (hostHeader.includes('onrender.com') ? 'https' : 'http');
      const baseUrl = `${proto}://${hostHeader}/q`;
      const result = await db.addSignsBatch({
        provinceCode: body.provinceCode,
        provinceName: body.provinceName,
        startNumber: body.startNumber || 1,
        count: body.count,
        baseUrl
      });
      return sendJson(res, 200, { ok: true, ...result });
    }

    // 5. Update sign location metadata
    if (req.method === 'POST' && pathname.startsWith('/api/signs/')) {
      const code = decodeURIComponent(pathname.slice('/api/signs/'.length)).trim();
      const body = await readBody(req);
      const sign = await db.updateSign(code, body);
      if (!sign) return sendJson(res, 404, { error: 'Không tìm thấy mã biển' });
      return sendJson(res, 200, { ok: true, sign });
    }

    // 6. Update dynamic guide config
    if (req.method === 'POST' && pathname === '/api/config') {
      const body = await readBody(req);
      const updated = await db.updateConfig(body);
      return sendJson(res, 200, { ok: true, config: updated });
    }

    // 7. Export JSON backup snapshot
    if (req.method === 'GET' && pathname === '/api/backup.json') {
      const payload = await db.saveBackupSnapshot();
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="backup_qr_adn.json"'
      });
      return res.end(JSON.stringify(payload, null, 2));
    }

    // 8. Export CSV for nghiệm thu
    if (req.method === 'GET' && pathname === '/api/export.csv') {
      const signs = await db.getAllSigns();
      const header = ['STT', 'Ma_Bien', 'Ma_Tinh', 'Ten_Tinh', 'URL_QR', 'Dia_Diem_Lap_Dat', 'Toa_Do_GPS', 'Trang_Thai', 'Luot_Quet', 'Lan_Quet_Cuoi', 'Ghi_Chu'];
      const rows = signs.map((s, idx) => [
        idx + 1,
        s.code,
        s.provinceCode,
        s.provinceName,
        s.url,
        s.address,
        s.gps,
        s.status,
        s.scans,
        s.lastScannedAt || '',
        s.note
      ].map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','));

      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="danh_sach_nghiem_thu_qr.csv"'
      });
      return res.end('\uFEFF' + [header.join(','), ...rows].join('\r\n'));
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  } catch (err) {
    console.error('Server error:', err);
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Internal server error' }));
  }
});

db.init()
  .then(() => {
    // Auto-backup every 30 minutes
    setInterval(() => {
      db.saveBackupSnapshot().catch((err) => console.error('Auto-backup error:', err));
    }, 30 * 60 * 1000);

    server.listen(PORT, () => {
      console.log(`Server đang chạy tại: http://localhost:${PORT}`);
      console.log(`- Trang quản trị & gán vị trí: http://localhost:${PORT}/admin`);
      console.log(`- Test quét mã mẫu DLK-001:     http://localhost:${PORT}/q/DLK-001`);
    });
  })
  .catch((err) => {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  });
