// Network side of the economy scripts: GGG Currency Exchange history, item names and poe.ninja pictures.
import fs from 'node:fs';
import path from 'node:path';
import { categoryOf } from './economy-math.mjs';

const API = 'https://web.poecdn.com/api/currency-exchange/poe2';
const BASE_ITEMS = 'https://repoe-fork.github.io/poe2/base_items.json';
const NINJA = 'https://poe.ninja/poe2/api/economy/exchange/current/overview';
const NINJA_TYPES = ['Currency', 'Fragments', 'Abyss', 'UncutGems', 'LineageSupportGems', 'Essences', 'SoulCores', 'Idols', 'Runes', 'Ritual', 'Expedition', 'Delirium', 'Breach', 'Verisium'];
export const USER_AGENT = `GuiaDoExilado/${process.env.GDE_VERSION || '1'} (+https://github.com/zahduk/guia-do-exilado)`;
// Polite pause between requests to the GGG CDN.
export const PAUSE_MS = Number(process.env.GDE_PAUSE_MS || 1200);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, { tries = 4 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(60000) });
      if (res.status === 429 || res.status >= 500) {
        const wait = (Number(res.headers.get('retry-after')) || 10 * (i + 1)) * 1000;
        last = new Error(`HTTP ${res.status}`);
        await sleep(wait);
        continue;
      }
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} ${url}`), { status: res.status });
      return await res.json();
    } catch (err) {
      if (err.status) throw err;
      last = err;
      await sleep(3000 * (i + 1));
    }
  }
  throw last;
}

export const hourOf = (t) => Math.floor(t / 3600) * 3600;

// One hour of every league; an optional disk cache keeps only the leagues asked for.
export async function fetchHour(t, { cacheDir, leagues } = {}) {
  const file = cacheDir ? path.join(cacheDir, `${t}.json`) : '';
  if (file && fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const j = await getJson(`${API}/${hourOf(t)}`);
  const markets = (j.markets || []).filter((m) => !leagues || leagues.includes(m.league));
  const out = { t: hourOf(t), next: j.next_change_id, markets };
  if (file) {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(out));
  }
  await sleep(PAUSE_MS);
  return out;
}

const DAY_MS = 24 * 3600 * 1000;
// An id without a name asks for the list again, but not at every run: the source can take days to have it.
const UNNAMED_RETRY_MS = 3 * 3600 * 1000;

// Day cache with its own date inside: the Action unpacks the files from git, which gives them the date of the last commit.
export function readDayCache(file, now = Date.now()) {
  if (!file || !fs.existsSync(file)) return { data: null, fresh: false };
  // A broken cache only costs a fresh download, never a failed run.
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!j || typeof j !== 'object' || Array.isArray(j)) return { data: null, fresh: false };
    // Written before the date was kept: still good as the previous data.
    if (typeof j.at !== 'number' || !j.data) return { data: j, fresh: false };
    return { data: j.data, fresh: now - j.at < DAY_MS, age: now - j.at };
  } catch {
    return { data: null, fresh: false };
  }
}

export function writeDayCache(file, data, now = Date.now()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ at: now, data }));
}

// Metadata id → { name, item_class } for the ids that show up on the exchange. A failed or empty download keeps the previous names.
export async function loadBaseItems(cacheFile, now = Date.now(), download = () => getJson(BASE_ITEMS), ids = []) {
  const cache = readDayCache(cacheFile, now);
  const unnamed = cache.fresh && cache.age >= UNNAMED_RETRY_MS && ids.some((id) => !cache.data[id]);
  if (cache.fresh && !unnamed) return cache.data;
  let all = {};
  try {
    all = await download();
  } catch (err) {
    if (!cache.data) throw err;
    console.log(`nomes dos itens: ${err.message}; mantém o arquivo anterior`);
    return cache.data;
  }
  const slim = {};
  for (const [id, b] of Object.entries(all)) {
    if (!/^Metadata\/Items\/(Currency|Gems?|SoulCores|MapFragments|Pinnacle|Expedition|Ultimatum|Breach|Delirium|Ritual|Abyss|Incubator|Atlas)/.test(id)) continue;
    if (b?.name) slim[id] = { name: b.name, item_class: b.item_class };
  }
  if (!Object.keys(slim).length) {
    if (!cache.data) throw new Error('nomes dos itens: lista vazia');
    console.log('nomes dos itens: lista vazia; mantém o arquivo anterior');
    return cache.data;
  }
  if (cacheFile) writeDayCache(cacheFile, slim, now);
  return slim;
}

export function itemMeta(id, baseItems) {
  const b = baseItems[id];
  return { n: b?.name || id.split('/').pop(), c: categoryOf(id, b) };
}

// Name (lower case) → picture address from poe.ninja, plus the categories that failed (callers that cache must not keep a partial map).
export async function ninjaImagesReport(league) {
  const images = {};
  const failed = [];
  for (const type of NINJA_TYPES) {
    try {
      const j = await getJson(`${NINJA}?league=${encodeURIComponent(league)}&type=${type}`, { tries: 2 });
      for (const it of j.items || []) if (it?.name && it.image) images[it.name.toLowerCase()] = it.image;
    } catch {
      failed.push(type);
    }
    await sleep(500);
  }
  return { images, failed };
}

// A missing category only costs its pictures.
export const ninjaImages = async (league) => (await ninjaImagesReport(league)).images;

// Same slug the app uses to find a league's file.
export const leagueSlug = (league) =>
  String(league)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
