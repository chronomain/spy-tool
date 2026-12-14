// Проверка сайта без браузера: главная страница, ссылки, скрипты, ID, DNS, веб-архив.
import {
  AD_NETWORKS, AFF_PARAM_RE, AMAZON_TAG_RE, CLOAK_PATH_RE, GAMBLING_RE, BETTING_RE, ID_PATTERNS, PARKED_RE, UA,
} from './config.js';
import { registrableDomain } from './dfs.js';

const MAX_HTML = 1_500_000;
const PAGE_TIMEOUT = 9000;
const SIDE_TIMEOUT = 6000;

// Известные бренды казино и букмекеров, которых не ловят общие слова
const GAMBLING_BRANDS = /(^|\.)(bet365|1xbet|22bet|betway|betfair|betsson|betano|betsafe|betvictor|betfred|bwin|unibet|roobet|stake|rollbit|mostbet|melbet|parimatch|ggbet|leovegas|mrgreen|williamhill|paddypower|skybet|ladbrokes|coral|tipico|interwetten|casumo|rizk|comeon|vavada|pinup|pin-up|888(casino|sport|poker)?|pokerstars|partypoker|draftkings|fanduel|betmgm|caesars|pointsbet|bovada|ignitioncasino|jackpotcity|spinpalace|royalvegas|playojo|wildz|wheelz|vulkan|joycasino|bc\.game|bcgame|duelbits|gamdom|csgoempire|csgoroll|hellcase|skinclub|clash\.gg|key-drop|keydrop|bloodycase|farmskins|daddyskins|skinsmonkey|thunderpick|cloudbet|sportsbet|gg\.bet|esportsbet|lootbet)(\.|$)/i;

const CF_RANGES = [
  ['173.245.48.0', 20], ['103.21.244.0', 22], ['103.22.200.0', 22], ['103.31.4.0', 22], ['141.101.64.0', 18],
  ['108.162.192.0', 18], ['190.93.240.0', 20], ['188.114.96.0', 20], ['197.234.240.0', 22], ['198.41.128.0', 17],
  ['162.158.0.0', 15], ['104.16.0.0', 13], ['104.24.0.0', 14], ['172.64.0.0', 13], ['131.0.72.0', 22],
];

function ipToInt(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((x) => !(x >= 0 && x <= 255))) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

export function isCloudflareIp(ip) {
  const n = ipToInt(ip);
  if (n === null) return false;
  return CF_RANGES.some(([base, bits]) => {
    const b = ipToInt(base);
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((n & mask) >>> 0) === ((b & mask) >>> 0);
  });
}

async function readCapped(res, cap = MAX_HTML) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const dec = new TextDecoder('utf-8', { fatal: false });
  let out = '';
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    out += dec.decode(value, { stream: true });
    if (size >= cap) {
      try {
        await reader.cancel();
      } catch {}
      break;
    }
  }
  return out + dec.decode();
}

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? (m[1] ?? m[2] ?? m[3] ?? '').trim() : null;
}

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function textOf(html, max = 90) {
  return decodeEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, max);
}

