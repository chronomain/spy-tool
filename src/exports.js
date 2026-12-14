// Выгрузки CSV в том же формате, что и демо-отчет (плюс несколько доп. колонок в конце).
import { TIER1, TIER1_BY_CODE } from './config.js';
import { all, parseJSON } from './db.js';

const RU = Object.fromEntries(TIER1.map((t) => [t.cc, t.name]));
const yes = (v) => (v === null || v === undefined ? '' : v ? 'да' : 'нет');
const round = (v, d = 0) => (v === null || v === undefined || v === '' ? '' : Math.round(Number(v) * 10 ** d) / 10 ** d);

function cell(v) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  // Защита от формул при открытии в Excel/Google Таблицах
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
  if (/[",\n\r;]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

export function toCsv(header, rows) {
  const lines = [header.join(',')];
  for (const r of rows) lines.push(header.map((h) => cell(r[h])).join(','));
  return '﻿' + lines.join('\n') + '\n';
}

function countryName(code) {
  if (code === null || code === undefined) return '';
  const t = TIER1_BY_CODE[Number(code)];
  return t ? t.name : String(code);
}

async function loadCands(db, runId) {
  const rows = await all(
    db,
    `SELECT c.*, s.first_at AS seen_at FROM cands c LEFT JOIN seen s ON s.domain = c.domain
     WHERE c.run_id = ?1 ORDER BY COALESCE(c.tier1_etv, c.total_etv, c.etv, 0) DESC, c.domain`,
    runId,
  );
  return rows.map((c) => ({
    ...c,
    hist: parseJSON(c.hist, []),
    geo: parseJSON(c.geo, {}),
    site: parseJSON(c.site, null),
    kw: parseJSON(c.kw, null),
    monet: parseJSON(c.monet, []),
    ids: parseJSON(c.ids, []),
    flags: parseJSON(c.flags, {}),
  }));
}

function topGeo(c) {
  let best = null;
  let bestV = 0;
  for (const t of TIER1) {
    const v = c.geo[t.cc] || 0;
    if (v > bestV) {
      bestV = v;
      best = t.cc;
    }
  }
  if (best) return RU[best];
  const items = (c.kw && c.kw.items) || [];
  const byLoc = {};
  for (const k of items) if (k.loc) byLoc[k.loc] = (byLoc[k.loc] || 0) + (k.etv || 0);
  const loc = Object.entries(byLoc).sort((a, b) => b[1] - a[1])[0];
  return loc ? countryName(loc[0]) : '';
}

function kwLang(c) {
  const items = (c.kw && c.kw.items) || [];
  const by = {};
  for (const k of items) if (k.lang) by[k.lang] = (by[k.lang] || 0) + (k.etv || 0);
  const top = Object.entries(by).sort((a, b) => b[1] - a[1])[0];
  return top ? top[0] : '';
}

// Слабые признаки владельца тоже выгружаем как ID: пара NS Cloudflare, IP, регистратор и день регистрации
export function signalsOf(c) {
  const out = (c.ids || []).map((x) => ({ type: x.type, value: x.value }));
  const s = c.site || {};
  const all = [...(s.ns || [])].sort();
  const ns = all.filter((x) => x.endsWith('.ns.cloudflare.com'));
  if (ns.length >= 2) out.push({ type: 'NS-пара Cloudflare', value: ns.map((x) => x.split('.')[0]).join(' + ') });
  else if (all.length >= 2) out.push({ type: 'NS', value: all.join(', ') });
  for (const ip of s.ip || []) if (!s.cf) out.push({ type: 'IP', value: ip });
  if (c.registrar && c.created) out.push({ type: 'Регистратор и день', value: `${c.registrar} · ${String(c.created).slice(0, 10)}` });
  return out;
}

export async function exportCsv(db, runId, name) {
  if (name === 'runs') {
    const runs = await all(db, `SELECT * FROM runs WHERE status = 'done' AND SUBSTR(id, 1, 1) = 'R' ORDER BY created_at`);
    const rows = runs.map((r) => {
      const st = parseJSON(r.stats, {}) || {};
      return {
        run_id: r.id,
        run_date: String(r.created_at).slice(0, 10),
        found: st.found,
        fresh: st.fetched,
        checked: st.checked,
        shortlist: st.shortlist,
        spikes: st.spikes,
        monetized: st.monetized,
        networks: st.networks,
        cost_usd: round(r.cost, 2),
        young4: st.young4,
        gambling: st.gambling,
        gaming: st.gaming,
        other: st.other,
        new: st.new,
      };
    });
    return toCsv(
      ['run_id', 'run_date', 'found', 'fresh', 'checked', 'shortlist', 'spikes', 'monetized', 'networks', 'cost_usd', 'young4', 'gambling', 'gaming', 'other', 'new'],
      rows,
    );
  }

  const cands = await loadCands(db, runId);

  if (name === 'candidates') {
    const rows = cands.map((c) => {
      const total = c.total_etv ?? c.etv;
      const f = c.flags || {};
      return {
        domain: c.domain,
        niche: '',
        cohort: c.cohort || '',
        format: '',
        curve: c.curve || '',
        lang: String(c.lang || kwLang(c) || '').split('-')[0].toUpperCase(),
        top_geo: topGeo(c),
        tier1_pct: total > 0 && c.tier1_etv !== null && c.tier1_etv !== undefined ? Math.round((c.tier1_etv / total) * 100) : '',
        registered: c.created ? String(c.created).slice(0, 10) : '',
        archive_first: c.archive_first || '',
        history: f.drop ? 'дроп' : 'чистый',
        age_days: f.age_days ?? '',
        first_seen: c.seen_at ? String(c.seen_at).slice(0, 10) : '',
        is_new: yes(c.is_new),
        traffic: round(total),
        tier1_traffic: round(c.tier1_etv),
        growth_30d: c.growth ?? '',
        kw_top10: c.pos_top10 ?? '',
        ref_domains: c.refs ?? '',
        pages: '',
        posts_week: '',
        top_page_pct: f.top_url_pct ?? '',
        days_to_top10: '',
        monetization: f.monet_main || '',
        gambling: f.site_ok ? yes(c.gambling) : '',
        network: c.network || '',
        spike: yes(c.spike),
        title: c.title || '',
        registrar: c.registrar || '',
        age_source: f.age_src === 'first_seen' ? 'первое появление в базе' : f.age_src === 'whois' ? 'WHOIS' : f.age_src === 'archive' ? 'веб-архив' : '',
        kw_total: c.kw_count ?? '',
        etv_last: round(c.etv_last),
        etv_prev: round(c.etv_prev),
        shortlist: yes(c.short),
        monetization_all: f.monet || '',
        site_status: c.site ? (c.site.status || 'нет ответа') : '',
        blocked: c.site ? yes(f.blocked) : '',
        redirect_to: f.redirect_to || '',
        drop_source: f.drop_src === 'first_seen' ? 'база видела раньше регистрации' : f.drop_src === 'archive' ? 'веб-архив' : '',
        brand_traffic: yes(f.brand),
        tier1_ok: f.t1_ok === undefined ? '' : yes(f.t1_ok),
        old_site: yes(f.old_site),
        segment: f.segment || '',
      };
    });
    return toCsv(
      [
        'domain', 'niche', 'cohort', 'format', 'curve', 'lang', 'top_geo', 'tier1_pct', 'registered', 'archive_first', 'history',
        'age_days', 'first_seen', 'is_new', 'traffic', 'tier1_traffic', 'growth_30d', 'kw_top10', 'ref_domains', 'pages',
        'posts_week', 'top_page_pct', 'days_to_top10', 'monetization', 'gambling', 'network', 'spike',
        'title', 'registrar', 'age_source', 'kw_total', 'etv_last', 'etv_prev', 'shortlist', 'monetization_all', 'site_status',
        'blocked', 'redirect_to', 'drop_source', 'brand_traffic', 'tier1_ok', 'old_site', 'segment',
      ],
      rows,
    );
  }

  if (name === 'history') {
    const rows = [];
    for (const c of cands) for (const [month, traffic] of c.hist || []) rows.push({ domain: c.domain, month, traffic });
    return toCsv(['domain', 'month', 'traffic'], rows);
  }

  if (name === 'keywords') {
    const rows = [];
    for (const c of cands) {
      for (const k of (c.kw && c.kw.items) || []) {
        rows.push({ domain: c.domain, keyword: k.k, country: countryName(k.loc), position: k.pos ?? '', volume: k.sv ?? '', traffic: k.etv ?? '', url: k.url || '', language: k.lang || '' });
      }
    }
    return toCsv(['domain', 'keyword', 'country', 'position', 'volume', 'traffic', 'url', 'language'], rows);
  }

  if (name === 'geo') {
    const rows = [];
    for (const c of cands) {
      const total = c.geo.ALL;
      if (!total) continue;
      let sum = 0;
      for (const t of TIER1) {
        const v = c.geo[t.cc] || 0;
        if (v <= 0) continue;
        const share = Math.round((v / total) * 100);
        sum += share;
        rows.push({ domain: c.domain, country: t.name, share, tier1: 'да', traffic: Math.round(v) });
      }
      const rest = Math.max(0, 100 - sum);
      if (rest > 0) rows.push({ domain: c.domain, country: 'Другие страны', share: rest, tier1: 'нет', traffic: Math.max(0, Math.round(total - (c.tier1_etv || 0))) });
    }
    return toCsv(['domain', 'country', 'share', 'tier1', 'traffic'], rows);
  }

  if (name === 'monet') {
    const rows = [];
    let i = 0;
    for (const c of cands) {
      for (const m of c.monet || []) {
        i++;
        rows.push({
          mid: 'M' + String(i).padStart(3, '0'),
          domain: c.domain,
          placement: 'Главная',
          kind: m.el,
          via: m.via || '',
          target: m.cat,
          partner: m.partner || m.host || '',
          host: m.host || '',
          text: m.text || '',
        });
      }
    }
    return toCsv(['mid', 'domain', 'placement', 'kind', 'via', 'target', 'partner', 'host', 'text'], rows);
  }

  if (name === 'ids') {
    const per = cands.map((c) => ({ domain: c.domain, sig: signalsOf(c) }));
    const owners = new Map();
    for (const x of per) {
      for (const s of x.sig) {
        const k = s.type + '|' + s.value;
        if (!owners.has(k)) owners.set(k, new Set());
        owners.get(k).add(x.domain);
      }
    }
    const rows = [];
    let i = 0;
    for (const x of per) {
      for (const s of x.sig) {
        i++;
        const set = owners.get(s.type + '|' + s.value);
        rows.push({
          iid: 'I' + String(i).padStart(3, '0'),
          domain: x.domain,
          id_type: s.type,
          id_value: s.value,
          shared_with: set.size - 1,
          shared_domains: [...set].filter((d) => d !== x.domain).slice(0, 20).join(' '),
        });
      }
    }
    return toCsv(['iid', 'domain', 'id_type', 'id_value', 'shared_with', 'shared_domains'], rows);
  }

  return null;
}

export const EXPORTS = ['candidates', 'history', 'keywords', 'geo', 'monet', 'ids'];
