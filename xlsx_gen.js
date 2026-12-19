const XLSX = require('xlsx');

function normalizeKey(k) {
  return String(k || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

function generateReportXlsxBuffer(signs, baseUrl) {
  const byProv = new Map();
  for (const s of signs) {
    if (!byProv.has(s.provinceCode)) {
      byProv.set(s.provinceCode, {
        code: s.provinceCode,
        name: s.provinceName,
        total: 0,
        located: 0,
        scans: 0
      });
    }
    const p = byProv.get(s.provinceCode);
    p.total++;
    if ((s.address && s.address.trim()) || (s.commune && s.commune.trim())) {
      p.located++;
    }
    p.scans += Number(s.scans || 0);
  }

  const summaryRows = Array.from(byProv.values()).map((p, idx) => ({
    'STT': idx + 1,
    'Mã tỉnh': p.code,
    'Tên tỉnh / thành': p.name,
    'Tổng số QR': p.total,
    'Đã cập nhật địa chỉ': p.located,
    'Chưa có địa chỉ': p.total - p.located,
    'Tổng lượt quét': p.scans
  }));

  const totalQR = signs.length;
  const totalLocated = signs.filter((s) => (s.address && s.address.trim()) || (s.commune && s.commune.trim())).length;
  const totalScans = signs.reduce((acc, s) => acc + Number(s.scans || 0), 0);
  summaryRows.push({
    'STT': '',
    'Mã tỉnh': 'TỔNG',
    'Tên tỉnh / thành': `${byProv.size} tỉnh/thành`,
    'Tổng số QR': totalQR,
    'Đã cập nhật địa chỉ': totalLocated,
    'Chưa có địa chỉ': totalQR - totalLocated,
    'Tổng lượt quét': totalScans
  });

  const base = String(baseUrl || 'https://qr-thu-nhan-adn.onrender.com').replace(/\/$/, '');
  const detailRows = signs.map((s, idx) => ({
    'STT': idx + 1,
    'Mã biển': s.code,
    'Mã tỉnh': s.provinceCode,
    'Tên tỉnh': s.provinceName,
    'Công an xã/phường': s.commune || '',
    'Địa chỉ cụ thể': s.address || '',
    'Tọa độ GPS': s.gps || '',
    'Trạng thái': s.status || 'Chưa lắp đặt',
    'Lượt quét': Number(s.scans || 0),
    'Lần quét cuối': s.lastScannedAt || '',
    'Cán bộ nhận': s.assignedTo || '',
    'SĐT': s.assignedPhone || '',
    'Link tải PDF 30x30cm': `${base}/api/qr-pdf/${encodeURIComponent(s.code)}`,
    'Ghi chú': s.note || ''
  }));

  const wb = XLSX.utils.book_new();
  const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
  wsSummary['!cols'] = [
    { wch: 6 }, { wch: 10 }, { wch: 22 }, { wch: 14 }, { wch: 20 }, { wch: 18 }, { wch: 16 }
  ];
  const wsDetail = XLSX.utils.json_to_sheet(detailRows);
  wsDetail['!cols'] = [
    { wch: 6 }, { wch: 12 }, { wch: 10 }, { wch: 18 }, { wch: 24 }, { wch: 36 },
    { wch: 20 }, { wch: 18 }, { wch: 12 }, { wch: 22 }, { wch: 20 }, { wch: 14 }, { wch: 52 }, { wch: 24 }
  ];

  XLSX.utils.book_append_sheet(wb, wsSummary, 'Tong_hop_34_tinh');
  XLSX.utils.book_append_sheet(wb, wsDetail, 'Chi_tiet_tung_vi_tri');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

function generateProvinceTemplateBuffer(signs) {
  const rows = signs.map((s) => ({
    'Mã biển': s.code,
    'Công an xã/phường': s.commune || '',
    'Địa chỉ cụ thể': s.address || '',
    'Tọa độ GPS': s.gps || '',
    'Trạng thái': s.status || 'Đã lắp đặt',
    'Ghi chú': s.note || ''
  }));
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  ws['!cols'] = [
    { wch: 12 }, { wch: 28 }, { wch: 42 }, { wch: 22 }, { wch: 18 }, { wch: 24 }
  ];
  XLSX.utils.book_append_sheet(wb, ws, 'Cap_nhat_vi_tri');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

function parseUploadedXlsx(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const sheetName = wb.SheetNames[0];
  if (!sheetName) return [];
  const rawRows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { defval: '' });
  const out = [];

  for (const raw of rawRows) {
    const norm = {};
    for (const [k, v] of Object.entries(raw)) {
      norm[normalizeKey(k)] = String(v ?? '').trim();
    }
    const code = (norm.ma_bien || norm.code || norm.sign_code || norm.ma_qr || '').toUpperCase();
    if (!code) continue;

    const commune = norm.cong_an_xa_phuong || norm.xa_phuong || norm.commune || norm.don_vi || '';
    const address = norm.dia_chi_cu_the || norm.dia_diem_lap_dat || norm.dia_chi || norm.address || '';
    const gps = norm.toa_do_gps || norm.gps || '';
    const status = norm.trang_thai || norm.status || (address || commune ? 'Đã lắp đặt' : '');
    const note = norm.ghi_chu || norm.note || '';

    if (commune || address || gps || note) {
      out.push({ code, commune, address, gps, status, note });
    }
  }
  return out;
}

module.exports = {
  generateReportXlsxBuffer,
  generateProvinceTemplateBuffer,
  parseUploadedXlsx
};
