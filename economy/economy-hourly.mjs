// Usage: node economy-hourly.mjs <folder>
// Runs once an hour in the status repository's GitHub Action. Reads the newest hours of the GGG Currency Exchange,
// keeps 30 days of history per league in <folder>/state and writes the summary the app reads: <folder>/<league>.json.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { DAY, DIVINE, CHAOS, HOUR, STATE_VERSION, addHour, emptyState, findLoops, hourPrices, itemSummary, marginPairs, readMarkets } from './economy-math.mjs';
import { fetchHour, hourOf, itemMeta, leagueSlug, loadBaseItems, ninjaImagesReport } from './exchange-api.mjs';

const OUT = path.resolve(process.argv[2] || 'out');
const STATE = path.join(OUT, 'state');
const MIN_MARKETS = 50;
// After a long gap (or on the first run) older hours are read one in every 6, to keep each run short.
const FULL_GAP_HOURS = 48;
const SPARSE_EVERY = 6;
const MAX_REQUESTS = Number(process.env.GDE_MAX_REQUESTS || 160);
// A published league stays while it traded in this window, so one partial hour never drops it from the index.
const KEEP_QUIET_LEAGUE = 3 * DAY;
const PRIVATE_LEAGUE = /\(PL\d+\)/i;

// null only for a league never seen; a file that exists but cannot be read stops the run so 30 days are not replaced by an empty history.
export function readState(dir, slug) {
  const file = path.join(dir, `${slug}.json.gz`);
  if (!fs.existsSync(file)) return null;
  let s;
  try {
    s = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
  } catch (err) {
    throw new Error(`state ${slug} unreadable: ${err.message}`);
  }
  if (!s || typeof s !== 'object' || !Array.isArray(s.hours) || !s.items || typeof s.items !== 'object') throw new Error(`state ${slug} has an unexpected shape`);
  return s;
}
// A state written by older price math is rebuilt from the exchange history (the first run after an update reads ~160 hours).
export function stateOrFresh(s, league) {
  return s && s.v === STATE_VERSION ? s : emptyState(league);
}
const writeState = (slug, s) => fs.writeFileSync(path.join(STATE, `${slug}.json.gz`), zlib.gzipSync(JSON.stringify(s)));

async function newestHour() {
  // The running hour is never there yet; sometimes the last one is still being closed.
  for (let back = 1; back <= 3; back++) {
    const t = hourOf(Date.now() / 1000) - back * HOUR;
    try {
      return await fetchHour(t);
    } catch (err) {
      if (err.status !== 404) throw err;
    }
  }
  throw new Error('no recent hour available');
}

function hoursToRead(lastKnown, newest) {
  const want = [];
  const oldest = newest - 30 * DAY;
  const from = Math.max(lastKnown ? lastKnown + HOUR : oldest, oldest);
  for (let t = newest - HOUR; t >= from; t -= HOUR) {
    const recent = newest - t <= FULL_GAP_HOURS * HOUR;
    if (recent || (t / HOUR) % SPARSE_EVERY === 0) want.push(t);
  }
  return want.slice(0, MAX_REQUESTS);
}

// Any non-empty download is cached for a day (merged with the old file when a category failed); an empty one keeps the old file.
export async function loadImages(file, fetchReport, now = Date.now()) {
  let cached = null;
  if (fs.existsSync(file)) {
    // A broken cache only costs a fresh download, never a failed run.
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (j && typeof j === 'object' && !Array.isArray(j)) cached = j;
    } catch {}
    if (cached && now - fs.statSync(file).mtimeMs < DAY * 1000) return cached;
  }
  let report;
  try {
    report = await fetchReport();
  } catch (err) {
    report = { images: {}, failed: [err.message] };
  }
  if (!Object.keys(report.images).length) {
    console.log(`imagens do poe.ninja vazias (${report.failed.join(', ') || 'nenhuma'}): ${cached ? 'mantém o arquivo anterior' : 'sem arquivo anterior'}`);
    return cached ?? {};
  }
  // A category that keeps failing keeps its old pictures; the rest is refreshed and cached for a day.
  if (report.failed.length) console.log(`imagens do poe.ninja incompletas (${report.failed.join(', ')}): junta com o arquivo anterior`);
  const images = report.failed.length ? { ...(cached ?? {}), ...report.images } : report.images;
  fs.writeFileSync(file, JSON.stringify(images));
  return images;
}

export function previousLeagues(file) {
  if (!fs.existsSync(file)) return [];
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(j?.leagues) ? j.leagues.map((l) => l?.name).filter((n) => typeof n === 'string' && n) : [];
  } catch (err) {
    console.log(`index.json anterior ilegível: ${err.message}`);
    return [];
  }
}

// Leagues big enough in the newest hour, plus published ones that keep(name) still allows.
export function pickLeagues(counts, previous, keep) {
  const out = Object.entries(counts)
    .filter(([name, n]) => n >= MIN_MARKETS && !PRIVATE_LEAGUE.test(name))
    .map(([name]) => name);
  for (const name of previous) if (!out.includes(name) && !PRIVATE_LEAGUE.test(name) && keep(name)) out.push(name);
  return out;
}

