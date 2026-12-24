// Pure math over the GGG Currency Exchange hourly history; shared by the GitHub Action, the league-start script and the tests.
export const EXALTED = 'Metadata/Items/Currency/CurrencyAddModToRare';
export const DIVINE = 'Metadata/Items/Currency/CurrencyModValues';
export const CHAOS = 'Metadata/Items/Currency/CurrencyRerollRare';
export const REFS = [EXALTED, DIVINE, CHAOS];

export const HOUR = 3600;
export const DAY = 24 * HOUR;
const HISTORY_HOURS = 30 * 24;
const BUCKET_HOURS = 12;
// A margin above this is a mistyped order, not a real spread.
const MAX_MARGIN = 0.35;
const MIN_MARGIN = 0.02;
const MIN_LOOP_GAIN = 0.01;
const MAX_LOOP_GAIN = 0.08;
const REFINE_ROUNDS = 4;
// Bumped when the hourly price math changes, so the Action rebuilds the 30 days instead of mixing old and new prices.
export const STATE_VERSION = 2;

const finite = (n) => typeof n === 'number' && Number.isFinite(n);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
export const round = (n, digits = 4) => (finite(n) && n !== 0 ? Number(n.toPrecision(digits)) : n);

// One API market as { a, b, va, vb, lo, hi }: lo/hi are how many B one A was traded for.
export function readMarket(m) {
  const pair = Array.isArray(m?.market_pair) && m.market_pair.length === 2 ? m.market_pair : String(m?.market_id ?? '').split('|');
  const [a, b] = pair;
  if (!a || !b || a === b) return null;
  const va = m.volume_traded?.[a];
  const vb = m.volume_traded?.[b];
  if (!finite(va) || !finite(vb) || va <= 0 || vb <= 0) return null;
  const r1 = m.lowest_ratio?.[b] / m.lowest_ratio?.[a];
  const r2 = m.highest_ratio?.[b] / m.highest_ratio?.[a];
  const rates = [r1, r2].filter((r) => finite(r) && r > 0);
  const vwap = vb / va;
  return { a, b, va, vb, vwap, lo: rates.length ? Math.min(...rates) : vwap, hi: rates.length ? Math.max(...rates) : vwap };
}

export function readMarkets(list, league) {
  const out = [];
  for (const m of Array.isArray(list) ? list : []) {
    if (league && m?.league !== league) continue;
    const r = readMarket(m);
    if (r) out.push(r);
  }
  return out;
}

// Weighted median of [value, weight] pairs; null when nothing usable.
export function weightedMedian(list) {
  const pts = list.filter(([v, w]) => finite(v) && finite(w) && w > 0).sort((a, b) => a[0] - b[0]);
  const total = pts.reduce((s, x) => s + x[1], 0);
  let acc = 0;
  for (const [v, w] of pts) {
    acc += w;
    if (acc >= total / 2) return v;
  }
  return null;
}

// Price of every item in Exalted for one hour: weighted median of what each market says it is worth.
export function hourPrices(markets) {
  const prices = new Map([[EXALTED, 1]]);
  const units = new Map();
  const links = new Map();
  for (const m of markets) {
    units.set(m.a, (units.get(m.a) ?? 0) + m.va);
    units.set(m.b, (units.get(m.b) ?? 0) + m.vb);
    for (const [x, vx, y, vy] of [
      [m.a, m.va, m.b, m.vb],
      [m.b, m.vb, m.a, m.va],
    ]) {
      if (!links.has(x)) links.set(x, []);
      links.get(x).push({ y, vx, vy });
    }
  }
  const implied = (x, weight) => {
    const pts = [];
    for (const l of links.get(x)) {
      const py = prices.get(l.y);
      if (py) pts.push([(l.vy * py) / l.vx, weight(l, py)]);
    }
    return weightedMedian(pts);
  };
  // First guess through Exalted, then through those, weighted by units of the item: one overpaid trade cannot set it.
  for (let pass = 0; pass < 6; pass++) {
    const found = new Map();
    for (const x of links.keys()) {
      if (prices.has(x)) continue;
      const p = implied(x, (l) => l.vx);
      if (p) found.set(x, p);
    }
    if (!found.size) break;
    for (const [x, p] of found) prices.set(x, p);
  }
  // Then every pair counts by its smaller side, the value that really changed hands (a market paid 10x over weighs little).
  for (let round = 0; round < REFINE_ROUNDS; round++) {
    const next = new Map();
    for (const x of links.keys()) {
      if (x === EXALTED || !prices.has(x)) continue;
      const px = prices.get(x);
      const p = implied(x, (l, py) => Math.min(l.vy * py, l.vx * px));
      if (p) next.set(x, p);
    }
    for (const [x, p] of next) prices.set(x, p);
  }
  return { prices, units };
}

