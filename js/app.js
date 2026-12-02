import {
  $, $$, uid, esc, clamp, tick, pad2, makeCanvas, release, fitCanvas, blobToCanvas, canvasToBlob,
  downloadBlob, safeFilename, fmtBytes, fmtDay, defaultDocName, rafThrottle, isTouch,
} from './util.js';
import { db } from './db.js';
import { icon } from './icons.js';
import { detectQuad, fullCorners, isSaneQuad } from './detect.js';
import { warp, rotate } from './warp.js';
import { FILTERS, applyFilter, cloneCanvas } from './filters.js';
import { ingest, ingestFile, renderFinal, exportJpeg, drawOverlays, PREVIEW_MAX } from './process.js';
import { buildPdf, buildZip } from './pdf.js';
import { CropEditor } from './crop.js';
import { Camera } from './camera.js';
import { SignaturePad } from './signature.js';
import * as OCR from './ocr.js';

const REPO_URL = 'https://github.com/Cycle01/wonlinescanner';
const app = $('#app');
const CLIP = `<svg class="clip" viewBox="0 0 24 62" aria-hidden="true"><path d="M17 22v26a5 5 0 0 1-10 0V10a7 7 0 0 1 14 0v40a9 9 0 0 1-18 0V18"/></svg>`;

const S = {
  docs: [],
  doc: null,
  search: '',
  sort: 'recent',
  review: null,
  scanTarget: null,
  importTarget: null,
  importReplace: false,
  cam: null,
  camShots: [],
  camMode: 'single',
  camAuto: true,
  camTorch: false,
  viewer: null,
  pendingSign: false,
  installEvt: null,
  rendered: null,
  routeName: null,
  cleanup: null,
  prefs: {
    filter: 'clean',
    lang: 'eng',
    export: { format: 'pdf', size: 'auto', margin: 'none', quality: 'balanced', layout: 'single', watermark: '' },
  },
};

const savePrefs = () => db.set('prefs', S.prefs).catch(() => {});

// ================================================================ routing

function parse(hash = location.hash) {
  const parts = (hash.replace(/^#/, '') || '/').split('/').filter(Boolean);
  if (parts[0] === 'doc' && parts[1] && parts[2] === 'p') return { name: 'viewer', id: parts[1], index: parseInt(parts[3], 10) || 0 };
  if (parts[0] === 'doc' && parts[1]) return { name: 'doc', id: parts[1] };
  if (parts[0] === 'scan') return { name: 'scan' };
  if (parts[0] === 'review') return { name: 'review' };
  return { name: 'home' };
}

function nav(hash, replace = false) {
  const i = history.state?.i ?? 0;
  if (replace) history.replaceState({ i }, '', hash);
  else history.pushState({ i: i + 1 }, '', hash);
  render();
}

function back(fallback = '#/') {
  if ((history.state?.i ?? 0) > 0) history.back();
  else nav(fallback, true);
}

let renderSeq = 0;
async function render() {
  const r = parse();
  const seq = ++renderSeq;
  S.rendered = location.hash || '#/';
  if (S.cleanup) { const c = S.cleanup; S.cleanup = null; try { c(); } catch (_) {} }
  if (S.routeName === 'review' && r.name !== 'review') dropReview();
  // a route change never keeps stray sheets around
  while (modals.length) dismiss(modals.pop(), true);
  S.routeName = r.name;
  document.body.dataset.view = r.name;
  const dark = r.name === 'scan' || r.name === 'review' || r.name === 'viewer';
  $('meta[name="theme-color"]').setAttribute('content', dark ? '#0E0E0C' : '#F2EFE8');
  window.scrollTo(0, 0);
  try {
    if (r.name === 'home') await viewHome(seq);
    else if (r.name === 'doc') await viewDoc(r.id, seq);
    else if (r.name === 'viewer') await viewViewer(r.id, r.index, seq);
    else if (r.name === 'scan') await viewScan(seq);
    else if (r.name === 'review') viewReview();
  } catch (err) {
    console.error(err);
    toast('Something went wrong: ' + (err.message || err));
  }
}

addEventListener('popstate', (e) => {
  const i = e.state?.i ?? 0;
  while (modals.length && modals[modals.length - 1].idx > i) dismiss(modals.pop());
  const waiters = popWaiters.splice(0);
  if ((location.hash || '#/') !== S.rendered) render();
  waiters.forEach((fn) => fn());
});

addEventListener('hashchange', () => { if ((location.hash || '#/') !== S.rendered) render(); });

// ================================================================ modals, toasts, busy

const modals = [];
const popWaiters = [];

function openModal(html, { cls = '', onClose } = {}) {
  const el = document.createElement('div');
  el.className = 'modal ' + cls;
  el.innerHTML = `<div class="modal-veil" data-close></div><div class="sheet" role="dialog" aria-modal="true">${html}</div>`;
  document.body.appendChild(el);
  const idx = (history.state?.i ?? 0) + 1;
  history.pushState({ i: idx, modal: true }, '', location.hash);
  const m = { el, onClose, idx };
  modals.push(m);
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) { e.preventDefault(); closeModal(); }
  });
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('open')));
  return m;
}

function closeModal() {
  return new Promise((resolve) => {
    if (!modals.length) return resolve();
    popWaiters.push(resolve);
    history.back();
  });
}

function dismiss(m, instant = false) {
  m.el.classList.remove('open');
  if (instant) m.el.remove();
  else setTimeout(() => m.el.remove(), 280);
  try { m.onClose && m.onClose(); } catch (_) {}
}

function sheet(title, body, sub = '') {
  return `<div class="sheet-grip" aria-hidden="true"></div>
    <header class="sheet-head">
      <div><h2>${title}</h2>${sub ? `<p class="ital">${sub}</p>` : ''}</div>
      <button class="icon-btn" data-close aria-label="Close">${icon('x')}</button>
    </header>
    <div class="sheet-body">${body}</div>`;
}

function confirmDialog({ title, body = '', ok = 'OK', danger = false }) {
  return new Promise((resolve) => {
    let yes = false;
    const m = openModal(`<div class="dialog">
        <h2 class="display-s">${title}</h2>
        ${body ? `<p>${body}</p>` : ''}
        <div class="dialog-actions">
          <button class="btn ghost" data-close>Cancel</button>
          <button class="btn ${danger ? 'danger' : 'primary'}" data-yes>${ok}</button>
        </div>
      </div>`, { cls: 'center', onClose: () => resolve(yes) });
    m.el.querySelector('[data-yes]').addEventListener('click', () => { yes = true; closeModal(); });
    setTimeout(() => m.el.querySelector('[data-yes]').focus(), 60);
  });
}

function promptDialog({ title, value = '', ok = 'Save', placeholder = '' }) {
  return new Promise((resolve) => {
    let result = null;
    const m = openModal(`<form class="dialog">
        <h2 class="display-s">${title}</h2>
        <input class="input" name="v" value="${esc(value)}" placeholder="${esc(placeholder)}" maxlength="120" autocomplete="off" spellcheck="false">
        <div class="dialog-actions">
          <button type="button" class="btn ghost" data-close>Cancel</button>
          <button type="submit" class="btn primary">${ok}</button>
        </div>
      </form>`, { cls: 'center', onClose: () => resolve(result) });
    const form = m.el.querySelector('form');
    const input = form.querySelector('input');
    setTimeout(() => { input.focus(); input.select(); }, 80);
    form.addEventListener('submit', (e) => { e.preventDefault(); result = input.value.trim(); closeModal(); });
  });
}

function menu(title, items) {
  const m = openModal(sheet(title, `<ul class="menu">${items.map((it, k) => `
      <li><button data-k="${k}" class="${it.danger ? 'danger' : ''}">${icon(it.icon)}<span>${it.label}</span>${it.hint ? `<em class="ital">${it.hint}</em>` : ''}</button></li>`).join('')}
    </ul>`), { cls: 'menu-sheet' });
  m.el.querySelectorAll('[data-k]').forEach((b) => b.addEventListener('click', async () => {
    const it = items[+b.dataset.k];
    await closeModal();
    it.run();
  }));
}

let toastTimer;
function toast(msg, { action, onAction, timeout = 3200 } = {}) {
  let root = $('#toast');
  if (!root) { root = document.createElement('div'); root.id = 'toast'; root.setAttribute('role', 'status'); document.body.appendChild(root); }
  root.innerHTML = `<span>${esc(msg)}</span>${action ? `<button>${esc(action)}</button>` : ''}`;
  if (action) root.querySelector('button').addEventListener('click', () => { root.classList.remove('on'); onAction && onAction(); });
  root.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => root.classList.remove('on'), timeout);
}

function busy(label) {
  const el = document.createElement('div');
  el.className = 'busy';
  el.innerHTML = `<div class="busy-card"><div class="feeder" aria-hidden="true"><span class="slot"></span><span class="tray"><span class="feed"><i></i><i></i><i></i><i></i></span></span></div>
    <p class="busy-label">${esc(label)}</p><div class="busy-bar"><i></i></div></div>`;
  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.add('on'));
  return {
    set(text, frac) {
      el.querySelector('.busy-label').textContent = text;
      if (frac !== undefined) { el.classList.add('has-bar'); el.querySelector('.busy-bar i').style.width = Math.round(frac * 100) + '%'; }
    },
    done() { el.classList.remove('on'); setTimeout(() => el.remove(), 200); },
  };
}

// ================================================================ object URLs

const urls = new Map();
function pageUrl(page, kind = 'thumb') {
  const key = page.id + ':' + kind;
  const c = urls.get(key);
  if (c && c.v === page.v) return c.url;
  if (c) URL.revokeObjectURL(c.url);
  const url = URL.createObjectURL(page[kind]);
  urls.set(key, { v: page.v, url });
  return url;
}
function forgetUrls(pageId) {
  for (const k of ['thumb', 'processed']) {
    const c = urls.get(pageId + ':' + k);
    if (c) { URL.revokeObjectURL(c.url); urls.delete(pageId + ':' + k); }
  }
}

// ================================================================ shared chrome

function topbar() {
  return `<header class="topbar">
    <a class="brand" href="#/" data-nav aria-label="Wonline Scanner, home">
      <span class="tape">Wonline</span><span class="brand-sub ital">scanner</span>
    </a>
    <div class="top-actions">
      <button class="pill-btn" data-act="install" ${S.installEvt ? '' : 'hidden'}>${icon('install')}<span>Install</span></button>
      <button class="icon-btn" data-act="about" aria-label="About and privacy">${icon('info')}</button>
    </div>
  </header>`;
}

function dock() {
  return `<nav class="dock" aria-label="New scan">
    <button class="dock-btn" data-act="import">${icon('photos')}<span>Import</span></button>
    <button class="dock-scan" data-act="scan" aria-label="Scan with camera"><span>Scan</span><i class="shutter" aria-hidden="true"></i></button>
  </nav>`;
}

