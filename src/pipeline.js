// Срез: запуск, этапы, шаги. Каждый шаг делает небольшую порцию работы и сохраняет курсор,
// поэтому срез можно гнать из браузера или крон-триггером, прерывать и продолжать.
import { DEFAULTS, PRESETS, PRICE, TIER1, GAMING_RE, etvBands, segmentOf } from './config.js';
import * as dfs from './dfs.js';
import { checkSite, monetSummary, isCloudflareIp } from './sitecheck.js';
import { all, first, run, insertCands, updateCands, parseJSON } from './db.js';

const LOCK_MS = 120_000;
const MAX_ATTEMPTS = 4;
const NO_DATE_TLDS = ['de', 'at', 'ch', 'eu', 'au', 'com.au'];
const BAND = 100000; // курсор поиска: номер диапазона * BAND + смещение внутри него

export const STAGE_NAMES = {
  discover: 'Поиск молодых доменов',
  discover_fresh: 'Самые свежие домены',
  discover_nd: 'Домены без даты регистрации',
  history: 'История трафика',
  tier1: 'Трафик по странам',
  sitecheck: 'Проверка сайтов',
  keywords: 'Запросы',
  finalize: 'Итоги и сети',
  done: 'Готово',
};

export class UserError extends Error {}

const clamp = (v, lo, hi, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
const bool = (v, d) => (v === undefined || v === null || v === '' ? d : v === true || v === 'true' || v === 1 || v === '1' || v === 'on');
const fmt = (n) => (n === null || n === undefined ? '—' : Math.round(n).toLocaleString('ru-RU'));
const money = (n) => '$' + (Math.round(n * 1000) / 1000).toString();

export function normalizeParams(input = {}) {
  const clean = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined && v !== null && v !== ''));
  const preset = PRESETS[clean.preset] || {};
  const s = { ...DEFAULTS, ...preset, ...clean };
  const mode = s.mode === 'check' ? 'check' : 'scan';
  return {
    mode,
    preset: PRESETS[s.preset] ? s.preset : null,
    domain: mode === 'check' ? dfs.cleanDomain(s.domain) : null,
    maxAgeDays: Math.round(clamp(s.maxAgeDays, 7, 730, DEFAULTS.maxAgeDays)),
    minEtv: Math.round(clamp(s.minEtv, 0, 1e9, DEFAULTS.minEtv)),
    maxEtv: Math.round(clamp(s.maxEtv, 0, 1e10, DEFAULTS.maxEtv)),
    minKeywords: Math.round(clamp(s.minKeywords, 0, 100000, DEFAULTS.minKeywords)),
    etvBands: bool(s.etvBands, DEFAULTS.etvBands),
    maxCandidates: Math.round(clamp(s.maxCandidates, 1, 40000, DEFAULTS.maxCandidates)),
    freshDays: Math.round(clamp(s.freshDays, 7, 180, DEFAULTS.freshDays)),
    freshMinEtv: Math.round(clamp(s.freshMinEtv, 0, 1e9, DEFAULTS.freshMinEtv)),
    freshCandidates: Math.round(clamp(s.freshCandidates, 0, 10000, DEFAULTS.freshCandidates)),
    minTier1: Math.round(clamp(s.minTier1, 0, 1e9, DEFAULTS.minTier1)),
    noDateTlds: bool(s.noDateTlds, DEFAULTS.noDateTlds),
    ndCandidates: Math.round(clamp(s.ndCandidates, 0, 10000, DEFAULTS.ndCandidates)),
    months: Math.round(clamp(s.months, 3, 24, DEFAULTS.months)),
    tier1: bool(s.tier1, DEFAULTS.tier1),
    siteCheck: bool(s.siteCheck, DEFAULTS.siteCheck),
    siteTop: Math.round(clamp(s.siteTop, 0, 10000, DEFAULTS.siteTop)),
    wayback: bool(s.wayback, DEFAULTS.wayback),
    keywordsTop: Math.round(clamp(s.keywordsTop, 0, 5000, DEFAULTS.keywordsTop)),
    keywordsLimit: Math.round(clamp(s.keywordsLimit, 10, 1000, DEFAULTS.keywordsLimit)),
    spikeTier1: Math.round(clamp(s.spikeTier1, 0, 1e9, DEFAULTS.spikeTier1)),
    spikeGrowth: clamp(s.spikeGrowth, 1, 100, DEFAULTS.spikeGrowth),
    budget: Math.round(clamp(s.budget, 0.05, 1000, DEFAULTS.budget) * 100) / 100,
  };
}

export function stagesFor(p) {
  const s = ['discover'];
  if (p.mode === 'scan' && p.freshCandidates > 0 && p.freshMinEtv < p.minEtv) s.push('discover_fresh');
  if (p.mode === 'scan' && p.noDateTlds && p.ndCandidates > 0) s.push('discover_nd');
  // Страны до истории: дальше идут только домены с заметной долей tier-1
  if (p.tier1) s.push('tier1');
  s.push('history');
  // Запросы до проверки сайтов: так известна страница, которая собирает больше всего трафика
  if (p.mode === 'check' || p.keywordsTop > 0) s.push('keywords');
  if (p.siteCheck && (p.mode === 'check' || p.siteTop > 0)) s.push('sitecheck');
  s.push('finalize');
  return s;
}

