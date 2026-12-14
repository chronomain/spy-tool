// Шпион: воркер Cloudflare. Отдает страницу, API и раз в минуту продолжает начатые срезы.
import UI from './ui.html';
import { DEFAULTS, PRESETS, TIER1, estimateRun } from './config.js';
import { ensureSchema, all, first, parseJSON } from './db.js';
import { dfsBalance } from './dfs.js';
import { createRun, getRun, listRuns, step, setStatus, deleteRun, normalizeParams, STAGE_NAMES, UserError } from './pipeline.js';
import { exportCsv, signalsOf, EXPORTS } from './exports.js';

const COOKIE = 'spy_session';
const SESSION_DAYS = 30;
const enc = new TextEncoder();

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

function b64url(buf) {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hmac(key, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}

async function safeEqual(a, b) {
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(String(a))), crypto.subtle.digest('SHA-256', enc.encode(String(b)))]);
  const u = new Uint8Array(x);
  const v = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

const sessionKey = (env) => `spy-session:${env.SESSION_SECRET || ''}:${env.APP_PASSWORD}`;

async function makeSession(env) {
  const exp = String(Date.now() + SESSION_DAYS * 864e5);
  return `${exp}.${await hmac(sessionKey(env), exp)}`;
}

async function isAuthed(req, env) {
  if (!env.APP_PASSWORD) return false;
  const c = req.headers.get('Cookie') || '';
  const m = c.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) return false;
  const [exp, sig] = m[1].split('.');
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  return safeEqual(sig, await hmac(sessionKey(env), exp));
}

function cookie(value, maxAge) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

