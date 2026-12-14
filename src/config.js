// Настройки тулзы: страны, пороги по умолчанию, цены DataForSEO и словари для разметки.

// Tier-1 страны. code — location_code в DataForSEO (коды стран Google Ads).
export const TIER1 = [
  { code: 2840, cc: 'US', name: 'США' },
  { code: 2826, cc: 'GB', name: 'Великобритания' },
  { code: 2124, cc: 'CA', name: 'Канада' },
  { code: 2036, cc: 'AU', name: 'Австралия' },
  { code: 2554, cc: 'NZ', name: 'Новая Зеландия' },
  { code: 2372, cc: 'IE', name: 'Ирландия' },
  { code: 2276, cc: 'DE', name: 'Германия' },
  { code: 2040, cc: 'AT', name: 'Австрия' },
  { code: 2756, cc: 'CH', name: 'Швейцария' },
  { code: 2528, cc: 'NL', name: 'Нидерланды' },
  { code: 2752, cc: 'SE', name: 'Швеция' },
  { code: 2578, cc: 'NO', name: 'Норвегия' },
  { code: 2208, cc: 'DK', name: 'Дания' },
  { code: 2246, cc: 'FI', name: 'Финляндия' },
];
export const TIER1_BY_CODE = Object.fromEntries(TIER1.map((t) => [t.code, t]));
export const TIER1_BY_CC = Object.fromEntries(TIER1.map((t) => [t.cc, t]));

// Параметры среза по умолчанию
export const DEFAULTS = {
  maxAgeDays: 180, // домен моложе стольких дней
  minEtv: 3000, // нижняя граница оценки органики в месяц
  maxEtv: 0, // верхняя граница; 0 — без потолка (самые большие идут отдельным диапазоном «300 000+»)
  minKeywords: 0, // минимум запросов у домена; 0 — брать всех, брендовый трафик помечается меткой
  etvBands: true, // брать домены поровну из диапазонов 3–10 тыс., 10–30 тыс., 30–100 тыс., 100–300 тыс., 300 тыс.+
  maxCandidates: 1000, // сколько доменов забрать из базы
  freshDays: 60, // самые свежие домены: моложе стольких дней...
  freshMinEtv: 50, // ...ищем с низким порогом: база их еще недооценивает
  freshCandidates: 200, // сколько таких доменов забрать
  noDateTlds: true, // отдельно искать .de/.at/.ch/.eu/.au: у них в WHOIS нет даты регистрации
  ndCandidates: 300, // сколько таких доменов забрать
  months: 12, // глубина истории трафика, мес.
  tier1: true, // считать трафик по 14 странам tier-1
  minTier1: 1000, // дальше идут домены с tier-1 от стольких визитов или с долей tier-1 от 30%
  siteCheck: true, // заходить на сайты: монетизация, ID, NS
  siteTop: 300, // сколько сайтов проверять (лучшие по трафику)
  wayback: true, // искать первый снимок в веб-архиве
  keywordsTop: 200, // по скольким лучшим доменам тянуть запросы
  keywordsLimit: 50, // сколько запросов на домен
  spikeTier1: 10000, // спайк: столько визитов в месяц из tier-1...
  spikeGrowth: 3, // ...или рост во столько раз за месяц
  budget: 15, // потолок расходов на запуск, $
};

export const PRESETS = {
  trial: {
    label: 'Пробный, на бесплатный $1',
    maxCandidates: 40, etvBands: false, freshCandidates: 0, noDateTlds: false, ndCandidates: 0, tier1: false,
    siteTop: 40, keywordsTop: 3, keywordsLimit: 50, budget: 0.5,
  },
  standard: {
    label: 'Стандартный',
    maxCandidates: 1000, etvBands: true, freshCandidates: 200, noDateTlds: true, ndCandidates: 300, tier1: true,
    siteTop: 300, keywordsTop: 200, keywordsLimit: 50, budget: 15,
  },
  wide: {
    label: 'Широкий',
    maxCandidates: 4000, etvBands: true, freshCandidates: 500, noDateTlds: true, ndCandidates: 800, tier1: true,
    siteTop: 800, keywordsTop: 500, keywordsLimit: 50, budget: 50,
  },
};