// ================================================================ home

async function viewHome(seq) {
  const docs = await db.docs();
  if (seq !== renderSeq) return;
  S.docs = docs;
  const pages = docs.reduce((s, d) => s + d.pageIds.length, 0);
  const bytes = docs.reduce((s, d) => s + (d.bytes || 0), 0);
  app.innerHTML = `<div class="screen home">
    ${topbar()}
    <main class="wrap">
      <section class="intro">
        <h1><span class="display">Documents</span><span class="tape red">${pad2(docs.length)} filed</span></h1>
        <p class="meta ital">${docs.length ? `${pages} page${pages === 1 ? '' : 's'}, ${fmtBytes(bytes)}, kept on this device only` : 'Free, private, and nothing ever leaves this device'}</p>
      </section>
      ${docs.length ? `
        <div class="finder">
          <label class="search">${icon('search')}<input id="search" type="search" placeholder="Search names &amp; text" value="${esc(S.search)}" autocomplete="off"></label>
          <div class="sorter" role="group" aria-label="Sort">
            <button data-sort="recent" class="${S.sort === 'recent' ? 'on' : ''}">Recent</button>
            <button data-sort="name" class="${S.sort === 'name' ? 'on' : ''}">A–Z</button>
          </div>
        </div>
        <ul class="doc-grid" id="doc-grid"></ul>` : emptyState()}
    </main>
    ${dock()}
  </div>`;
  if (!docs.length) return;
  renderGrid();
  const input = $('#search');
  input.addEventListener('input', () => { S.search = input.value; renderGrid(); });
  $$('.sorter button').forEach((b) => b.addEventListener('click', () => {
    S.sort = b.dataset.sort;
    $$('.sorter button').forEach((x) => x.classList.toggle('on', x === b));
    renderGrid();
  }));
}

function emptyState() {
  return `<section class="empty">
    <div class="empty-art" aria-hidden="true">
      <div class="pg back"></div>
      <div class="pg front"><i class="h"></i><i></i><i></i><i class="s"></i><i></i><i></i><i class="s"></i></div>
      ${CLIP}
      <div class="stamp">Empty<small>nothing filed yet</small></div>
    </div>
    <h2 class="display-s">Nothing in the <em>drawer.</em></h2>
    <p>Scan a receipt, a contract, a page of notes. Pages get straightened, cleaned up and kept right here in your browser. Nothing is uploaded, ever.</p>
    <ul class="tags">
      ${['Edge detection', 'Perspective fix', 'Clean-up filters', 'PDF & JPG', 'Text recognition', 'Signatures', 'Works offline']
        .map((t, i) => `<li><span class="tape${i === 3 ? ' red' : i === 5 ? ' manila' : ''}">${esc(t)}</span></li>`).join('')}
    </ul>
    <p class="drop-hint ital">or drop images anywhere on this page</p>
  </section>`;
}

async function renderGrid() {
  const grid = $('#doc-grid');
  if (!grid) return;
  const q = S.search.trim().toLowerCase();
  const list = S.docs.filter((d) => !q || d.name.toLowerCase().includes(q) || (d.text || '').toLowerCase().includes(q));
  list.sort(S.sort === 'name'
    ? (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    : (a, b) => b.updated - a.updated);
  if (!list.length) {
    grid.innerHTML = `<li class="no-results"><span class="display-s">Nothing here.</span><span class="ital">No document mentions “${esc(S.search)}”</span></li>`;
    return;
  }
  grid.innerHTML = list.map((d) => {
    const n = d.pageIds.length;
    const hit = q && !d.name.toLowerCase().includes(q) ? `<span class="hit tape red">In the text</span>` : '';
    return `<li class="doc" data-id="${d.id}">
      <a class="doc-link" href="#/doc/${d.id}" data-nav aria-label="${esc(d.name)}">
        <span class="stack" data-n="${Math.min(n, 3)}"><span class="marks"></span><img alt="" data-cover="${d.pageIds[0] || ''}" draggable="false">${n > 1 ? CLIP : ''}${hit}</span>
      </a>
      <div class="doc-info">
        <a class="doc-name" href="#/doc/${d.id}" data-nav>${esc(d.name)}</a>
        <p class="ital">${n} page${n === 1 ? '' : 's'} — ${fmtDay(d.updated)}</p>
      </div>
      <button class="icon-btn sm doc-more" data-act="doc-menu" data-id="${d.id}" aria-label="Options for ${esc(d.name)}">${icon('more')}</button>
    </li>`;
  }).join('');
  for (const img of $$('img[data-cover]', grid)) {
    const id = img.dataset.cover;
    if (!id) continue;
    db.page(id).then((p) => { if (p) { img.src = pageUrl(p, 'thumb'); img.onload = () => img.classList.add('in'); } });
  }
}

// ================================================================ document

async function viewDoc(id, seq) {
  const doc = await db.doc(id);
  if (seq !== renderSeq) return;
  if (!doc) { toast('That document no longer exists.'); return nav('#/', true); }
  const pages = await db.pages(doc.pageIds);
  if (seq !== renderSeq) return;
  S.doc = doc;
  const n = pages.length;
  app.innerHTML = `<div class="screen docview">
    <header class="topbar doc-top">
      <button class="icon-btn" data-act="go-home" aria-label="Back to documents">${icon('back')}</button>
      <div class="doc-head">
        <button class="doc-title" data-act="rename" title="Rename">${esc(doc.name)}</button>
        <p class="ital">${n} page${n === 1 ? '' : 's'}, ${fmtBytes(doc.bytes)} — ${fmtDay(doc.updated)}</p>
      </div>
      <button class="icon-btn" data-act="doc-menu" data-id="${doc.id}" aria-label="Document options">${icon('more')}</button>
    </header>
    <main class="wrap">
      <ol class="page-grid" id="page-grid">
        ${pages.map((p, i) => pageCard(p, i)).join('')}
        <li class="page-add"><button class="page-open" data-act="add-pages"><span class="add-tile">${icon('plus')}<span>Add page</span></span></button><span class="page-no ital" aria-hidden="true">p. 0</span></li>
      </ol>
      <p class="reorder-hint ital">${isTouch() ? 'Press and hold a page to move it' : 'Drag pages to change their order'}</p>
    </main>
    <nav class="actionbar" aria-label="Document actions">
      <button class="ab-btn" data-act="add-pages">${icon('camera')}<span>Add</span></button>
      <button class="ab-btn" data-act="ocr-doc">${icon('text')}<span>Text</span></button>
      <button class="ab-btn" data-act="sign-doc">${icon('sign')}<span>Sign</span></button>
      <button class="ab-btn" data-act="share-doc">${icon('share')}<span>Share</span></button>
      <button class="ab-primary" data-act="export">${icon('pdf')}<span>Export</span></button>
    </nav>
  </div>`;
  setupReorder($('#page-grid'), doc);
}

function pageCard(p, i) {
  return `<li class="page-card" data-id="${p.id}">
    <button class="page-open" data-act="open-page" aria-label="Open page ${i + 1}">
      <span class="sheet-img"><span class="marks"></span><img src="${pageUrl(p, 'thumb')}" alt="" draggable="false"></span>
    </button>
    <span class="page-no ital">p. ${i + 1}</span>
  </li>`;
}

function setupReorder(grid, doc) {
  let pending = null, drag = null, timer = null;

  const cards = () => $$('.page-card', grid);

  function begin(e) {
    const card = pending.card;
    const r = card.getBoundingClientRect();
    const ghost = card.cloneNode(true);
    ghost.classList.add('ghost');
    Object.assign(ghost.style, { width: r.width + 'px', height: r.height + 'px', left: r.left + 'px', top: r.top + 'px' });
    document.body.appendChild(ghost);
    card.classList.add('placeholder');
    drag = { card, ghost, ox: pending.x - r.left, oy: pending.y - r.top, id: pending.id };
    if (navigator.vibrate) try { navigator.vibrate(12); } catch (_) {}
    try { grid.setPointerCapture(pending.id); } catch (_) {}
    move(e);
  }

  function flip(mutate) {
    const els = cards().filter((c) => c !== drag.card);
    const before = new Map(els.map((c) => [c, c.getBoundingClientRect()]));
    mutate();
    for (const c of els) {
      const a = before.get(c), b = c.getBoundingClientRect();
      const dx = a.left - b.left, dy = a.top - b.top;
      if (!dx && !dy) continue;
      c.style.transition = 'none';
      c.style.transform = `translate(${dx}px, ${dy}px)`;
      requestAnimationFrame(() => { c.style.transition = 'transform .22s cubic-bezier(.2,.8,.2,1)'; c.style.transform = ''; });
    }
  }

  function move(e) {
    drag.ghost.style.transform = `translate(${e.clientX - drag.ox - parseFloat(drag.ghost.style.left)}px, ${e.clientY - drag.oy - parseFloat(drag.ghost.style.top)}px) rotate(-2deg) scale(1.04)`;
    if (e.clientY < 90) window.scrollBy(0, -14);
    else if (e.clientY > innerHeight - 150) window.scrollBy(0, 14);
    let best = null, bd = Infinity;
    for (const c of cards()) {
      if (c === drag.card) continue;
      const r = c.getBoundingClientRect();
      const d = Math.hypot(r.left + r.width / 2 - e.clientX, r.top + r.height / 2 - e.clientY);
      if (d < bd) { bd = d; best = { c, r }; }
    }
    if (!best || bd > best.r.width * 1.1) return;
    const after = e.clientX > best.r.left + best.r.width / 2;
    const ref = after ? best.c.nextElementSibling : best.c;
    if (ref === drag.card || (after && best.c.nextElementSibling === drag.card) || (!after && best.c.previousElementSibling === drag.card)) return;
    flip(() => grid.insertBefore(drag.card, ref));
  }

  async function end() {
    const d = drag;
    drag = null;
    d.ghost.remove();
    d.card.classList.remove('placeholder');
    S.suppressClick = true;
    setTimeout(() => (S.suppressClick = false), 50);
    const order = cards().map((c) => c.dataset.id);
    cards().forEach((c, i) => { c.querySelector('.page-no').textContent = `p. ${i + 1}`; c.querySelector('.page-open').setAttribute('aria-label', `Open page ${i + 1}`); });
    if (order.join() !== doc.pageIds.join()) {
      doc.pageIds = order;
      doc.updated = Date.now();
      await db.putDoc(doc);
    }
  }

  grid.addEventListener('contextmenu', (e) => { if (e.target.closest('.page-card')) e.preventDefault(); });
  grid.addEventListener('touchmove', (e) => { if (drag) e.preventDefault(); }, { passive: false });
  grid.addEventListener('pointerdown', (e) => {
    const card = e.target.closest('.page-card');
    if (!card || e.button > 0) return;
    pending = { card, x: e.clientX, y: e.clientY, id: e.pointerId, touch: e.pointerType !== 'mouse' };
    if (pending.touch) {
      clearTimeout(timer);
      timer = setTimeout(() => { if (pending) begin({ clientX: pending.x, clientY: pending.y }); }, 380);
    }
  });
  grid.addEventListener('pointermove', (e) => {
    if (drag) { if (e.pointerId === drag.id) move(e); return; }
    if (!pending || e.pointerId !== pending.id) return;
    const dist = Math.hypot(e.clientX - pending.x, e.clientY - pending.y);
    if (pending.touch) { if (dist > 10) { clearTimeout(timer); pending = null; } }
    else if (dist > 6) begin(e);
  });
  const stop = (e) => {
    clearTimeout(timer);
    if (drag && e.pointerId === drag.id) end();
    pending = null;
  };
  grid.addEventListener('pointerup', stop);
  grid.addEventListener('pointercancel', stop);
}

async function renameDoc(doc) {
  const name = await promptDialog({ title: 'Rename', value: doc.name });
  if (!name || name === doc.name) return;
  doc.name = name;
  doc.updated = Date.now();
  await db.putDoc(doc);
  const t = $('.doc-title');
  if (t) t.textContent = name;
  else if (S.routeName === 'home') { S.docs = await db.docs(); renderGrid(); }
  toast('Renamed');
}

async function deleteDoc(doc) {
  const n = doc.pageIds.length;
  const ok = await confirmDialog({
    title: 'Delete this document?',
    body: `“${esc(doc.name)}” and its ${n} page${n === 1 ? '' : 's'} will be removed from this device. This can’t be undone.`,
    ok: 'Delete', danger: true,
  });
  if (!ok) return;
  await db.deleteDoc(doc);
  doc.pageIds.forEach(forgetUrls);
  toast('Document deleted');
  if (S.routeName === 'home') render();
  else nav('#/', true);
}

async function docMenu(id) {
  const doc = await db.doc(id);
  if (!doc) return;
  const inDoc = S.routeName === 'doc';
  menu(esc(doc.name), [
    ...(inDoc ? [] : [{ icon: 'pages', label: 'Open', run: () => nav(`#/doc/${id}`) }]),
    { icon: 'edit', label: 'Rename', run: () => renameDoc(doc) },
    { icon: 'pdf', label: 'Export or share', run: () => openExport(doc) },
    { icon: 'text', label: 'Recognize text', run: () => openOcr(doc, null) },
    { icon: 'plus', label: 'Add pages', run: () => addPagesMenu(id) },
    { icon: 'trash', label: 'Delete', danger: true, run: () => deleteDoc(doc) },
  ]);
}

function addPagesMenu(docId) {
  menu('Add pages', [
    { icon: 'camera', label: 'Scan with camera', run: () => startScan(docId) },
    { icon: 'photos', label: 'Import photos', run: () => pickFiles(docId) },
  ]);
}

// ================================================================ import

const fileInput = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*', multiple: true, hidden: true });
const camInput = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*', hidden: true });
camInput.setAttribute('capture', 'environment');
document.body.append(fileInput, camInput);

function pickFiles(target, { replace = false, native = false } = {}) {
  S.importTarget = target;
  S.importReplace = replace;
  (native ? camInput : fileInput).click();
}

for (const inp of [fileInput, camInput]) {
  inp.addEventListener('change', () => {
    const files = [...inp.files];
    inp.value = '';
    if (files.length) importFiles(files, S.importTarget, S.importReplace);
  });
}

const isImage = (f) => (f.type && f.type.startsWith('image/')) || /\.(jpe?g|png|webp|gif|bmp|heic|heif|avif|tiff?)$/i.test(f.name || '');

async function importFiles(files, target = null, replace = false) {
  const imgs = files.filter(isImage);
  if (!imgs.length) return toast('Those files aren’t images.');
  const b = busy(imgs.length > 1 ? `Opening ${imgs.length} images` : 'Opening image');
  const pages = [...(S.routeName === 'scan' ? S.camShots.splice(0) : [])];
  let failed = 0, heic = false;
  for (let i = 0; i < imgs.length; i++) {
    if (imgs.length > 1) b.set(`Opening image ${i + 1} of ${imgs.length}`, i / imgs.length);
    try {
      pages.push(reviewPage(await ingestFile(imgs[i])));
    } catch (err) {
      failed++;
      if (/hei[cf]$/i.test(imgs[i].name) || /hei[cf]/i.test(imgs[i].type)) heic = true;
    }
    await tick();
  }
  b.done();
  if (failed) toast(`${failed} file${failed > 1 ? 's' : ''} couldn’t be opened${heic ? ' — this browser can’t read HEIC photos' : ''}.`, { timeout: 5000 });
  if (!pages.length) return;
  const R = S.review;
  if (S.routeName === 'review' && R && R.target.mode !== 'edit') {
    // "+" in the review filmstrip: append to the batch being edited
    const first = R.pages.length;
    R.pages.push(...pages);
    R.index = first;
    viewReview();
    return;
  }
  startReview(pages, target ? { mode: 'add', docId: target } : { mode: 'new' }, replace || S.routeName === 'scan');
}

function reviewPage(g, hint = null) {
  const found = detectQuad(g.preview, g.preview.width, g.preview.height);
  const corners = found || hint;
  return {
    key: uid(), blob: g.blob, w: g.w, h: g.h, preview: g.preview,
    corners: corners || fullCorners(), detected: !!corners,
    rotation: 0, filter: S.prefs.filter, adjust: { brightness: 0, contrast: 0 }, overlays: [],
  };
}

function filmThumb(p) {
  if (!p._film) {
    const c = fitCanvas(p.preview, p.preview.width, p.preview.height, 140);
    p._film = c.toDataURL('image/jpeg', 0.7);
    release(c);
  }
  return p._film;
}

// drag & drop, paste
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
const dropAllowed = () => ['home', 'doc'].includes(S.routeName);
addEventListener('dragenter', (e) => { if (!hasFiles(e) || !dropAllowed()) return; dragDepth++; document.body.classList.add('dropping'); });
addEventListener('dragleave', () => { if (dragDepth && --dragDepth === 0) document.body.classList.remove('dropping'); });
addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dropping');
  if (!dropAllowed()) return;
  importFiles([...e.dataTransfer.files], S.routeName === 'doc' ? S.doc?.id : null);
});
addEventListener('paste', (e) => {
  if (!dropAllowed() || modals.length) return;
  const files = [...(e.clipboardData?.files || [])].filter(isImage);
  if (files.length) { e.preventDefault(); importFiles(files, S.routeName === 'doc' ? S.doc?.id : null); }
});

