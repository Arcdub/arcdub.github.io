// Keeps arcdub.github.io in step with the apps' live listings. Run daily by .github/workflows/sync.yml (or by hand:
// cd tools && npm ci && node sync.mjs). For each app in apps.config.json it reads Google Play's public listing, Apple's
// lookup service, or a public GitHub repo's fastlane listing; then rewrites the app cards and sheet data in index.html,
// the icons and the screenshots (360 px JPEGs). An app whose listing cannot be read keeps what it had, and the run is
// marked failed so GitHub says so; nothing broken is published.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36';
const STATE = path.join(ROOT, 'data', 'state.json');
const MAX_SHOTS = 6;

async function get(url, kind = 'text') {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9' } });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      return kind === 'json' ? await r.json() : kind === 'bytes' ? Buffer.from(await r.arrayBuffer()) : await r.text();
    } catch (e) { if (i === 2) throw e; await new Promise(r => setTimeout(r, 2000 * (i + 1))); }
  }
}
const decode = s => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');

// ---- Google Play: the public listing page
async function play(id) {
  const html = await get(`https://play.google.com/store/apps/details?id=${encodeURIComponent(id)}&hl=en_US&gl=US`);
  if (html === null) return null;   // not published
  const short = decode((/<meta name="description" property="og:description" content="([^"]*)"/.exec(html) || [])[1] || '').trim();
  const block = (/data-g-id="description"[^>]*>([\s\S]*?)<\/div>/.exec(html) || [])[1] || '';
  const full = decode(block.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).trim();
  const shots = new Map();
  for (const m of html.matchAll(/<img[^>]*>/g)) {
    const n = /alt="Screenshot (\d+) of \d+"/.exec(m[0]); const src = /src="(https:\/\/play-lh\.googleusercontent\.com\/[^"=]+)/.exec(m[0]);
    if (n && src && !shots.has(+n[1])) shots.set(+n[1], src[1]);
  }
  const icon = (/<img[^>]*src="(https:\/\/play-lh\.googleusercontent\.com\/[^"=]+)[^"]*"[^>]*alt="Icon image"/.exec(html) || [])[1];
  if (!short || !full || !shots.size) throw new Error(`Google Play page for ${id} did not read as expected (the page may have changed)`);
  return {
    short, full, icon: icon && icon + '=s256',
    shots: [...shots.entries()].sort((a, b) => a[0] - b[0]).map(e => e[1] + '=w720')
  };
}

// ---- the App Store: Apple's lookup service
async function apple(bundle) {
  const j = await get(`https://itunes.apple.com/lookup?bundleId=${encodeURIComponent(bundle)}&country=us`, 'json');
  const r = j && j.results && j.results[0];
  if (!r) return null;
  return {
    id: String(r.trackId), short: '', full: (r.description || '').trim(), icon: r.artworkUrl512,
    shots: (r.screenshotUrls || []).map(u => u.replace(/\/[^/]+$/, '/720x0w.jpg'))
  };
}

// ---- a public GitHub repo: its fastlane listing (en-US) and latest release
async function github(repo) {
  const raw = p => `https://raw.githubusercontent.com/${repo}/HEAD/fastlane/metadata/android/en-US/${p}`;
  const [short, full, list, rel] = await Promise.all([
    get(raw('short_description.txt')), get(raw('full_description.txt')),
    get(`https://api.github.com/repos/${repo}/contents/fastlane/metadata/android/en-US/images/phoneScreenshots`, 'json'),
    get(`https://api.github.com/repos/${repo}/releases/latest`, 'json')
  ]);
  if (!short || !full || !Array.isArray(list) || !list.length) throw new Error(`${repo}: its fastlane listing did not read as expected`);
  return {
    short: short.trim(), full: full.trim(), icon: raw('images/icon.png'), released: !!(rel && rel.tag_name),
    shots: list.filter(f => /\.(png|jpe?g|webp)$/i.test(f.name)).sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true })).map(f => f.download_url)
  };
}

