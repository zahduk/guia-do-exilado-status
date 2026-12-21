// Usage: node economy-hourly.mjs <folder>
// Runs once an hour in the status repository's GitHub Action. Reads the newest hours of the GGG Currency Exchange,
// keeps 30 days of history per league in <folder>/state and writes the summary the app reads: <folder>/<league>.json.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { DAY, DIVINE, CHAOS, HOUR, STATE_VERSION, addHour, emptyState, findLoops, hourPrices, itemSummary, marginPairs, readMarkets } from './economy-math.mjs';
import { fetchHour, hourOf, itemMeta, leagueSlug, loadBaseItems, ninjaImages } from './exchange-api.mjs';

const OUT = path.resolve(process.argv[2] || 'out');
const STATE = path.join(OUT, 'state');
const MIN_MARKETS = 50;
// After a long gap (or on the first run) older hours are read one in every 6, to keep each run short.
const FULL_GAP_HOURS = 48;
const SPARSE_EVERY = 6;
const MAX_REQUESTS = Number(process.env.GDE_MAX_REQUESTS || 160);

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

async function loadImages(league, slug) {
  const file = path.join(STATE, `images-${slug}.json`);
  if (fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < DAY * 1000) {
    // A broken cache only costs a fresh download, never a failed run.
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {}
  }
  const img = await ninjaImages(league).catch(() => ({}));
  fs.writeFileSync(file, JSON.stringify(img));
  return img;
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
  const leagues = Object.entries(counts)
    .filter(([name, n]) => n >= MIN_MARKETS && !/\(PL\d+\)/i.test(name))
    .map(([name]) => name);
  const stateFor = (l) => {
    const slug = leagueSlug(l);
    const s = readState(STATE, slug);
    if (!s && fs.existsSync(path.join(OUT, `${slug}.json`))) throw new Error(`state ${slug} missing for a published league`);
    return stateOrFresh(s, l);
  };
  const states = new Map(leagues.map((l) => [l, stateFor(l)]));
  const lastKnown = Math.min(...[...states.values()].map((s) => s.hours.at(-1) ?? 0));
  const older = hoursToRead(lastKnown, newest.t).reverse();
  console.log(`ligas: ${leagues.join(', ')} · horas a ler: ${older.length + 1}`);
  for (const t of older) {
    let h;
    try {
      h = await fetchHour(t, { leagues });
    } catch (err) {
      console.log(`hora ${t} falhou: ${err.message}`);
      continue;
    }
    for (const [l, s] of states) addHour(s, t, readMarkets(h.markets, l));
  }
  for (const [l, s] of states) addHour(s, newest.t, readMarkets(newest.markets, l));
  const index = { v: 1, updated: new Date().toISOString(), hour: newest.t, leagues: [] };
  for (const [l, s] of states) {
    const slug = leagueSlug(l);
    writeState(slug, s);
    const images = await loadImages(l, slug);
    const sum = summary(s, readMarkets(newest.markets, l), baseItems, images, newest.t);
    fs.writeFileSync(path.join(OUT, `${slug}.json`), JSON.stringify(sum));
    index.leagues.push({ name: l, slug, items: sum.items.length });
  }
  fs.writeFileSync(path.join(OUT, 'index.json'), JSON.stringify(index));
  console.log('ok', index.leagues.map((x) => `${x.name}: ${x.items}`).join(' · '));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