// Median of the last `win` known prices up to index i (inclusive), weighted by units traded: one wild hour cannot move it.
export function priceAt(p, v, i, win = 3) {
  const pts = [];
  for (let k = i; k >= 0 && pts.length < win; k--) {
    if (!finite(p[k])) continue;
    pts.push([p[k], Math.max(1, v?.[k] ?? 1)]);
    if (i - k > win * 4) break;
  }
  return weightedMedian(pts);
}

export const change = (now, before) => (finite(now) && finite(before) && before > 0 ? now / before - 1 : null);

// Hourly state kept between runs: aligned arrays of price (ex) and units for each item.
export function emptyState(league) {
  return { v: STATE_VERSION, league, hours: [], items: {}, pairs: {} };
}

export function addHour(state, t, markets, maxHours = HISTORY_HOURS) {
  if (state.hours.includes(t)) return state;
  const { prices, units } = hourPrices(markets);
  // Hours can arrive out of order during a backfill.
  let at = state.hours.findIndex((h) => h > t);
  if (at < 0) at = state.hours.length;
  state.hours.splice(at, 0, t);
  const ids = new Set([...Object.keys(state.items), ...prices.keys()]);
  for (const id of ids) {
    const it = (state.items[id] ??= { p: Array(state.hours.length - 1).fill(null), v: Array(state.hours.length - 1).fill(null) });
    it.p.splice(at, 0, prices.has(id) ? round(prices.get(id), 5) : null);
    it.v.splice(at, 0, units.has(id) ? units.get(id) : null);
  }
  addPairMargins(state, t, markets, prices, at);
  trimState(state, maxHours);
  return state;
}

function addPairMargins(state, t, markets, prices, at) {
  // Pairs only keep the last day: enough for "how often was there a margin".
  if (at !== state.hours.length - 1) return;
  const seen = new Set();
  for (const m of markets) {
    const key = `${m.a}|${m.b}`;
    seen.add(key);
    const list = (state.pairs[key] ??= []);
    list.push(round(pairMargin(m), 3));
  }
  for (const [key, list] of Object.entries(state.pairs)) {
    if (!seen.has(key)) list.push(null);
    while (list.length > 24) list.shift();
    if (list.every((x) => x === null)) delete state.pairs[key];
  }
}

function trimState(state, maxHours) {
  const cut = state.hours.length - maxHours;
  if (cut <= 0) return;
  state.hours.splice(0, cut);
  for (const [id, it] of Object.entries(state.items)) {
    it.p.splice(0, cut);
    it.v.splice(0, cut);
    if (it.p.every((x) => x === null)) delete state.items[id];
  }
}

// Spread between the cheapest and the dearest trade of the hour; null when it looks like a typo.
export function pairMargin(m) {
  if (!m || !(m.lo > 0)) return null;
  const margin = m.hi / m.lo - 1;
  if (margin > MAX_MARGIN) return null;
  if (m.lo < m.vwap * 0.75 || m.hi > m.vwap * 1.33) return null;
  // The game rounds ratios to whole numbers: 3 → 4 Divine is one rounding step, not a spread.
  const unit = m.lo >= 1 ? m.lo : 1 / m.hi;
  if (unit < 1 || margin <= 1 / unit + 1e-9) return 0;
  return margin;
}

// Index of the hour closest to t (the nearest earlier one with data).
function indexAt(hours, t) {
  let best = -1;
  for (let i = 0; i < hours.length; i++) if (hours[i] <= t) best = i;
  return best;
}