// ---- the sheet's words, taken from the listing's own: its first real paragraph, and its first bullet lines
const BULLET = /^\s*(?:[•●▪◦*–-])\s+/;
function about(full) {
  const paras = full.split(/\n\s*\n/).map(p => p.replace(/\s*\n\s*/g, ' ').trim()).filter(Boolean);
  const p = paras.find(x => x.length >= 80 && !BULLET.test(x) && x !== x.toUpperCase()) || paras[0] || '';
  if (p.length <= 460) return p;
  const cut = p.slice(0, 460), end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > 120 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, '') + '…';
}
function points(full) {
  return full.split('\n').filter(l => BULLET.test(l)).map(l => l.replace(BULLET, '').trim()).filter(l => l.length > 3).slice(0, 5);
}

// ---- images: icons as 256 px PNGs, screenshots as 360 px wide JPEGs; fetched again only when the listing's change
async function saveIcon(url, id) {
  const buf = await get(url, 'bytes'); if (!buf) throw new Error(`no icon at ${url}`);
  await sharp(buf).resize(256, 256, { fit: 'cover' }).png().toFile(path.join(ROOT, 'icons', `${id}.png`));
}
async function saveShots(urls, id) {
  const dir = path.join(ROOT, 'shots', id), out = [];
  const bufs = [];
  for (const u of urls.slice(0, MAX_SHOTS)) { const b = await get(u, 'bytes'); if (!b) throw new Error(`no screenshot at ${u}`); bufs.push(b); }
  await fs.rm(dir, { recursive: true, force: true }); await fs.mkdir(dir, { recursive: true });
  for (const [i, b] of bufs.entries()) {
    const file = `${String(i + 1).padStart(2, '0')}.jpg`;
    const info = await sharp(b).resize({ width: 360 }).flatten({ background: '#000' }).jpeg({ quality: 84, mozjpeg: true }).toFile(path.join(dir, file));
    out.push({ file, w: info.width, h: info.height });
  }
  return out;
}
// ---- the page: the cards (between <!-- apps:cards --> markers) and the sheets' data (between /*apps:data*/ markers)
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const PLAY = 'https://play.google.com/store/apps/details?id=', APPLE = 'https://apps.apple.com/app/id';
const DL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v11.2l3.6-3.6 1.4 1.4L12 17l-5-5 1.4-1.4 3.6 3.6V3zM5 19h14v2H5z"/></svg>';
const soonOf = s => !s.play && !s.apple && !(s.github && s.github.released);
function getHtml(a, s) {
  if (s.play || s.apple) return '<div class="badges">'
    + (s.play ? `<a class="badge gp" href="${PLAY}${esc(a.play)}"><img src="badges/google-play.png" alt="Get it on Google Play"></a>` : '')
    + (s.apple ? `<a class="badge" href="${APPLE}${esc(s.apple)}"><img src="badges/app-store.svg" alt="Download on the App Store"></a>` : '') + '</div>';
  if (s.github && s.github.released) return '<div class="stores">'
    + `<a class="store" href="https://github.com/${esc(a.github)}/releases/latest/download/${esc(a.apk)}">${DL}Download for Android</a>`
    + `<a class="store" href="https://github.com/${esc(a.github)}/releases/latest">${esc(a.more || 'All downloads')}</a></div>`;
  return '<span class="soon"><i></i>Coming to Google Play and the App Store</span>';
}
const MORE = '<button type="button" class="more" aria-haspopup="dialog">Screenshots and details <b aria-hidden="true">›</b></button>';
function card(a, s) {
  const icon = `<img class="icon" src="icons/${a.id}.png?v=${s.v}" alt="">`, title = `<div><h2>${esc(a.name)}</h2><div class="kind">${esc(a.kind)}</div></div>`;
  if (a.feature) return `    <article class="app feature" data-app="${a.id}">\n      ${icon}\n      <div class="body">\n        ${title}\n        <p>${esc(s.short)}</p>\n        ${getHtml(a, s)}\n      </div>\n      ${MORE}\n    </article>`;
  return `    <article class="app" data-app="${a.id}">\n${soonOf(s) ? '      <span class="tag">SOON</span>\n' : ''}      <div class="top">${icon}${title}</div>\n      <p>${esc(s.short)}</p>\n      ${getHtml(a, s)}\n      ${MORE}\n    </article>`;
}
function sheetData(a, s) {
  return { name: a.name, kind: a.kind, v: s.v, about: s.about, points: s.points, shots: s.shots.map(x => [x.file, x.w, x.h]), get: getHtml(a, s) };
}
async function render(cfg, state) {
  const file = path.join(ROOT, 'index.html');
  let html = await fs.readFile(file, 'utf8');
  const cards = cfg.apps.map(a => card(a, state[a.id])).join('\n\n');
  const data = Object.fromEntries(cfg.apps.map(a => [a.id, sheetData(a, state[a.id])]));
  const c = /(<!-- apps:cards[^>]*-->)[\s\S]*?(<!-- \/apps:cards -->)/, d = /(\/\*apps:data\*\/)[\s\S]*?(\/\*\/apps:data\*\/)/;
  if (!c.test(html) || !d.test(html)) throw new Error('index.html has lost its apps:cards or apps:data markers');
  html = html.replace(c, `$1\n${cards}\n    $2`).replace(d, () => `/*apps:data*/ ${JSON.stringify(data, null, 1).replace(/<\//g, '<\\/')} /*/apps:data*/`);
  await fs.writeFile(file, html);
}