// ================================================================ camera

function startScan(target) {
  S.scanTarget = target;
  S.camShots = [];
  nav('#/scan');
}

async function viewScan(seq) {
  S.camShots = S.camShots || [];
  app.innerHTML = `<div class="screen cam">
    <video class="cam-video" playsinline muted autoplay></video>
    <canvas class="cam-overlay"></canvas>
    <div class="cam-flash"></div>
    <header class="cam-top">
      <button class="icon-btn on-dark" data-act="cam-close" aria-label="Close camera">${icon('x')}</button>
      <div class="cam-status" id="cam-status"><i></i><span>Starting camera</span></div>
      <div class="cam-top-r">
        <button class="icon-btn on-dark" data-act="cam-torch" id="cam-torch" hidden aria-label="Flash">${icon('flash')}</button>
        <button class="toggle-chip ${S.camAuto ? 'on' : ''}" data-act="cam-auto" aria-pressed="${S.camAuto}" title="Capture automatically when the page holds still">Auto</button>
      </div>
    </header>
    <footer class="cam-bottom">
      <div class="seg-dark" role="group" aria-label="Capture mode">
        <button data-act="cam-mode" data-mode="single" class="${S.camMode === 'single' ? 'on' : ''}">Single</button>
        <button data-act="cam-mode" data-mode="batch" class="${S.camMode === 'batch' ? 'on' : ''}">Batch</button>
      </div>
      <div class="cam-row">
        <button class="cam-side" data-act="cam-import" aria-label="Import from photos"><span class="cam-thumb" id="cam-thumb">${icon('photos')}</span></button>
        <button class="cam-shutter" data-act="cam-shoot" id="cam-shutter" aria-label="Take photo" style="--p:0"><span class="core"></span></button>
        <button class="cam-side cam-done" data-act="cam-done" id="cam-done" ${S.camShots.length ? '' : 'disabled'}><b id="cam-count">${S.camShots.length}</b><span>Done</span></button>
      </div>
    </footer>
    <div class="cam-error" id="cam-error" hidden></div>
  </div>`;

  if (!Camera.supported()) return camError({ name: 'Unsupported' });
  const cam = new Camera({ video: $('.cam-video'), overlay: $('.cam-overlay'), onStatus: camStatus });
  S.cam = cam;
  S.camArmed = true;
  S.cleanup = () => { cam.stop(); if (S.cam === cam) S.cam = null; };
  try {
    await cam.start();
  } catch (err) {
    if (seq === renderSeq && err.message !== 'stopped') camError(err);
    return;
  }
  if (seq !== renderSeq) return;
  if (cam.hasTorch) $('#cam-torch').hidden = false;
  setCamStatus('Looking for a page', '');
}

function setCamStatus(text, state) {
  const el = $('#cam-status');
  if (!el) return;
  el.querySelector('span').textContent = text;
  el.dataset.state = state;
}

function camStatus({ found, stability }) {
  const sh = $('#cam-shutter');
  if (!sh) return;
  sh.style.setProperty('--p', S.camAuto ? stability.toFixed(3) : 0);
  if (!found) { setCamStatus('Looking for a page', ''); S.camArmed = true; return; }
  if (stability < 0.25) S.camArmed = true;
  setCamStatus(S.camAuto && S.camArmed ? 'Hold still' : 'Page found', 'found');
  if (S.camAuto && S.camArmed && stability >= 1 && !S.camBusy) {
    S.camArmed = false;
    camShoot();
  }
}