async function readBody(req) {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

function compactCand(c) {
  const flags = parseJSON(c.flags, {}) || {};
  return {
    d: c.domain,
    created: c.created ? String(c.created).slice(0, 10) : null,
    age: flags.age_days ?? null,
    age_src: flags.age_src || null,
    etv: c.total_etv ?? c.etv,
    t1: c.tier1_etv,
    g: c.growth,
    last: c.etv_last,
    curve: c.curve,
    cohort: c.cohort,
    monet: flags.monet_main || null,
    monet_all: flags.monet || null,
    gambling: c.gambling,
    net: c.network,
    spike: c.spike,
    short: c.short,
    is_new: c.is_new,
    drop: flags.drop ? 1 : 0,
    young4: flags.young4 ? 1 : 0,
    blocked: flags.blocked ? 1 : 0,
    redirect: flags.redirect_to || null,
    top10: c.pos_top10,
    kw: c.kw_count,
    refs: c.refs,
    title: c.title,
    lang: c.lang,
    checked: c.site ? 1 : 0,
    site_ok: flags.site_ok ? 1 : 0,
    brand: flags.brand ? 1 : 0,
    t1_ok: flags.t1_ok === false ? 0 : 1,
    old: flags.old_site ? 1 : 0,
    seg: flags.segment || null,
  };
}

async function domainCard(db, runId, domain) {
  const c = await first(
    db,
    `SELECT c.*, s.first_at AS seen_at, s.first_run AS seen_run FROM cands c LEFT JOIN seen s ON s.domain = c.domain
     WHERE c.run_id = ?1 AND c.domain = ?2`,
    runId,
    domain,
  );
  if (!c) return null;
  const card = {
    ...c,
    hist: parseJSON(c.hist, []),
    geo: parseJSON(c.geo, {}),
    site: parseJSON(c.site, null),
    kw: parseJSON(c.kw, null),
    monet: parseJSON(c.monet, []),
    ids: parseJSON(c.ids, []),
    flags: parseJSON(c.flags, {}),
  };
  // С кем из этого же среза совпадают ID и другие следы владельца
  const sig = signalsOf(card);
  const others = await all(
    db,
    `SELECT domain, created, registrar, ids,
            json_object('ns', json(json_extract(site, '$.ns')), 'ip', json(json_extract(site, '$.ip')), 'cf', json_extract(site, '$.cf')) AS site
     FROM cands WHERE run_id = ?1 AND domain <> ?2`,
    runId,
    domain,
  );
  const shared = sig.map((s) => ({ ...s, with: [] }));
  for (const o of others) {
    const os = signalsOf({ ...o, ids: parseJSON(o.ids, []), site: parseJSON(o.site, null) });
    for (const s of shared) if (os.some((x) => x.type === s.type && x.value === s.value)) s.with.push(o.domain);
  }
  card.signals = shared.map((s) => ({ ...s, with: s.with.slice(0, 30), with_count: s.with.length }));
  return card;
}

async function handleApi(req, env, url) {
  const path = url.pathname;
  const method = req.method;

  if (path === '/api/login' && method === 'POST') {
    if (!env.APP_PASSWORD) return json({ error: 'Не задан секрет APP_PASSWORD' }, 503);
    const body = await readBody(req);
    if (!(await safeEqual(body.password || '', env.APP_PASSWORD))) {
      await new Promise((r) => setTimeout(r, 700));
      return json({ error: 'Неверный пароль' }, 401);
    }
    return json({ ok: true }, 200, { 'Set-Cookie': cookie(await makeSession(env), SESSION_DAYS * 86400) });
  }
  if (path === '/api/logout' && method === 'POST') return json({ ok: true }, 200, { 'Set-Cookie': cookie('', 0) });

  if (!env.APP_PASSWORD) return json({ error: 'setup', setup: setupState(env) }, 503);
  if (!(await isAuthed(req, env))) return json({ error: 'auth' }, 401);
  if (!env.DB) return json({ error: 'setup', setup: setupState(env) }, 503);
  await ensureSchema(env.DB);
  const db = env.DB;

  if (path === '/api/state' && method === 'GET') {
    let balance = null;
    if (env.DATAFORSEO_LOGIN && env.DATAFORSEO_PASSWORD && url.searchParams.get('balance') !== '0') {
      balance = await dfsBalance(env).catch(() => null);
    }
    return json({
      ok: true,
      setup: setupState(env),
      balance,
      runs: await listRuns(db),
      defaults: DEFAULTS,
      presets: PRESETS,
      tier1: TIER1,
      stages: STAGE_NAMES,
    });
  }

  if (path === '/api/estimate' && method === 'POST') {
    const p = normalizeParams(await readBody(req));
    return json({ estimate: estimateRun(p), params: p });
  }

  if (path === '/api/runs' && method === 'POST') {
    const body = await readBody(req);
    const r = await createRun(env, { ...body, mode: 'scan' });
    return json({ run: r });
  }

  if (path === '/api/check' && method === 'POST') {
    const body = await readBody(req);
    const r = await createRun(env, {
      mode: 'check',
      domain: body.domain,
      tier1: body.tier1 !== false,
      siteCheck: true,
      wayback: true,
      keywordsLimit: 100,
      budget: body.budget || 1,
    });
    return json({ run: r });
  }

  if (path === '/api/export/runs.csv' && method === 'GET') {
    return csvResponse(await exportCsv(db, null, 'runs'), 'runs.csv');
  }

  const m = path.match(/^\/api\/runs\/([A-Z]\d+)(?:\/(.*))?$/);
  if (m) {
    const id = m[1];
    const rest = m[2] || '';
    if (rest === '' && method === 'GET') {
      const r = await getRun(db, id);
      return r ? json({ run: r }) : json({ error: 'Запуск не найден' }, 404);
    }
    if (rest === 'step' && method === 'POST') return json(await step(env, id));
    if (rest === 'stop' && method === 'POST') return json({ run: await setStatus(db, id, 'stopped') });
    if (rest === 'resume' && method === 'POST') return json({ run: await setStatus(db, id, 'running') });
    if (rest === 'delete' && method === 'POST') {
      await deleteRun(db, id);
      return json({ ok: true });
    }
    if (rest === 'cands' && method === 'GET') {
      const rows = await all(
        db,
        `SELECT domain, created, etv, total_etv, tier1_etv, growth, etv_last, curve, cohort, flags, gambling, network, spike, short,
                is_new, pos_top10, kw_count, refs, title, lang, site IS NOT NULL AS site
         FROM cands WHERE run_id = ?1 ORDER BY COALESCE(tier1_etv, total_etv, etv, 0) DESC, domain`,
        id,
      );
      return json({ rows: rows.map((c) => compactCand({ ...c, site: c.site ? 1 : null })) });
    }
    const dm = rest.match(/^domain\/([a-z0-9.-]+)$/i);
    if (dm && method === 'GET') {
      const card = await domainCard(db, id, dm[1].toLowerCase());
      return card ? json({ card }) : json({ error: 'Домен не найден в этом запуске' }, 404);
    }
    const em = rest.match(/^export\/([a-z]+)\.csv$/);
    if (em && method === 'GET' && EXPORTS.includes(em[1])) {
      return csvResponse(await exportCsv(db, id, em[1]), `${id}-${em[1]}.csv`);
    }
  }
  return json({ error: 'Не найдено' }, 404);
}

function csvResponse(text, filename) {
  return new Response(text, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
}

function setupState(env) {
  return {
    password: Boolean(env.APP_PASSWORD),
    db: Boolean(env.DB),
    dataforseo: Boolean(env.DATAFORSEO_LOGIN && env.DATAFORSEO_PASSWORD),
  };
}

export async function cronTick(env, budgetMs = 45_000) {
  if (!env.DB) return;
  await ensureSchema(env.DB);
  const t0 = Date.now();
  while (Date.now() - t0 < budgetMs) {
    const r = await first(env.DB, `SELECT id FROM runs WHERE status = 'running' AND lock_until < ?1 ORDER BY created_at LIMIT 1`, Date.now());
    if (!r) break;
    const res = await step(env, r.id);
    if (res.busy) break;
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith('/api/')) return await handleApi(req, env, url);
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return new Response(UI, {
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Frame-Options': 'DENY',
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy':
              "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
          },
        });
      }
      if (url.pathname === '/robots.txt') return new Response('User-agent: *\nDisallow: /\n', { headers: { 'Content-Type': 'text/plain' } });
      return new Response('Not found', { status: 404 });
    } catch (e) {
      if (e instanceof UserError) return json({ error: e.message }, 400);
      return json({ error: 'Ошибка сервера: ' + ((e && e.message) || e) }, 500);
    }
  },

  // Крон: продолжает начатые срезы. Ждем прямо здесь, чтобы вызов жил, пока идет работа (до ~45 с).
  async scheduled(event, env) {
    await cronTick(env);
  },
};
