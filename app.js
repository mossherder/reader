// Reader: reflowed PDF text, scroll-only, position remembered per book.
const $ = (id) => document.getElementById(id);
const bookEl = $('book');
const root = document.documentElement;

// ---------- tiny IndexedDB key/value store (holds the current book's text) ----------
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('reader', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
async function idb(method, ...args) {
  const db = await dbp;
  return new Promise((res, rej) => {
    const req = db.transaction('kv', method === 'get' ? 'readonly' : 'readwrite').objectStore('kv')[method](...args);
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

// ---------- library: every book ever opened (id -> title + position), no file data ----------
const ls = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
let lib = ls.get('lib', {});
let book = null;      // { id, title, blocks: [[type, text], ...] }
let els = [];         // rendered block elements, parallel to book.blocks
let pendingRestore = null;

// ---------- settings ----------
let fs = ls.get('fs', 20);
const applyFs = () => root.style.setProperty('--fs', fs + 'px');
applyFs();

const MODES = ['red', 'dark', 'light'];
const THEME = { red: '#000000', dark: '#000000', light: '#fbf7ef' };
let mode = 'red'; // always start in red
function setMode(m) {
  mode = m;
  root.dataset.mode = m;
  document.querySelector('meta[name="theme-color"]').content = THEME[m];
}

// ---------- rendering ----------
const TAG = { h: 'h2', p: 'p', s: 'div', pg: 'hr' };
function makeEl([type, text]) {
  const el = document.createElement(TAG[type] || 'p');
  if (type === 's') el.className = 'gap';
  if (text) el.textContent = text;
  return el;
}
function appendBlocks(from) {
  const frag = document.createDocumentFragment();
  for (let i = from; i < book.blocks.length; i++) {
    const el = makeEl(book.blocks[i]);
    els.push(el);
    frag.appendChild(el);
  }
  bookEl.appendChild(frag);
}
function renderAll() {
  // books saved before page numbers existed: derive pages from the page-break markers
  if (!book.numPages) {
    let pg = 1;
    for (const b of book.blocks) { if (b[0] === 'pg') pg++; b[2] = pg; }
    book.numPages = pg;
  }
  bookEl.textContent = '';
  els = [];
  appendBlocks(0);
}

// ---------- position ----------
function topIndex(y = window.scrollY) {
  let lo = 0, hi = els.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (els[mid].offsetTop <= y) lo = mid; else hi = mid - 1;
  }
  return lo;
}
function getPos() {
  if (!els.length) return null;
  const i = topIndex(), el = els[i];
  const f = Math.min(1, Math.max(0, (window.scrollY - el.offsetTop) / (el.offsetHeight || 1)));
  return { i, f };
}
function setPos(p) {
  if (!p || !els.length) return;
  const el = els[Math.min(p.i, els.length - 1)];
  window.scrollTo(0, el.offsetTop + p.f * el.offsetHeight);
}
function savePos() {
  if (!book || pendingRestore) return;
  const p = getPos();
  if (!p) return;
  const max = document.documentElement.scrollHeight - innerHeight;
  lib[book.id] = { ...lib[book.id], title: book.title, i: p.i, f: p.f,
    pct: max > 0 ? Math.round((scrollY / max) * 100) : 0, t: Date.now() };
  ls.set('lib', lib);
}
let saveTimer;

// ---------- reading heat: seconds spent on each page, per book ----------
// Time between two scrolls goes to the page that was in the middle of the screen. A gap longer
// than IDLE (fell asleep, put the phone down) is thrown away entirely; hidden time never counts.
const IDLE = 5 * 60 * 1000;
let heat = null, heatId = null;   // heat[page] = seconds
let mark = 0, markPage = 0;
const heatKey = (id) => 'heat:' + id;
function loadHeat() {
  if (!book || heatId === book.id) return;
  heatId = book.id;
  heat = ls.get(heatKey(book.id), {});
}
function midPage() {
  if (!book || !els.length) return 0;
  return book.blocks[topIndex(scrollY + innerHeight / 2)][2] || 1;
}
function credit() {
  const now = Date.now();
  if (book && heat && markPage && mark && !document.hidden) {
    const dt = now - mark;
    if (dt > 0 && dt <= IDLE) heat[markPage] = (heat[markPage] || 0) + dt / 1000;
  }
  mark = document.hidden ? 0 : now;
  markPage = midPage();
}
function saveHeat() {
  if (!heat || !heatId) return;
  const out = {};
  for (const k in heat) out[k] = Math.round(heat[k] * 10) / 10;
  ls.set(heatKey(heatId), out);
}

// thin bar down the right edge, shown while scrolling
const bar = document.createElement('canvas');
bar.id = 'heat';
document.body.appendChild(bar);
let barTimer;
function drawHeat() {
  if (!book || !heat || !book.numPages) return;
  const dpr = devicePixelRatio || 1;
  const H = Math.round(bar.clientHeight * dpr), W = Math.round(bar.clientWidth * dpr);
  if (!H || !W) return;
  if (bar.height !== H) bar.height = H;
  if (bar.width !== W) bar.width = W;
  const c = bar.getContext('2d');
  c.clearRect(0, 0, W, H);
  c.fillStyle = getComputedStyle(root).getPropertyValue('--fg').trim() || '#b3271e';
  c.globalAlpha = 0.15;                                  // faint track
  c.fillRect(0, 0, W, H);
  const N = book.numPages;
  const rows = new Float32Array(H);
  let max = 0;
  for (const k in heat) { if (heat[k] > max) max = heat[k]; }
  for (const k in heat) {
    const p = +k;
    if (!(p >= 1 && p <= N) || !heat[k]) continue;
    const a = Math.floor(((p - 1) / N) * H), b = Math.max(a + 1, Math.floor((p / N) * H));
    for (let r = a; r < b && r < H; r++) if (heat[k] > rows[r]) rows[r] = heat[k];
  }
  if (max > 0) {
    for (let r = 0; r < H; r++) {
      if (!rows[r]) continue;
      c.globalAlpha = 0.25 + 0.75 * Math.sqrt(rows[r] / max);
      c.fillRect(0, r, W, 1);
    }
  }
  // where you are now
  const cur = midPage();
  if (cur) {
    const y = Math.min(H - 2 * dpr, Math.floor(((cur - 0.5) / N) * H) - dpr);
    c.globalAlpha = 1;
    c.fillRect(0, Math.max(0, y), W, 2 * dpr);
  }
}
function showHeat() {
  if (!book || !els.length) return;
  loadHeat();
  drawHeat();
  bar.classList.add('on');
  clearTimeout(barTimer);
  barTimer = setTimeout(() => bar.classList.remove('on'), 1500);
}

// ---------- page label ("3/145") ----------
function updatePage() {
  const el = $('page');
  if (!book || !els.length) { el.hidden = true; return; }
  el.textContent = `${book.blocks[topIndex()][2] || 1}/${book.numPages}`;
  el.hidden = false;
}
let pageFrame = 0;
addEventListener('scroll', () => {
  clearTimeout(saveTimer); saveTimer = setTimeout(() => { savePos(); saveHeat(); }, 300);
  if (!pageFrame) pageFrame = requestAnimationFrame(() => { pageFrame = 0; updatePage(); loadHeat(); credit(); showHeat(); });
}, { passive: true });
addEventListener('pagehide', () => { credit(); savePos(); saveHeat(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { credit(); savePos(); saveHeat(); }
  else { loadHeat(); credit(); }               // start a fresh stretch; time away never counts
});

// ---------- PDF -> reflowable blocks ----------
let pdfjs;
async function loadPdfjs() {
  if (!pdfjs) {
    pdfjs = await import('./vendor/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs', import.meta.url).href;
  }
  return pdfjs;
}

const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const isPageNum = (t) => /^\s*(page\s*)?[\divxlc]{1,6}\s*$/i.test(t);
// Some PDFs (often old ebook conversions) encode "f" with broken font codes that show up as
// control characters (boxes). Map control chars touching a letter back to "f"; drop any others.
// Also expand real ligature characters (ﬁ ﬂ ﬀ ...) to plain letters.
// Run this on whole lines, not single text items: pdf.js often splits a word so the bad
// character sits alone in its own item, where it has no neighbouring letter to go by.
const LIG = { '\uFB00': 'ff', '\uFB01': 'fi', '\uFB02': 'fl', '\uFB03': 'ffi', '\uFB04': 'ffl', '\uFB05': 'st', '\uFB06': 'st' };
const BAD = '[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F]'; // C0 + DEL + C1 controls
const BAD_F = new RegExp(`(?<=\\p{L})${BAD}|${BAD}(?=\\p{L})`, 'gu');
const BAD_ANY = new RegExp(BAD, 'g');
const fixText = (t) => t
  .replace(BAD_F, 'f')
  .replace(BAD_ANY, '')
  .replace(/[\uFB00-\uFB06]/g, (c) => LIG[c]);
const ENDS = /[.!?:;"”’)\]…—–]\s*$/;

function pageToBlocks(items) {
  // 1. group text items into lines
  const lines = [];
  let cur = null;
  for (const it of items) {
    if (typeof it.str !== 'string') continue;
    const x = it.transform[4], y = it.transform[5];
    const h = it.height || Math.hypot(it.transform[2], it.transform[3]) || 10;
    if (cur && Math.abs(y - cur.y) > h * 0.6) { lines.push(cur); cur = null; }
    if (!cur) cur = { text: '', x, y, h: 0, r: x };
    cur.text += it.str;
    cur.h = Math.max(cur.h, h);
    cur.x = Math.min(cur.x, x);
    cur.r = Math.max(cur.r, x + (it.width || 0));
    if (it.hasEOL) { lines.push(cur); cur = null; }
  }
  if (cur) lines.push(cur);
  for (const l of lines) l.text = fixText(l.text);
  let L = lines.filter((l) => l.text.trim());
  // drop page numbers at top/bottom
  if (L.length && isPageNum(L[0].text)) L.shift();
  if (L.length && isPageNum(L[L.length - 1].text)) L.pop();
  if (!L.length) return [];

  // 2. page metrics
  const bodyH = median(L.map((l) => l.h));
  const gaps = [];
  for (let k = 1; k < L.length; k++) { const g = L[k - 1].y - L[k].y; if (g > 0) gaps.push(g); }
  const gap = median(gaps) || bodyH * 1.2;
  const left = median(L.filter((l) => Math.abs(l.h - bodyH) < bodyH * 0.2).map((l) => l.x)) || Math.min(...L.map((l) => l.x));
  const right = Math.max(...L.map((l) => l.r));

  // Lines that reach the right margin only wrapped; lines that stop short were broken on purpose.
  // Justified text hits the margin almost exactly, so a tight threshold works; ragged-right needs slack.
  const full = L.filter((l) => l.r > right - bodyH * 0.5).length;
  const shortBy = full > L.length * 0.5 ? bodyH * 1.2 : bodyH * 3;

  // 3. lines -> paragraphs / headings / scene gaps
  const blocks = [];
  let para = null, prev = null;
  const flush = () => { if (para) blocks.push(['p', para.replace(/[ \t]+/g, ' ').trim()]); para = null; };
  for (const l of L) {
    const text = l.text.replace(/\s+/g, ' ').trim();
    const dy = prev ? prev.y - l.y : 0;
    if (prev && dy > gap * 2.2 && (para || (blocks.length && blocks[blocks.length - 1][0] === 'p'))) { flush(); blocks.push(['s', '']); } // scene break / blank line
    if (l.h > bodyH * 1.25 && text.length < 120) {
      flush();
      const last = blocks[blocks.length - 1];
      if (last && last[0] === 'h' && prev && prev.h > bodyH * 1.25) last[1] += ' ' + text;
      else blocks.push(['h', text]);
      prev = l;
      continue;
    }
    const short = prev && prev.r < right - shortBy;
    const newPara = !para || !prev ||
      dy > gap * 1.45 ||                       // vertical gap
      l.x - left > bodyH * 0.8 ||              // indented first line
      (short && ENDS.test(prev.text));         // previous line ended short at a sentence end
    if (newPara) { flush(); para = text; }
    else if (short) para += '\n' + text;       // author's line break (verse, letters, lists)
    else if (/[A-Za-z]-$/.test(para) && /^[a-z]/.test(text)) para = para.slice(0, -1) + text; // de-hyphenate
    else para += ' ' + text;
    prev = l;
  }
  flush();
  while (blocks.length && blocks[blocks.length - 1][0] === 's') blocks.pop();
  return blocks.filter((b) => b[0] === 's' || b[1]);
}

async function openFile(file) {
  if (!file) return;
  credit(); savePos(); saveHeat();
  heat = null; heatId = null; mark = 0; markPage = 0;
  status('Opening…');
  const lib_ = await loadPdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  let pdf;
  try {
    pdf = await lib_.getDocument({ data, isEvalSupported: false }).promise;
  } catch (e) {
    status('Could not open that PDF', 3000);
    return;
  }
  const id = pdf.fingerprints[0];
  const title = file.name.replace(/\.pdf$/i, '');
  book = { id, title, numPages: pdf.numPages, blocks: [] };
  bookEl.textContent = '';
  els = [];
  showEmpty(false);
  window.scrollTo(0, 0);
  const known = lib[id];
  pendingRestore = known ? { i: known.i, f: known.f } : null;
  ls.set('cur', id);

  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const tc = await page.getTextContent();
    page.cleanup();
    const blocks = pageToBlocks(tc.items);
    for (const b of blocks) b[2] = n;
    const from = book.blocks.length;
    // join a paragraph that continues across the page break (skipping the marker we left after it)
    let li = from - 1;
    if (li >= 0 && book.blocks[li][0] === 'pg') li--;
    const last = book.blocks[li];
    if (last && last[0] === 'p' && blocks[0] && blocks[0][0] === 'p' &&
        !ENDS.test(last[1]) && /^[a-z(“"'‘,;]/.test(blocks[0][1])) {
      const next = blocks.shift()[1];
      last[1] = /[A-Za-z]-$/.test(last[1]) ? last[1].slice(0, -1) + next : last[1] + ' ' + next;
      els[li].textContent = last[1];
    }
    // page break marker (placed after any paragraph carried over from the previous page)
    if (from && book.blocks[from - 1][0] !== 'pg') book.blocks.push(['pg', '', n]);
    book.blocks.push(...blocks);
    appendBlocks(from);
    if (n === 1 || n % 10 === 0) updatePage();
    if (pendingRestore && els.length > pendingRestore.i + 1) { setPos(pendingRestore); pendingRestore = null; }
    if (n % 10 === 0 || n === pdf.numPages) status(`Loading ${Math.round((n / pdf.numPages) * 100)}%`);
  }
  pdf.destroy();
  if (book.blocks.length && book.blocks[book.blocks.length - 1][0] === 'pg') { book.blocks.pop(); els.pop().remove(); }
  if (pendingRestore) { setPos(pendingRestore); pendingRestore = null; }

  if (!book.blocks.length) {
    status('No text found — scanned PDFs aren’t supported yet', 4000);
    showEmpty(true);
    return;
  }
  await idb('put', book, 'book');
  status('', 0);
  updatePage();
  savePos();
  loadHeat(); credit();
}

// ---------- UI ----------
let statusTimer;
function status(msg, ms) {
  const el = $('status');
  clearTimeout(statusTimer);
  el.textContent = msg;
  el.hidden = !msg;
  if (ms !== undefined) statusTimer = setTimeout(() => (el.hidden = true), ms);
}
function showEmpty(on) {
  $('empty').hidden = !on;
  if (on) $('page').hidden = true;
  if (!on) return;
  const ul = $('recent');
  ul.textContent = '';
  Object.values(lib).sort((a, b) => b.t - a.t).slice(0, 5).forEach((b) => {
    const li = document.createElement('li');
    li.textContent = `${b.title} · ${b.pct ?? 0}%`;
    ul.appendChild(li);
  });
}
function changeFs(d) {
  const p = getPos();
  fs = Math.min(40, Math.max(12, fs + d));
  applyFs();
  ls.set('fs', fs);
  setPos(p);
}

$('file').addEventListener('change', (e) => { openFile(e.target.files[0]); e.target.value = ''; });
$('smaller').addEventListener('click', () => changeFs(-2));
$('bigger').addEventListener('click', () => changeFs(2));
$('mode').addEventListener('click', () => setMode(MODES[(MODES.indexOf(mode) + 1) % MODES.length]));
$('toggle').addEventListener('click', () => {
  const open = $('row').hidden;
  $('row').hidden = !open;
  $('tools').classList.toggle('open', open);
  $('toggle').setAttribute('aria-expanded', open);
  $('toggle').setAttribute('aria-label', open ? 'Hide tools' : 'Show tools');
});

// ---------- start ----------
setMode('red');
(async () => {
  try { book = await idb('get', 'book'); } catch { book = null; }
  if (!book) return showEmpty(true);
  renderAll();
  const p = lib[book.id];
  if (p) setPos(p);
  updatePage();
  loadHeat(); credit();
})();

// ---------- updates ----------
// Home Screen apps usually resume instead of relaunching, so check for a new version whenever the
// app comes back to the foreground. When a new version takes over, reload once (position is saved).
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return; // first install: nothing to refresh
    reloading = true;
    credit(); savePos(); saveHeat();
    location.reload();
  });
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
    document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
  }).catch(() => {});
}