function camError(err) {
  const box = $('#cam-error');
  if (!box) return;
  const name = err && err.name;
  let title = 'The camera didn’t start.', body = 'Something else may be using it. You can still use your phone’s camera app or import photos.';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    title = 'Camera access is blocked.';
    body = 'Allow camera access for this site in your browser settings, then try again. Or use your camera app / import photos instead.';
  } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    title = 'No camera found.';
    body = 'This device doesn’t seem to have a camera. Import photos instead — they get the same treatment.';
  } else if (name === 'Unsupported') {
    title = 'This browser can’t open the camera here.';
    body = 'Use your camera app or import photos instead — they get the same treatment.';
  }
  box.innerHTML = `<button class="icon-btn on-dark cam-error-x" data-act="cam-close" aria-label="Close camera">${icon('x')}</button>
    <div class="cam-error-card">
      <span class="cam-error-icon">${icon('camera')}</span>
      <h2 class="display-s">${title}</h2>
      <p>${body}</p>
      <div class="col">
        ${isTouch() ? `<button class="btn paper" data-act="cam-native">${icon('camera')}<span>Open camera app</span></button>` : ''}
        <button class="btn ${isTouch() ? 'ghost-dark' : 'paper'}" data-act="cam-import">${icon('photos')}<span>Import photos</span></button>
        <button class="btn ghost-dark" data-act="cam-retry">Try again</button>
      </div>
    </div>`;
  box.hidden = false;
  $('.cam-bottom').hidden = true;
  setCamStatus('Camera off', 'off');
}

async function camShoot() {
  const cam = S.cam;
  if (!cam || !cam.running || S.camBusy) return;
  S.camBusy = true;
  const fl = $('.cam-flash');
  fl.classList.remove('go'); void fl.offsetWidth; fl.classList.add('go');
  try {
    const { canvas, corners } = cam.grab();
    const g = await ingest(canvas, canvas.width, canvas.height);
    release(canvas);
    const page = reviewPage(g, corners);
    S.camShots.push(page);
    const th = $('#cam-thumb');
    if (th) { th.innerHTML = `<img src="${filmThumb(page)}" alt="">`; th.classList.remove('pop'); void th.offsetWidth; th.classList.add('pop'); }
    const cnt = $('#cam-count');
    if (cnt) cnt.textContent = S.camShots.length;
    const done = $('#cam-done');
    if (done) done.disabled = false;
    if (S.camMode === 'single') camFinish();
    else setCamStatus(`Page ${S.camShots.length} captured`, 'found');
  } catch (err) {
    toast('Capture failed: ' + err.message);
  } finally {
    S.camBusy = false;
  }
}

function camFinish() {
  if (!S.camShots.length) return;
  const pages = S.camShots.splice(0);
  startReview(pages, S.scanTarget ? { mode: 'add', docId: S.scanTarget } : { mode: 'new' }, true);
}

// ================================================================ review (crop + enhance)

function startReview(pages, target, replace) {
  S.review = { pages, index: 0, step: 'crop', entry: 'crop', target, applyAll: pages.length > 1, showAdjust: false };
  nav('#/review', replace);
}

function dropReview() {
  const R = S.review;
  if (!R) return;
  if (R.editor) R.editor.destroy();
  for (const p of R.pages) release(p.preview, p._warp, p._mini);
  S.review = null;
}

function viewReview() {
  const R = S.review;
  if (!R || !R.pages.length) return nav('#/', true);
  if (R.editor) { R.editor.destroy(); R.editor = null; }
  const multi = R.pages.length > 1 || R.target.mode !== 'edit';
  app.innerHTML = `<div class="screen review" data-step="${R.step}">
    <header class="rv-top">
      <button class="icon-btn on-dark" data-act="rv-cancel" aria-label="${R.step === R.entry ? 'Discard' : 'Back'}">${icon(R.step === R.entry ? 'x' : 'back')}</button>
      <div class="rv-title" id="rv-title"></div>
      <button class="btn paper sm" data-act="${R.step === 'crop' ? 'rv-next' : 'rv-save'}" id="rv-go">
        <span>${R.step === 'crop' ? 'Next' : R.target.mode === 'edit' ? 'Done' : 'Save'}</span>${icon(R.step === 'crop' ? 'arrow' : 'check')}
      </button>
    </header>
    <div class="rv-stage" id="rv-stage"></div>
    ${multi ? `<div class="filmstrip" id="filmstrip"></div>` : ''}
    <footer class="rv-tools" id="rv-tools"></footer>
  </div>`;
  rvTitle();
  rvFilm();
  if (R.step === 'crop') mountCrop(); else mountEnhance();
}

function rvTitle() {
  const R = S.review, el = $('#rv-title');
  if (!el) return;
  const steps = R.target.mode === 'edit' ? '' : `<span class="ital">${R.step === 'crop' ? '1' : '2'} / 2 <b>·</b> ${R.step === 'crop' ? 'Crop' : 'Enhance'}</span>`;
  const main = R.pages.length > 1 ? `Page ${R.index + 1} of ${R.pages.length}` : R.step === 'crop' ? 'Adjust the corners' : 'Pick a look';
  el.innerHTML = `${steps}<strong>${main}</strong>`;
}

function rvFilm() {
  const R = S.review, el = $('#filmstrip');
  if (!el) return;
  el.innerHTML = R.pages.map((p, i) => `<button class="film ${i === R.index ? 'on' : ''}" data-act="rv-page" data-i="${i}" aria-label="Page ${i + 1}">
      <img src="${filmThumb(p)}" alt=""><span class="ital">${i + 1}</span></button>`).join('') +
    (R.target.mode !== 'edit' ? `<button class="film add" data-act="rv-more" aria-label="Add more photos">${icon('plus')}</button>` : '');
  const on = el.querySelector('.film.on');
  if (on) on.scrollIntoView({ block: 'nearest', inline: 'center' });
}

function rvSelect(i) {
  const R = S.review;
  R.index = clamp(i, 0, R.pages.length - 1);
  rvTitle();
  $$('#filmstrip .film').forEach((f) => f.classList.toggle('on', +f.dataset.i === R.index));
  if (R.step === 'crop') {
    const p = R.pages[R.index];
    R.editor.setImage(p.preview, p.corners);
    rvCropHint();
  } else {
    rvEnhanceTools();
    drawEnhance();
  }
}

function mountCrop() {
  const R = S.review;
  const p = R.pages[R.index];
  const stage = $('#rv-stage');
  R.editor = new CropEditor(stage, {
    image: p.preview, corners: p.corners,
    onChange: (c, valid) => { const cur = R.pages[R.index]; cur.corners = c; cur.detected = true; $('#rv-go').disabled = !valid; rvCropHint(valid); },
  });
  requestAnimationFrame(() => R.editor && R.editor.layout());
  $('#rv-tools').innerHTML = `<p class="rv-hint ital" id="rv-hint"></p>
    <div class="tool-row">
      <button class="tool" data-act="rv-auto">${icon('scanAuto')}<span>Detect</span></button>
      <button class="tool" data-act="rv-full">${icon('full')}<span>Whole photo</span></button>
      ${R.pages.length > 1 ? `<button class="tool" data-act="rv-remove">${icon('trash')}<span>Remove</span></button>` : ''}
    </div>`;
  rvCropHint();
}

function rvCropHint(valid) {
  const R = S.review, el = $('#rv-hint');
  if (!el) return;
  const p = R.pages[R.index];
  if (valid === undefined) valid = isSaneQuad(p.corners);
  el.textContent = !valid ? 'Corners crossed — drag them back into shape'
    : p.detected ? 'Drag a corner or an edge to fine-tune' : 'No clear edges here — drag the corners onto the page';
  el.classList.toggle('bad', !valid);
  $('#rv-go').disabled = !valid;
}

function warped(p) {
  const key = p.corners.flat().map((v) => v.toFixed(4)).join();
  if (p._wk !== key) {
    release(p._warp, p._mini);
    p._warp = warp(p.preview, p.corners, PREVIEW_MAX);
    p._mini = null;
    p._wk = key;
  }
  return p._warp;
}

function mini(p) {
  const w = warped(p);
  if (!p._mini) p._mini = fitCanvas(w, w.width, w.height, 160);
  return p._mini;
}

function mountEnhance() {
  $('#rv-stage').innerHTML = `<canvas class="enh-canvas" id="enh-canvas"></canvas>`;
  rvEnhanceTools();
  drawEnhance();
}

function rvEnhanceTools() {
  const R = S.review, p = R.pages[R.index];
  $('#rv-tools').innerHTML = `
    <div class="chips" role="radiogroup" aria-label="Filter">
      ${FILTERS.map((f) => `<button class="chip ${p.filter === f.id ? 'on' : ''}" data-act="rv-filter" data-f="${f.id}" role="radio" aria-checked="${p.filter === f.id}">
        <canvas id="chip-${f.id}"></canvas><span>${f.label}</span></button>`).join('')}
    </div>
    <div class="adjust" id="rv-adjust" ${R.showAdjust ? '' : 'hidden'}>
      <label><span class="ital">Brightness</span><input type="range" min="-50" max="50" step="1" value="${p.adjust.brightness}" data-adj="brightness"><output class="ital">${p.adjust.brightness}</output></label>
      <label><span class="ital">Contrast</span><input type="range" min="-50" max="50" step="1" value="${p.adjust.contrast}" data-adj="contrast"><output class="ital">${p.adjust.contrast}</output></label>
    </div>
    <div class="tool-row">
      <button class="tool" data-act="rv-rot-l">${icon('rotateL')}<span>Left</span></button>
      <button class="tool" data-act="rv-rot-r">${icon('rotate')}<span>Right</span></button>
      <button class="tool ${R.showAdjust ? 'on' : ''}" data-act="rv-adjust">${icon('sliders')}<span>Adjust</span></button>
      ${R.pages.length > 1 ? `<button class="tool ${R.applyAll ? 'on' : ''}" data-act="rv-all" aria-pressed="${R.applyAll}">${icon('pages')}<span>All pages</span></button>` : ''}
    </div>`;
  requestAnimationFrame(drawChips);
}

function drawChips() {
  const R = S.review;
  if (!R || R.step !== 'enhance') return;
  const p = R.pages[R.index];
  const m = mini(p);
  for (const f of FILTERS) {
    const cv = $(`#chip-${f.id}`);
    if (!cv) continue;
    const c = cloneCanvas(m);
    const r = rotate(c, p.rotation);
    if (r !== c) release(c);
    applyFilter(r, f.id, {});
    cv.width = r.width; cv.height = r.height;
    cv.getContext('2d').drawImage(r, 0, 0);
    release(r);
  }
}

const drawEnhance = rafThrottle(async () => {
  const R = S.review;
  if (!R || R.step !== 'enhance') return;
  const p = R.pages[R.index];
  const cv = $('#enh-canvas');
  if (!cv) return;
  const c = cloneCanvas(warped(p));
  const r = rotate(c, p.rotation);
  if (r !== c) release(c);
  applyFilter(r, p.filter, p.adjust);
  await drawOverlays(r, p.overlays);
  cv.width = r.width; cv.height = r.height;
  cv.getContext('2d').drawImage(r, 0, 0);
  release(r);
});

