// Клиент DataForSEO: один Live-запрос = одна задача. Возвращает результат и списанную стоимость.

const API = 'https://api.dataforseo.com/v3/';
const EMPTY_CODES = new Set([40102]); // «нет результатов» — не ошибка

function authHeader(env) {
  if (!env.DATAFORSEO_LOGIN || !env.DATAFORSEO_PASSWORD) {
    const e = new DfsError('Не заданы секреты DATAFORSEO_LOGIN и DATAFORSEO_PASSWORD', 0, 0);
    e.message = 'Не заданы секреты DATAFORSEO_LOGIN и DATAFORSEO_PASSWORD: добавьте их в настройках воркера (Settings → Variables and Secrets)';
    e.fatal = true;
    throw e;
  }
  return 'Basic ' + btoa(`${env.DATAFORSEO_LOGIN}:${env.DATAFORSEO_PASSWORD}`);
}

export class DfsError extends Error {
  constructor(message, code, cost) {
    super(explain(Number(code), message));
    this.code = code;
    this.cost = cost || 0;
  }
}

// Подсказки к частым ошибкам доступа и оплаты
function explain(code, message) {
  if (code === 401 || (code >= 40100 && code < 40200 && code !== 40102)) {
    return `${message}. Проверьте секреты DATAFORSEO_LOGIN и DATAFORSEO_PASSWORD: нужны API-логин и API-пароль из раздела API Access, а не пароль от кабинета`;
  }
  if (code === 402 || (code >= 40200 && code < 40300 && code !== 40202)) {
    return `${message}. Похоже, на балансе DataForSEO не хватает денег или API не активирован`;
  }
  return message;
}

const base = (env) => env.DATAFORSEO_BASE || API; // DATAFORSEO_BASE нужен только для локальных тестов

export async function dfsPost(env, path, task) {
  const res = await fetch(base(env) + path, {
    method: 'POST',
    headers: { Authorization: authHeader(env), 'Content-Type': 'application/json' },
    body: JSON.stringify([task]),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!body) throw new DfsError(`DataForSEO: HTTP ${res.status}, пустой ответ`, res.status, 0);
  if (body.status_code !== 20000) {
    throw new DfsError(`DataForSEO ${body.status_code}: ${body.status_message || 'ошибка'}`, body.status_code, +body.cost || 0);
  }
  const t = (body.tasks || [])[0];
  const cost = +body.cost || (t && +t.cost) || 0;
  if (!t) throw new DfsError('DataForSEO: в ответе нет задачи', 0, cost);
  if (EMPTY_CODES.has(t.status_code)) return { result: [], cost };
  if (t.status_code !== 20000) {
    throw new DfsError(`DataForSEO ${t.status_code}: ${t.status_message || 'ошибка задачи'}`, t.status_code, cost);
  }
  return { result: t.result || [], cost };
}

// Баланс аккаунта (запрос бесплатный)
export async function dfsBalance(env) {
  const res = await fetch(base(env) + 'appendix/user_data', { headers: { Authorization: authHeader(env) } });
  const body = await res.json().catch(() => null);
  const r = body && body.tasks && body.tasks[0] && body.tasks[0].result && body.tasks[0].result[0];
  if (!r) return null;
  const money = r.money || {};
  return { balance: money.balance ?? null, login: r.login || null };
}

// ---------- обертки над нужными методами ----------

export function cleanDomain(input) {
  let s = String(input || '').trim().toLowerCase();
  s = s.replace(/^[a-z]+:\/\//, '').replace(/^www\./, '');
  s = s.split(/[/?#:]/)[0];
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(s) && !/^xn--/.test(s)) return null;
  return s;
}

// Двухуровневые суффиксы, под которыми регистрируют домены (co.uk, com.au и т. п.)
const MULTI_SUFFIX = new Set([
  'co.uk', 'org.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk', 'ac.uk', 'gov.uk',
  'com.au', 'net.au', 'org.au', 'id.au', 'asn.au',
  'co.nz', 'net.nz', 'org.nz', 'geek.nz', 'kiwi.nz',
  'co.za', 'com.br', 'com.mx', 'com.ar', 'com.co', 'com.tr', 'com.cn', 'com.tw', 'com.hk', 'com.sg', 'com.my',
  'co.jp', 'ne.jp', 'or.jp', 'co.kr', 'co.in', 'co.il', 'com.ua', 'com.pl', 'co.at', 'or.at',
]);

// Регистрируемый домен: forever.wowfun.fyi → wowfun.fyi, shop.example.co.uk → example.co.uk
export function registrableDomain(host) {
  const parts = String(host || '').toLowerCase().split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const last2 = parts.slice(-2).join('.');
  return MULTI_SUFFIX.has(last2) ? parts.slice(-3).join('.') : last2;
}

// Фильтры DataForSEO собираются парами: [[a, "and", b], "and", c]. Плоский список из 5+ элементов
// живой API через MCP не принял, вложенный — принял.
export function andAll(conds) {
  const list = conds.filter(Boolean);
  if (!list.length) return [];
  return list.slice(1).reduce((acc, c) => [acc, 'and', c], list[0]);
}

const dfsDate = (t) => new Date(t).toISOString().slice(0, 10) + ' 00:00:00 +00:00';

// Условия поиска доменов в WHOIS-базе.
// since: поле даты ('created_datetime' или 'first_seen'), days: возраст; etv: [от, до); остальное — по желанию.
export function discoverFilters({ field = 'created_datetime', days, etvLo, etvHi, minKw, tlds, now = Date.now() }) {
  const conds = [[field, '>', dfsDate(now - days * 864e5)]];
  if (etvLo !== undefined && etvLo !== null) conds.push(['metrics.organic.etv', '>=', etvLo]);
  if (etvHi !== undefined && etvHi !== null) conds.push(['metrics.organic.etv', '<', etvHi]);
  if (minKw) conds.push(['metrics.organic.count', '>=', minKw]);
  if (tlds && tlds.length) conds.push(['tld', 'in', tlds]);
  return andAll(conds);
}

export function mapWhois(item) {
  const o = (item.metrics && item.metrics.organic) || {};
  const b = item.backlinks_info || {};
  return {
    domain: item.domain,
    created: item.created_datetime || null,
    registrar: item.registrar || null,
    first_seen: item.first_seen || null,
    etv: o.etv ?? null,
    kw_count: o.count ?? null,
    pos_top10: (o.pos_1 || 0) + (o.pos_2_3 || 0) + (o.pos_4_10 || 0),
    refs: b.referring_domains ?? null,
    backlinks: b.backlinks ?? null,
  };
}

export async function whoisSearch(env, { limit, offset, filters, orderBy = 'metrics.organic.etv,desc' }) {
  return dfsPost(env, 'domain_analytics/whois/overview/live', {
    limit,
    offset,
    filters,
    order_by: [orderBy],
  });
}

export async function whoisOne(env, domain) {
  const { result, cost } = await dfsPost(env, 'domain_analytics/whois/overview/live', {
    limit: 1,
    filters: [['domain', '=', domain]],
  });
  const item = result[0] && result[0].items && result[0].items[0];
  return { item: item ? mapWhois(item) : null, cost };
}

export function monthsAgoISO(n, now = new Date()) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, 1));
  return d.toISOString().slice(0, 10);
}