// Типы сайтов по словам в домене и заголовке. Ничего не отсекают, только подписывают:
// на живой базе такие сайты забивают верх списка молодых доменов, и их удобно отделять в таблице.
export const SEGMENTS = [
  { name: 'Кино и стримы', re: /(filmy|filmyzilla|movierulz|moviesda|moviesdl|hdhub|hdtoday|rulz|torrent|cineb|fmovies|soap2day|123movie|gomovies|putlocker|yts|filmato|fuafilm|koora|kora|futbol.?libre|libretv|streameast|crackstreams)/i },
  { name: 'Скачивалки', re: /(snaptik|ssstik|savetik|y2mate|savefrom|apkpure|modapk|apkmod)/i },
  { name: 'Адалт', re: /(xxx|porn|hentai|xvideo|bokep|xnxx|xhamster|onlyfans)/i },
  { name: 'Азиатский гемблинг', re: /(togel|gacor|judi|maxwin|slot88|toto\d|satta|matka|dpboss|poolday|m88)/i },
];

export function segmentOf(domain, title = '') {
  const text = `${domain} ${title || ''}`;
  const hit = SEGMENTS.find((x) => x.re.test(text));
  return hit ? hit.name : null;
}

// Диапазоны трафика для поиска поровну из каждого: 3 000 → 10 000 → 30 000 → 100 000 → 300 000 → без потолка.
// hi = 0 — без верхней границы: последний диапазон открытый (верхняя граница null).
export function etvBands(lo, hi, on = true) {
  lo = Math.max(1, Math.round(lo));
  const open = !hi;
  const cap = open ? Math.max(300000, lo * 10) : Math.max(lo + 1, Math.round(hi));
  if (!on) return [[lo, open ? null : cap]];
  const out = [];
  let a = lo;
  let step = 0;
  while (a < cap && out.length < 8) {
    const b = Math.min(cap, Math.round(step % 2 === 0 ? (a * 10) / 3 : a * 3));
    out.push([a, b]);
    a = b;
    step++;
  }
  if (open) out.push([cap, null]);
  return out;
}

// Цены DataForSEO, $ (Live): за запрос + за каждую строку ответа
export const PRICE = {
  whois: (n) => 0.12 + 0.0012 * n,
  histBulk: (n) => 0.12 + 0.0012 * n,
  bulk: (n) => 0.012 + 0.00012 * n,
  ranked: (n) => 0.012 + 0.00012 * n,
};

// Оценка сверху: сколько максимум спишет запуск с такими параметрами
export function estimateRun(p) {
  if (p.mode === 'check') {
    let s = PRICE.whois(1) + PRICE.histBulk(1) + PRICE.ranked(Math.max(+p.keywordsLimit || 0, 100));
    if (p.tier1) s += (TIER1.length + 1) * PRICE.bulk(1);
    return Math.round(s * 100) / 100;
  }
  const pages = (x) => Math.max(0, Math.ceil(x / 1000));
  const a = Math.max(0, +p.maxCandidates || 0);
  const bands = etvBands(+p.minEtv || 0, +p.maxEtv || 0, p.etvBands).length;
  const perBand = Math.ceil(a / bands);
  const f = Math.max(0, +p.freshCandidates || 0);
  const b = p.noDateTlds ? Math.max(0, +p.ndCandidates || 0) : 0;
  const n = a + f + b;
  let sum = bands * pages(perBand) * 0.12 + 0.0012 * a; // молодые домены по диапазонам
  if (f) sum += pages(f) * 0.12 + 0.0012 * f; // самые свежие
  if (b) sum += pages(b) * 0.12 + 0.0012 * b; // домены без даты регистрации
  if (p.tier1) sum += (TIER1.length + 1) * (pages(n) * 0.012 + 0.00012 * n); // все страны + 14 стран tier-1
  sum += pages(n) * 0.12 + 0.0012 * n; // история трафика (сверху: на деле только для tier-1)
  sum += Math.min(+p.keywordsTop || 0, n) * PRICE.ranked(+p.keywordsLimit || 0); // запросы
  return Math.round(sum * 100) / 100;
}

// Признаки игровой тематики (в домене, заголовке и запросах)
export const GAMING_RE = /\b(games?|gaming|gamer|codes?|redeem|tier ?list|season \d|raids?|mmo|mmorpg|rpg|esports?|e-sports|tournament|bracket|fantasy|gameweek|gw\d+|airdrops?|loot|quests?|free spins|patch notes|walkthrough|speedrun|clans?|guilds?|gacha|skins?|wiki|builds?|classes|dungeons?|boss|minecraft|roblox|fortnite|steam|xbox|playstation|ps5|nintendo|switch 2|twitch|discord|leveling|spielplan|managerliga|lösung|svar idag|codes heute)\b/i;