function rotateOverlays(list, delta, W, H) {
  return (list || []).map((o) => {
    const ar = o.ar || 0.4;
    const wpx = o.w * W, hpx = wpx * ar;
    const cx = o.x * W + wpx / 2, cy = o.y * H + hpx / 2;
    const nW = H, nH = W;
    const [ncx, ncy] = delta > 0 ? [H - cy, cx] : [cy, W - cx];
    return { ...o, x: (ncx - wpx / 2) / nW, y: (ncy - hpx / 2) / nH, w: wpx / nW };
  });
}

function rvRotate(delta) {
  const R = S.review;
  const targets = R.applyAll ? R.pages : [R.pages[R.index]];
  for (const p of targets) {
    if (p.overlays.length) {
      const w = warped(p);
      const turned = (p.rotation / 90) % 2 ? [w.height, w.width] : [w.width, w.height];
      p.overlays = rotateOverlays(p.overlays, delta, turned[0], turned[1]);
    }
    p.rotation = (((p.rotation + delta) % 360) + 360) % 360;
    p._film = null;
  }
  drawEnhance();
  requestAnimationFrame(drawChips);
}

async function rvSave() {
  const R = S.review;
  const go = $('#rv-go');
  if (go) go.disabled = true;
  const b = busy('Saving');
  let docId = null;
  try {
    if (R.target.mode === 'edit') {
      const p = R.pages[0];
      const rec = R.record;
      b.set('Processing page');
      const oldBytes = (rec.processed?.size || 0) + (rec.thumb?.size || 0);
      Object.assign(rec, { corners: p.corners, rotation: p.rotation, filter: p.filter, adjust: { ...p.adjust }, overlays: p.overlays });
      Object.assign(rec, await renderFinal(rec));
      rec.v = (rec.v || 0) + 1;
      const doc = await db.doc(rec.docId);
      doc.updated = Date.now();
      doc.bytes = Math.max(0, (doc.bytes || 0) - oldBytes + rec.processed.size + rec.thumb.size);
      await db.save(doc, [rec]);
      docId = doc.id;
    } else {
      let doc = R.target.mode === 'add' ? await db.doc(R.target.docId) : null;
      const now = Date.now();
      if (!doc) doc = { id: uid(), name: defaultDocName(now), created: now, updated: now, pageIds: [], bytes: 0, text: '' };
      const recs = [];
      for (let i = 0; i < R.pages.length; i++) {
        const p = R.pages[i];
        b.set(R.pages.length > 1 ? `Processing page ${i + 1} of ${R.pages.length}` : 'Processing page', i / R.pages.length);
        await tick();
        const rec = {
          id: uid(), docId: doc.id, original: p.blob, ow: p.w, oh: p.h,
          corners: p.corners, rotation: p.rotation, filter: p.filter, adjust: { ...p.adjust }, overlays: [],
          created: now, v: 1, ocr: '',
        };
        Object.assign(rec, await renderFinal(rec));
        recs.push(rec);
        doc.bytes = (doc.bytes || 0) + rec.original.size + rec.processed.size + rec.thumb.size;
      }
      b.set('Saving', 1);
      doc.pageIds.push(...recs.map((r) => r.id));
      doc.updated = Date.now();
      await db.save(doc, recs);
      docId = doc.id;
      S.prefs.filter = R.pages[R.pages.length - 1].filter;
      savePrefs();
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    }
  } catch (err) {
    console.error(err);
    b.done();
    if (go) go.disabled = false;
    toast('Couldn’t save: ' + (err.message || err), { timeout: 6000 });
    return;
  }
  b.done();
  const mode = R.target.mode, count = R.pages.length;
  dropReview();
  if (mode === 'new') { nav(`#/doc/${docId}`, true); toast(count > 1 ? `${count} pages saved` : 'Page saved'); }
  else { back(`#/doc/${docId}`); toast(mode === 'edit' ? 'Page updated' : count > 1 ? `${count} pages added` : 'Page added'); }
}

async function rvCancel() {
  const R = S.review;
  if (R.step !== R.entry) { R.step = 'crop'; viewReview(); return; }
  if (R.target.mode !== 'edit') {
    const n = R.pages.length;
    const ok = await confirmDialog({ title: n > 1 ? `Discard ${n} scans?` : 'Discard this scan?', body: 'Nothing has been saved yet.', ok: 'Discard', danger: true });
    if (!ok) return;
  }
  dropReview();
  back('#/');
}

async function editPage(docId, index, step) {
  const doc = await db.doc(docId);
  const rec = doc && (await db.page(doc.pageIds[index]));
  if (!rec) return;
  const b = busy('Opening page');
  let preview;
  try { preview = await blobToCanvas(rec.original, PREVIEW_MAX); } finally { b.done(); }
  S.review = {
    pages: [{
      key: rec.id, blob: rec.original, w: rec.ow, h: rec.oh, preview, corners: rec.corners, detected: true,
      rotation: rec.rotation || 0, filter: rec.filter, adjust: { brightness: 0, contrast: 0, ...rec.adjust }, overlays: rec.overlays || [],
    }],
    index: 0, step, entry: step, target: { mode: 'edit' }, record: rec, applyAll: false, showAdjust: false,
  };
  nav('#/review');
}

// ================================================================ page viewer

async function viewViewer(id, index, seq) {
  const doc = await db.doc(id);
  if (seq !== renderSeq) return;
  if (!doc || !doc.pageIds.length) return nav('#/', true);
  const pages = await db.pages(doc.pageIds);
  if (seq !== renderSeq) return;
  index = clamp(index, 0, pages.length - 1);
  S.doc = doc;
  S.viewer = { doc, pages, index, placing: false };
  app.innerHTML = `<div class="screen viewer">
    <header class="vw-top">
      <button class="icon-btn on-dark" data-act="vw-back" aria-label="Back to pages">${icon('back')}</button>
      <div class="vw-count ital"><span id="vw-n">${pad2(index + 1)}</span><b>/</b>${pad2(pages.length)}</div>
      <button class="icon-btn on-dark" data-act="vw-save" aria-label="Save this page as an image">${icon('download')}</button>
    </header>
    <div class="vw-stage" id="vw-stage">
      <div class="vw-track" id="vw-track" style="transform:translateX(${-index * 100}%)">
        ${pages.map((p, i) => `<figure class="vw-page" data-i="${i}"><img alt="Page ${i + 1}" draggable="false" data-src-id="${p.id}"></figure>`).join('')}
      </div>
      ${pages.length > 1 ? `<button class="vw-arrow prev" data-act="vw-prev" aria-label="Previous page">${icon('back')}</button>
      <button class="vw-arrow next" data-act="vw-next" aria-label="Next page">${icon('next')}</button>` : ''}
    </div>
    <nav class="vw-tools" id="vw-tools">${viewerTools()}</nav>
  </div>`;
  vwLoad();
  vwArrows();
  setupSwipe();
  if (S.pendingSign) { S.pendingSign = false; setTimeout(openSignature, 120); }
}

function viewerTools() {
  return `
    <button class="tool" data-act="vw-crop">${icon('crop')}<span>Crop</span></button>
    <button class="tool" data-act="vw-filter">${icon('filter')}<span>Filters</span></button>
    <button class="tool" data-act="vw-rotate">${icon('rotate')}<span>Rotate</span></button>
    <button class="tool" data-act="vw-ocr">${icon('text')}<span>Text</span></button>
    <button class="tool" data-act="vw-sign">${icon('sign')}<span>Sign</span></button>
    <button class="tool danger" data-act="vw-delete">${icon('trash')}<span>Delete</span></button>`;
}

function vwLoad() {
  const V = S.viewer;
  $$('.vw-page img').forEach((img, i) => {
    if (Math.abs(i - V.index) <= 1 && !img.src) img.src = pageUrl(V.pages[i], 'processed');
  });
}

function vwArrows() {
  const V = S.viewer;
  const prev = $('.vw-arrow.prev'), next = $('.vw-arrow.next');
  if (prev) prev.disabled = V.index === 0;
  if (next) next.disabled = V.index === V.pages.length - 1;
}

function vwGo(i, animate = true) {
  const V = S.viewer;
  if (!V || V.placing) return;
  V.index = clamp(i, 0, V.pages.length - 1);
  const track = $('#vw-track');
  track.style.transition = animate ? 'transform .34s cubic-bezier(.2,.8,.2,1)' : 'none';
  track.style.transform = `translateX(${-V.index * 100}%)`;
  $('#vw-n').textContent = pad2(V.index + 1);
  history.replaceState(history.state, '', `#/doc/${V.doc.id}/p/${V.index}`);
  S.rendered = location.hash;
  vwLoad();
  vwArrows();
}

function setupSwipe() {
  const stage = $('#vw-stage'), track = $('#vw-track');
  let g = null;
  stage.addEventListener('pointerdown', (e) => {
    if (S.viewer.placing || e.target.closest('button') || e.button > 0) return;
    g = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), dx: 0, axis: null };
  });
  stage.addEventListener('pointermove', (e) => {
    if (!g || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    if (!g.axis && Math.hypot(dx, dy) > 8) {
      g.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      if (g.axis === 'x') { try { stage.setPointerCapture(g.id); } catch (_) {} track.style.transition = 'none'; }
    }
    if (g.axis !== 'x') return;
    const V = S.viewer, n = V.pages.length;
    g.dx = dx;
    const edge = (V.index === 0 && dx > 0) || (V.index === n - 1 && dx < 0);
    track.style.transform = `translateX(calc(${-V.index * 100}% + ${edge ? dx * 0.3 : dx}px))`;
  });
  const up = (e) => {
    if (!g || e.pointerId !== g.id) return;
    if (g.axis === 'x') {
      const v = g.dx / Math.max(1, performance.now() - g.t);
      const i = S.viewer.index;
      if (g.dx < -60 || v < -0.45) vwGo(i + 1);
      else if (g.dx > 60 || v > 0.45) vwGo(i - 1);
      else vwGo(i);
    }
    g = null;
  };
  stage.addEventListener('pointerup', up);
  stage.addEventListener('pointercancel', up);
}

async function vwRotate() {
  const V = S.viewer;
  const rec = V.pages[V.index];
  const b = busy('Rotating');
  try {
    rec.overlays = rotateOverlays(rec.overlays, 90, rec.pw, rec.ph);
    rec.rotation = ((rec.rotation || 0) + 90) % 360;
    const oldBytes = rec.processed.size + rec.thumb.size;
    Object.assign(rec, await renderFinal(rec));
    rec.v = (rec.v || 0) + 1;
    V.doc.updated = Date.now();
    V.doc.bytes = Math.max(0, (V.doc.bytes || 0) - oldBytes + rec.processed.size + rec.thumb.size);
    await db.save(V.doc, [rec]);
    const img = $(`.vw-page[data-i="${V.index}"] img`);
    img.src = pageUrl(rec, 'processed');
  } catch (err) {
    toast('Couldn’t rotate: ' + err.message);
  } finally {
    b.done();
  }
}

