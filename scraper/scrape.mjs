// Refreshes prices.json from gall.nl with a real (headless) Chrome.
// gall.nl sits behind bot protection that refuses plain HTTP clients, so the
// product tiles are read from inside a browser page, the way a visitor sees them.
// Run: node scraper/scrape.mjs   (writes prices.json in the repo root)
import { chromium } from 'playwright';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

// OUT_FILE and ONLY (a comma-separated list of categories) are for test runs.
const OUT = process.env.OUT_FILE ? pathToFileURL(process.env.OUT_FILE) : new URL('../prices.json', import.meta.url);
const BASE = 'https://www.gall.nl';

// Every non-beer category Gall & Gall sells online, scraped in full.
// A bottle listed in two categories is kept in the first one here.
const CATS = [
  { cat: 'Whisky', path: '/whisky/' },
  { cat: 'Rode wijn', path: '/wijn/rode-wijn/' },
  { cat: 'Witte wijn', path: '/wijn/witte-wijn/' },
  { cat: 'Rosé', path: '/wijn/rose-wijn/' },
  { cat: 'Mousserend', path: '/mousserende-wijn/' },
  { cat: 'Dessertwijn', path: '/wijn/dessertwijn/' },
  { cat: 'Port & sherry', path: '/port-sherry/' },
  { cat: 'Rum', path: '/mixen/rum/' },
  { cat: 'Wodka', path: '/mixen/wodka/' },
  { cat: 'Gin', path: '/mixen/gin/' },
  { cat: 'Tequila', path: '/mixen/tequila/' },
  { cat: 'Vermout', path: '/mixen/vermout/' },
  { cat: 'Cognac & brandy', path: '/cognac-brandy/' },
  { cat: 'Likeur', path: '/likeuren/' },
  { cat: 'Jenever & bitter', path: '/jenever-bitter-en-vieux/' },
];