// Признаки гемблинга в ссылках, тексте ссылок и адресах
export const GAMBLING_RE = /(casino|kasino|slots?\b|poker|roulette|blackjack|jackpot|free.?spins|freispiele|sportsbook|bookmaker|betting|wetten|wettanbieter|bet365|1xbet|stake\.com|no.?deposit|spielothek|spielbank|bingo|lottery|lotto|odds\b)/i;
export const BETTING_RE = /(sportsbook|bookmaker|betting|wett|odds\b|bet365|1xbet|sports.?bet|\bbet\b)/i;
export const BET_HOST_RE = /(^|[.-])bet|bet([.-]|$)|casino|slots|poker|bingo|spins/i;

// Параметры партнерских ссылок
export const AFF_PARAM_RE = /[?&](btag|affid|aff_id|affiliate(?:_id)?|aff|a_aid|refid|ref_id|clickid|click_id|subid|sub_id|partner(?:_id)?|tracking_code)=([^&#]+)/i;
export const AMAZON_TAG_RE = /amazon\.[a-z.]+\/.*[?&]tag=([a-z0-9-]{3,40}-2\d)\b/i;

// Пути, под которыми сайты прячут партнерские ссылки
export const CLOAK_PATH_RE = /^\/(go|out|visit|recommends?|refer|link|goto|redirect|click|play|bonus|offer|claim|track)\b/i;

// Рекламные сети по скриптам и адресам
export const AD_NETWORKS = [
  { name: 'AdSense', re: /pagead2\.googlesyndication\.com|adsbygoogle/i },
  { name: 'Google Ad Manager', re: /securepubads\.g\.doubleclick\.net|googletagservices\.com\/tag\/js\/gpt/i },
  { name: 'Ezoic', re: /ezoic|ezojs/i },
  { name: 'Mediavine', re: /mediavine/i },
  { name: 'Raptive', re: /adthrive|raptive/i },
  { name: 'Monumetric', re: /monumetric/i },
  { name: 'Venatus', re: /venatus/i },
  { name: 'Playwire', re: /playwire/i },
  { name: 'Freestar', re: /freestar/i },
  { name: 'NitroPay', re: /nitropay/i },
  { name: 'Adsterra', re: /adsterra/i },
  { name: 'Monetag', re: /monetag/i },
  { name: 'PropellerAds', re: /propellerads/i },
  { name: 'Taboola', re: /taboola/i },
  { name: 'Outbrain', re: /outbrain/i },
  { name: 'MGID', re: /mgid\.com/i },
  { name: 'Amazon Ads', re: /amazon-adsystem/i },
  { name: 'A-ADS', re: /a-ads\.com/i },
];

// ID аналитики и пикселей для поиска сетей
export const ID_PATTERNS = [
  { type: 'Google Analytics', strong: true, re: /(?:gtag\/js\?id=|['"]config['"]\s*,\s*['"])(G-[A-Z0-9]{6,12})/g },
  { type: 'Google Analytics', strong: true, re: /['"](G-[A-Z0-9]{8,12})['"]/g },
  { type: 'Universal Analytics', strong: true, re: /\b(UA-\d{4,10}-\d{1,4})\b/g },
  { type: 'Google Tag Manager', strong: true, re: /\b(GTM-[A-Z0-9]{4,9})\b/g },
  { type: 'AdSense', strong: true, re: /\b(ca-pub-\d{10,20})\b/g },
  { type: 'Meta Pixel', strong: true, re: /fbq\(\s*['"]init['"]\s*,\s*['"](\d{8,20})['"]/g },
  { type: 'Яндекс Метрика', strong: true, re: /\bym\(\s*(\d{5,12})\s*,\s*['"]init['"]/g },
  { type: 'Яндекс Метрика', strong: true, re: /mc\.yandex\.ru\/watch\/(\d{5,12})/g },
  { type: 'Microsoft Clarity', strong: true, re: /clarity\.ms\/tag\/([a-z0-9]{6,14})/gi },
];

export const PARKED_RE = /(domain (is )?for sale|buy this domain|this domain may be for sale|parked (free|domain)|sedo\.com|dan\.com|afternic|hugedomains|domain parking)/i;

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
