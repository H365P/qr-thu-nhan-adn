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

  // Remove unallocated placeholder rows if present
  await pool.query(`DELETE FROM signs WHERE province_code IN ('CHUA_CHOT', 'DNA') AND scans = 0`);
  // Remove reduced HCM signs (HCM-012..050) if un-scanned
  await pool.query(`DELETE FROM signs WHERE province_code = 'HCM' AND code > 'HCM-011' AND scans = 0`);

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
    gps: r.gps || '',
    status: r.status || 'Chưa lắp đặt',
    note: r.note || '',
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
    gps: typeof fields.gps === 'string' ? fields.gps : old.gps,
    status: typeof fields.status === 'string' ? fields.status : old.status,
    note: typeof fields.note === 'string' ? fields.note : old.note
  };
  const res = await pool.query(
    `UPDATE signs SET address = $2, gps = $3, status = $4, note = $5 WHERE code = $1 RETURNING *`,
    [code, next.address, next.gps, next.status, next.note]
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

module.exports = {
  init,
  isPostgres: () => Boolean(pool),
  getConfig,
  updateConfig,
  getAllSigns,
  recordScan,
  updateSign,
  addSignsBatch,
  saveBackupSnapshot
};
