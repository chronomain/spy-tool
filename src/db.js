// База D1: схема и помощники. Массовые записи идут одним запросом через json_each.

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    params TEXT NOT NULL,
    status TEXT NOT NULL,
    stage TEXT NOT NULL,
    cursor INTEGER NOT NULL DEFAULT 0,
    total INTEGER NOT NULL DEFAULT 0,
    done INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    log TEXT NOT NULL DEFAULT '[]',
    error TEXT,
    finished_at TEXT,
    lock_until INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    found INTEGER,
    stats TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS cands (
    run_id TEXT NOT NULL,
    domain TEXT NOT NULL,
    created TEXT,
    registrar TEXT,
    first_seen TEXT,
    etv REAL,
    kw_count INTEGER,
    pos_top10 INTEGER,
    refs INTEGER,
    backlinks INTEGER,
    hist TEXT,
    etv_last REAL,
    etv_prev REAL,
    growth REAL,
    geo TEXT,
    total_etv REAL,
    tier1_etv REAL,
    site TEXT,
    title TEXT,
    lang TEXT,
    archive_first TEXT,
    kw TEXT,
    monet TEXT,
    gambling INTEGER,
    ids TEXT,
    network TEXT,
    cohort TEXT,
    curve TEXT,
    spike INTEGER,
    is_new INTEGER,
    short INTEGER,
    flags TEXT,
    PRIMARY KEY (run_id, domain)
  )`,
  `CREATE INDEX IF NOT EXISTS cands_run_etv ON cands (run_id, etv DESC)`,
  `CREATE TABLE IF NOT EXISTS seen (
    domain TEXT PRIMARY KEY,
    first_run TEXT NOT NULL,
    first_at TEXT NOT NULL
  )`,
];

let schemaReady = false;

export async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  schemaReady = true;
}

export function resetSchemaFlag() {
  schemaReady = false;
}

export async function all(db, sql, ...args) {
  const r = await db.prepare(sql).bind(...args).all();
  return r.results || [];
}

export async function first(db, sql, ...args) {
  return (await db.prepare(sql).bind(...args).first()) || null;
}

export async function run(db, sql, ...args) {
  return db.prepare(sql).bind(...args).run();
}

const CHUNK = 400; // строк в одном запросе: держим JSON-параметр далеко от лимитов D1

function chunks(rows) {
  const out = [];
  for (let i = 0; i < rows.length; i += CHUNK) out.push(rows.slice(i, i + CHUNK));
  return out;
}

// Добавить кандидатов (повторы игнорируются)
export async function insertCands(db, runId, rows) {
  if (!rows.length) return;
  const sql = `INSERT INTO cands (run_id, domain, created, registrar, first_seen, etv, kw_count, pos_top10, refs, backlinks)
     SELECT ?1, json_extract(value, '$.domain'), json_extract(value, '$.created'), json_extract(value, '$.registrar'),
            json_extract(value, '$.first_seen'), json_extract(value, '$.etv'), json_extract(value, '$.kw_count'),
            json_extract(value, '$.pos_top10'), json_extract(value, '$.refs'), json_extract(value, '$.backlinks')
     FROM json_each(?2) WHERE true
     ON CONFLICT (run_id, domain) DO NOTHING`;
  await db.batch(chunks(rows).map((part) => db.prepare(sql).bind(runId, JSON.stringify(part))));
}

// Обновить у кандидатов набор полей. rows: [{domain, field: value, ...}], fields: список колонок.
// Значения-объекты и массивы сохраняются как JSON-текст.
const ALLOWED = new Set([
  'hist', 'etv_last', 'etv_prev', 'growth', 'geo', 'total_etv', 'tier1_etv', 'site', 'title', 'lang', 'archive_first',
  'kw', 'monet', 'gambling', 'ids', 'network', 'cohort', 'curve', 'spike', 'is_new', 'short', 'flags',
]);
const JSON_FIELDS = new Set(['hist', 'geo', 'site', 'kw', 'monet', 'ids', 'flags']);

export async function updateCands(db, runId, rows, fields) {
  if (!rows.length) return;
  for (const f of fields) if (!ALLOWED.has(f)) throw new Error('Недопустимое поле: ' + f);
  const payload = rows.map((r) => {
    const o = { d: r.domain };
    for (const f of fields) {
      const v = r[f];
      o[f] = JSON_FIELDS.has(f) && v !== null && v !== undefined ? JSON.stringify(v) : v ?? null;
    }
    return o;
  });
  const sets = fields.map((f) => `${f} = json_extract(j.value, '$.${f}')`).join(', ');
  const sql = `UPDATE cands SET ${sets}
     FROM (SELECT value FROM json_each(?2)) AS j
     WHERE cands.run_id = ?1 AND cands.domain = json_extract(j.value, '$.d')`;
  await db.batch(chunks(payload).map((part) => db.prepare(sql).bind(runId, JSON.stringify(part))));
}

export function parseJSON(s, fallback = null) {
  if (s === null || s === undefined || s === '') return fallback;
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
}
