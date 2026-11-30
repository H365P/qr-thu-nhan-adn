const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');

const ROOT = __dirname;
const PROVINCES_PATH = path.join(ROOT, 'provinces.json');
const SIGNS_PATH = path.join(ROOT, 'data', 'signs.json');
const OUT_SVG_PURE = path.join(ROOT, 'output_qr', 'svg_pure');
const OUT_SVG_PRINT = path.join(ROOT, 'output_qr', 'svg_print');
const OUT_PNG = path.join(ROOT, 'output_qr', 'png');
const OUT_CSV = path.join(ROOT, 'output_qr', 'danh_sach_nghiem_thu.csv');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function padCode(num) {
  return String(num).padStart(3, '0');
}

function buildPrintSvg(pureSvg, signCode) {
  // Extract inner viewBox and paths from pureSvg
  const vbMatch = pureSvg.match(/viewBox="0 0 (\d+) (\d+)"/);
  const size = vbMatch ? Number(vbMatch[1]) : 41;
  const inner = pureSvg
    .replace(/^[\s\S]*?<svg[^>]*>/, '')
    .replace(/<\/svg>\s*$/, '');

  // Print layout: vuông 300mm x 300mm (30 x 30 cm) theo Mục 3.6 & 3.8
  const qrSize = 252;
  const qrX = (300 - qrSize) / 2;
  const qrY = 4;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="300mm" height="300mm" viewBox="0 0 300 300">
  <rect width="300" height="300" fill="#FFFFFF"/>
  <g transform="translate(${qrX}, ${qrY}) scale(${(qrSize / size).toFixed(6)})">
    ${inner}
  </g>
  <text x="150" y="264" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="11" font-weight="700" fill="#111111">
    Quét mã để xem hướng dẫn đăng ký
  </text>
  <text x="150" y="280" text-anchor="middle" font-family="Consolas, monospace" font-size="10" font-weight="700" fill="#991B1B">
    ${signCode}
  </text>
</svg>`;
}

async function main() {
  const args = process.argv.slice(2);
  const skipPng = args.includes('--no-png');
  const limitArg = args.find((a) => a.startsWith('--limit='));
  const limit = limitArg ? Number(limitArg.split('=')[1]) : Infinity;

  const provConfig = JSON.parse(fs.readFileSync(PROVINCES_PATH, 'utf8'));
  const baseUrl = (provConfig.baseUrl || 'https://adn-lietsi.example.vn/q').replace(/\/$/, '');

  ensureDir(path.dirname(SIGNS_PATH));
  ensureDir(OUT_SVG_PURE);
  ensureDir(OUT_SVG_PRINT);
  if (!skipPng) ensureDir(OUT_PNG);

  // Preserve existing location metadata & scan counts if signs.json already exists
  let existingMap = {};
  if (fs.existsSync(SIGNS_PATH)) {
    const old = JSON.parse(fs.readFileSync(SIGNS_PATH, 'utf8'));
    for (const s of old) existingMap[s.code] = s;
  }

  const signs = [];
  for (const alloc of provConfig.allocations) {
    for (let i = 1; i <= alloc.count; i++) {
      const code = `${alloc.code}-${padCode(i)}`;
      const prev = existingMap[code] || {};
      signs.push({
        code,
        provinceCode: alloc.code,
        provinceName: alloc.name,
        url: `${baseUrl}/${code}`,
        address: prev.address || '',
        gps: prev.gps || '',
        status: prev.status || 'Chưa lắp đặt',
        note: prev.note || '',
        scans: prev.scans || 0,
        lastScannedAt: prev.lastScannedAt || null
      });
    }
  }

  fs.writeFileSync(SIGNS_PATH, JSON.stringify(signs, null, 2), 'utf8');

  const qrOptions = {
    errorCorrectionLevel: 'Q', // Mục 3.6: mức sửa lỗi M hoặc Q (chọn Q = 25% cho biển ngoài trời)
    margin: 4,                  // Mục 3.6: vùng trắng quanh mã >= 4 ô module
    color: {
      dark: '#000000',
      light: '#FFFFFF'
    }
  };

  const countToRender = Math.min(signs.length, limit);
  console.log(`Đang tạo ${countToRender}/${signs.length} mã QR chuẩn (EC=Q, QuietZone=4 module)...`);

  for (let i = 0; i < countToRender; i++) {
    const s = signs[i];
    const pureSvg = await QRCode.toString(s.url, { ...qrOptions, type: 'svg' });
    fs.writeFileSync(path.join(OUT_SVG_PURE, `${s.code}.svg`), pureSvg, 'utf8');
    fs.writeFileSync(path.join(OUT_SVG_PRINT, `${s.code}_print.svg`), buildPrintSvg(pureSvg, s.code), 'utf8');

    if (!skipPng) {
      await QRCode.toFile(path.join(OUT_PNG, `${s.code}.png`), s.url, {
        ...qrOptions,
        width: 1200
      });
    }

    if ((i + 1) % 100 === 0 || i + 1 === countToRender) {
      console.log(`  Đã xong ${i + 1}/${countToRender} mã`);
    }
  }

  // Export CSV with UTF-8 BOM for Excel
  const header = ['STT', 'Ma_Bien', 'Ma_Tinh', 'Ten_Tinh', 'URL_QR', 'Dia_Diem_Lap_Dat', 'Toa_Do_GPS', 'Trang_Thai', 'Luot_Quet', 'Ghi_Chu'];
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
    s.note
  ].map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','));

  fs.writeFileSync(OUT_CSV, '\uFEFF' + [header.join(','), ...rows].join('\r\n'), 'utf8');
  console.log(`Hoàn tất! File nghiệm thu CSV: ${OUT_CSV}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