function rowToRun(row) {
  if (!row) return null;
  return {
    ...row,
    params: parseJSON(row.params, {}),
    log: parseJSON(row.log, []),
    stats: parseJSON(row.stats, null),
  };
}

export async function getRun(db, id) {
  return rowToRun(await first(db, 'SELECT * FROM runs WHERE id = ?1', id));
}

export async function listRuns(db, limit = 40) {
  const rows = await all(
    db,
    `SELECT id, created_at, params, status, stage, cursor, total, done, cost, error, finished_at, found, stats,
            lock_until, json_extract(log, '$[#-1].m') AS last_log
     FROM runs ORDER BY created_at DESC LIMIT ?1`,
    limit,
  );
  return rows.map((r) => ({ ...r, params: parseJSON(r.params, {}), stats: parseJSON(r.stats, null) }));
}

export async function createRun(env, input) {
  const p = normalizeParams(input);
  if (p.mode === 'check' && !p.domain) throw new UserError('Не похоже на домен. Пример: example.com');
  const prefix = p.mode === 'check' ? 'C' : 'R';
  const row = await first(
    env.DB,
    `SELECT MAX(CAST(SUBSTR(id, 2) AS INTEGER)) AS n FROM runs WHERE SUBSTR(id, 1, 1) = ?1`,
    prefix,
  );
  const id = prefix + ((row && row.n ? row.n : 0) + 1);
  const now = new Date().toISOString();
  const what = p.mode === 'check' ? `Проверка домена ${p.domain}` : `Срез: домены моложе ${p.maxAgeDays} дн., органика от ${fmt(p.minEtv)}`;
  await run(
    env.DB,
    `INSERT INTO runs (id, created_at, params, status, stage, log) VALUES (?1, ?2, ?3, 'running', 'discover', ?4)`,
    id,
    now,
    JSON.stringify(p),
    JSON.stringify([{ t: now, m: `${what}. Бюджет ${money(p.budget)}` }]),
  );
  return getRun(env.DB, id);
}

export async function setStatus(db, id, status) {
  const allowed = { stopped: ['running'], running: ['stopped', 'error'] };
  const r = await getRun(db, id);
  if (!r) throw new UserError('Запуск не найден');
  if (!allowed[status] || !allowed[status].includes(r.status)) return r;
  const msg = status === 'stopped' ? 'Остановлено вручную' : 'Продолжено';
  const log = [...r.log, { t: new Date().toISOString(), m: msg }].slice(-80);
  await run(db, `UPDATE runs SET status = ?2, error = NULL, attempts = 0, lock_until = 0, log = ?3 WHERE id = ?1`, id, status, JSON.stringify(log));
  return getRun(db, id);
}

export async function deleteRun(db, id) {
  await db.batch([
    db.prepare('DELETE FROM cands WHERE run_id = ?1').bind(id),
    db.prepare('DELETE FROM seen WHERE first_run = ?1').bind(id),
    db.prepare('DELETE FROM runs WHERE id = ?1').bind(id),
  ]);
}

// Ошибки, после которых продолжать бессмысленно: доступ, деньги на балансе
export function isFatal(e) {
  if (!(e instanceof dfs.DfsError)) return false;
  if (e.fatal) return true;
  const c = Number(e.code);
  if ([401, 402, 403].includes(c)) return true;
  if (c >= 40100 && c < 40200 && c !== 40102) return true;
  if (c >= 40200 && c < 40300 && c !== 40202) return true;
  return false;
}

// ---------- один шаг ----------

export async function step(env, id) {
  const db = env.DB;
  const now = Date.now();
  const lock = await run(
    db,
    `UPDATE runs SET lock_until = ?2, attempts = attempts + 1 WHERE id = ?1 AND status = 'running' AND lock_until < ?3`,
    id,
    now + LOCK_MS,
    now,
  );
  if (!lock || !lock.meta || !lock.meta.changes) return { busy: true, run: await getRun(db, id) };
  const r = await getRun(db, id);
  if (r.attempts > MAX_ATTEMPTS) {
    const err = `Шаг «${STAGE_NAMES[r.stage]}» несколько раз подряд оборвался. Частая причина — лимит процессора бесплатного плана Cloudflare. Включите Workers Paid и нажмите «Продолжить».`;
    await run(db, `UPDATE runs SET status = 'error', error = ?2, lock_until = 0, attempts = 0 WHERE id = ?1`, id, err);
    return { run: await getRun(db, id) };
  }
  const ctx = makeCtx(env, r);
  if (!HANDLERS[r.stage]) {
    await saveRun(ctx, { stage: 'done', status: 'done' });
    return { run: await getRun(db, id) };
  }
  let out = null;
  let fatal = null;
  try {
    out = await HANDLERS[r.stage](ctx);
  } catch (e) {
    ctx.cost += (e && e.cost) || 0;
    if (isFatal(e) || r.stage === 'discover') fatal = e;
    else {
      // Непредвиденная ошибка: шаг повторится, после нескольких неудач запуск встанет с ошибкой
      ctx.log(`Ошибка на этапе «${STAGE_NAMES[r.stage]}»: ${e.message}`);
      await saveRun(ctx, { keepAttempts: true });
      return { run: await getRun(db, id) };
    }
  }
  if (fatal) {
    ctx.log(`Остановлено: ${fatal.message}`);
    await saveRun(ctx, { status: 'error', error: fatal.message });
    return { run: await getRun(db, id) };
  }
  const stages = stagesFor(r.params);
  let stage = r.stage;
  let cursor = out.cursor ?? r.cursor;
  let status = 'running';
  if (out.finished) {
    const i = stages.indexOf(stage);
    stage = stages[i + 1] || 'done';
    cursor = 0;
    if (stage === 'done') status = 'done';
  }
  await saveRun(ctx, { stage, cursor, status, progress: out.progress, stats: out.stats });
  return { run: await getRun(db, id) };
}