// Gall shows taste profiles for whisky and still wine. For the rest it only has a style
// (a sub-category or a label on the tile); these map Gall's many labels to a short list.
// A label that maps to nothing gets no style; skipReason() below decides what is left out.
const STYLES = {
  'Rum': [[/bruine/i, 'Dark rum'], [/witte/i, 'White rum'], [/spiced/i, 'Spiced rum'], [/flavoured/i, 'Flavoured rum'], [/cacha/i, 'Cachaça']],
  'Gin': [[/flavoured/i, 'Flavoured gin'], [/^gin$/i, 'Classic gin']],
  'Tequila': [[/mezcal/i, 'Mezcal'], [/blanco/i, 'Blanco'], [/reposado/i, 'Reposado'], [/a[nñ]ejo/i, 'Añejo']],
  'Cognac & brandy': [[/x\.o|luxe/i, 'Cognac XO & older'], [/v\.s\.o\.p/i, 'Cognac VSOP'], [/v\.s\./i, 'Cognac VS'], [/^cognac$/i, 'Cognac'], [/armagnac/i, 'Armagnac'], [/calvados/i, 'Calvados'], [/grappa/i, 'Grappa'], [/brandy/i, 'Brandy']],
  'Port & sherry': [[/aged tawny/i, 'Aged tawny port'], [/colheita/i, 'Colheita port'], [/late bottled/i, 'LBV port'], [/vintage/i, 'Vintage port'], [/white|witte/i, 'White port'], [/^tawny$/i, 'Tawny port'], [/^ruby$/i, 'Ruby port'],
    [/fino|manzanilla/i, 'Fino & manzanilla'], [/amontillado|palo cortado|oloroso/i, 'Amontillado & oloroso'], [/pedro x/i, 'Pedro Ximénez'], [/^medium$|^cream/i, 'Medium & cream sherry'], [/madeira/i, 'Madeira']],
  'Mousserend': [[/champagne/i, 'Champagne'], [/cava/i, 'Cava'], [/prosecco/i, 'Prosecco'], [/cr[eé]mant/i, 'Crémant'], [/cap classique/i, 'Cap Classique'], [/franciacorta/i, 'Franciacorta'], [/sekt/i, 'Sekt'], [/frizzante|lambrusco/i, 'Frizzante & Lambrusco'], [/pet nat/i, 'Pét-nat']],
  'Wodka': [[/flavoured/i, 'Flavoured vodka'], [/^wodka$|^vodka$/i, 'Classic vodka']],
  'Jenever & bitter': [[/jonge/i, 'Young jenever'], [/oude|korenwijn/i, 'Old jenever & korenwijn'], [/vieux/i, 'Vieux'], [/berenburg/i, 'Berenburg'], [/advocaat/i, 'Advocaat'], [/bitter|kruiden/i, 'Bitters'], [/vrucht|brandewijn|citroen|bessen/i, 'Fruit jenever & brandewijn'], [/^jenever$/i, 'Jenever']],
  'Likeur': [[/cream/i, 'Cream'], [/koffie/i, 'Coffee'], [/chocola/i, 'Chocolate'], [/amaretto|noten/i, 'Amaretto & nut'], [/limoncello|passimoncello/i, 'Limoncello'], [/drop/i, 'Liquorice'], [/anijs|sambuca|ouzo|raki|absint/i, 'Anise'],
    [/fruit|kersen|vruchten/i, 'Fruit'], [/kruiden|gember|bitter|amaro|aperitief/i, 'Herbal & bitter'], [/vanille|caramel|honing/i, 'Vanilla, caramel & honey'], [/whisky|cognac|rum/i, 'Spirit-based'], [/mix/i, 'For mixing']],
};
const styleOf = (cat, label) => (STYLES[cat] || []).find(([re]) => re.test(label))?.[1] || '';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Runs inside the gall.nl page: reads Gall's own total for the category, then every
// listing page, and returns each product tile. Nothing here caps the count.
async function readCategory({ path }) {
  const parse = doc => [...doc.querySelectorAll('.ptile[data-product]')].map(t => {
    let p = {};
    try { p = JSON.parse(t.dataset.product); } catch {}
    const lab = t.getAttribute('aria-label') || '';
    const promo = lab.match(/Van: € ([\d.]+) voor: € ([\d.]+)/);
    const plain = lab.match(/€ ([\d.]+)/);
    const a = t.querySelector('a.ptile_link');
    return {
      id: p.id,
      name: (t.querySelector('h2')?.textContent || p.name || '').trim(),
      sub: (p.category || '').split('/')[1] || '',
      segs: (p.category || '').split('/'),
      profile: t.querySelector('.ptile_profile [data-title]')?.dataset.title || '',
      info: (t.querySelector('.ptile_profile-info')?.textContent || '').trim(),
      country: (t.querySelector('.ptile_country')?.textContent || '').trim(),
      vol: (t.querySelector('.ptile_desc i')?.textContent || p.variant || '').trim(),
      price: promo ? +promo[2] : plain ? +plain[1] : null,
      was: promo ? +promo[1] : null,
      rating: +(t.querySelector('.rating_label')?.textContent || 0) || null,
      href: a ? a.getAttribute('href') : '',
      soldOut: /niet op voorraad/i.test(t.querySelector('.ptile-availability')?.textContent || ''),
    };
  });
  const seen = new Map();
  let listed = 0;
  for (let start = 0; start < 20000; start += 120) {
    // Sorted by name: Gall's default "recommended" order shifts between page requests, which
    // made some bottles appear twice and others never (found when 480 of 488 liqueurs came back).
    const res = await fetch(`${path}?sz=120&start=${start}&srule=sort.by.name.asc`, { credentials: 'include' });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${path} start=${start}`);
    const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    if (!start) {
      // Gall prints the category total twice: on the sort box and as "12 van de 488 resultaten".
      listed = +(doc.querySelector('#sort-order[data-total]')?.dataset.total || 0) ||
        +((doc.querySelector('.pagination_load_text')?.textContent || '').match(/van de (\d+)/)?.[1] || 0);
    }
    const tiles = parse(doc);
    if (!tiles.length) break;
    for (const t of tiles) if (t.id && !seen.has(t.id)) seen.set(t.id, t);
    if (listed && seen.size >= listed) break;
    await new Promise(r => setTimeout(r, 700));
  }
  return { listed, tiles: [...seen.values()] };
}

// Why a listed product is not in our price list. Every tile Gall shows ends up either kept
// or counted under exactly one of these, so the numbers always add up to what Gall lists.
function skipReason(x, cat, cl, label) {
  if (!x.price) return 'no price shown';
  if (!cl) return 'no single-bottle size (multipacks, sets)';
  if (cl < 35) return 'miniatures and small bottles (under 35 cl)';
  if (cl > 175) return 'XL bottles and bag-in-box (over 175 cl)';
  if (/alcoholvrij|alcohol free|alcv|alcoholarm|0[.,]0\s*%|\b0[.,]0\b/i.test(x.name + ' ' + label + ' ' + x.segs.join('/'))) return 'alcohol-free';
  if (/\s\+\s|geschenk|giftpack|gift box|met glas|glazen|cadeau|verpakking|kado|proefpakket|tasting/i.test(x.name + ' ' + label)) return 'gift packs and sets';
  if (/glaswerk|glas$|accessoire|cocktail/i.test(label + ' ' + x.segs.join('/'))) return 'glassware and cocktail extras';
  if (/kant en klaar|ready to|premix|spritz|sparkling tea|mocktail/i.test(label + ' ' + x.segs.join('/'))) return 'ready-to-drink';
  if (/shots?je|miniatur/i.test(label)) return 'miniatures and small bottles (under 35 cl)';
  if (cat === 'Rum' && /likeur/i.test(label)) return 'liqueurs filed under rum';
  return '';
}

function clean(raw, { cat }) {
  const out = [], urls = new Set(), skipped = {};
  const skip = (why, name) => { (skipped[why] ||= { n: 0, eg: [] }).n++; if (skipped[why].eg.length < 3) skipped[why].eg.push(name); };
  for (const x of raw) {
    const v = x.vol.toUpperCase().replace(/\s|^1X/g, '');
    const cl = +(v.match(/^(\d+(?:[.,]\d+)?)CL$/)?.[1] || '').replace(',', '.');
    const label = x.segs.length >= 3 && !/wijn|whisky/i.test(x.segs[0]) ? x.segs.at(-1) : x.info;
    const why = skipReason(x, cat, cl, label);
    if (why) { skip(why, x.name); continue; }
    const url = new URL(x.href, BASE).href.replace('://gall.nl', '://www.gall.nl');
    if (urls.has(url)) { skip('same product listed twice', x.name); continue; }
    urls.add(url);
    const WHISKY_TASTES = ['Mild & zacht', 'Vol & rijk', 'Krachtig & rokerig', 'Medium & granig'];
    const taste = cat === 'Whisky' ? [x.profile, x.sub].find(t => WHISKY_TASTES.includes(t)) || '' : x.profile;
    const style = styleOf(cat, label);
    const it = { name: x.name, cat, vol: `${cl} cl`, price: x.price, was: x.was, url };
    if (taste) it.taste = taste;
    if (style) it.style = style;
    if (x.country) it.country = x.country;
    if (x.rating) it.rating = x.rating;
    if (x.soldOut) it.soldOut = true;
    out.push(it);
  }
  return { kept: out, skipped };
}

const old = JSON.parse(await readFile(OUT, 'utf8').catch(() => '{"items":[]}'));
const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'chrome', headless: true });
const ctx = await browser.newContext({ locale: 'nl-NL', timezoneId: 'Europe/Amsterdam', viewport: { width: 1366, height: 900 } });
const page = await ctx.newPage();

const items = [], coverage = [], firstCat = new Map();
let fresh = 0;
const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
for (const c of CATS.filter(c => !ONLY.length || ONLY.includes(c.cat))) {
  const prev = old.items.filter(i => i.cat === c.cat);
  let res = null, err = '';
  for (let attempt = 1; attempt <= 2 && !res?.tiles.length; attempt++) {
    try {
      const resp = await page.goto(BASE + c.path, { waitUntil: 'domcontentloaded', timeout: 60000 });
      if (!resp || resp.status() >= 400) throw new Error(`page answered ${resp ? resp.status() : 'nothing'}`);
      await page.getByRole('button', { name: 'Weigeren' }).click({ timeout: 4000 }).catch(() => {}); // decline cookies
      res = await page.evaluate(readCategory, { path: c.path });
    } catch (e) { err = String(e.message || e).split('\n')[0]; await sleep(5000); }
  }
  const listed = res?.listed || 0, read = res?.tiles.length || 0;
  const { kept, skipped } = res ? clean(res.tiles, c) : { kept: [], skipped: {} };
  // Bottles already kept under an earlier category (Gall files some in two places).
  const mine = kept.filter(i => {
    if (!firstCat.has(i.url)) return true;
    const w = `also listed under ${firstCat.get(i.url)}`;
    (skipped[w] ||= { n: 0, eg: [] }).n++; if (skipped[w].eg.length < 3) skipped[w].eg.push(i.name);
    return false;
  });
  // Complete = we read every product Gall says the category has.
  const complete = listed > 0 && read >= listed;
  const problem = !res ? `could not read the category (${err})` : !listed ? 'Gall\'s total was not found on the page' : !complete ? `read ${read} of the ${listed} products Gall lists` : '';
  // An incomplete read never shrinks the list: keep last week's bottles if the new list is smaller.
  const useNew = res && (complete || mine.length >= prev.length);
  const list = useNew ? mine : prev;
  list.forEach(i => firstCat.has(i.url) || firstCat.set(i.url, c.cat));
  items.push(...list);
  if (useNew) fresh++;
  coverage.push({ cat: c.cat, listed, read, kept: list.length, fresh: !!useNew, complete, problem,
    skipped: Object.fromEntries(Object.entries(skipped).sort((a, b) => b[1].n - a[1].n)) });
}
await browser.close();

for (const r of coverage) {
  const sk = Object.entries(r.skipped).map(([w, v]) => `${v.n} ${w}`).join(', ');
  console.log(`${r.complete ? 'OK  ' : 'FAIL'} ${r.cat}: Gall lists ${r.listed}, read ${r.read}, kept ${r.kept}${sk ? ` | skipped: ${sk}` : ''}${r.problem ? ` | PROBLEM: ${r.problem}${r.fresh ? '' : ' (kept last week\'s list)'}` : ''}`);
}
if (!fresh) { console.error('Every category failed: gall.nl probably blocked this run. prices.json left as it was.'); process.exit(1); }

const updated = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Amsterdam' });
await writeFile(OUT, JSON.stringify({ updated, coverage, items }));
console.log(`Wrote ${items.length} bottles (${fresh}/${CATS.length} categories refreshed), dated ${updated}.`);
