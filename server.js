const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const QRCode = require('qrcode');
const db = require('./db');
const { generateQrPdfBuffer } = require('./pdf_gen');
const { generateReportXlsxBuffer, generateProvinceTemplateBuffer, parseUploadedXlsx } = require('./xlsx_gen');

const C06_PIN = process.env.C06_PIN || 'C06ADN';

function isValidPin(req, body) {
  const provided = String((body && body.pin) || req.headers['x-c06-pin'] || '').trim();
  return provided === C06_PIN;
}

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
const BOC_SO_HTML_PATH = path.join(ROOT, 'public', 'boc-so.html');
const C06_HTML_PATH = path.join(ROOT, 'public', 'c06.html');
const BAO_CAO_HTML_PATH = path.join(ROOT, 'public', 'bao-cao.html');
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
      if (raw.length > 10 * 1024 * 1024) req.destroy();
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

    // 2.5 Queue Dispenser UI (/boc-so)
    if (req.method === 'GET' && pathname === '/boc-so') {
      const html = fs.readFileSync(BOC_SO_HTML_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    // 2.5a Self-service C06 Portal (/c06) & 3-level Report (/bao-cao)
    if (req.method === 'GET' && pathname === '/c06') {
      const html = fs.readFileSync(C06_HTML_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    if (req.method === 'GET' && pathname === '/bao-cao') {
      const html = fs.readFileSync(BAO_CAO_HTML_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    // 2.5b On-demand 30x30cm Vector PDF for single sign
    if (req.method === 'GET' && pathname.startsWith('/api/qr-pdf/')) {
      const code = decodeURIComponent(pathname.slice('/api/qr-pdf/'.length)).replace(/\.pdf$/i, '').trim().toUpperCase();
      if (!code) return sendJson(res, 400, { error: 'Thiếu mã biển' });
      const hostHeader = req.headers.host || `localhost:${PORT}`;
      const proto = req.headers['x-forwarded-proto'] || (hostHeader.includes('onrender.com') || hostHeader.includes('trycloudflare.com') ? 'https' : 'http');
      const baseUrl = `${proto}://${hostHeader}/q`;
      const pdfBuf = await generateQrPdfBuffer([{ code, url: `${baseUrl}/${code}` }], baseUrl);
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': pdfBuf.length,
        'Content-Disposition': `attachment; filename="QR_${code}_30x30cm.pdf"`
      });
      return res.end(pdfBuf);
    }

    // 2.5c On-demand 30x30cm Vector PDF for a province range
    if (req.method === 'GET' && pathname === '/api/qr-pdf-range') {
      const province = (urlObj.searchParams.get('province') || '').trim().toUpperCase();
      const start = parseInt(urlObj.searchParams.get('start') || '1', 10);
      const end = parseInt(urlObj.searchParams.get('end') || String(start), 10);
      if (!province) return sendJson(res, 400, { error: 'Thiếu mã tỉnh' });
      const signs = await db.getSignsByRange({ provinceCode: province, startNum: start, endNum: end });
      if (signs.length === 0) return sendJson(res, 404, { error: 'Không tìm thấy mã biển trong khoảng này' });
      const hostHeader = req.headers.host || `localhost:${PORT}`;
      const proto = req.headers['x-forwarded-proto'] || (hostHeader.includes('onrender.com') || hostHeader.includes('trycloudflare.com') ? 'https' : 'http');
      const baseUrl = `${proto}://${hostHeader}/q`;
      const pdfBuf = await generateQrPdfBuffer(signs, baseUrl);
      const sPad = String(start).padStart(3, '0');
      const ePad = String(end).padStart(3, '0');
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': pdfBuf.length,
        'Content-Disposition': `attachment; filename="QR_${province}_${sPad}-${ePad}_30x30cm.pdf"`
      });
      return res.end(pdfBuf);
    }

    // 2.5d Export 2-sheet Excel report (.xlsx)
    if (req.method === 'GET' && pathname === '/api/report.xlsx') {
      const signs = await db.getAllSigns();
      const hostHeader = req.headers.host || `localhost:${PORT}`;
      const proto = req.headers['x-forwarded-proto'] || (hostHeader.includes('onrender.com') || hostHeader.includes('trycloudflare.com') ? 'https' : 'http');
      const buf = generateReportXlsxBuffer(signs, `${proto}://${hostHeader}`);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Length': buf.length,
        'Content-Disposition': 'attachment; filename="Bao_cao_tong_hop_QR_C06.xlsx"'
      });
      return res.end(buf);
    }

    // 2.5e Export Excel location template for a province (or all)
    if (req.method === 'GET' && pathname === '/api/template.xlsx') {
      const province = (urlObj.searchParams.get('province') || '').trim().toUpperCase();
      let signs = await db.getAllSigns();
      if (province) signs = signs.filter((s) => s.provinceCode === province);
      const buf = generateProvinceTemplateBuffer(signs);
      const fname = province ? `Mau_vi_tri_${province}.xlsx` : 'Mau_vi_tri_toan_quoc.xlsx';
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Length': buf.length,
        'Content-Disposition': `attachment; filename="${fname}"`
      });
      return res.end(buf);
    }

    // 2.6 On-demand 30x30cm SVG QR for any code
    if (req.method === 'GET' && pathname.startsWith('/api/qr-svg/')) {
      const code = decodeURIComponent(pathname.slice('/api/qr-svg/'.length)).replace(/\.svg$/i, '').trim().toUpperCase();
      if (!code) return sendJson(res, 400, { error: 'Thiếu mã biển' });
      const hostHeader = req.headers.host || `localhost:${PORT}`;
      const proto = req.headers['x-forwarded-proto'] || (hostHeader.includes('onrender.com') || hostHeader.includes('trycloudflare.com') ? 'https' : 'http');
      const targetUrl = `${proto}://${hostHeader}/q/${code}`;
      const pureSvg = await QRCode.toString(targetUrl, {
        type: 'svg',
        errorCorrectionLevel: 'Q',
        margin: 4,
        color: { dark: '#000000', light: '#FFFFFF' }
      });
      const vbMatch = pureSvg.match(/viewBox="0 0 (\d+) (\d+)"/);
      const size = vbMatch ? Number(vbMatch[1]) : 41;
      const inner = pureSvg.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
      const svg30 = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="300mm" height="300mm" viewBox="0 0 300 300">
  <rect width="300" height="300" fill="#FFFFFF"/>
  <g transform="translate(24, 4) scale(${(252 / size).toFixed(6)})">${inner}</g>
  <text x="150" y="264" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="11" font-weight="700" fill="#111111">Quét mã để xem hướng dẫn đăng ký</text>
  <text x="150" y="280" text-anchor="middle" font-family="Consolas, monospace" font-size="10" font-weight="700" fill="#991B1B">${escapeHtml(code)}</text>
</svg>`;
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Content-Disposition': `attachment; filename="${code}_30x30cm.svg"`
      });
      return res.end(svg30);
    }

    // 2.7 Provinces summary + dispensed list for /boc-so
    if (req.method === 'GET' && pathname === '/api/provinces-summary') {
      const signs = await db.getAllSigns();
      const map = new Map();
      const dispensedList = [];
      for (const s of signs) {
        if (!map.has(s.provinceCode)) {
          map.set(s.provinceCode, { code: s.provinceCode, name: s.provinceName, total: 0, available: 0, used: 0 });
        }
        const entry = map.get(s.provinceCode);
        entry.total++;
        if (s.status === 'Chưa lắp đặt' || !s.status) entry.available++;
        else entry.used++;
        if (s.status === 'Đã bốc số' || s.status === 'Đã lắp đặt') {
          dispensedList.push({
            code: s.code,
            provinceCode: s.provinceCode,
            provinceName: s.provinceName,
            address: s.address,
            assignedTo: s.assignedTo,
            assignedPhone: s.assignedPhone,
            assignedAt: s.assignedAt,
            status: s.status
          });
        }
      }
      return sendJson(res, 200, { provinces: Array.from(map.values()), recentDispensed: dispensedList.slice(-100).reverse() });
    }

    // 2.8 Atomic queue dispense endpoint
    if (req.method === 'POST' && pathname === '/api/dispense') {
      const body = await readBody(req);
      if (!body.provinceCode || !body.assignedTo || !body.assignedPhone || !body.address) {
        return sendJson(res, 400, { error: 'Vui lòng nhập đầy đủ Tỉnh, Họ tên, SĐT và Địa điểm lắp đặt' });
      }
      const result = await db.dispenseSigns({
        provinceCode: body.provinceCode,
        count: body.count || 1,
        assignedTo: body.assignedTo,
        assignedPhone: body.assignedPhone,
        address: body.address,
        gps: body.gps || ''
      });
      if (result.dispensed.length === 0) {
        return sendJson(res, 409, { error: 'Tỉnh này đã hết mã QR chưa bốc. Vui lòng liên hệ quản trị viên để cấp thêm.' });
      }
      return sendJson(res, 200, { ok: true, ...result });
    }

    // 2.9 Report location for already-printed QR codes
    if (req.method === 'POST' && pathname === '/api/report-location') {
      const body = await readBody(req);
      const code = String(body.code || '').trim().toUpperCase();
      if (!code || !body.address) {
        return sendJson(res, 400, { error: 'Vui lòng nhập Mã biển và Địa điểm lắp đặt' });
      }
      const sign = await db.updateSign(code, {
        commune: typeof body.commune === 'string' ? body.commune.trim() : undefined,
        address: String(body.address).trim(),
        gps: String(body.gps || '').trim(),
        status: 'Đã lắp đặt',
        note: body.assignedTo ? `Báo cáo bởi: ${body.assignedTo} (${body.assignedPhone || ''})` : undefined
      });
      if (!sign) return sendJson(res, 404, { error: `Không tìm thấy mã biển ${code} trên hệ thống` });
      return sendJson(res, 200, { ok: true, sign });
    }

    // 2.10 C06 Self-service: Atomic additional batch creation (PIN protected)
    if (req.method === 'POST' && pathname === '/api/c06/create-batch') {
      const body = await readBody(req);
      if (!isValidPin(req, body)) {
        return sendJson(res, 401, { error: 'Mã truy cập nội bộ (PIN) không đúng' });
      }
      if (!body.provinceCode || !body.count) {
        return sendJson(res, 400, { error: 'Thiếu mã tỉnh hoặc số lượng cần tạo' });
      }
      const hostHeader = req.headers.host || `localhost:${PORT}`;
      const proto = req.headers['x-forwarded-proto'] || (hostHeader.includes('onrender.com') || hostHeader.includes('trycloudflare.com') ? 'https' : 'http');
      const baseUrl = `${proto}://${hostHeader}/q`;
      const result = await db.createAdditionalSignsAtomic({
        provinceCode: body.provinceCode,
        provinceName: body.provinceName || '',
        count: body.count,
        assignedTo: body.assignedTo || '',
        assignedPhone: body.assignedPhone || '',
        commune: body.commune || '',
        address: body.address || '',
        gps: body.gps || '',
        baseUrl
      });
      const prov = String(body.provinceCode).trim().toUpperCase();
      const pdfUrl = `/api/qr-pdf-range?province=${encodeURIComponent(prov)}&start=${result.startNumber}&end=${result.endNumber}`;
      return sendJson(res, 200, { ok: true, ...result, pdfUrl });
    }

    // 2.11 C06 Self-service: Single sign location update (PIN protected)
    if (req.method === 'POST' && pathname === '/api/c06/report-location') {
      const body = await readBody(req);
      if (!isValidPin(req, body)) {
        return sendJson(res, 401, { error: 'Mã truy cập nội bộ (PIN) không đúng' });
      }
      const code = String(body.code || '').trim().toUpperCase();
      if (!code || (!body.address && !body.commune)) {
        return sendJson(res, 400, { error: 'Vui lòng nhập Mã biển và Công an xã/phường hoặc Địa chỉ cụ thể' });
      }
      const sign = await db.updateSign(code, {
        commune: typeof body.commune === 'string' ? body.commune.trim() : undefined,
        address: typeof body.address === 'string' ? body.address.trim() : undefined,
        gps: typeof body.gps === 'string' ? body.gps.trim() : undefined,
        status: 'Đã lắp đặt',
        note: body.assignedTo ? `Cập nhật bởi: ${body.assignedTo} (${body.assignedPhone || ''})` : undefined
      });
      if (!sign) return sendJson(res, 404, { error: `Không tìm thấy mã biển ${code} trên hệ thống` });
      return sendJson(res, 200, { ok: true, sign });
    }

    // 2.12 C06 Self-service: Import .xlsx / .csv base64 (PIN protected)
    if (req.method === 'POST' && pathname === '/api/c06/import-xlsx') {
      const body = await readBody(req);
      if (!isValidPin(req, body)) {
        return sendJson(res, 401, { error: 'Mã truy cập nội bộ (PIN) không đúng' });
      }
      if (!body.fileBase64) {
        return sendJson(res, 400, { error: 'Thiếu dữ liệu file Excel' });
      }
      const buffer = Buffer.from(String(body.fileBase64), 'base64');
      const rows = parseUploadedXlsx(buffer);
      if (rows.length === 0) {
        return sendJson(res, 400, { error: 'Không đọc được dòng dữ liệu hợp lệ nào trong file Excel' });
      }
      const result = await db.bulkUpdateLocations(rows);
      return sendJson(res, 200, { ok: true, parsed: rows.length, ...result });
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

    // 4.5 Lock pre-printed range (so /boc-so skips already-printed codes)
    if (req.method === 'POST' && pathname === '/api/signs/lock-range') {
      const body = await readBody(req);
      if (!body.provinceCode || !body.startNum || !body.endNum) {
        return sendJson(res, 400, { error: 'Thiếu mã tỉnh hoặc khoảng số' });
      }
      const resLock = await db.lockRange({
        provinceCode: body.provinceCode,
        startNum: body.startNum,
        endNum: body.endNum,
        statusLabel: body.statusLabel || 'Đã giao in',
        note: body.note || ''
      });
      return sendJson(res, 200, { ok: true, ...resLock });
    }

    // 4.6 Bulk update locations from Excel/CSV import
    if (req.method === 'POST' && pathname === '/api/signs/bulk-update') {
      const body = await readBody(req);
      if (!Array.isArray(body.rows)) {
        return sendJson(res, 400, { error: 'Dữ liệu không hợp lệ' });
      }
      const resBulk = await db.bulkUpdateLocations(body.rows);
      return sendJson(res, 200, { ok: true, ...resBulk });
    }

    // 4.7 Revoke mistakenly dispensed sign
    if (req.method === 'POST' && pathname.endsWith('/revoke') && pathname.startsWith('/api/signs/')) {
      const code = decodeURIComponent(pathname.slice('/api/signs/'.length, -'/revoke'.length)).trim();
      const sign = await db.revokeSign(code);
      if (!sign) return sendJson(res, 404, { error: 'Không tìm thấy mã biển' });
      return sendJson(res, 200, { ok: true, sign });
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