async function vwDelete() {
  const V = S.viewer;
  const last = V.pages.length === 1;
  const ok = await confirmDialog({
    title: last ? 'Delete the last page?' : `Delete page ${V.index + 1}?`,
    body: last ? 'This is the only page, so the whole document will be deleted.' : 'The page will be removed from this document. This can’t be undone.',
    ok: 'Delete', danger: true,
  });
  if (!ok) return;
  if (last) {
    await db.deleteDoc(V.doc);
    forgetUrls(V.pages[0].id);
    toast('Document deleted');
    return nav('#/', true);
  }
  const rec = V.pages[V.index];
  const doc = V.doc;
  doc.pageIds = doc.pageIds.filter((id) => id !== rec.id);
  doc.updated = Date.now();
  doc.bytes = Math.max(0, (doc.bytes || 0) - (rec.original?.size || 0) - (rec.processed?.size || 0) - (rec.thumb?.size || 0));
  doc.text = V.pages.filter((p) => p !== rec).map((p) => p.ocr || '').join('\n').trim();
  await db.save(doc, [], [rec.id]);
  forgetUrls(rec.id);
  toast('Page deleted');
  const next = Math.min(V.index, doc.pageIds.length - 1);
  nav(`#/doc/${doc.id}/p/${next}`, true);
}

async function vwSave() {
  const V = S.viewer;
  const rec = V.pages[V.index];
  const name = `${safeFilename(V.doc.name)} - p${pad2(V.index + 1)}.jpg`;
  await deliver({ blob: rec.processed, name, type: 'image/jpeg' }, canShareFiles() && isTouch() ? 'share' : 'download');
}

// ---------- signatures

async function openSignature() {
  const V = S.viewer;
  if (!V) return;
  const saved = await db.get('signatures', []);
  let color = await db.get('sigColor', '#14130F');
  const COLORS = [['#14130F', 'Ink'], ['#1F3FBF', 'Blue'], ['#B3261E', 'Red']];
  const m = openModal(sheet('Signature', `
    <div class="sig-pad-wrap">
      <canvas class="sig-pad" id="sig-pad" aria-label="Draw your signature"></canvas>
      <span class="sig-base" aria-hidden="true"><b>×</b></span>
      <span class="sig-ph" id="sig-ph">Sign here with your finger, pen or mouse</span>
    </div>
    <div class="sig-tools">
      <div class="swatches" role="radiogroup" aria-label="Ink colour">
        ${COLORS.map(([c, n]) => `<button class="swatch ${c === color ? 'on' : ''}" data-c="${c}" style="--c:${c}" aria-label="${n}"></button>`).join('')}
      </div>
      <div class="row-gap">
        <button class="btn ghost sm" id="sig-undo">${icon('undo')}<span>Undo</span></button>
        <button class="btn ghost sm" id="sig-clear">Clear</button>
      </div>
    </div>
    ${saved.length ? `<div class="sig-saved"><p class="label ital">Saved signatures</p><div class="sig-list">${saved.map((s) => `
      <div class="sig-item"><button class="sig-use" data-id="${s.id}" aria-label="Use this signature"><img src="${s.src}" alt=""></button>
      <button class="sig-del" data-id="${s.id}" aria-label="Forget this signature">${icon('x')}</button></div>`).join('')}</div></div>` : ''}
    <button class="btn primary block" id="sig-go" disabled>Place on page ${pad2(V.index + 1)}</button>
  `, 'Drawn here, stored only on this device'), { cls: 'sig-sheet' });
  const el = m.el;
  const pad = new SignaturePad($('#sig-pad', el), {
    color,
    onChange: () => { $('#sig-go', el).disabled = pad.isEmpty(); $('#sig-ph', el).hidden = !pad.isEmpty(); },
  });
  m.onClose = () => pad.destroy();
  $('#sig-pad', el).addEventListener('pointerdown', () => { $('#sig-ph', el).hidden = true; });
  $$('.swatch', el).forEach((s) => s.addEventListener('click', () => {
    color = s.dataset.c;
    pad.setColor(color);
    db.set('sigColor', color);
    $$('.swatch', el).forEach((x) => x.classList.toggle('on', x === s));
  }));
  $('#sig-undo', el).addEventListener('click', () => pad.undo());
  $('#sig-clear', el).addEventListener('click', () => pad.clear());
  $$('.sig-use', el).forEach((b) => b.addEventListener('click', async () => {
    const s = saved.find((x) => x.id === b.dataset.id);
    await closeModal();
    placeSignature(s.src);
  }));
  $$('.sig-del', el).forEach((b) => b.addEventListener('click', async () => {
    const list = (await db.get('signatures', [])).filter((x) => x.id !== b.dataset.id);
    await db.set('signatures', list);
    b.closest('.sig-item').remove();
  }));
  $('#sig-go', el).addEventListener('click', async () => {
    const src = pad.toTrimmedDataURL();
    if (!src) return;
    const list = [{ id: uid(), src }, ...(await db.get('signatures', []))].slice(0, 6);
    await db.set('signatures', list);
    await closeModal();
    placeSignature(src);
  });
}

async function placeSignature(src) {
  const V = S.viewer;
  if (!V) return;
  const im = new Image();
  im.src = src;
  await im.decode();
  const ar = im.naturalHeight / im.naturalWidth;
  const fig = $(`.vw-page[data-i="${V.index}"]`);
  const img = fig.querySelector('img');
  V.placing = true;
  document.body.classList.add('placing');

  const layer = document.createElement('div');
  layer.className = 'place-layer';
  layer.innerHTML = `<div class="sig-box" style="left:32%;top:66%;width:36%"><img src="${src}" alt="" draggable="false"><span class="sig-handle" aria-hidden="true"></span></div>`;
  fig.appendChild(layer);
  const fit = () => Object.assign(layer.style, { left: img.offsetLeft + 'px', top: img.offsetTop + 'px', width: img.offsetWidth + 'px', height: img.offsetHeight + 'px' });
  fit();
  addEventListener('resize', fit);
  const box = layer.querySelector('.sig-box');
  const state = { x: 0.32, y: 0.66, w: 0.36 };
  const apply = () => {
    const hFrac = (state.w * img.offsetWidth * ar) / img.offsetHeight;
    state.x = clamp(state.x, 0, 1 - state.w);
    state.y = clamp(state.y, 0, Math.max(0, 1 - hFrac));
    Object.assign(box.style, { left: state.x * 100 + '%', top: state.y * 100 + '%', width: state.w * 100 + '%' });
  };
  apply();

  let g = null;
  box.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    box.setPointerCapture(e.pointerId);
    g = { id: e.pointerId, x: e.clientX, y: e.clientY, s: { ...state }, resize: !!e.target.closest('.sig-handle') };
  });
  box.addEventListener('pointermove', (e) => {
    if (!g || e.pointerId !== g.id) return;
    const dx = (e.clientX - g.x) / img.offsetWidth, dy = (e.clientY - g.y) / img.offsetHeight;
    if (g.resize) state.w = clamp(g.s.w + dx, 0.08, 1 - g.s.x);
    else { state.x = g.s.x + dx; state.y = g.s.y + dy; }
    apply();
  });
  box.addEventListener('pointerup', () => (g = null));
  box.addEventListener('pointercancel', () => (g = null));

  const tools = $('#vw-tools');
  tools.classList.add('placing');
  tools.innerHTML = `<p class="ital place-hint">Drag to move <b>·</b> pull the corner to resize</p>
    <div class="row-gap"><button class="btn ghost-dark" id="pl-cancel">Cancel</button><button class="btn paper" id="pl-ok">${icon('check')}<span>Place signature</span></button></div>`;

  const finish = () => {
    layer.remove();
    removeEventListener('resize', fit);
    V.placing = false;
    document.body.classList.remove('placing');
    tools.classList.remove('placing');
    tools.innerHTML = viewerTools();
  };
  $('#pl-cancel').addEventListener('click', finish);
  $('#pl-ok').addEventListener('click', async () => {
    const rec = V.pages[V.index];
    const ov = { src, x: state.x, y: state.y, w: state.w, ar };
    const b = busy('Signing');
    try {
      const c = await blobToCanvas(rec.processed);
      await drawOverlays(c, [ov]);
      const oldBytes = rec.processed.size + rec.thumb.size;
      rec.processed = await canvasToBlob(c, 'image/jpeg', 0.9);
      const t = fitCanvas(c, c.width, c.height, 520);
      rec.thumb = await canvasToBlob(t, 'image/jpeg', 0.82);
      release(c, t);
      rec.overlays = [...(rec.overlays || []), ov];
      rec.v = (rec.v || 0) + 1;
      V.doc.updated = Date.now();
      V.doc.bytes = Math.max(0, (V.doc.bytes || 0) - oldBytes + rec.processed.size + rec.thumb.size);
      await db.save(V.doc, [rec]);
      img.src = pageUrl(rec, 'processed');
      toast('Signed');
    } catch (err) {
      toast('Couldn’t place the signature: ' + err.message);
    } finally {
      b.done();
      finish();
    }
  });
}

// ================================================================ text recognition