function makeCtx(env, r) {
  const ctx = {
    env,
    db: env.DB,
    r,
    p: r.params,
    cost: 0,
    logs: [],
    found: null,
    warned: false,
    log(m) {
      ctx.logs.push({ t: new Date().toISOString(), m });
    },
    spent() {
      return r.cost + ctx.cost;
    },
    warn(what, partial) {
      if (ctx.warned) return;
      ctx.warned = true;
      ctx.log(
        `Бюджет ${money(r.params.budget)} почти исчерпан (потрачено ${money(ctx.spent())}): ` +
          (partial ? `«${what}» — только часть` : `пропускаю «${what}»`),
      );
    },
    canSpend(est, what) {
      if (ctx.spent() + est <= r.params.budget + 1e-9) return true;
      ctx.warn(what, false);
      return false;
    },
    // Сколько строк из want можно оплатить: цена = fixed + per * n
    affordable(fixed, per, want, what) {
      const rem = r.params.budget - ctx.spent() + 1e-9;
      let n = per > 0 ? Math.floor((rem - fixed) / per) : rem >= fixed ? want : 0;
      n = Math.max(0, Math.min(want, n));
      if (n < want) ctx.warn(what, n > 0);
      return n;
    },
  };
  return ctx;
}

async function saveRun(ctx, { stage, cursor, status, error, progress, stats, keepAttempts } = {}) {
  const r = ctx.r;
  const log = [...r.log, ...ctx.logs].slice(-80);
  const done = progress ? progress[0] : r.done;
  const total = progress ? progress[1] : r.total;
  const st = status || r.status;
  await run(
    ctx.db,
    `UPDATE runs SET stage = ?2, cursor = ?3, status = ?4, error = ?5, cost = cost + ?6, log = ?7,
       done = ?8, total = ?9, found = COALESCE(?10, found), stats = COALESCE(?11, stats),
       finished_at = ?12, lock_until = 0, attempts = ?13
     WHERE id = ?1`,
    r.id,
    stage || r.stage,
    cursor ?? r.cursor,
    st,
    error ?? null,
    Math.round(ctx.cost * 1e5) / 1e5,
    JSON.stringify(log),
    done,
    total,
    ctx.found,
    stats ? JSON.stringify(stats) : null,
    st === 'done' || st === 'error' ? new Date().toISOString() : null,
    keepAttempts ? r.attempts : 0,
  );
}

async function countCands(db, id) {
  const row = await first(db, 'SELECT COUNT(*) AS n FROM cands WHERE run_id = ?1', id);
  return row ? row.n : 0;
}

const PRIORITY = 'COALESCE(tier1_etv, total_etv, etv, 0) DESC, domain';
// Домен идет дальше, если у него tier-1 от порога или доля tier-1 от 30%. ?9 = порог (0 — пропускать всех)
const T1_OK = '(?9 = 0 OR tier1_etv IS NULL OR tier1_etv >= ?9 OR (total_etv > 0 AND tier1_etv >= 0.3 * total_etv))';
const gate = (p) => (p.tier1 && p.mode === 'scan' ? p.minTier1 : 0);

async function countOk(db, id, p) {
  const row = await first(db, `SELECT COUNT(*) AS n FROM cands WHERE run_id = ?1 AND ${T1_OK}`, id, null, null, null, null, null, null, null, gate(p));
  return row ? row.n : 0;
}

// ---------- этапы ----------

