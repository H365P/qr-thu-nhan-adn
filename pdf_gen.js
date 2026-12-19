const path = require('path');
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');

const MM_TO_PT = 72 / 25.4;
const PAGE_MM = 300;
const PAGE_PT = PAGE_MM * MM_TO_PT;
const FONT_PATH = path.join(__dirname, 'fonts', 'arialbd.ttf');

function drawQrPage(doc, sign, baseUrl) {
  doc.addPage({ size: [PAGE_PT, PAGE_PT], margin: 0 });
  doc.rect(0, 0, PAGE_PT, PAGE_PT).fill('#FFFFFF');

  const url = sign.url || `${String(baseUrl || 'https://qr-thu-nhan-adn.onrender.com/q').replace(/\/$/, '')}/${sign.code}`;
  const qr = QRCode.create(url, { errorCorrectionLevel: 'Q' });
  const modulesCount = qr.modules.size;
  const quietZone = 4;
  const totalModules = modulesCount + quietZone * 2;

  const qrAreaPt = 252 * MM_TO_PT;
  const startX = (PAGE_PT - qrAreaPt) / 2;
  const startY = 4 * MM_TO_PT;
  const cellPt = qrAreaPt / totalModules;

  doc.fillColor('#000000');
  for (let r = 0; r < modulesCount; r++) {
    for (let c = 0; c < modulesCount; c++) {
      if (qr.modules.get(r, c)) {
        const x = startX + (c + quietZone) * cellPt;
        const y = startY + (r + quietZone) * cellPt;
        // Slight +0.2pt overlap prevents hairline subpixel gaps in PDF viewers
        doc.rect(x, y, cellPt + 0.2, cellPt + 0.2).fill();
      }
    }
  }

  doc.font(FONT_PATH);
  doc.fillColor('#111111').fontSize(26);
  doc.text('Quét mã để xem hướng dẫn đăng ký', 0, 260 * MM_TO_PT, {
    width: PAGE_PT,
    align: 'center'
  });

  doc.fillColor('#991B1B').fontSize(28);
  doc.text(String(sign.code || ''), 0, 274 * MM_TO_PT, {
    width: PAGE_PT,
    align: 'center'
  });
}

function generateQrPdfBuffer(signs, baseUrl) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ autoFirstPage: false, compress: true });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    for (const sign of signs) {
      drawQrPage(doc, sign, baseUrl);
    }
    doc.end();
  });
}

module.exports = { generateQrPdfBuffer };