// История органики по месяцам для пачки доменов: { domain: [[YYYY-MM, etv], ...] }
export async function historyBulk(env, domains, months = 12) {
  const { result, cost } = await dfsPost(env, 'dataforseo_labs/google/historical_bulk_traffic_estimation/live', {
    targets: domains,
    date_from: monthsAgoISO(months),
    item_types: ['organic'],
  });
  const out = {};
  for (const r of result) {
    for (const it of r.items || []) {
      const arr = ((it.metrics && it.metrics.organic) || [])
        .filter((m) => m && m.year && m.month)
        .map((m) => [`${m.year}-${String(m.month).padStart(2, '0')}`, Math.round(+m.etv || 0)])
        .sort((a, b) => a[0].localeCompare(b[0]));
      out[String(it.target).toLowerCase()] = arr;
    }
  }
  return { hist: out, cost };
}

// Текущая оценка органики для пачки доменов в одной стране (или во всех, если code = null)
export async function trafficBulk(env, domains, code) {
  const task = { targets: domains, item_types: ['organic'] };
  if (code) task.location_code = code;
  const { result, cost } = await dfsPost(env, 'dataforseo_labs/google/bulk_traffic_estimation/live', task);
  const out = {};
  for (const r of result) {
    for (const it of r.items || []) {
      out[String(it.target).toLowerCase()] = Math.round(+((it.metrics && it.metrics.organic && it.metrics.organic.etv) || 0));
    }
  }
  return { etv: out, cost };
}

// Запросы, по которым ранжируется домен (по всем странам), самые трафиковые сверху
export async function rankedKeywords(env, domain, limit = 50) {
  const { result, cost } = await dfsPost(env, 'dataforseo_labs/google/ranked_keywords/live', {
    target: domain,
    limit,
    item_types: ['organic'],
    order_by: ['ranked_serp_element.serp_item.etv,desc'],
  });
  const r = result[0] || {};
  const kws = (r.items || []).map((it) => {
    const kd = it.keyword_data || {};
    const si = (it.ranked_serp_element && it.ranked_serp_element.serp_item) || {};
    return {
      k: kd.keyword,
      sv: (kd.keyword_info && kd.keyword_info.search_volume) ?? null,
      pos: si.rank_group ?? null,
      etv: si.etv != null ? Math.round(si.etv) : null,
      url: si.url || null,
      rel: si.relative_url || null,
      loc: kd.location_code ?? null,
      lang: kd.language_code ?? null,
    };
  });
  return { kws, total: r.total_count ?? null, cost };
}