const HANDLERS = {
  async discover(ctx) {
    const { p, r, env, db } = ctx;
    if (p.mode === 'check') {
      // WHOIS есть только у регистрируемого домена: для forever.wowfun.fyi смотрим wowfun.fyi
      const reg = dfs.registrableDomain(p.domain);
      let item = null;
      if (ctx.canSpend(PRICE.whois(1), 'WHOIS')) {
        try {
          const res = await dfs.whoisOne(env, reg);
          ctx.cost += res.cost;
          item = res.item;
        } catch (e) {
          if (isFatal(e)) throw e;
          ctx.cost += e.cost || 0;
          ctx.log(`WHOIS: ошибка (${e.message}), продолжаю без даты регистрации`);
        }
      }
      const sub = reg !== p.domain;
      const row = item
        ? sub
          ? { domain: p.domain, created: item.created, registrar: item.registrar, first_seen: item.first_seen, refs: null }
          : item
        : { domain: p.domain };
      await insertCands(db, r.id, [row]);
      ctx.found = item ? 1 : 0;
      ctx.log(
        item
          ? `WHOIS ${reg}: регистрация ${item.created ? item.created.slice(0, 10) : 'не указана'}, органика ${sub ? 'всего домена' : ''} ≈ ${fmt(item.etv)} в месяц, ключей ${fmt(item.kw_count)}`
          : `Домена ${reg} нет в WHOIS-базе DataForSEO: дата регистрации неизвестна, остальное проверим`,
      );
      return { finished: true, progress: [1, 1] };
    }
    // Поиск поровну из диапазонов трафика: иначе верх списка забивают переехавшие бренды
    const bands = etvBands(p.minEtv, p.maxEtv, p.etvBands);
    const quota = Math.min(10000, Math.ceil(p.maxCandidates / bands.length));
    const bi = Math.floor(r.cursor / BAND);
    const off = r.cursor % BAND;
    if (bi >= bands.length) return { finished: true };
    const want = Math.min(1000, quota - off);
    if (want <= 0) return { finished: bi + 1 >= bands.length, cursor: (bi + 1) * BAND };
    const limit = ctx.affordable(0.12, 0.0012, want, 'поиск молодых доменов');
    if (limit <= 0) return { finished: true };
    const [lo, hi] = bands[bi];
    const last = bi === bands.length - 1;
    const { result, cost } = await dfs.whoisSearch(env, {
      limit,
      offset: off,
      filters: dfs.discoverFilters({
        days: p.maxAgeDays,
        etvLo: lo,
        etvHi: hi === null ? null : last ? hi + 1 : hi,
        minKw: p.minKeywords,
      }),
    });
    ctx.cost += cost;
    const res0 = result[0] || {};
    const items = (res0.items || []).map(dfs.mapWhois).filter((x) => x.domain);
    await insertCands(db, r.id, items);
    const totalCount = res0.total_count ?? items.length;
    if (off === 0) {
      ctx.found = (r.found || 0) + totalCount;
      ctx.log(`Трафик ${fmt(lo)}${hi === null ? '+' : '–' + fmt(hi)}: в базе ${fmt(totalCount)} доменов моложе ${p.maxAgeDays} дн.`);
    }
    const next = off + items.length;
    const progress = [bi * quota + next, bands.length * quota];
    const bandDone = items.length < limit || next >= Math.min(quota, totalCount) || limit < want;
    if (!bandDone) return { finished: false, cursor: bi * BAND + next, progress };
    if (bi + 1 < bands.length && limit === want) return { finished: false, cursor: (bi + 1) * BAND, progress };
    ctx.log(`Забрал доменов: ${fmt(await countCands(db, r.id))}`);
    return { finished: true, progress };
  },

  async discover_fresh(ctx) {
    const { p, r, env, db } = ctx;
    const remaining = Math.min(p.freshCandidates, 10000) - r.cursor;
    if (remaining <= 0) return { finished: true };
    const want = Math.min(1000, remaining);
    const limit = ctx.affordable(0.12, 0.0012, want, 'самые свежие домены');
    if (limit <= 0) return { finished: true };
    let out;
    try {
      out = await dfs.whoisSearch(env, {
        limit,
        offset: r.cursor,
        // У сайтов младше пары месяцев база сильно занижает трафик, поэтому порог ниже,
        // а сортировка — по числу запросов, а не по оценке
        filters: dfs.discoverFilters({
          days: p.freshDays,
          etvLo: p.freshMinEtv,
          etvHi: p.minEtv,
          minKw: Math.max(p.minKeywords, 30),
        }),
        orderBy: 'metrics.organic.count,desc',
      });
    } catch (e) {
      if (isFatal(e)) throw e;
      ctx.cost += e.cost || 0;
      ctx.log(`Самые свежие домены: ошибка (${e.message}), пропускаю`);
      return { finished: true };
    }
    ctx.cost += out.cost;
    const res0 = out.result[0] || {};
    const items = (res0.items || []).map(dfs.mapWhois).filter((x) => x.domain);
    await insertCands(db, r.id, items);
    const totalCount = res0.total_count ?? items.length;
    if (r.cursor === 0) {
      ctx.found = (r.found || 0) + totalCount;
      ctx.log(
        `Самые свежие (моложе ${p.freshDays} дн., трафик ${fmt(p.freshMinEtv)}–${fmt(p.minEtv)}): в базе ${fmt(totalCount)}, беру тех, у кого больше запросов`,
      );
    }
    const next = r.cursor + items.length;
    const total = Math.min(p.freshCandidates, totalCount);
    return { finished: items.length < limit || next >= total || limit < want, cursor: next, progress: [next, total] };
  },

  async discover_nd(ctx) {
    const { p, r, env, db } = ctx;
    const remaining = Math.min(p.ndCandidates, 10000) - r.cursor;
    if (remaining <= 0) return { finished: true };
    const want = Math.min(1000, remaining);
    const limit = ctx.affordable(0.12, 0.0012, want, 'домены без даты регистрации');
    if (limit <= 0) return { finished: true };
    let out;
    try {
      out = await dfs.whoisSearch(env, {
        limit,
        offset: r.cursor,
        filters: dfs.discoverFilters({
          field: 'first_seen',
          days: p.maxAgeDays,
          etvLo: p.minEtv,
          etvHi: p.maxEtv ? p.maxEtv + 1 : null,
          minKw: p.minKeywords,
          tlds: NO_DATE_TLDS,
        }),
      });
    } catch (e) {
      if (isFatal(e)) throw e;
      ctx.cost += e.cost || 0;
      ctx.log(`Домены .de/.at/.ch/.eu/.au: DataForSEO не принял запрос (${e.message}), пропускаю`);
      return { finished: true };
    }
    ctx.cost += out.cost;
    const res0 = out.result[0] || {};
    const cutoff = Date.now() - p.maxAgeDays * 864e5;
    const items = (res0.items || [])
      .map(dfs.mapWhois)
      .filter((x) => x.domain && !(parseDfsDate(x.created) && parseDfsDate(x.created) < cutoff));
    await insertCands(db, r.id, items);
    const totalCount = res0.total_count ?? items.length;
    if (r.cursor === 0) {
      ctx.found = (r.found || 0) + totalCount;
      ctx.log(`Домены .de/.at/.ch/.eu/.au (возраст по первому появлению в базе): найдено ${fmt(totalCount)}`);
    }
    const got = (res0.items || []).length;
    const next = r.cursor + got;
    const total = Math.min(p.ndCandidates, totalCount);
    return { finished: got < limit || next >= total || limit < want, cursor: next, progress: [next, total] };
  },

  async history(ctx) {
    const { p, r, env, db } = ctx;
    const B = 1000;
    const total = await countOk(db, r.id, p);
    const rows = await all(
      db,
      `SELECT domain FROM cands WHERE run_id = ?1 AND ${T1_OK} ORDER BY etv DESC, domain LIMIT ?2 OFFSET ?3`,
      r.id, B, r.cursor, null, null, null, null, null, gate(p),
    );
    if (!rows.length) return { finished: true, progress: [total, total] };
    if (r.cursor === 0 && p.tier1 && p.mode === 'scan') {
      const allN = await countCands(db, r.id);
      ctx.log(`Дальше идут ${fmt(total)} из ${fmt(allN)}: у остальных мало трафика из tier-1`);
    }
    const n = ctx.affordable(0.12, 0.0012, rows.length, 'история трафика');
    if (n <= 0) return { finished: true };
    const domains = rows.slice(0, n).map((x) => x.domain);
    let hist = {};
    try {
      const res = await dfs.historyBulk(env, domains, p.months);
      ctx.cost += res.cost;
      hist = res.hist;
    } catch (e) {
      if (isFatal(e)) throw e;
      ctx.cost += e.cost || 0;
      ctx.log(`История трафика: ошибка (${e.message}), пропускаю ${domains.length} доменов`);
    }
    const upd = domains.map((d) => {
      const h = hist[d] || [];
      const m = trendMetrics(h);
      return { domain: d, hist: h, etv_last: m.last, etv_prev: m.prev, growth: m.growth, curve: m.curve };
    });
    await updateCands(db, r.id, upd, ['hist', 'etv_last', 'etv_prev', 'growth', 'curve']);
    const next = r.cursor + domains.length;
    return { finished: rows.length < B || next >= total || n < rows.length, cursor: next, progress: [next, total] };
  },

  async tier1(ctx) {
    const { r, env, db } = ctx;
    const B = 1000;
    const total = await countCands(db, r.id);
    const rows = await all(db, `SELECT domain FROM cands WHERE run_id = ?1 ORDER BY etv DESC, domain LIMIT ?2 OFFSET ?3`, r.id, B, r.cursor);
    if (!rows.length) return { finished: true, progress: [total, total] };
    const calls = [{ cc: 'ALL', code: null }, ...TIER1.map((t) => ({ cc: t.cc, code: t.code }))];
    const n = ctx.affordable(calls.length * 0.012, calls.length * 0.00012, rows.length, 'трафик по странам');
    if (n <= 0) return { finished: true };
    const domains = rows.slice(0, n).map((x) => x.domain);
    const results = await Promise.allSettled(calls.map((c) => dfs.trafficBulk(env, domains, c.code)));
    const geo = {};
    const failed = [];
    let fatal = null;
    results.forEach((res, i) => {
      if (res.status === 'fulfilled') {
        ctx.cost += res.value.cost;
        for (const [d, v] of Object.entries(res.value.etv)) (geo[d] ||= {})[calls[i].cc] = v;
      } else {
        const e = res.reason;
        ctx.cost += (e && e.cost) || 0;
        if (isFatal(e)) fatal = e;
        failed.push(`${calls[i].cc}: ${e && e.message}`);
      }
    });
    if (fatal) throw fatal;
    if (failed.length) ctx.log(`Трафик по странам, не получено: ${failed.join('; ')}`);
    const okCountries = TIER1.filter((t) => !failed.some((f) => f.startsWith(t.cc + ':')));
    const upd = domains.map((d) => {
      const g = geo[d] || {};
      const t1 = okCountries.reduce((s, t) => s + (g[t.cc] || 0), 0);
      return { domain: d, geo: g, total_etv: g.ALL ?? null, tier1_etv: okCountries.length ? t1 : null };
    });
    await updateCands(db, r.id, upd, ['geo', 'total_etv', 'tier1_etv']);
    const next = r.cursor + domains.length;
    return { finished: rows.length < B || next >= total || n < rows.length, cursor: next, progress: [next, total] };
  },

  async sitecheck(ctx) {
    const { p, r, env, db } = ctx;
    const chunk = Math.max(1, Math.min(12, Number(env.SITE_CHUNK) || 4));
    const total = Math.min(p.mode === 'check' ? 1 : p.siteTop, await countOk(db, r.id, p));
    if (r.cursor >= total) return { finished: true, progress: [total, total] };
    const rows = await all(
      db,
      `SELECT domain, json_extract(kw, '$.top_url') AS top_url FROM cands WHERE run_id = ?1 AND ${T1_OK} ORDER BY ${PRIORITY} LIMIT ?2 OFFSET ?3`,
      r.id,
      Math.min(chunk, total - r.cursor),
      r.cursor,
      null, null, null, null, null, gate(p),
    );
    const results = await Promise.all(
      rows.map((x) =>
        checkSite(x.domain, { wayback: p.wayback, page: topPage(x.domain, x.top_url) }).catch((e) => ({
          error: String((e && e.message) || e),
          monet: [],
          ids: [],
          ns: [],
          ip: [],
        })),
      ),
    );
    const upd = rows.map((x, i) => {
      const s = results[i];
      const { monet, ids, title, lang, archive_first, ...rest } = s;
      return {
        domain: x.domain,
        site: rest,
        title: title || null,
        lang: lang || null,
        archive_first: archive_first || null,
        monet: monet || [],
        ids: ids || [],
        gambling: monetSummary(s).gambling,
      };
    });
    await updateCands(db, r.id, upd, ['site', 'title', 'lang', 'archive_first', 'monet', 'ids', 'gambling']);
    const next = r.cursor + rows.length;
    return { finished: !rows.length || next >= total, cursor: next, progress: [next, total] };
  },

  async keywords(ctx) {
    const { p, r, env, db } = ctx;
    const per = 5;
    const kwLimit = p.mode === 'check' ? Math.max(p.keywordsLimit, 100) : p.keywordsLimit;
    const total = Math.min(p.mode === 'check' ? 1 : p.keywordsTop, await countOk(db, r.id, p));
    if (r.cursor >= total) return { finished: true, progress: [total, total] };
    let rows = await all(
      db,
      `SELECT domain FROM cands WHERE run_id = ?1 AND ${T1_OK} ORDER BY ${PRIORITY} LIMIT ?2 OFFSET ?3`,
      r.id,
      Math.min(per, total - r.cursor),
      r.cursor,
      null, null, null, null, null, gate(p),
    );
    const want = rows.length;
    const n = ctx.affordable(0, PRICE.ranked(kwLimit), want, 'запросы');
    if (n <= 0) return { finished: true };
    rows = rows.slice(0, n);
    const results = await Promise.allSettled(rows.map((x) => dfs.rankedKeywords(env, x.domain, kwLimit)));
    const upd = [];
    let fatal = null;
    results.forEach((res, i) => {
      if (res.status === 'fulfilled') {
        ctx.cost += res.value.cost;
        upd.push({ domain: rows[i].domain, kw: summarizeKeywords(res.value) });
      } else {
        const e = res.reason;
        ctx.cost += (e && e.cost) || 0;
        if (isFatal(e)) fatal = e;
        else ctx.log(`Запросы ${rows[i].domain}: ${e && e.message}`);
      }
    });
    if (fatal) throw fatal;
    await updateCands(db, r.id, upd, ['kw']);
    const next = r.cursor + rows.length;
    return { finished: n < want || next >= total, cursor: next, progress: [next, total] };
  },

  async finalize(ctx) {
    const { p, r, db } = ctx;
    const rows = (
      await all(
        db,
        `SELECT domain, created, registrar, first_seen, etv, kw_count, total_etv, tier1_etv, etv_last, growth, curve, title,
                site, kw, ids, monet, archive_first
         FROM cands WHERE run_id = ?1`,
        r.id,
      )
    ).map((x) => ({
      ...x,
      site: parseJSON(x.site, null),
      kw: parseJSON(x.kw, null),
      ids: parseJSON(x.ids, []),
      monet: parseJSON(x.monet, []),
    }));
    const runAt = Date.parse(r.created_at);
    const nets = findNetworks(rows);
    let spikes = 0;
    let shortlist = 0;
    let monetized = 0;
    let gambling = 0;
    let gaming = 0;
    let young4 = 0;
    let checked = 0;
    let drops = 0;
    let brands = 0;
    let notTier1 = 0;
    const upd = rows.map((x) => {
      const created = parseDfsDate(x.created);
      const firstSeen = parseDfsDate(x.first_seen);
      const archive = x.archive_first ? Date.parse(x.archive_first + 'T00:00:00Z') : null;
      let born = created || firstSeen;
      let ageSrc = created ? 'whois' : firstSeen ? 'first_seen' : null;
      // Без даты в WHOIS база могла просто поздно заметить старый сайт: проверяем по веб-архиву
      const oldSite = Boolean(!created && firstSeen && archive && archive < firstSeen - 60 * 864e5);
      if (oldSite) {
        born = archive;
        ageSrc = 'archive';
      }
      const ageDays = born ? Math.max(0, Math.round((runAt - born) / 864e5)) : null;
      const young = ageDays === null || ageDays <= p.maxAgeDays;
      // Дроп: база видела домен задолго до нынешней регистрации, или он есть в веб-архиве раньше нее
      const dropSeen = Boolean(created && firstSeen && firstSeen < created - 30 * 864e5);
      const dropArchive = Boolean(created && archive && archive < created - 30 * 864e5);
      const drop = dropSeen || dropArchive;
      // Брендовый трафик: мало запросов, а на каждый приходятся тысячи визитов — люди ищут сам сайт по названию
      const brand = Boolean(x.kw_count && x.kw_count < 50 && (x.etv || 0) / x.kw_count > 3000);
      const t1ok =
        !p.tier1 || p.mode === 'check' || x.tier1_etv === null || x.tier1_etv >= p.minTier1 || (x.total_etv > 0 && x.tier1_etv >= 0.3 * x.total_etv);
      const t1 = x.tier1_etv ?? (p.tier1 ? null : x.total_etv ?? x.etv);
      const traffic = t1 ?? x.total_etv ?? x.etv ?? 0;
      const growthOk = x.growth !== null && x.growth >= p.spikeGrowth && (x.etv_last || 0) >= 1000;
      const fair = t1ok && !brand && young;
      const spike = fair && ((traffic || 0) >= p.spikeTier1 || growthOk) ? 1 : 0;
      const short = spike || (fair && (x.growth || 0) >= 1.5 && (traffic || 0) >= p.minEtv) ? 1 : 0;
      if (drop) drops++;
      if (brand) brands++;
      if (!t1ok) notTier1++;
      const cohort = isGaming(x) ? 'Околоигровые' : 'Остальные';
      const siteOk = Boolean(x.site && x.site.status >= 200 && x.site.status < 400 && !x.site.blocked);
      let ms = { main: null, label: x.site ? 'сайт не открылся' : null, gambling: 0 };
      if (siteOk) ms = x.site.parked ? { main: 'Нет', label: 'парковка', gambling: 0 } : monetSummary({ monet: x.monet });
      if (siteOk) checked++;
      if (spike) spikes++;
      if (short) shortlist++;
      if (ms.main && ms.main !== 'Нет') monetized++;
      if (ms.gambling) gambling++;
      if (cohort === 'Околоигровые') gaming++;
      if (ageDays !== null && ageDays <= 120) young4++;
      const s = x.site || {};
      const flags = {
        age_days: ageDays,
        age_src: ageSrc,
        young4: ageDays !== null && ageDays <= 120,
        drop,
        drop_src: dropSeen ? 'first_seen' : dropArchive ? 'archive' : null,
        old_site: oldSite,
        brand,
        segment: segmentOf(x.domain, x.title),
        t1_ok: t1ok,
        site_ok: siteOk,
        blocked: Boolean(s.blocked),
        parked: Boolean(s.parked),
        redirect_to: s.redirect_to || null,
        monet: ms.label,
        monet_main: ms.main,
        top_url_pct: x.kw ? x.kw.top_url_pct : null,
      };
      return { domain: x.domain, cohort, spike, short, network: nets.label.get(x.domain) || null, flags };
    });
    await updateCands(db, r.id, upd, ['cohort', 'spike', 'short', 'network', 'flags']);
    if (p.mode === 'scan') {
      await run(
        db,
        `UPDATE cands SET is_new = CASE WHEN EXISTS (SELECT 1 FROM seen s WHERE s.domain = cands.domain AND s.first_run <> ?1) THEN 0 ELSE 1 END
         WHERE run_id = ?1`,
        r.id,
      );
      await run(
        db,
        `INSERT INTO seen (domain, first_run, first_at) SELECT domain, ?1, ?2 FROM cands WHERE run_id = ?1
         ON CONFLICT (domain) DO NOTHING`,
        r.id,
        r.created_at,
      );
    }
    const newCount = p.mode === 'scan' ? ((await first(db, 'SELECT COUNT(*) AS n FROM cands WHERE run_id = ?1 AND is_new = 1', r.id)) || {}).n || 0 : null;
    const stats = {
      found: r.found ?? rows.length,
      fetched: rows.length,
      young4,
      checked,
      shortlist,
      spikes,
      monetized,
      gambling,
      networks: nets.count,
      drops,
      brands,
      not_tier1: notTier1,
      gaming,
      other: rows.length - gaming,
      new: newCount,
    };
    ctx.log(
      `Готово: ${fmt(rows.length)} доменов, спайков ${fmt(spikes)}, с монетизацией ${fmt(monetized)}, сетей ${fmt(nets.count)}`,
    );
    return { finished: true, stats, progress: [rows.length, rows.length] };
  },
};

