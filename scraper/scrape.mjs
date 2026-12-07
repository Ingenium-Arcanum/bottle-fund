// Refreshes prices.json from gall.nl with a real (headless) Chrome.
// gall.nl sits behind bot protection that refuses plain HTTP clients, so the
// product tiles are read from inside a browser page, the way a visitor sees them.
// Run: node scraper/scrape.mjs   (writes prices.json in the repo root)
import { chromium } from 'playwright';
import { readFile, writeFile } from 'node:fs/promises';

const OUT = new URL('../prices.json', import.meta.url);
const BASE = 'https://www.gall.nl';

// limit: how many bottles to keep per category, in Gall's own order (most popular first).
const CATS = [
  { cat: 'Whisky', path: '/whisky/', limit: Infinity },
  { cat: 'Rode wijn', path: '/wijn/rode-wijn/', limit: 300 },
  { cat: 'Witte wijn', path: '/wijn/witte-wijn/', limit: 250 },
  { cat: 'Rosé', path: '/wijn/rose-wijn/', limit: 80 },
  { cat: 'Mousserend', path: '/mousserende-wijn/', limit: 120 },
  { cat: 'Rum', path: '/mixen/rum/', limit: 50 },
  { cat: 'Gin', path: '/mixen/gin/', limit: 50 },
  { cat: 'Tequila', path: '/mixen/tequila/', limit: 30 },
  { cat: 'Cognac & brandy', path: '/cognac-brandy/', limit: 40 },
  { cat: 'Port & sherry', path: '/port-sherry/', limit: 60 },
  { cat: 'Likeur', path: '/likeuren/', limit: 40 },
];

const SKIP_NAME = /(\s\+\s|geschenk|giftpack|gift box|met glas|glazen|cadeau|verpakking|alcoholvrij|alcohol free|0[.,]0\s*%|\b0[.,]0\b|proefpakket|tasting)/i;
const SKIP_SUB = /glaswerk|kant en klaar|alcoholvrij/i;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Runs inside the gall.nl page: fetches listing pages and reads each product tile.
async function readCategory({ path, limit }) {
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
  for (let start = 0; start < 3000 && seen.size < limit * 1.6; start += 120) {
    const res = await fetch(`${path}?sz=120&start=${start}`, { credentials: 'include' });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${path} start=${start}`);
    const tiles = parse(new DOMParser().parseFromString(await res.text(), 'text/html'));
    if (!tiles.length) break;
    for (const t of tiles) if (t.id && !seen.has(t.id)) seen.set(t.id, t);
    await new Promise(r => setTimeout(r, 700));
  }
  return [...seen.values()];
}

function clean(raw, { cat, limit }) {
  const out = [], urls = new Set();
  for (const x of raw) {
    const v = x.vol.toUpperCase().replace(/\s|^1X/g, '');
    const cl = +(v.match(/^(\d+(?:[.,]\d+)?)CL$/)?.[1] || '').replace(',', '.');
    if (!x.price || !cl || cl < 35 || cl > 175) continue; // single bottles only: no minis, multipacks or bag-in-box
    if (SKIP_NAME.test(x.name) || SKIP_SUB.test(x.sub)) continue;
    const url = new URL(x.href, BASE).href.replace('://gall.nl', '://www.gall.nl');
    if (urls.has(url)) continue;
    urls.add(url);
    const it = { name: x.name, cat, vol: `${cl} cl`, price: x.price, was: x.was, url };
    if (x.sub) it.taste = x.sub;
    if (x.country) it.country = x.country;
    if (x.rating) it.rating = x.rating;
    if (x.soldOut) it.soldOut = true;
    out.push(it);
    if (out.length >= limit) break;
  }
  return out;
}

const old = JSON.parse(await readFile(OUT, 'utf8').catch(() => '{"items":[]}'));
const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'chrome', headless: true });
const ctx = await browser.newContext({ locale: 'nl-NL', timezoneId: 'Europe/Amsterdam', viewport: { width: 1366, height: 900 } });
const page = await ctx.newPage();

const items = [], report = [];
let fresh = 0;
for (const c of CATS) {
  const prev = old.items.filter(i => i.cat === c.cat);
  let got = [], err = '';
  for (let attempt = 1; attempt <= 2 && !got.length; attempt++) {
    try {
      const resp = await page.goto(BASE + c.path, { waitUntil: 'domcontentloaded', timeout: 60000 });
      if (!resp || resp.status() >= 400) throw new Error(`page answered ${resp ? resp.status() : 'nothing'}`);
      await page.getByRole('button', { name: 'Weigeren' }).click({ timeout: 4000 }).catch(() => {}); // decline cookies
      got = clean(await page.evaluate(readCategory, { path: c.path, limit: c.limit }), c);
    } catch (e) { err = String(e.message || e).split('\n')[0]; await sleep(5000); }
  }
  // Never let a blocked or broken page wipe a category: keep the old list unless the new one looks complete.
  const ok = got.length >= Math.min(5, prev.length || 5) && got.length >= Math.floor(prev.length * 0.5);
  if (ok) { items.push(...got); fresh++; report.push(`${c.cat}: ${got.length}`); }
  else { items.push(...prev); report.push(`${c.cat}: kept ${prev.length} old (${err || `only ${got.length} found`})`); }
}
await browser.close();

console.log(report.join('\n'));
if (!fresh) { console.error('Every category failed: gall.nl probably blocked this run. prices.json left as it was.'); process.exit(1); }

const updated = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Amsterdam' });
await writeFile(OUT, JSON.stringify({ updated, items }));
console.log(`Wrote ${items.length} bottles (${fresh}/${CATS.length} categories refreshed), dated ${updated}.`);