async function openOcr(doc, index) {
  const recs = await db.pages(doc.pageIds);
  const multi = recs.length > 1;
  let scope = index == null ? 'all' : 'one';
  let lang = S.prefs.lang;
  const selected = () => (scope === 'all' ? recs : [recs[index]]);
  const existing = () => {
    const sel = selected();
    if (!sel.every((r) => r.ocr && r.ocrLang === lang)) return null;
    return joinText(sel, scope === 'all' ? 0 : index);
  };
  const m = openModal(sheet('Recognize text', `
    <div class="field">
      <label class="label ital" for="ocr-lang">Language of the document</label>
      <select class="input" id="ocr-lang">${OCR.LANGS.map(([c, n]) => `<option value="${c}" ${c === lang ? 'selected' : ''}>${n}</option>`).join('')}</select>
    </div>
    ${multi && index != null ? `<div class="field"><span class="label ital">Pages</span><div class="seg" id="ocr-scope">
      <button data-v="one" class="on">This page</button><button data-v="all">All ${recs.length} pages</button></div></div>` : ''}
    <div class="ocr-progress" id="ocr-progress" hidden><div class="bar"><i></i></div><p class="ital" id="ocr-label">Starting</p></div>
    <div class="ocr-result" id="ocr-result" hidden>
      <textarea class="input" id="ocr-text" spellcheck="false" aria-label="Recognized text"></textarea>
      <div class="row-gap">
        <button class="btn ghost sm" id="ocr-copy">${icon('copy')}<span>Copy</span></button>
        <button class="btn ghost sm" id="ocr-dl">${icon('download')}<span>Save .txt</span></button>
      </div>
    </div>
    <button class="btn primary block" id="ocr-run">${icon('text')}<span>Read the text</span></button>
    <p class="fine">Runs entirely in your browser. The first time, the reading engine and language data (a few MB) are downloaded; after that they’re cached.</p>
  `, multi ? `${doc.name}` : ''), { cls: 'ocr-sheet' });
  const el = m.el;
  const out = $('#ocr-text', el);
  const showResult = (text) => {
    $('#ocr-result', el).hidden = false;
    out.value = text || '';
    $('#ocr-run span', el).textContent = 'Read again';
  };
  const refresh = () => {
    const t = existing();
    if (t != null) showResult(t);
    else { $('#ocr-result', el).hidden = true; $('#ocr-run span', el).textContent = 'Read the text'; }
  };
  refresh();
  $('#ocr-lang', el).addEventListener('change', (e) => { lang = e.target.value; S.prefs.lang = lang; savePrefs(); refresh(); });
  const scopeEl = $('#ocr-scope', el);
  if (scopeEl) scopeEl.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    scope = b.dataset.v;
    $$('button', scopeEl).forEach((x) => x.classList.toggle('on', x === b));
    refresh();
  });
  $('#ocr-copy', el).addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(out.value); toast('Copied to clipboard'); }
    catch (_) { out.select(); document.execCommand('copy'); toast('Copied'); }
  });
  $('#ocr-dl', el).addEventListener('click', () => {
    downloadBlob(new Blob([out.value], { type: 'text/plain;charset=utf-8' }), safeFilename(doc.name) + '.txt');
  });
  $('#ocr-run', el).addEventListener('click', async () => {
    const run = $('#ocr-run', el);
    run.disabled = true;
    const prog = $('#ocr-progress', el);
    prog.hidden = false;
    $('#ocr-result', el).hidden = true;
    const sel = selected();
    try {
      const texts = await OCR.recognize(sel.map((r) => r.processed), lang, ({ label, progress, page, pages, status }) => {
        const reading = status === 'recognizing text';
        const frac = reading ? (page + progress) / pages : progress * 0.98;
        $('.bar i', prog).style.width = Math.round(frac * 100) + '%';
        $('#ocr-label', el).textContent = reading && pages > 1 ? `Reading page ${page + 1} of ${pages}` : label + (reading ? '' : '…');
      });
      sel.forEach((r, i) => { r.ocr = texts[i]; r.ocrLang = lang; });
      doc.text = recs.map((r) => r.ocr || '').join('\n').trim();
      await db.save(doc, sel);
      showResult(joinText(sel, scope === 'all' ? 0 : index));
      if (!texts.some((t) => t.trim())) toast('No readable text found on this page.');
    } catch (err) {
      console.error(err);
      toast(err.message || 'Text recognition failed', { timeout: 6000 });
    } finally {
      prog.hidden = true;
      run.disabled = false;
    }
  });
}

function joinText(recs, startIndex) {
  if (recs.length === 1) return recs[0].ocr || '';
  return recs.map((r, i) => `— Page ${startIndex + i + 1} —\n\n${r.ocr || ''}`).join('\n\n');
}

// ================================================================ export

const QUALITY = {
  small: { maxDim: 1300, quality: 0.62, label: 'Small' },
  balanced: { maxDim: 1800, quality: 0.78, label: 'Balanced' },
  best: { maxDim: 2200, quality: 0.9, label: 'Best' },
};

function canShareFiles() {
  try {
    return !!(navigator.canShare && navigator.canShare({ files: [new File(['x'], 'x.pdf', { type: 'application/pdf' })] }));
  } catch (_) { return false; }
}

async function openExport(doc, { share = false } = {}) {
  const o = { ...S.prefs.export };
  const n = doc.pageIds.length;
  const sharable = canShareFiles();
  const seg = (key, opts) => `<div class="seg" data-key="${key}">${opts.map(([v, l]) => `<button type="button" data-v="${v}">${l}</button>`).join('')}</div>`;
  const m = openModal(sheet('Export', `
    <div class="field"><label class="label ital" for="ex-name">File name</label>
      <input class="input" id="ex-name" value="${esc(doc.name)}" autocomplete="off" spellcheck="false"></div>
    <div class="field"><span class="label ital">Format</span>${seg('format', [['pdf', 'PDF'], ['jpg', n > 1 ? 'JPG (zip)' : 'JPG']])}</div>
    <div class="pdf-only">
      <div class="field"><span class="label ital">Page size</span>${seg('size', [['auto', 'Fit to scan'], ['a4', 'A4'], ['letter', 'Letter']])}</div>
      <div class="field two">
        <div><span class="label ital">Margins</span>${seg('margin', [['none', 'None'], ['small', 'Small']])}</div>
        <div><span class="label ital">Layout</span>${seg('layout', [['single', '1 / page'], ['idcard', 'ID card']])}</div>
      </div>
      <p class="fine" id="ex-id-hint" hidden>ID card puts two scans (front and back) on one A4 page at real card size, ready to print.</p>
    </div>
    <div class="field"><span class="label ital">Quality</span>${seg('quality', [['small', 'Small file'], ['balanced', 'Balanced'], ['best', 'Best']])}</div>
    <div class="field"><label class="label ital" for="ex-wm">Watermark <em>optional</em></label>
      <input class="input" id="ex-wm" value="${esc(o.watermark || '')}" placeholder="e.g. Copy — for verification only" maxlength="60"></div>
    <div class="ex-progress" id="ex-progress" hidden><div class="bar"><i></i></div><p class="ital" id="ex-label">Preparing</p></div>
    <div class="sheet-actions">
      ${sharable ? `<button class="btn ghost" id="ex-share">${icon('share')}<span>Share</span></button>` : ''}
      <button class="btn primary" id="ex-dl">${icon('download')}<span>Download</span></button>
    </div>
  `, `${n} page${n === 1 ? '' : 's'}`), { cls: 'export-sheet' });
  const el = m.el;
  const sync = () => {
    $('.pdf-only', el).hidden = o.format !== 'pdf';
    $('#ex-id-hint', el).hidden = o.layout !== 'idcard';
    $$('.seg', el).forEach((sg) => $$('button', sg).forEach((b) => b.classList.toggle('on', o[sg.dataset.key] === b.dataset.v)));
  };
  el.addEventListener('click', (e) => {
    const b = e.target.closest('.seg button');
    if (!b) return;
    o[b.closest('.seg').dataset.key] = b.dataset.v;
    sync();
  });
  sync();
  if (share && sharable) setTimeout(() => $('#ex-share', el)?.focus(), 80);

  const go = async (mode) => {
    o.watermark = $('#ex-wm', el).value.trim();
    S.prefs.export = { ...o };
    savePrefs();
    const name = safeFilename($('#ex-name', el).value, doc.name);
    const buttons = $$('.sheet-actions .btn', el);
    buttons.forEach((b) => (b.disabled = true));
    const prog = $('#ex-progress', el);
    prog.hidden = false;
    try {
      const file = await buildExport(doc, o, name, (i, total) => {
        $('.bar i', prog).style.width = Math.round((i / total) * 100) + '%';
        $('#ex-label', el).textContent = i < total ? `Preparing page ${i + 1} of ${total}` : 'Writing file';
      });
      await closeModal();
      await deliver(file, mode);
    } catch (err) {
      console.error(err);
      toast('Export failed: ' + (err.message || err), { timeout: 6000 });
      buttons.forEach((b) => (b.disabled = false));
      prog.hidden = true;
    }
  };
  $('#ex-dl', el).addEventListener('click', () => go('download'));
  $('#ex-share', el)?.addEventListener('click', () => go('share'));
}

const PT = { a4: [595.28, 841.89], letter: [612, 792] };
const ID_CARD = [242.65, 153.07]; // 85.6 x 54 mm

async function buildExport(doc, o, name, progress) {
  const recs = await db.pages(doc.pageIds);
  const q = QUALITY[o.quality] || QUALITY.balanced;
  const imgs = [];
  for (let i = 0; i < recs.length; i++) {
    progress(i, recs.length);
    imgs.push(await exportJpeg(recs[i].processed, { maxDim: q.maxDim, quality: q.quality, watermark: o.watermark }));
    await tick();
  }
  progress(recs.length, recs.length);

  if (o.format === 'jpg') {
    if (imgs.length === 1) return { blob: new Blob([imgs[0].bytes], { type: 'image/jpeg' }), name: name + '.jpg', type: 'image/jpeg' };
    const zip = buildZip(imgs.map((im, i) => ({ name: `${name} - p${pad2(i + 1)}.jpg`, data: im.bytes })));
    return { blob: zip, name: name + '.zip', type: 'application/zip' };
  }

  const M = o.margin === 'small' ? 28 : 0;
  const fitIn = (iw, ih, bw, bh) => { const s = Math.min(bw / iw, bh / ih); return [iw * s, ih * s]; };
  const pages = [];

  if (o.layout === 'idcard') {
    const [W, H] = PT.a4;
    for (let k = 0; k < imgs.length; k += 2) {
      const items = [];
      [imgs[k], imgs[k + 1]].forEach((im, slot) => {
        if (!im) return;
        const land = im.w >= im.h;
        const [bw, bh] = land ? ID_CARD : [ID_CARD[1], ID_CARD[0]];
        const [w, h] = fitIn(im.w, im.h, bw, bh);
        const cy = slot === 0 ? H * 0.70 : H * 0.30;
        items.push({ jpeg: im.bytes, iw: im.w, ih: im.h, x: (W - w) / 2, y: cy - h / 2, w, h });
      });
      pages.push({ width: W, height: H, items });
    }
  } else {
    for (const im of imgs) {
      const land = im.w > im.h;
      let W, H;
      if (o.size === 'auto') {
        const [aw, ah] = land ? [PT.a4[1], PT.a4[0]] : PT.a4;
        const [w, h] = fitIn(im.w, im.h, aw - 2 * M, ah - 2 * M);
        W = w + 2 * M; H = h + 2 * M;
      } else {
        [W, H] = PT[o.size] || PT.a4;
        if (land) [W, H] = [H, W];
      }
      const [w, h] = fitIn(im.w, im.h, W - 2 * M, H - 2 * M);
      pages.push({ width: W, height: H, items: [{ jpeg: im.bytes, iw: im.w, ih: im.h, x: (W - w) / 2, y: (H - h) / 2, w, h }] });
    }
  }
  return { blob: buildPdf(pages, { title: name }), name: name + '.pdf', type: 'application/pdf' };
}