// ---------- расчеты ----------

// Страница, куда приходит больше всего трафика (если она на этом же сайте) — ее и проверяем
export function topPage(domain, url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const reg = dfs.registrableDomain(domain);
    return host === reg || host.endsWith('.' + reg) ? u.toString() : null;
  } catch {
    return null;
  }
}

export function parseDfsDate(s) {
  if (!s) return null;
  const iso = String(s).trim().replace(' +00:00', 'Z').replace(/ ([+-]\d\d:\d\d)$/, '$1').replace(' ', 'T');
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

export function trendMetrics(series) {
  const vals = (series || []).map((x) => Number(x[1]) || 0);
  const n = vals.length;
  const last = n ? vals[n - 1] : null;
  const prev = n > 1 ? vals[n - 2] : null;
  let growth = null;
  if (last !== null && prev !== null) {
    if (prev >= 100) growth = Math.round((last / prev) * 100) / 100;
    else if (last >= 1000) growth = 99;
  }
  const nz = vals.findIndex((v) => v > 0);
  if (nz < 0 || last === null) return { last, prev, growth, curve: null };
  const life = vals.slice(nz);
  const max = Math.max(...life);
  const before = life.slice(0, -1);
  let ups = 0;
  let flats = 0;
  let rises = 0;
  for (let i = 1; i < life.length; i++) {
    const a = life[i - 1];
    const b = life[i];
    if (a > 0 && b / a >= 1.6) ups++;
    if (a > 0 && Math.abs(b / a - 1) < 0.2) flats++;
    if (b > a) rises++;
  }
  let curve;
  if (max >= 1000 && last < 0.5 * max) curve = 'Падение';
  else if ((growth !== null && growth >= 3) || (before.length && last >= 3 * Math.max(...before))) curve = 'Взрыв';
  else if (life.length >= 2 && life[0] >= 0.5 * max) curve = 'Сразу высоко';
  else if (ups >= 2 && flats >= 1) curve = 'Лестница';
  else if (life.length >= 3 && last >= 1.5 * life[0] && rises / (life.length - 1) >= 0.6) curve = 'Плавный рост';
  else curve = 'Ровно';
  return { last, prev, growth, curve };
}

export function summarizeKeywords({ kws, total }) {
  const byUrl = new Map();
  let sum = 0;
  for (const k of kws) {
    const v = k.etv || 0;
    sum += v;
    if (k.url) byUrl.set(k.url, (byUrl.get(k.url) || 0) + v);
  }
  let topUrl = null;
  let topV = 0;
  for (const [u, v] of byUrl) {
    if (v > topV) {
      topV = v;
      topUrl = u;
    }
  }
  return {
    total,
    top_url: topUrl,
    top_url_pct: sum > 0 ? Math.round((topV / sum) * 100) : null,
    items: kws.slice(0, 200),
  };
}

function isGaming(x) {
  const words = x.domain.replace(/\.[a-z.]+$/, '').replace(/[-_.]+/g, ' ');
  if (GAMING_RE.test(words) || GAMING_RE.test(x.title || '')) return true;
  const items = (x.kw && x.kw.items) || [];
  let all = 0;
  let g = 0;
  for (const k of items) {
    const v = k.etv || 1;
    all += v;
    if (GAMING_RE.test(k.k || '')) g += v;
  }
  return all > 0 && g / all >= 0.3;
}

// Сети: общие сильные ID (аналитика, реклама, партнерские ID) объединяют сразу;
// слабые признаки (пара NS Cloudflare, общий хостинг, регистратор + день регистрации) — только если совпали два разных.
export function findNetworks(rows) {
  const parent = new Map(rows.map((r) => [r.domain, r.domain]));
  const find = (x) => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  const strong = new Map();
  const weak = new Map();
  const push = (m, k, d) => {
    if (!m.has(k)) m.set(k, new Set());
    m.get(k).add(d);
  };
  for (const r of rows) {
    for (const id of r.ids || []) push(strong, id.type + '|' + id.value, r.domain);
    const s = r.site || {};
    const ns = [...(s.ns || [])].sort();
    const cfns = ns.filter((x) => x.endsWith('.ns.cloudflare.com'));
    // Тип признака: cfns — пара NS Cloudflare (выдается на аккаунт), host — один и тот же хостинг (IP или свои NS),
    // reg — регистратор и день регистрации. IP и NS одного хостинга считаются одним признаком.
    if (cfns.length >= 2) push(weak, 'cfns|' + cfns.join(','), r.domain);
    else if (ns.length >= 2) push(weak, 'host|ns:' + ns.join(','), r.domain);
    for (const ip of s.ip || []) if (!isCloudflareIp(ip)) push(weak, 'host|ip:' + ip, r.domain);
    if (r.registrar && r.created) push(weak, 'reg|' + String(r.registrar).toLowerCase() + '|' + String(r.created).slice(0, 10), r.domain);
  }
  for (const ds of strong.values()) {
    const u = [...ds];
    if (u.length >= 2 && u.length <= 300) for (let i = 1; i < u.length; i++) union(u[0], u[i]);
  }
  const pairTypes = new Map();
  for (const [k, ds] of weak) {
    const u = [...ds].sort();
    if (u.length < 2 || u.length > 30) continue;
    const type = k.split('|')[0];
    for (let i = 0; i < u.length; i++) {
      for (let j = i + 1; j < u.length; j++) {
        const key = u[i] + ' ' + u[j];
        if (!pairTypes.has(key)) pairTypes.set(key, new Set());
        pairTypes.get(key).add(type);
      }
    }
  }
  for (const [key, types] of pairTypes) {
    if (types.size >= 2) {
      const [a, b] = key.split(' ');
      union(a, b);
    }
  }
  const groups = new Map();
  for (const r of rows) {
    const root = find(r.domain);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(r.domain);
  }
  const comps = [...groups.values()].filter((g) => g.length >= 2).sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
  const label = new Map();
  comps.forEach((g, i) => g.forEach((d) => label.set(d, `Сеть ${i + 1}`)));
  return { label, count: comps.length };
}
