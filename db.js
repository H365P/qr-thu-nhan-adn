const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const ROOT = __dirname;
const SIGNS_PATH = path.join(ROOT, 'data', 'signs.json');
const CONFIG_PATH = path.join(ROOT, 'data', 'config.json');
const SCANS_LOG_PATH = path.join(ROOT, 'data', 'scans.jsonl');

const DATABASE_URL = process.env.DATABASE_URL || '';
let pool = null;

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

async function init() {
  if (!DATABASE_URL) {
    console.log('Storage: Local JSON mode (chưa cấu hình DATABASE_URL)');
    return;
  }

  pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: DATABASE_URL.includes('localhost') || DATABASE_URL.includes('127.0.0.1')
      ? false
      : { rejectUnauthorized: false }
  });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS signs (
      code TEXT PRIMARY KEY,
      province_code TEXT NOT NULL,
      province_name TEXT NOT NULL,
      url TEXT NOT NULL,
      address TEXT DEFAULT '',
      gps TEXT DEFAULT '',
      status TEXT DEFAULT 'Chưa lắp đặt',
      note TEXT DEFAULT '',
      scans INTEGER DEFAULT 0,
      last_scanned_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // Non-destructive column additions for queue dispenser
  await pool.query(`ALTER TABLE signs ADD COLUMN IF NOT EXISTS assigned_to TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE signs ADD COLUMN IF NOT EXISTS assigned_phone TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE signs ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ NULL`);
  await pool.query(`ALTER TABLE signs ADD COLUMN IF NOT EXISTS commune TEXT DEFAULT ''`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_config (
      id INTEGER PRIMARY KEY,
      data JSONB NOT NULL
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS scans (
      id SERIAL PRIMARY KEY,
      code TEXT NOT NULL,
      known BOOLEAN NOT NULL,
      user_agent TEXT DEFAULT '',
      scanned_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS backups (
      id SERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      total_scans INTEGER DEFAULT 0,
      payload JSONB NOT NULL
    );
  `);

  // Seed initial signs from data/signs.json without overwriting existing DB records
  const seedSigns = readJson(SIGNS_PATH, []);
  if (seedSigns.length > 0) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const s of seedSigns) {
        await client.query(
          `INSERT INTO signs (code, province_code, province_name, url, address, gps, status, note, scans, last_scanned_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT (code) DO NOTHING`,
          [
            s.code,
            s.provinceCode,
            s.provinceName,
            s.url,
            s.address || '',
            s.gps || '',
            s.status || 'Chưa lắp đặt',
            s.note || '',
            s.scans || 0,
            s.lastScannedAt || null
          ]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // Seed config if not exists
  const seedConfig = readJson(CONFIG_PATH, {});
  await pool.query(
    `INSERT INTO app_config (id, data) VALUES (1, $1::jsonb) ON CONFLICT (id) DO NOTHING`,
    [JSON.stringify(seedConfig)]
  );

  // Ensure signs.scans never falls behind the scans audit log
  await pool.query(`
    UPDATE signs s
    SET scans = GREATEST(s.scans, sub.cnt),
        last_scanned_at = COALESCE(s.last_scanned_at, sub.last_at)
    FROM (
      SELECT code, COUNT(*)::int AS cnt, MAX(scanned_at) AS last_at
      FROM scans
      GROUP BY code
    ) sub
    WHERE s.code = sub.code AND s.scans < sub.cnt
  `);

  console.log('Storage: PostgreSQL connected & initialized');
}

function mapSignRow(r) {
  return {
    code: r.code,
    provinceCode: r.province_code,
    provinceName: r.province_name,
    url: r.url,
    address: r.address || '',
    commune: r.commune || '',
    gps: r.gps || '',
    status: r.status || 'Chưa lắp đặt',
    note: r.note || '',
    assignedTo: r.assigned_to || '',
    assignedPhone: r.assigned_phone || '',
    assignedAt: r.assigned_at ? new Date(r.assigned_at).toISOString() : null,
    scans: Number(r.scans || 0),
    lastScannedAt: r.last_scanned_at ? new Date(r.last_scanned_at).toISOString() : null
  };
}

async function getConfig() {
  if (!pool) return readJson(CONFIG_PATH, {});
  const res = await pool.query('SELECT data FROM app_config WHERE id = 1');
  return res.rows[0] ? res.rows[0].data : {};
}

async function updateConfig(partial) {
  const current = await getConfig();
  const updated = { ...current, ...partial };
  if (!pool) {
    writeJson(CONFIG_PATH, updated);
    return updated;
  }
  await pool.query(
    `INSERT INTO app_config (id, data) VALUES (1, $1::jsonb)
     ON CONFLICT (id) DO UPDATE SET data = $1::jsonb`,
    [JSON.stringify(updated)]
  );
  return updated;
}

async function getAllSigns() {
  if (!pool) return readJson(SIGNS_PATH, []);
  const res = await pool.query('SELECT * FROM signs ORDER BY created_at ASC, code ASC');
  return res.rows.map(mapSignRow);
}

async function recordScan(code, userAgent) {
  const now = new Date().toISOString();
  if (!pool) {
    const signs = readJson(SIGNS_PATH, []);
    const sign = signs.find((s) => s.code === code) || null;
    if (sign) {
      sign.scans = (sign.scans || 0) + 1;
      sign.lastScannedAt = now;
      writeJson(SIGNS_PATH, signs);
    }
    fs.mkdirSync(path.dirname(SCANS_LOG_PATH), { recursive: true });
    fs.appendFileSync(
      SCANS_LOG_PATH,
      JSON.stringify({ code, known: Boolean(sign), at: now, ua: userAgent || '' }) + '\n',
      'utf8'
    );
    return sign;
  }

  const upd = await pool.query(
    `UPDATE signs SET scans = scans + 1, last_scanned_at = NOW() WHERE code = $1 RETURNING *`,
    [code]
  );
  const sign = upd.rows[0] ? mapSignRow(upd.rows[0]) : null;
  await pool.query(
    `INSERT INTO scans (code, known, user_agent) VALUES ($1, $2, $3)`,
    [code, Boolean(sign), userAgent || '']
  );
  return sign;
}

async function updateSign(code, fields) {
  if (!pool) {
    const signs = readJson(SIGNS_PATH, []);
    const sign = signs.find((s) => s.code === code);
    if (!sign) return null;
    if (typeof fields.address === 'string') sign.address = fields.address;
    if (typeof fields.commune === 'string') sign.commune = fields.commune;
    if (typeof fields.gps === 'string') sign.gps = fields.gps;
    if (typeof fields.status === 'string') sign.status = fields.status;
    if (typeof fields.note === 'string') sign.note = fields.note;
    writeJson(SIGNS_PATH, signs);
    return sign;
  }

  const cur = await pool.query('SELECT * FROM signs WHERE code = $1', [code]);
  if (!cur.rows[0]) return null;
  const old = mapSignRow(cur.rows[0]);
  const next = {
    address: typeof fields.address === 'string' ? fields.address : old.address,
    commune: typeof fields.commune === 'string' ? fields.commune : old.commune,
    gps: typeof fields.gps === 'string' ? fields.gps : old.gps,
    status: typeof fields.status === 'string' ? fields.status : old.status,
    note: typeof fields.note === 'string' ? fields.note : old.note
  };
  const res = await pool.query(
    `UPDATE signs SET address = $2, commune = $3, gps = $4, status = $5, note = $6 WHERE code = $1 RETURNING *`,
    [code, next.address, next.commune, next.gps, next.status, next.note]
  );
  return mapSignRow(res.rows[0]);
}

async function addSignsBatch({ provinceCode, provinceName, startNumber, count, baseUrl }) {
  const cleanCode = String(provinceCode || '').trim().toUpperCase();
  const cleanName = String(provinceName || '').trim();
  const start = Math.max(1, parseInt(startNumber, 10) || 1);
  const total = Math.max(1, Math.min(1000, parseInt(count, 10) || 1));
  const base = (baseUrl || 'https://qr-thu-nhan-adn.onrender.com/q').replace(/\/$/, '');

  const newEntries = [];
  for (let i = 0; i < total; i++) {
    const num = String(start + i).padStart(3, '0');
    const code = `${cleanCode}-${num}`;
    newEntries.push({
      code,
      provinceCode: cleanCode,
      provinceName: cleanName,
      url: `${base}/${code}`,
      address: '',
      gps: '',
      status: 'Chưa lắp đặt',
      note: '',
      scans: 0,
      lastScannedAt: null
    });
  }

  if (!pool) {
    const signs = readJson(SIGNS_PATH, []);
    const existing = new Set(signs.map((s) => s.code));
    let added = 0;
    for (const s of newEntries) {
      if (!existing.has(s.code)) {
        signs.push(s);
        existing.add(s.code);
        added++;
      }
    }
    writeJson(SIGNS_PATH, signs);
    return { added, totalRequested: total };
  }

  let added = 0;
  for (const s of newEntries) {
    const res = await pool.query(
      `INSERT INTO signs (code, province_code, province_name, url, address, gps, status, note, scans)
       VALUES ($1, $2, $3, $4, '', '', 'Chưa lắp đặt', '', 0)
       ON CONFLICT (code) DO NOTHING`,
      [s.code, s.provinceCode, s.provinceName, s.url]
    );
    added += res.rowCount;
  }
  return { added, totalRequested: total };
}

async function saveBackupSnapshot() {
  const [signs, config] = await Promise.all([getAllSigns(), getConfig()]);
  const totalScans = signs.reduce((acc, s) => acc + (s.scans || 0), 0);
  const payload = { backedUpAt: new Date().toISOString(), totalScans, signs, config };

  const backupDir = path.join(ROOT, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
  fs.writeFileSync(path.join(backupDir, `backup_${stamp}.json`), JSON.stringify(payload, null, 2), 'utf8');

  if (pool) {
    await pool.query(
      `INSERT INTO backups (total_scans, payload) VALUES ($1, $2::jsonb)`,
      [totalScans, JSON.stringify(payload)]
    );
    // Keep last 48 snapshots (24 hours) in DB
    await pool.query(`
      DELETE FROM backups WHERE id NOT IN (
        SELECT id FROM backups ORDER BY id DESC LIMIT 48
      )
    `);
  }
  return payload;
}

async function dispenseSigns({ provinceCode, count, assignedTo, assignedPhone, commune, address, gps }) {
  const qty = Math.max(1, Math.min(20, parseInt(count, 10) || 1));
  const cleanProv = String(provinceCode || '').trim().toUpperCase();
  const cleanTo = String(assignedTo || '').trim();
  const cleanPhone = String(assignedPhone || '').trim();
  const cleanCommune = String(commune || '').trim();
  const cleanAddr = String(address || '').trim();
  const cleanGps = String(gps || '').trim();

  if (!pool) {
    const signs = readJson(SIGNS_PATH, []);
    const avail = signs
      .filter((s) => s.provinceCode === cleanProv && (s.status === 'Chưa lắp đặt' || !s.status))
      .sort((a, b) => a.code.localeCompare(b.code))
      .slice(0, qty);
    if (avail.length === 0) return { dispensed: [], remaining: 0 };
    const now = new Date().toISOString();
    for (const s of avail) {
      s.status = 'Đã bốc số';
      s.assignedTo = cleanTo;
      s.assignedPhone = cleanPhone;
      s.assignedAt = now;
      if (cleanCommune) s.commune = cleanCommune;
      if (cleanAddr) s.address = cleanAddr;
      if (cleanGps) s.gps = cleanGps;
    }
    writeJson(SIGNS_PATH, signs);
    const remaining = signs.filter((s) => s.provinceCode === cleanProv && s.status === 'Chưa lắp đặt').length;
    return { dispensed: avail, remaining };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const sel = await client.query(
      `SELECT code FROM signs
       WHERE province_code = $1 AND status = 'Chưa lắp đặt'
       ORDER BY code ASC
       LIMIT $2
       FOR UPDATE SKIP LOCKED`,
      [cleanProv, qty]
    );
    if (sel.rows.length === 0) {
      await client.query('COMMIT');
      return { dispensed: [], remaining: 0 };
    }
    const codes = sel.rows.map((r) => r.code);
    const upd = await client.query(
      `UPDATE signs
       SET status = 'Đã bốc số',
           assigned_to = $2,
           assigned_phone = $3,
           assigned_at = NOW(),
           commune = CASE WHEN $4 <> '' THEN $4 ELSE commune END,
           address = CASE WHEN $5 <> '' THEN $5 ELSE address END,
           gps = CASE WHEN $6 <> '' THEN $6 ELSE gps END
       WHERE code = ANY($1::text[])
       RETURNING *`,
      [codes, cleanTo, cleanPhone, cleanCommune, cleanAddr, cleanGps]
    );
    const remRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM signs WHERE province_code = $1 AND status = 'Chưa lắp đặt'`,
      [cleanProv]
    );
    await client.query('COMMIT');
    const dispensed = upd.rows.map(mapSignRow).sort((a, b) => a.code.localeCompare(b.code));
    return { dispensed, remaining: remRes.rows[0].cnt };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function lockRange({ provinceCode, startNum, endNum, statusLabel, note }) {
  const cleanProv = String(provinceCode || '').trim().toUpperCase();
  const sNum = Math.max(1, parseInt(startNum, 10) || 1);
  const eNum = Math.max(sNum, parseInt(endNum, 10) || sNum);
  const label = statusLabel || 'Đã giao in';
  const codes = [];
  for (let i = sNum; i <= eNum; i++) {
    codes.push(`${cleanProv}-${String(i).padStart(3, '0')}`);
  }
  if (!pool) {
    const signs = readJson(SIGNS_PATH, []);
    let updated = 0;
    for (const s of signs) {
      if (codes.includes(s.code) && s.status === 'Chưa lắp đặt') {
        s.status = label;
        if (note) s.note = note;
        updated++;
      }
    }
    writeJson(SIGNS_PATH, signs);
    return { updated };
  }
  const res = await pool.query(
    `UPDATE signs
     SET status = $2,
         note = CASE WHEN $3 <> '' THEN $3 ELSE note END
     WHERE code = ANY($1::text[]) AND status = 'Chưa lắp đặt'`,
    [codes, label, String(note || '')]
  );
  return { updated: res.rowCount };
}

async function revokeSign(code) {
  if (!pool) {
    const signs = readJson(SIGNS_PATH, []);
    const s = signs.find((x) => x.code === code);
    if (!s) return null;
    s.status = 'Chưa lắp đặt';
    s.assignedTo = '';
    s.assignedPhone = '';
    s.assignedAt = null;
    writeJson(SIGNS_PATH, signs);
    return s;
  }
  const res = await pool.query(
    `UPDATE signs
     SET status = 'Chưa lắp đặt', assigned_to = '', assigned_phone = '', assigned_at = NULL
     WHERE code = $1
     RETURNING *`,
    [code]
  );
  return res.rows[0] ? mapSignRow(res.rows[0]) : null;
}

async function bulkUpdateLocations(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return { updated: 0 };
  if (!pool) {
    const signs = readJson(SIGNS_PATH, []);
    const byCode = new Map(signs.map((s) => [s.code, s]));
    let updated = 0;
    for (const r of rows) {
      const s = byCode.get(String(r.code || '').trim().toUpperCase());
      if (!s) continue;
      if (r.commune && String(r.commune).trim()) s.commune = String(r.commune).trim();
      if (r.address && String(r.address).trim()) s.address = String(r.address).trim();
      if (r.gps && String(r.gps).trim()) s.gps = String(r.gps).trim();
      if (r.status && String(r.status).trim()) s.status = String(r.status).trim();
      if (r.note && String(r.note).trim()) s.note = String(r.note).trim();
      updated++;
    }
    writeJson(SIGNS_PATH, signs);
    return { updated };
  }
  let updated = 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const r of rows) {
      const code = String(r.code || '').trim().toUpperCase();
      if (!code) continue;
      const res = await client.query(
        `UPDATE signs
         SET commune = CASE WHEN $2 <> '' THEN $2 ELSE commune END,
             address = CASE WHEN $3 <> '' THEN $3 ELSE address END,
             gps = CASE WHEN $4 <> '' THEN $4 ELSE gps END,
             status = CASE WHEN $5 <> '' THEN $5 ELSE status END,
             note = CASE WHEN $6 <> '' THEN $6 ELSE note END
         WHERE code = $1`,
        [
          code,
          String(r.commune || '').trim(),
          String(r.address || '').trim(),
          String(r.gps || '').trim(),
          String(r.status || '').trim(),
          String(r.note || '').trim()
        ]
      );
      updated += res.rowCount;
    }
    await client.query('COMMIT');
    return { updated };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function createAdditionalSignsAtomic({ provinceCode, provinceName, count, assignedTo, assignedPhone, commune, address, gps, baseUrl }) {
  const cleanCode = String(provinceCode || '').trim().toUpperCase();
  const cleanName = String(provinceName || '').trim();
  const qty = Math.max(1, Math.min(100, parseInt(count, 10) || 1));
  const cleanTo = String(assignedTo || '').trim();
  const cleanPhone = String(assignedPhone || '').trim();
  const cleanCommune = String(commune || '').trim();
  const cleanAddr = String(address || '').trim();
  const cleanGps = String(gps || '').trim();
  const base = (baseUrl || 'https://qr-thu-nhan-adn.onrender.com/q').replace(/\/$/, '');
  const initialStatus = cleanAddr ? 'Đã lắp đặt' : 'Đã cấp - Chờ địa chỉ';

  if (!pool) {
    const signs = readJson(SIGNS_PATH, []);
    let maxNum = 0;
    let resolvedName = cleanName;
    for (const s of signs) {
      if (s.provinceCode === cleanCode) {
        if (!resolvedName && s.provinceName) resolvedName = s.provinceName;
        const m = String(s.code).match(/-(\d+)$/);
        if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
      }
    }
    const created = [];
    const now = new Date().toISOString();
    for (let i = 1; i <= qty; i++) {
      const n = maxNum + i;
      const code = `${cleanCode}-${String(n).padStart(3, '0')}`;
      const row = {
        code,
        provinceCode: cleanCode,
        provinceName: resolvedName || cleanCode,
        url: `${base}/${code}`,
        commune: cleanCommune,
        address: cleanAddr,
        gps: cleanGps,
        status: initialStatus,
        note: '',
        assignedTo: cleanTo,
        assignedPhone: cleanPhone,
        assignedAt: now,
        scans: 0,
        lastScannedAt: null
      };
      signs.push(row);
      created.push(row);
    }
    writeJson(SIGNS_PATH, signs);
    return { created, startNumber: maxNum + 1, endNumber: maxNum + qty };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [cleanCode]);
    const maxRes = await client.query(
      `SELECT
         COALESCE(MAX(NULLIF(regexp_replace(split_part(code, '-', 2), '[^0-9]', '', 'g'), '')::int), 0) AS max_num,
         MAX(province_name) AS prov_name
       FROM signs
       WHERE province_code = $1`,
      [cleanCode]
    );
    const maxNum = Number(maxRes.rows[0]?.max_num || 0);
    const resolvedName = cleanName || maxRes.rows[0]?.prov_name || cleanCode;
    const created = [];

    for (let i = 1; i <= qty; i++) {
      const n = maxNum + i;
      const code = `${cleanCode}-${String(n).padStart(3, '0')}`;
      const url = `${base}/${code}`;
      const ins = await client.query(
        `INSERT INTO signs (code, province_code, province_name, url, commune, address, gps, status, note, assigned_to, assigned_phone, assigned_at, scans)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '', $9, $10, NOW(), 0)
         RETURNING *`,
        [code, cleanCode, resolvedName, url, cleanCommune, cleanAddr, cleanGps, initialStatus, cleanTo, cleanPhone]
      );
      created.push(mapSignRow(ins.rows[0]));
    }
    await client.query('COMMIT');
    return { created, startNumber: maxNum + 1, endNumber: maxNum + qty };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function getSignsByRange({ provinceCode, startNum, endNum }) {
  const cleanCode = String(provinceCode || '').trim().toUpperCase();
  const sNum = Math.max(1, parseInt(startNum, 10) || 1);
  const eNum = Math.max(sNum, parseInt(endNum, 10) || sNum);
  const wanted = [];
  for (let i = sNum; i <= eNum; i++) {
    wanted.push(`${cleanCode}-${String(i).padStart(3, '0')}`);
  }
  if (!pool) {
    const signs = readJson(SIGNS_PATH, []);
    const byCode = new Map(signs.map((s) => [s.code, s]));
    return wanted.map((c) => byCode.get(c)).filter(Boolean);
  }
  const res = await pool.query(
    `SELECT * FROM signs WHERE code = ANY($1::text[]) ORDER BY code ASC`,
    [wanted]
  );
  return res.rows.map(mapSignRow);
}

module.exports = {
  init,
  isPostgres: () => Boolean(pool),
  getConfig,
  updateConfig,
  getAllSigns,
  recordScan,
  updateSign,
  addSignsBatch,
  dispenseSigns,
  lockRange,
  revokeSign,
  bulkUpdateLocations,
  createAdditionalSignsAtomic,
  getSignsByRange,
  saveBackupSnapshot
};