export function hostOf(u) {
  try {
    return new URL(u).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

function sameSite(host, domain) {
  return host === domain || host.endsWith('.' + domain);
}

// Разбор HTML: заголовок, язык, ссылки, iframe, скрипты, ID
export function parseHtml(html, baseUrl) {
  const head = html.slice(0, 200_000);
  const titleM = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const htmlTag = head.match(/<html\b[^>]*>/i);
  const genTag = head.match(/<meta\b[^>]*name\s*=\s*["']generator["'][^>]*>/i);
  const out = {
    title: titleM ? textOf(titleM[1], 160) : null,
    lang: htmlTag ? (attr(htmlTag[0], 'lang') || '').toLowerCase().slice(0, 10) || null : null,
    generator: genTag ? (attr(genTag[0], 'content') || '').slice(0, 60) || null : null,
    links: [],
    frames: [],
    scripts: [],
    ids: [],
    refresh: null,
  };
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  let n = 0;
  while ((m = re.exec(html)) && n < 4000) {
    n++;
    const tag = m[1];
    const raw = attr(tag, 'href');
    if (!raw || /^(#|mailto:|tel:|javascript:|data:)/i.test(raw)) continue;
    let abs;
    try {
      abs = new URL(decodeEntities(raw), baseUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:/i.test(abs)) continue;
    out.links.push({
      url: abs,
      text: textOf(m[2]),
      img: /<img\b/i.test(m[2]),
      rel: (attr(tag, 'rel') || '').toLowerCase(),
    });
  }
  const fre = /<iframe\b[^>]*>/gi;
  while ((m = fre.exec(html))) {
    const src = attr(m[0], 'src');
    if (src) {
      try {
        out.frames.push(new URL(decodeEntities(src), baseUrl).toString());
      } catch {}
    }
  }
  const sre = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
  while ((m = sre.exec(html))) {
    try {
      out.scripts.push(new URL(decodeEntities(m[1]), baseUrl).toString());
    } catch {}
  }
  const seen = new Set();
  for (const p of ID_PATTERNS) {
    p.re.lastIndex = 0;
    let im;
    while ((im = p.re.exec(html))) {
      const key = p.type + '|' + im[1];
      if (seen.has(key)) continue;
      seen.add(key);
      out.ids.push({ type: p.type, value: im[1] });
    }
  }
  const meta = head.match(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/i);
  if (meta) {
    const c = attr(meta[0], 'content') || '';
    const u = c.match(/url\s*=\s*['"]?([^'";]+)/i);
    if (u) {
      try {
        out.refresh = new URL(decodeEntities(u[1].trim()), baseUrl).toString();
      } catch {}
    }
  }
  return out;
}

function isGambling(url, text) {
  const host = hostOf(url) || '';
  return GAMBLING_RE.test(url) || GAMBLING_RE.test(text || '') || GAMBLING_BRANDS.test(host);
}

function gamblingKind(url, text) {
  return BETTING_RE.test(url) || BETTING_RE.test(text || '') ? 'Беттинг' : 'Казино';
}

// Классификация внешней ссылки: что это за монетизация.
// cat — категория (Казино, Беттинг, Партнерки, Спонсорские), via — как устроена ссылка
export function classifyLink(url, text, rel) {
  const host = hostOf(url);
  if (!host) return null;
  const amz = url.match(AMAZON_TAG_RE);
  const aff = url.match(AFF_PARAM_RE);
  let partner = null;
  if (amz) partner = `amazon:tag=${amz[1]}`;
  else if (aff) {
    let v = aff[2];
    try {
      v = decodeURIComponent(v);
    } catch {}
    partner = `${host}:${aff[1].toLowerCase()}=${v.slice(0, 60)}`;
  }
  if (isGambling(url, text)) return { cat: gamblingKind(url, text), via: partner ? 'реф-параметр' : 'прямая ссылка', host, partner };
  if (amz) return { cat: 'Партнерки', via: 'Amazon', host, partner };
  if (aff) return { cat: 'Партнерки', via: 'реф-параметр', host, partner };
  if (/\bsponsored\b/.test(rel || '')) return { cat: 'Спонсорские', via: 'rel=sponsored', host, partner: null };
  return null;
}

// Пройти редиректы ссылки-клоаки, не уходя дальше 3 шагов
export async function resolveRedirects(url, hops = 3) {
  let cur = url;
  for (let i = 0; i < hops; i++) {
    let res;
    try {
      res = await fetch(cur, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': UA, Accept: 'text/html' },
        signal: AbortSignal.timeout(SIDE_TIMEOUT),
      });
    } catch {
      return cur === url ? null : cur;
    }
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      try {
        await res.body?.cancel();
      } catch {}
      try {
        cur = new URL(loc, cur).toString();
      } catch {
        return cur;
      }
      continue;
    }
    if (res.status === 200) {
      const body = (await readCapped(res, 60_000)) || '';
      const p = parseHtml(body, cur);
      const js = body.match(/(?:location\.(?:href|replace)\s*(?:=|\()\s*|window\.open\(\s*)["']([^"']+)["']/i);
      const next = p.refresh || (js ? new URL(js[1], cur).toString() : null);
      if (next && next !== cur) {
        cur = next;
        continue;
      }
    } else {
      try {
        await res.body?.cancel();
      } catch {}
    }
    return cur;
  }
  return cur;
}

export async function dnsLookup(name, type) {
  try {
    const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, {
      headers: { Accept: 'application/dns-json' },
      signal: AbortSignal.timeout(SIDE_TIMEOUT),
    });
    const j = await res.json();
    return (j.Answer || [])
      .filter((a) => (type === 'NS' ? a.type === 2 : a.type === 1))
      .map((a) => String(a.data).toLowerCase().replace(/\.$/, ''));
  } catch {
    return null;
  }
}

export async function waybackFirst(domain) {
  try {
    const res = await fetch(
      `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(domain)}&output=json&limit=1&fl=timestamp`,
      { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(SIDE_TIMEOUT) },
    );
    if (!res.ok) return null;
    const j = await res.json();
    const ts = j && j[1] && j[1][0];
    if (!ts || ts.length < 8) return null;
    return `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}`;
  } catch {
    return null;
  }
}

async function fetchHome(domain, page) {
  let lastErr = null;
  const urls = [page, `https://${domain}/`, `http://${domain}/`].filter(Boolean);
  for (const url of [...new Set(urls)]) {
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en,de;q=0.8' },
        signal: AbortSignal.timeout(PAGE_TIMEOUT),
      });
      const type = res.headers.get('content-type') || '';
      const html = /html|text\/plain|^$/i.test(type) ? await readCapped(res) : '';
      if (!/html/i.test(type) && !html) {
        try {
          await res.body?.cancel();
        } catch {}
      }
      return { status: res.status, finalUrl: res.url || url, html, server: res.headers.get('server') };
    } catch (e) {
      lastErr = e;
    }
  }
  return { status: 0, finalUrl: null, html: '', error: String((lastErr && lastErr.message) || lastErr || 'ошибка') };
}

// Главная функция: вернет сводку по сайту для базы
// page — страница, которую стоит проверить вместо главной (самая трафиковая).
// domain может быть поддоменом: NS и веб-архив смотрим у регистрируемого домена, IP — у хоста сайта.
export async function checkSite(domain, { wayback = true, maxCloaked = 3, page = null } = {}) {
  const zone = registrableDomain(domain);
  const pageHost = (page && hostOf(page)) || domain;
  const [home, ns, a, archive] = await Promise.all([
    fetchHome(domain, page),
    dnsLookup(zone, 'NS'),
    dnsLookup(pageHost, 'A'),
    wayback ? waybackFirst(zone) : Promise.resolve(null),
  ]);
  const site = {
    checked_at: new Date().toISOString(),
    page: home.finalUrl || page || null,
    status: home.status,
    error: home.error || null,
    final_url: home.finalUrl,
    redirect_to: null,
    title: null,
    lang: null,
    generator: null,
    parked: false,
    blocked: false,
    ns: ns || [],
    ip: a || [],
    cf: false,
    ads: [],
    monet: [],
    ids: [],
    out_hosts: 0,
    archive_first: archive,
  };
  site.cf = site.ns.some((x) => x.endsWith('.ns.cloudflare.com')) || site.ip.some(isCloudflareIp);
  const finalHost = home.finalUrl ? hostOf(home.finalUrl) : null;
  if (finalHost && !sameSite(finalHost, zone) && !sameSite(zone, finalHost)) site.redirect_to = finalHost;
  if (home.status === 403 || home.status === 503 || home.status === 429) site.blocked = true;
  const html = home.html || '';
  if (!html) return site;
  if (/cf-chl|challenge-platform|Just a moment\.\.\./i.test(html.slice(0, 30000))) site.blocked = true;

  const p = parseHtml(html, home.finalUrl || page || `https://${domain}/`);
  site.title = p.title;
  site.lang = p.lang;
  site.generator = p.generator;
  site.parked = PARKED_RE.test(html.slice(0, 100_000)) && p.links.length < 40;
  site.ids = p.ids;

  // Рекламные сети: по скриптам и по коду страницы
  const scriptBlob = p.scripts.join(' ') + ' ' + html.slice(0, 600_000);
  for (const n of AD_NETWORKS) if (n.re.test(scriptBlob)) site.ads.push(n.name);
  for (const name of site.ads) {
    site.monet.push({ el: 'Скрипт', cat: 'Реклама', via: name, host: null, partner: null, text: null });
  }

  const own = (h) => sameSite(h, zone) || (finalHost && sameSite(h, finalHost));
  const outHosts = new Set();
  const cloaked = new Map();
  const seenMon = new Set();
  const pushMon = (row) => {
    const key = [row.cat, row.host, row.partner].join('|');
    if (seenMon.has(key) || site.monet.length >= 40) return;
    seenMon.add(key);
    site.monet.push(row);
  };

  for (const l of p.links) {
    const h = hostOf(l.url);
    if (!h) continue;
    if (own(h)) {
      let path = '/';
      try {
        path = new URL(l.url).pathname;
      } catch {}
      if (CLOAK_PATH_RE.test(path) && !cloaked.has(path)) cloaked.set(path, l);
      continue;
    }
    outHosts.add(h);
    const c = classifyLink(l.url, l.text, l.rel);
    if (c) pushMon({ el: l.img ? 'Баннер' : 'Ссылка', cat: c.cat, via: c.via, host: c.host, partner: c.partner, text: l.text || null });
  }
  for (const f of p.frames) {
    const h = hostOf(f);
    if (!h || own(h)) continue;
    const c = classifyLink(f, '', '');
    if (c) pushMon({ el: 'Iframe', cat: c.cat, via: c.via, host: c.host, partner: c.partner, text: null });
  }
  site.out_hosts = outHosts.size;

  // Ссылки-клоаки вида /go/brand: проверяем, куда ведут
  const toResolve = [...cloaked.values()].slice(0, maxCloaked);
  const resolved = await Promise.all(toResolve.map((l) => resolveRedirects(l.url)));
  toResolve.forEach((l, i) => {
    const dest = resolved[i];
    const h = dest ? hostOf(dest) : null;
    if (!h || own(h)) return;
    const c = classifyLink(dest, l.text, l.rel) || { cat: 'Партнерки', host: h, partner: null };
    let seg = 'go';
    try {
      seg = new URL(l.url).pathname.split('/')[1] || 'go';
    } catch {}
    pushMon({ el: l.img ? 'Баннер' : 'Ссылка', cat: c.cat, via: `/${seg}/ → ${h}`, host: c.host, partner: c.partner, text: l.text || null });
  });

  // Партнерские ID тоже считаем следами владельца
  for (const m of site.monet) {
    if (m.partner && !site.ids.some((x) => x.value === m.partner)) site.ids.push({ type: 'Партнерский ID', value: m.partner });
  }
  return site;
}

// Сводка монетизации: main — главный тип для таблицы, label — все найденные типы
export function monetSummary(site) {
  if (!site || !site.monet) return { main: null, label: null, gambling: 0 };
  const count = {};
  for (const m of site.monet) count[m.cat] = (count[m.cat] || 0) + 1;
  const order = ['Казино', 'Беттинг', 'Партнерки', 'Реклама', 'Спонсорские'];
  const parts = order.filter((c) => count[c]);
  let main = 'Нет';
  if (count['Казино'] || count['Беттинг']) main = (count['Казино'] || 0) >= (count['Беттинг'] || 0) ? 'Казино' : 'Беттинг';
  else if (count['Партнерки'] || count['Спонсорские']) main = 'Партнерки';
  else if (count['Реклама']) main = 'Реклама';
  return { main, label: parts.length ? parts.join(', ') : 'Нет', gambling: count['Казино'] || count['Беттинг'] ? 1 : 0 };
}