// ---- each app: its listings, or what it had
async function main() {
  const cfg = JSON.parse(await fs.readFile(path.join(ROOT, 'tools', 'apps.config.json'), 'utf8'));
  let state = {}; try { state = JSON.parse(await fs.readFile(STATE, 'utf8')); } catch { }
  const failed = [], changed = [];
  for (const a of cfg.apps) {
    const prev = state[a.id] || {}, f = a.fallback || {};
    try {
      const gp = a.play ? await play(a.play) : null, ap = a.apple ? await apple(a.apple) : null, gh = a.github ? await github(a.github) : null;
      const src = gp || ap || gh;   // words and pictures: Google Play first, then the App Store, then GitHub
      const next = { play: !!gp, apple: ap ? ap.id : null, github: gh ? { released: gh.released } : null };
      if (src) {
        next.short = (gp && gp.short) || (gh && gh.short) || prev.short || f.short || '';   // Apple has no short description
        next.about = about(src.full); next.points = points(src.full);
        if (!next.points.length && a.points) next.points = a.points;   // a listing written in paragraphs: the config's own points
        if (!next.about) throw new Error('its listing has no description');
        next.shotSrc = src.shots.slice(0, MAX_SHOTS);
        const newShots = JSON.stringify(next.shotSrc) !== JSON.stringify(prev.shotSrc) || !(prev.shots || []).length;
        next.shots = newShots ? await saveShots(next.shotSrc, a.id) : prev.shots;
        next.iconSrc = src.icon || prev.iconSrc;
        if (src.icon && src.icon !== prev.iconSrc) await saveIcon(src.icon, a.id);
        next.v = newShots || next.iconSrc !== prev.iconSrc ? Date.now().toString(36) : prev.v;
      } else {
        Object.assign(next, { short: f.short || prev.short || '', about: f.about || prev.about || '', points: f.points || prev.points || [], shots: await shotsOnDisk(a.id), v: prev.v || 'a' });
      }
      const was = JSON.stringify(prev), now = JSON.stringify(next);
      if (was !== now) changed.push(a.name);
      state[a.id] = next;
    } catch (e) {
      failed.push(`${a.name}: ${e.message}`);
      if (!state[a.id]) state[a.id] = { short: f.short || '', about: f.about || '', points: f.points || [], shots: await shotsOnDisk(a.id), v: 'a', play: false, apple: null, github: null };
    }
  }
  await fs.mkdir(path.dirname(STATE), { recursive: true });
  await fs.writeFile(STATE, JSON.stringify(state, null, 2) + '\n');
  await render(cfg, state);
  const report = [`Updated: ${changed.join(', ') || 'nothing changed'}`, ...failed.map(x => `Could not read: ${x}`)].join('\n');
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, report.replace(/^/gm, '- ') + '\n');
  if (failed.length) process.exitCode = 2;   // the workflow still publishes the rest, then marks the run failed
}
main().catch(e => { console.error(e); process.exitCode = 1; });

// the screenshots already there (the first run, and apps not on a store yet)
async function shotsOnDisk(id) {
  const dir = path.join(ROOT, 'shots', id); let names = [];
  try { names = (await fs.readdir(dir)).filter(n => n.endsWith('.jpg')).sort(); } catch { }
  const out = [];
  for (const file of names) { const m = await sharp(path.join(dir, file)).metadata(); out.push({ file, w: m.width, h: m.height }); }
  return out;
}