export function lastTraded(s) {
  // Volume, not price: Exalted always has price 1, even in an hour without trades.
  for (let i = s.hours.length - 1; i >= 0; i--) if (Object.values(s.items).some((it) => it.v?.[i] > 0)) return s.hours[i];
  return 0;
}

// Hours that failed in an earlier run are read again until they get in or fall out of the 30 days.
export function pendingRetries(states, newest) {
  const all = new Set();
  for (const s of states) for (const t of s.retry ?? []) if (t >= newest - 30 * DAY && t < newest && !s.hours.includes(t)) all.add(t);
  return [...all].sort((a, b) => b - a);
}

export function keepRetries(s, failed, newest) {
  const list = [...new Set([...(s.retry ?? []), ...failed])].filter((t) => t >= newest - 30 * DAY && t < newest && !s.hours.includes(t));
  if (list.length) s.retry = list.sort((a, b) => a - b);
  else delete s.retry;
  return s;
}

export function summary(state, markets, baseItems, images, t) {
  const items = [];
  for (const id of Object.keys(state.items)) {
    const meta = itemMeta(id, baseItems);
    const s = itemSummary(state, id, { n: meta.n, c: meta.c, img: images[meta.n.toLowerCase()] || '' });
    if (s) items.push(s);
  }
  items.sort((a, b) => b.vx - a.vx);
  const { prices } = hourPrices(markets);
  const known = new Set(items.map((i) => i.id));
  const pairs = marginPairs(markets, prices, state.pairs).filter((p) => known.has(p.item) && known.has(p.cur));
  const loops = findLoops(markets, prices).filter((l) => l.steps.every((s) => known.has(s)));
  // Same number as the Divine and Chaos rows, so the tab converts with the rate it shows.
  const rowPrice = (id) => items.find((i) => i.id === id)?.p ?? prices.get(id) ?? null;
  return { v: 1, league: state.league, hour: t, updated: new Date().toISOString(), div: rowPrice(DIVINE), chaos: rowPrice(CHAOS), items, pairs, loops };
}

async function main() {
  fs.mkdirSync(STATE, { recursive: true });
  const baseItems = await loadBaseItems(path.join(STATE, 'base-items.json'));
  const newest = await newestHour();
  const counts = {};
  for (const m of newest.markets) counts[m.league] = (counts[m.league] || 0) + 1;
  const keep = (l) => {
    const s = readState(STATE, leagueSlug(l));
    return !!s && lastTraded(s) >= newest.t - KEEP_QUIET_LEAGUE;
  };
  const leagues = pickLeagues(counts, previousLeagues(path.join(OUT, 'index.json')), keep);
  // An empty index would be published and wipe the tab for everyone.
  if (!leagues.length) throw new Error('no league to publish (newest hour partial?): index.json left as it was');
  const stateFor = (l) => {
    const slug = leagueSlug(l);
    const s = readState(STATE, slug);
    if (!s && fs.existsSync(path.join(OUT, `${slug}.json`))) throw new Error(`state ${slug} missing for a published league`);
    return stateOrFresh(s, l);
  };
  const states = new Map(leagues.map((l) => [l, stateFor(l)]));
  const lastKnown = states.size ? Math.min(...[...states.values()].map((s) => s.hours.at(-1) ?? 0)) : 0;
  const retries = pendingRetries(states.values(), newest.t);
  // New hours come first; old failures only get a quarter of the budget, so a backlog never starves fresh data.
  const fresh = hoursToRead(lastKnown, newest.t);
  const older = [...new Set([...fresh, ...retries.slice(0, Math.floor(MAX_REQUESTS / 4))])].slice(0, MAX_REQUESTS).sort((a, b) => a - b);
  console.log(`ligas: ${leagues.join(', ')} · horas a ler: ${older.length + 1}${retries.length ? ` (${retries.length} de novo)` : ''}`);
  const failed = [];
  for (const t of older) {
    let h;
    try {
      h = await fetchHour(t, { leagues });
    } catch (err) {
      console.log(`hora ${t} falhou: ${err.message}`);
      failed.push(t);
      continue;
    }
    for (const [l, s] of states) addHour(s, t, readMarkets(h.markets, l));
  }
  for (const [l, s] of states) {
    addHour(s, newest.t, readMarkets(newest.markets, l));
    keepRetries(s, failed, newest.t);
  }
  const index = { v: 1, updated: new Date().toISOString(), hour: newest.t, leagues: [] };
  for (const [l, s] of states) {
    const slug = leagueSlug(l);
    writeState(slug, s);
    const images = await loadImages(path.join(STATE, `images-${slug}.json`), () => ninjaImagesReport(l));
    const sum = summary(s, readMarkets(newest.markets, l), baseItems, images, newest.t);
    fs.writeFileSync(path.join(OUT, `${slug}.json`), JSON.stringify(sum));
    index.leagues.push({ name: l, slug, items: sum.items.length });
  }
  fs.writeFileSync(path.join(OUT, 'index.json'), JSON.stringify(index));
  console.log('ok', index.leagues.map((x) => `${x.name}: ${x.items}`).join(' · '));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