async function deliver({ blob, name, type }, mode) {
  if (mode === 'share') {
    const file = new File([blob], name, { type });
    try {
      await navigator.share({ files: [file], title: name });
      return;
    } catch (err) {
      if (err.name === 'AbortError') return;
      if (err.name === 'NotAllowedError') {
        toast('Your file is ready.', { action: 'Share', timeout: 9000, onAction: () => navigator.share({ files: [file], title: name }).catch(() => downloadBlob(blob, name)) });
        return;
      }
    }
  }
  downloadBlob(blob, name);
  toast(`Saved ${name} (${fmtBytes(blob.size)})`);
}

// ================================================================ about & install

async function openAbout() {
  let storage = '';
  try {
    const est = await navigator.storage.estimate();
    if (est && est.quota) storage = `${fmtBytes(est.usage)} used of ${fmtBytes(est.quota)} available`;
  } catch (_) {}
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) && !window.MSStream;
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  openModal(sheet('About', `
    <p class="about-lede display-s">A pocket scanner that lives in your <em>browser.</em></p>
    <ol class="steps">
      <li><span class="ital">01</span><p>Point the camera at a page. Its edges are found as you aim, and it can shoot by itself once you hold still.</p></li>
      <li><span class="ital">02</span><p>Straighten the corners, then choose a look: Clean, Bright, Gray or crisp black &amp; white.</p></li>
      <li><span class="ital">03</span><p>Export a PDF or JPGs, pull out the text, sign it, or print an ID card front and back on one page.</p></li>
    </ol>
    <div class="note">${icon('lock')}<div><strong>Private by design.</strong> There’s no account and no server. Every photo is processed on this device and saved in this browser’s storage. Clearing your browser’s site data deletes them.${storage ? `<span class="ital">${storage}</span>` : ''}</div></div>
    ${standalone ? '' : `<div class="note">${icon('install')}<div><strong>Use it like an app.</strong> ${ios ? 'In Safari, tap Share, then “Add to Home Screen”.' : S.installEvt ? 'Install it for a full-screen scanner that also works offline.' : 'Use your browser’s “Install app” or “Add to Home screen” option.'}
      ${S.installEvt ? `<button class="btn ghost sm" data-act="install">${icon('install')}<span>Install</span></button>` : ''}</div></div>`}
    <p class="fine">Text recognition by <a href="https://github.com/naptha/tesseract.js" target="_blank" rel="noopener">Tesseract.js</a> (Apache-2.0). Open source on <a href="${REPO_URL}" target="_blank" rel="noopener">GitHub</a>.</p>
  `), { cls: 'about-sheet' });
}

async function doInstall() {
  if (!S.installEvt) return openAbout();
  S.installEvt.prompt();
  try { await S.installEvt.userChoice; } catch (_) {}
  S.installEvt = null;
  $$('[data-act="install"]').forEach((b) => (b.hidden = true));
}

addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  S.installEvt = e;
  $$('[data-act="install"]').forEach((b) => (b.hidden = false));
});

// ================================================================ actions

const ACTIONS = {
  'go-home': () => back('#/'),
  import: () => pickFiles(null),
  scan: () => startScan(null),
  about: openAbout,
  install: doInstall,
  'doc-menu': (b) => docMenu(b.dataset.id),
  rename: () => renameDoc(S.doc),
  'add-pages': () => addPagesMenu(S.doc.id),
  'ocr-doc': () => openOcr(S.doc, null),
  'sign-doc': () => { S.pendingSign = true; nav(`#/doc/${S.doc.id}/p/0`); },
  'share-doc': () => openExport(S.doc, { share: true }),
  export: () => openExport(S.doc),
  'open-page': (b) => {
    if (S.suppressClick) return;
    const i = $$('.page-card').indexOf(b.closest('.page-card'));
    nav(`#/doc/${S.doc.id}/p/${i}`);
  },

  'cam-close': async () => {
    if (S.camShots.length) {
      const ok = await confirmDialog({ title: `Discard ${S.camShots.length} photo${S.camShots.length > 1 ? 's' : ''}?`, body: 'You haven’t saved them yet.', ok: 'Discard', danger: true });
      if (!ok) return;
      S.camShots.forEach((p) => release(p.preview));
      S.camShots = [];
    }
    back('#/');
  },
  'cam-torch': async (b) => {
    S.camTorch = !S.camTorch;
    const ok = await S.cam?.setTorch(S.camTorch);
    if (!ok) S.camTorch = false;
    b.innerHTML = icon(S.camTorch ? 'flashOff' : 'flash');
    b.classList.toggle('on', S.camTorch);
  },
  'cam-auto': (b) => {
    S.camAuto = !S.camAuto;
    b.classList.toggle('on', S.camAuto);
    b.setAttribute('aria-pressed', S.camAuto);
    toast(S.camAuto ? 'Auto-capture on: hold the page still' : 'Auto-capture off');
  },
  'cam-mode': (b) => {
    S.camMode = b.dataset.mode;
    $$('[data-act="cam-mode"]').forEach((x) => x.classList.toggle('on', x === b));
  },
  'cam-shoot': () => camShoot(),
  'cam-done': () => camFinish(),
  'cam-import': () => pickFiles(S.scanTarget, { replace: true }),
  'cam-native': () => pickFiles(S.scanTarget, { replace: true, native: true }),
  'cam-retry': () => render(),

  'rv-cancel': rvCancel,
  'rv-next': () => {
    const R = S.review;
    const bad = R.pages.findIndex((p) => !isSaneQuad(p.corners));
    if (bad >= 0) { rvSelect(bad); toast(`Page ${bad + 1} needs its corners fixed first.`); return; }
    R.step = 'enhance';
    viewReview();
  },
  'rv-save': rvSave,
  'rv-page': (b) => rvSelect(+b.dataset.i),
  'rv-more': () => pickFiles(null, { replace: true }),
  'rv-auto': () => {
    const R = S.review, p = R.pages[R.index];
    const q = detectQuad(p.preview, p.preview.width, p.preview.height);
    if (q) { R.editor.setCorners(q); toast('Edges found'); }
    else toast('Couldn’t find clear page edges here.');
  },
  'rv-full': () => S.review.editor.setCorners(fullCorners()),
  'rv-remove': async () => {
    const R = S.review;
    const p = R.pages.splice(R.index, 1)[0];
    release(p.preview, p._warp, p._mini);
    R.index = Math.min(R.index, R.pages.length - 1);
    R.applyAll = R.applyAll && R.pages.length > 1;
    viewReview();
  },
  'rv-filter': (b) => {
    const R = S.review;
    const f = b.dataset.f;
    (R.applyAll ? R.pages : [R.pages[R.index]]).forEach((p) => (p.filter = f));
    $$('.chip').forEach((c) => { const on = c === b; c.classList.toggle('on', on); c.setAttribute('aria-checked', on); });
    drawEnhance();
  },
  'rv-rot-l': () => rvRotate(-90),
  'rv-rot-r': () => rvRotate(90),
  'rv-adjust': (b) => {
    const R = S.review;
    R.showAdjust = !R.showAdjust;
    $('#rv-adjust').hidden = !R.showAdjust;
    b.classList.toggle('on', R.showAdjust);
  },
  'rv-all': (b) => {
    const R = S.review;
    R.applyAll = !R.applyAll;
    b.classList.toggle('on', R.applyAll);
    b.setAttribute('aria-pressed', R.applyAll);
    if (R.applyAll) {
      const cur = R.pages[R.index];
      R.pages.forEach((p) => { p.filter = cur.filter; p.adjust = { ...cur.adjust }; });
      toast('Filter and adjustments apply to every page');
    }
  },

  'vw-back': () => back(`#/doc/${S.viewer.doc.id}`),
  'vw-prev': () => vwGo(S.viewer.index - 1),
  'vw-next': () => vwGo(S.viewer.index + 1),
  'vw-crop': () => editPage(S.viewer.doc.id, S.viewer.index, 'crop'),
  'vw-filter': () => editPage(S.viewer.doc.id, S.viewer.index, 'enhance'),
  'vw-rotate': vwRotate,
  'vw-ocr': () => openOcr(S.viewer.doc, S.viewer.index),
  'vw-sign': openSignature,
  'vw-delete': vwDelete,
  'vw-save': vwSave,
};

document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-nav]');
  if (a && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.button === 0) {
    e.preventDefault();
    nav(a.getAttribute('href'));
    return;
  }
  const b = e.target.closest('[data-act]');
  if (!b || b.disabled) return;
  const fn = ACTIONS[b.dataset.act];
  if (fn) { e.preventDefault(); fn(b, e); }
});

document.addEventListener('input', (e) => {
  const el = e.target;
  if (!el.matches('[data-adj]') || !S.review) return;
  const R = S.review;
  const v = +el.value;
  (R.applyAll ? R.pages : [R.pages[R.index]]).forEach((p) => (p.adjust[el.dataset.adj] = v));
  el.nextElementSibling.textContent = v;
  drawEnhance();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && modals.length) { e.preventDefault(); closeModal(); return; }
  if (modals.length || /input|textarea|select/i.test(e.target.tagName)) return;
  if (S.routeName === 'viewer' && S.viewer && !S.viewer.placing) {
    if (e.key === 'ArrowRight') vwGo(S.viewer.index + 1);
    if (e.key === 'ArrowLeft') vwGo(S.viewer.index - 1);
  }
  if (S.routeName === 'scan' && (e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); camShoot(); }
  if (S.routeName === 'review' && S.review) {
    if (e.key === 'ArrowRight') rvSelect(S.review.index + 1);
    if (e.key === 'ArrowLeft') rvSelect(S.review.index - 1);
  }
});

// ================================================================ boot

async function boot() {
  const prefs = await db.get('prefs', null);
  if (prefs) S.prefs = { ...S.prefs, ...prefs, export: { ...S.prefs.export, ...(prefs.export || {}) } };
  if (!history.state || typeof history.state.i !== 'number') history.replaceState({ i: 0 }, '', location.hash || '#/');
  const veil = document.createElement('div');
  veil.className = 'drop-veil';
  veil.innerHTML = `<div class="drop-card"><span class="marks"></span><span class="tape">Drop to file</span><p class="ital">each image becomes a page</p></div>`;
  document.body.appendChild(veil);
  render();
  if ('serviceWorker' in navigator && !/^(localhost|127\.|\[::1\])/.test(location.hostname)) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

boot().catch((err) => {
  console.error(err);
  app.innerHTML = `<div class="fatal"><h1 class="display-s">This browser blocked local storage.</h1><p>Wonline Scanner keeps your documents in the browser. Private windows on some browsers don’t allow that — try a normal window.</p></div>`;
});