export function volatility(series) {
  const pts = series.filter((x) => finite(x) && x > 0);
  if (pts.length < 3) return null;
  const rets = [];
  for (let i = 1; i < pts.length; i++) rets.push(Math.log(pts[i] / pts[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
}

// Price (median of the hours) and volume per 12 h block, oldest first.
export function buckets(hours, p, v, endT, count = 60, size = BUCKET_HOURS) {
  const out = { p: Array(count).fill(null), v: Array(count).fill(0) };
  const start = endT - count * size * HOUR;
  const sums = Array.from({ length: count }, () => ({ pts: [], n: 0 }));
  for (let i = 0; i < hours.length; i++) {
    const k = Math.floor((hours[i] - start) / (size * HOUR));
    if (k < 0 || k >= count || !finite(p[i])) continue;
    const u = v[i] ?? 0;
    sums[k].pts.push([p[i], Math.max(u, 0.01)]);
    out.v[k] += u;
    sums[k].n++;
  }
  sums.forEach((s, k) => {
    const med = weightedMedian(s.pts);
    out.p[k] = med === null ? null : round(med, 4);
    out.v[k] = s.n ? round(out.v[k] / s.n, 3) : 0;
  });
  return out;
}

// 0-100 trend note; also returns a short verdict id and a 1-4 confidence.
export function trendScore({ c24, c7, c30, refsUp, refsN, volEx, vola, coverage, unitsPerHour }) {
  const sig = (x, k) => (finite(x) ? Math.tanh(x / k) : 0);
  const momentum = 0.25 * sig(c24, 0.1) + 0.45 * sig(c7, 0.25) + 0.3 * sig(c30, 0.5);
  const refs = refsN ? (refsUp / refsN) * 2 - 1 : 0;
  const volBonus = clamp(Math.log10(Math.max(volEx ?? 0, 1)) / 4, 0, 1);
  const volaPenalty = finite(vola) ? clamp((vola - 0.08) / 0.25, 0, 1) : 0;
  const score = Math.round(clamp(45 + 30 * momentum + 10 * refs + 10 * volBonus - 20 * volaPenalty, 0, 100));
  let conf = coverage >= 0.8 ? 4 : coverage >= 0.5 ? 3 : coverage >= 0.25 ? 2 : 1;
  if ((unitsPerHour ?? 0) < 5) conf = Math.max(1, conf - 1);
  const verdict = volaPenalty >= 0.5 ? 'risky' : score >= 70 ? 'strong' : score >= 56 ? 'watch' : score <= 35 ? 'falling' : 'steady';
  return { score, verdict, conf };
}

// Change of the item measured against each reference currency (the item itself is skipped).
function refsRising(state, id, iNow, iBefore) {
  let up = 0;
  let n = 0;
  const it = state.items[id];
  for (const ref of REFS) {
    if (ref === id) continue;
    const r = state.items[ref];
    if (!r) continue;
    const now = priceAt(it.p, it.v, iNow);
    const before = priceAt(it.p, it.v, iBefore);
    const rNow = ref === EXALTED ? 1 : priceAt(r.p, r.v, iNow);
    const rBefore = ref === EXALTED ? 1 : priceAt(r.p, r.v, iBefore);
    const c = change(now / rNow, before / rBefore);
    if (c === null) continue;
    n++;
    if (c > 0) up++;
  }
  return { up, n };
}

export function itemSummary(state, id, meta = {}) {
  const it = state.items[id];
  const hours = state.hours;
  if (!it || !hours.length) return null;
  const end = hours.length - 1;
  const tEnd = hours[end];
  const now = priceAt(it.p, it.v, end);
  if (now === null) return null;
  const at = (t) => indexAt(hours, t);
  const i24 = at(tEnd - DAY);
  const i7 = at(tEnd - 7 * DAY);
  const i30 = hours[0] <= tEnd - 29 * DAY ? 0 : -1;
  const c24 = i24 >= 0 ? change(now, priceAt(it.p, it.v, i24)) : null;
  const c7 = i7 >= 0 ? change(now, priceAt(it.p, it.v, i7)) : null;
  const c30 = i30 >= 0 ? change(now, priceAt(it.p, it.v, i30)) : null;
  let units = 0;
  let traded = 0;
  for (let k = Math.max(0, end - 23); k <= end; k++) units += it.v[k] ?? 0;
  for (let k = Math.max(0, end - 167); k <= end; k++) if (finite(it.p[k])) traded++;
  const unitsPerHour = units / Math.min(24, hours.length);
  const volEx = unitsPerHour * now;
  const series = buckets(hours, it.p, it.v, tEnd + HOUR);
  const vola = volatility(series.p.slice(-14));
  const refs = refsRising(state, id, end, i7 >= 0 ? i7 : 0);
  const coverage = traded / Math.min(168, hours.length);
  const trend = trendScore({ c24, c7, c30, refsUp: refs.up, refsN: refs.n, volEx, vola, coverage, unitsPerHour });
  return {
    id,
    ...meta,
    p: round(now, 5),
    c24: round(c24, 3),
    c7: round(c7, 3),
    c30: round(c30, 3),
    vh: round(unitsPerHour, 3),
    vx: round(volEx, 3),
    s: series.p,
    sv: series.v,
    score: trend.score,
    verdict: trend.verdict,
    conf: trend.conf,
    up: refs.up,
    refs: refs.n,
  };
}

// Pairs that showed a margin in the last hour, with how often they did in the last 24 h.
export function marginPairs(markets, prices, pairHist = {}, limit = 80) {
  const out = [];
  for (const m of markets) {
    const margin = pairMargin(m);
    if (margin === null || margin < MIN_MARGIN) continue;
    const pa = prices.get(m.a);
    const pb = prices.get(m.b);
    if (!pa || !pb) continue;
    // Shown as "price of the dearer item in the cheaper one", like the in-game exchange.
    const flip = pa < pb;
    const item = flip ? m.b : m.a;
    const cur = flip ? m.a : m.b;
    const buy = flip ? 1 / m.hi : m.lo;
    const sell = flip ? 1 / m.lo : m.hi;
    const hist = pairHist[`${m.a}|${m.b}`] ?? [];
    const days = hist.filter((x) => finite(x) && x >= MIN_MARGIN).length;
    const vh = flip ? m.vb : m.va;
    out.push({ item, cur, buy: round(buy), sell: round(sell), m: round(margin, 3), vh, vx: round(vh * prices.get(item), 3), hits: days, seen: hist.filter(finite).length, conf: pairConfidence(days, vh * prices.get(item)) });
  }
  return out.sort((x, y) => y.m * Math.sqrt(y.vx) - x.m * Math.sqrt(x.vx)).slice(0, limit);
}

export function pairConfidence(hits, volEx) {
  let c = hits >= 12 ? 4 : hits >= 6 ? 3 : hits >= 2 ? 2 : 1;
  if (volEx < 50) c = Math.max(1, c - 1);
  return c;
}

// A→B→C→A cycles starting from a reference currency, using the average traded rate of each step.
export function findLoops(markets, prices, { minLegEx = 300, limit = 20 } = {}) {
  const rate = new Map();
  const legEx = new Map();
  for (const m of markets) {
    const valueEx = (prices.get(m.a) ?? 0) * m.va;
    if (valueEx < minLegEx) continue;
    // Halfway between the average and the worst rate of the hour (one wild order cannot drag it far), so a loop is not just the spread of each step.
    const worstSell = clamp(m.lo, m.vwap * 0.95, m.vwap);
    const worstBuy = clamp(m.hi, m.vwap, m.vwap * 1.05);
    rate.set(`${m.a}>${m.b}`, (m.vwap + worstSell) / 2);
    rate.set(`${m.b}>${m.a}`, 2 / (m.vwap + worstBuy));
    legEx.set(`${m.a}>${m.b}`, valueEx);
    legEx.set(`${m.b}>${m.a}`, valueEx);
  }
  const next = new Map();
  for (const k of rate.keys()) {
    const [x, y] = k.split('>');
    if (!next.has(x)) next.set(x, []);
    next.get(x).push(y);
  }
  const out = [];
  // The same cycle started from another currency is the same loop: the first start found (Exalted, then Divine) stays.
  const seen = new Set();
  const cycleKey = (ids) => {
    const k = ids.indexOf([...ids].sort()[0]);
    return [...ids.slice(k), ...ids.slice(0, k)].join('>');
  };
  for (const s of REFS) {
    const start = s === DIVINE ? 1 : 100;
    for (const b of next.get(s) ?? []) {
      for (const c of next.get(b) ?? []) {
        if (c === s || c === b) continue;
        const back = rate.get(`${c}>${s}`);
        if (!back) continue;
        const amtB = start * rate.get(`${s}>${b}`);
        const amtC = amtB * rate.get(`${b}>${c}`);
        const end = amtC * back;
        const gain = end / start - 1;
        if (gain < MIN_LOOP_GAIN || gain > MAX_LOOP_GAIN) continue;
        const key = cycleKey([s, b, c]);
        if (seen.has(key)) continue;
        seen.add(key);
        const minLeg = Math.min(legEx.get(`${s}>${b}`), legEx.get(`${b}>${c}`), legEx.get(`${c}>${s}`));
        out.push({ steps: [s, b, c, s], amounts: [start, round(amtB), round(amtC), round(end)], gain: round(gain, 3), conf: minLeg >= 5000 ? 4 : minLeg >= 1000 ? 3 : minLeg >= 300 ? 2 : 1 });
      }
    }
  }
  // Busy steps first: a big gain on a thin market is usually a stray order.
  return out.sort((x, y) => y.conf - x.conf || y.gain - x.gain).slice(0, limit);
}

// League start: daily median price (ex) of each item and the day 1 → day 7 change.
// A day only counts with real trading: the first hours of a league have stray orders at silly prices.
const MIN_DAY_UNITS = 10;
const MIN_DAY_HOURS = 4;

export function leagueStartStats(hoursData, startT, days = 8) {
  const perItem = new Map();
  for (const h of hoursData) {
    const d = Math.floor((h.t - startT) / DAY);
    if (d < 0 || d >= days) continue;
    for (const [id, p] of h.prices) {
      const u = h.units.get(id) ?? 0;
      const s = perItem.get(id) ?? { day: Array.from({ length: days }, () => ({ pts: [], u: 0, n: 0 })), ex: 0 };
      const day = s.day[d];
      day.pts.push([p, Math.max(u, 0.01)]);
      day.u += u;
      day.n++;
      s.ex += u * p;
      perItem.set(id, s);
    }
  }
  const totalHours = new Set(hoursData.map((h) => h.t)).size || 1;
  const out = {};
  for (const [id, s] of perItem) {
    const dp = s.day.map((x) => (x.u >= MIN_DAY_UNITS && x.n >= MIN_DAY_HOURS ? weightedMedian(x.pts) : null));
    const d1 = dp[0] ?? dp[1] ?? dp[2];
    const d7 = dp[6] ?? dp[5] ?? dp[7];
    const chg = change(d7, d1);
    if (chg === null) continue;
    out[id] = { d1: round(d1), d7: round(d7), chg: round(chg, 3), vx: round(s.ex / totalHours, 3) };
  }
  return out;
}

// Exalted loses value fast in a new league, so the change is measured against the Divine Orb.
export function againstDivine(stats) {
  const dv = stats[DIVINE];
  if (!dv) return { div1: null, div7: null, items: {} };
  const items = {};
  for (const [id, s] of Object.entries(stats)) {
    if (id === DIVINE) continue;
    items[id] = { ...s, chg: round(change(s.d7 / dv.d7, s.d1 / dv.d1), 3) };
  }
  return { div1: dv.d1, div7: dv.d7, items };
}

// Average change over several leagues as a geometric mean, so one wild league does not decide it.
export function meanChange(changes) {
  const list = changes.filter((c) => finite(c) && c > -1);
  if (!list.length) return null;
  return Math.exp(list.reduce((a, c) => a + Math.log(1 + c), 0) / list.length) - 1;
}

export function volumeLevel(vx) {
  return vx >= 2000 ? 'high' : vx >= 150 ? 'mid' : 'low';
}

// Families the game files as plain currency or soul core, by the start of the id's last part.
const FAMILIES = [
  [/^AbyssalBenchTicket|sGaze$/, 'Abyss'],
  [/DistilledEmotion/, 'Delirium'],
  [/^CurrencyVerisium|^CurrencyRerollRemnant$/, 'Verisium'],
  [/^CurrencyArcaneFlux|^CurrencyUpgradeInherentTo|^CurrencySetKalguuranSkillGem|^Expedition2Logbook$/, 'Expedition'],
  [/^CurrencyBreach(Shard|Fragment)$/, 'Breach'],
  [/^CurrencyAfflictionShard$|PinnacleKey(Shard)?$/, 'Fragments'],
  [/^RuneWarping|^RuneConvert|^Emergent/, 'Runes'],
  [/^Idol|^Talisman|^Carved/, 'Idols'],
];

// Item category, same ids as the app's economy menu and the same split as poe.ninja.
export function categoryOf(id, base) {
  const cls = base?.item_class ?? '';
  const name = base?.name ?? '';
  const path = id.split('/').slice(2, -1).join('/');
  if (/Gems?$/.test(path) && /Uncut/.test(cls)) return 'UncutGems';
  if (cls === 'Support Skill Gem') return 'LineageSupportGems';
  if (cls === 'Omen') return 'Ritual';
  const family = FAMILIES.find(([re]) => re.test(id.split('/').pop()));
  if (family) return family[1];
  if (cls === 'SoulCore') return / Rune( of .*)?$|^Rune of /.test(name) || /Rune$/.test(name) ? 'Runes' : 'SoulCores';
  if (/Essence/.test(name)) return 'Essences';
  if (/Abyss/.test(path)) return 'Abyss';
  if (/Delirium/.test(path) || /^Distilled /.test(name)) return 'Delirium';
  if (/Breach/.test(path) && cls !== 'MapFragment' && cls !== 'Breachstone') return 'Breach';
  if (/Catalyst/.test(name)) return 'Breach';
  if (/Expedition/.test(path) && cls === 'StackableCurrency') return 'Expedition';
  if (/MapFragment|PinnacleKey|VaultKey|Breachstone|AtlasCurrency|Logbook/.test(cls)) return 'Fragments';
  return 'Currency';
}
