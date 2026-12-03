import {
  $, $$, uid, esc, clamp, tick, pad2, makeCanvas, release, fitCanvas, blobToCanvas, canvasToBlob,
  downloadBlob, safeFilename, fmtBytes, fmtDay, defaultDocName, rafThrottle, isTouch,
} from './util.js';
import { db } from './db.js';
import { icon } from './icons.js';
import { detectQuad, fullCorners, isSaneQuad } from './detect.js';
import { warp, rotate } from './warp.js';
import { FILTERS, applyFilter, cloneCanvas } from './filters.js';
import {
  ingest, ingestFile, renderFinal, exportJpeg, drawOverlays, drawWatermark, finishPage, findGutter, splitHalf,
  PREVIEW_MAX, PAGE_MAX, THUMB_MAX,
} from './process.js';
import { buildPdf, buildZip } from './pdf.js';
import { buildDocx, buildXlsx, buildPptx, wordsToRows } from './office.js';
import { isPdf, openPdf } from './pdfin.js';
import { ID_SIZES, ID_BACKS, personMask, coverScale, clampView, composeId, idPhotoCanvas, printSheet, a4Layout } from './idphoto.js';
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
  kind: 'doc',          // what the camera is pointed at: doc, book, idcard, board, slides
  after: null,          // a tool to run on the next new document (picked from Tools)
  selecting: null,      // Set of page ids while picking pages in a document
  pendingSelect: false,
  pendingErase: false,
  idp: null,            // the ID photo being framed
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
    trTo: '',
    stamp: null,
    idSize: 'eu',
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
  if (parts[0] === 'tools') return { name: 'tools' };
  if (parts[0] === 'idphoto') return { name: 'idphoto' };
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
  S.selecting = null;
  S.routeName = r.name;
  document.body.dataset.view = r.name;
  const dark = ['scan', 'review', 'viewer', 'idphoto'].includes(r.name);
  $('meta[name="theme-color"]').setAttribute('content', dark ? '#0B0908' : '#14110E');
  window.scrollTo(0, 0);
  try {
    if (r.name === 'home') await viewHome(seq);
    else if (r.name === 'doc') await viewDoc(r.id, seq);
    else if (r.name === 'viewer') await viewViewer(r.id, r.index, seq);
    else if (r.name === 'scan') await viewScan(seq);
    else if (r.name === 'review') viewReview();
    else if (r.name === 'tools') viewTools();
    else if (r.name === 'idphoto') viewIdPhoto();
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
    const top = modals[modals.length - 1];
    history.back();
    // if the browser never reports the step back, close the sheet by hand
    setTimeout(() => {
      if (modals[modals.length - 1] !== top) return;
      dismiss(modals.pop());
      popWaiters.splice(0).forEach((fn) => fn());
    }, 900);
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

function promptDialog({ title, value = '', ok = 'Save', placeholder = '', type = 'text', body = '' }) {
  return new Promise((resolve) => {
    let result = null;
    const m = openModal(`<form class="dialog">
        <h2 class="display-s">${title}</h2>
        ${body ? `<p>${body}</p>` : ''}
        <input class="input" name="v" type="${type}" value="${esc(value)}" placeholder="${esc(placeholder)}" maxlength="120" autocomplete="off" spellcheck="false">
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
    hide() { el.style.visibility = 'hidden'; },
    show() { el.style.visibility = ''; },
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

function dock(onTools = false) {
  return `<nav class="dock" aria-label="New scan">
    ${onTools ? `<button class="dock-btn" data-act="go-home">${icon('pages')}<span>Files</span></button>`
      : `<a class="dock-btn" href="#/tools" data-nav>${icon('tools')}<span>Tools</span></a>`}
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
        <div class="contact"><ul class="doc-grid" id="doc-grid"></ul></div>` : emptyState()}
      ${colophon()}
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
      ${['Edge detection', 'Book & ID modes', 'Clean-up filters', 'PDF, Word, Excel', 'Text & translation', 'Signatures', 'Works offline', 'Open source']
        .map((t, i) => `<li><span class="tape${i === 3 ? ' red' : i === 5 ? ' manila' : i === 7 ? ' amber' : ''}">${esc(t)}</span></li>`).join('')}
    </ul>
    <p class="drop-hint ital">or drop images and PDFs anywhere on this page</p>
  </section>`;
}

/** Foot of the home and tools screens, printed like the edge markings on a strip of film. */
const colophon = () => `<footer class="colophon">
  <p class="film-edge" aria-hidden="true"><span>Wonline</span><span>▸ Open source</span><span>▸ MIT</span></p>
  <p class="ital">Free to use, free to copy. The whole app is open source under the MIT licence: read how it works, report a bug or run your own copy.</p>
  <a class="code-link" href="${REPO_URL}" target="_blank" rel="noopener">${icon('code')}<span>Read the code on GitHub</span></a>
</footer>`;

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
  // the latest scan gets ringed on the contact sheet
  const newest = S.docs.reduce((a, d) => (!a || d.updated > a.updated ? d : a), null);
  grid.innerHTML = list.map((d, i) => {
    const n = d.pageIds.length;
    const hit = q && !d.name.toLowerCase().includes(q) ? `<span class="hit tape red">In the text</span>` : '';
    return `<li class="doc${d === newest ? ' newest' : ''}" data-id="${d.id}">
      <a class="doc-link" href="#/doc/${d.id}" data-nav aria-label="${esc(d.name)}">
        <span class="edge" aria-hidden="true"><span>${pad2(i + 1)}</span><span>${pad2(i + 1)}A</span></span>
        <span class="stack" data-n="${Math.min(n, 3)}"><span class="marks"></span><img alt="" data-cover="${d.pageIds[0] || ''}" draggable="false">${n > 1 ? CLIP : ''}${hit}</span>
      </a>
      <div class="doc-info">
        <a class="doc-name" href="#/doc/${d.id}" data-nav>${esc(d.name)}</a>
        <p class="ital">${n} page${n === 1 ? '' : 's'} — ${fmtDay(d.updated)}</p>
      </div>
      <button class="icon-btn sm doc-more" data-act="doc-menu" data-id="${d.id}" aria-label="Options for ${esc(d.name)}">${icon('more')}</button>
    </li>`;
  }).join('');
  loadCovers(grid);
}

function loadCovers(root) {
  for (const img of $$('img[data-cover]', root)) {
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
  if (S.pendingSelect) { S.pendingSelect = false; S.selecting = new Set(); }
  const sel = S.selecting;
  const n = pages.length;
  app.innerHTML = `<div class="screen docview${sel ? ' selecting' : ''}">
    <header class="topbar doc-top">
      <button class="icon-btn" data-act="${sel ? 'sel-cancel' : 'go-home'}" aria-label="${sel ? 'Stop selecting' : 'Back to documents'}">${icon(sel ? 'x' : 'back')}</button>
      <div class="doc-head">
        <button class="doc-title" data-act="rename" title="Rename">${esc(doc.name)}</button>
        <p class="ital" id="doc-sub">${n} page${n === 1 ? '' : 's'}, ${fmtBytes(doc.bytes)} — ${fmtDay(doc.updated)}</p>
      </div>
      <button class="icon-btn" data-act="doc-menu" data-id="${doc.id}" aria-label="Document options">${icon('more')}</button>
    </header>
    <main class="wrap">
      <ol class="page-grid" id="page-grid">
        ${pages.map((p, i) => pageCard(p, i)).join('')}
        ${sel ? '' : `<li class="page-add"><button class="page-open" data-act="add-pages"><span class="add-tile">${icon('plus')}<span>Add page</span></span></button><span class="page-no ital" aria-hidden="true">p. 0</span></li>`}
      </ol>
      <p class="reorder-hint ital">${sel ? 'Tap pages to pick them' : isTouch() ? 'Press and hold a page to move it' : 'Drag pages to change their order'}</p>
    </main>
    ${sel ? `<nav class="actionbar" aria-label="Selected pages">
      <button class="ab-btn" data-act="sel-all">${icon('select')}<span>All</span></button>
      <button class="ab-btn" data-act="sel-export">${icon('share')}<span>Export</span></button>
      <button class="ab-btn" data-act="sel-delete">${icon('trash')}<span>Delete</span></button>
      <button class="ab-primary" data-act="sel-extract">${icon('extract')}<span>Extract</span></button>
    </nav>` : `<nav class="actionbar" aria-label="Document actions">
      <button class="ab-btn" data-act="add-pages">${icon('camera')}<span>Add</span></button>
      <button class="ab-btn" data-act="ocr-doc">${icon('text')}<span>Text</span></button>
      <button class="ab-btn" data-act="sign-doc">${icon('sign')}<span>Sign</span></button>
      <button class="ab-btn" data-act="share-doc">${icon('share')}<span>Share</span></button>
      <button class="ab-primary" data-act="export">${icon('pdf')}<span>Export</span></button>
    </nav>`}
  </div>`;
  if (sel) syncSelection();
  else setupReorder($('#page-grid'), doc);
}

const redrawDoc = () => S.doc && viewDoc(S.doc.id, renderSeq);

function pageCard(p, i) {
  return `<li class="page-card" data-id="${p.id}">
    <button class="page-open" data-act="open-page" aria-label="Open page ${i + 1}">
      <span class="sheet-img"><span class="marks"></span><img src="${pageUrl(p, 'thumb')}" alt="" draggable="false"><span class="pick-mark" aria-hidden="true">${icon('check')}</span></span>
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
    if (!card || e.button > 0 || S.selecting) return;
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
    ...(doc.pageIds.length > 1 ? [{ icon: 'select', label: 'Select pages', hint: 'extract, delete', run: () => {
      if (inDoc) { S.selecting = new Set(); redrawDoc(); } else { S.pendingSelect = true; nav(`#/doc/${id}`); }
    } }] : []),
    { icon: 'clock', label: 'Timestamp', run: () => openStamp(doc, null) },
    { icon: 'marker', label: 'Remove ink marks', run: () => inkOutDoc(doc) },
    { icon: 'trash', label: 'Delete', danger: true, run: () => deleteDoc(doc) },
  ]);
}

function addPagesMenu(docId) {
  menu('Add pages', [
    { icon: 'camera', label: 'Scan with camera', run: () => startScan(docId) },
    { icon: 'photos', label: 'Import photos or PDF', run: () => pickFiles(docId) },
  ]);
}

// ---------- picking pages

const orderedSelection = () => S.doc.pageIds.filter((id) => S.selecting && S.selecting.has(id));

function syncSelection() {
  const sel = S.selecting;
  if (!sel) return;
  $$('.page-card').forEach((c) => {
    const on = sel.has(c.dataset.id);
    c.classList.toggle('picked', on);
    c.querySelector('.page-open').setAttribute('aria-pressed', on);
  });
  const total = S.doc.pageIds.length;
  const sub = $('#doc-sub');
  if (sub) sub.textContent = sel.size ? `${sel.size} of ${total} selected` : 'Nothing selected yet';
  $$('[data-act="sel-export"], [data-act="sel-delete"], [data-act="sel-extract"]').forEach((b) => (b.disabled = !sel.size));
  const all = $('[data-act="sel-all"] span');
  if (all) all.textContent = sel.size === total ? 'None' : 'All';
}

/** "2, 4–6" for the pages picked out of a document. */
function pageRange(ids, doc = S.doc) {
  const idx = ids.map((id) => doc.pageIds.indexOf(id) + 1).filter((v) => v > 0).sort((a, b) => a - b);
  if (!idx.length) return '';
  const parts = [];
  let a = idx[0], b = a;
  for (const v of [...idx.slice(1), Infinity]) {
    if (v === b + 1) { b = v; continue; }
    parts.push(a === b ? `${a}` : `${a}–${b}`);
    a = b = v;
  }
  return parts.join(', ');
}

/** A new document holding copies of the given pages, in that order. */
async function copyPagesInto(name, ids) {
  const recs = (await db.pages(ids)).filter(Boolean);
  const now = Date.now();
  const doc = { id: uid(), name, created: now, updated: now, pageIds: [], bytes: 0, text: '' };
  const copies = recs.map((r) => ({ ...r, id: uid(), docId: doc.id }));
  doc.pageIds = copies.map((c) => c.id);
  doc.bytes = copies.reduce((t, c) => t + (c.original?.size || 0) + (c.processed?.size || 0) + (c.thumb?.size || 0), 0);
  doc.text = copies.map((c) => c.ocr || '').join('\n').trim();
  await db.save(doc, copies);
  return doc;
}

async function extractSelected() {
  const ids = orderedSelection();
  if (!ids.length) return;
  const name = await promptDialog({ title: 'Name the new document', value: `${S.doc.name}, p. ${pageRange(ids)}`, ok: 'Extract' });
  if (!name) return;
  const doc = await copyPagesInto(name, ids);
  S.selecting = null;
  redrawDoc();
  toast(`${ids.length} page${ids.length === 1 ? '' : 's'} copied into “${name}”`, { action: 'Open', timeout: 6000, onAction: () => nav(`#/doc/${doc.id}`) });
}

async function deleteSelected() {
  const ids = orderedSelection();
  const doc = S.doc;
  if (!ids.length) return;
  if (ids.length === doc.pageIds.length) return deleteDoc(doc);
  const ok = await confirmDialog({
    title: `Delete ${ids.length} page${ids.length === 1 ? '' : 's'}?`,
    body: 'They’ll be removed from this document. This can’t be undone.', ok: 'Delete', danger: true,
  });
  if (!ok) return;
  const gone = (await db.pages(ids)).filter(Boolean);
  doc.pageIds = doc.pageIds.filter((id) => !ids.includes(id));
  doc.bytes = Math.max(0, (doc.bytes || 0) - gone.reduce((t, r) => t + (r.original?.size || 0) + (r.processed?.size || 0) + (r.thumb?.size || 0), 0));
  doc.updated = Date.now();
  doc.text = (await db.pages(doc.pageIds)).map((r) => r?.ocr || '').join('\n').trim();
  await db.save(doc, [], ids);
  ids.forEach(forgetUrls);
  S.selecting = null;
  redrawDoc();
  toast(`${ids.length} page${ids.length === 1 ? '' : 's'} deleted`);
}

// ================================================================ import

const fileInput = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*,application/pdf,.pdf', multiple: true, hidden: true });
const pdfInput = Object.assign(document.createElement('input'), { type: 'file', accept: 'application/pdf,.pdf', multiple: true, hidden: true });
const camInput = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*', hidden: true });
camInput.setAttribute('capture', 'environment');
const selfieInput = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*', hidden: true });
selfieInput.setAttribute('capture', 'user');
const photoInput = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*', hidden: true });
document.body.append(fileInput, pdfInput, camInput, selfieInput, photoInput);

function pickFiles(target, { replace = false, native = false, pdf = false } = {}) {
  S.importTarget = target;
  S.importReplace = replace;
  (native ? camInput : pdf ? pdfInput : fileInput).click();
}

for (const inp of [selfieInput, photoInput]) {
  inp.addEventListener('change', () => {
    const f = inp.files[0];
    inp.value = '';
    if (f) idpLoad(f);
  });
}

for (const inp of [fileInput, pdfInput, camInput]) {
  inp.addEventListener('change', () => {
    const files = [...inp.files];
    inp.value = '';
    if (files.length) importFiles(files, S.importTarget, S.importReplace);
  });
}

const isImage = (f) => (f.type && f.type.startsWith('image/')) || /\.(jpe?g|png|webp|gif|bmp|heic|heif|avif|tiff?)$/i.test(f.name || '');

async function importFiles(files, target = null, replace = false) {
  const pdfs = files.filter(isPdf);
  const imgs = files.filter((f) => !isPdf(f) && isImage(f));
  if (!imgs.length && !pdfs.length) return toast('Those files aren’t images or PDFs.');
  if (pdfs.length && S.routeName === 'review') {
    toast('PDFs open as documents of their own. Add them from the home screen.', { timeout: 5000 });
  } else if (pdfs.length) {
    const res = await importPdfs(pdfs, target);
    if (res && !imgs.length) {
      toast(`${res.added} page${res.added === 1 ? '' : 's'} imported`);
      if (S.routeName === 'doc' && S.doc && S.doc.id === res.doc.id) render();
      else nav(`#/doc/${res.doc.id}`, S.routeName === 'scan');
      runAfter(res.doc);
      return;
    }
  }
  if (!imgs.length) return;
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
  const kind = KINDS[S.kind] ? S.kind : 'doc';
  return {
    key: uid(), blob: g.blob, w: g.w, h: g.h, preview: g.preview,
    corners: corners || fullCorners(), detected: !!corners, kind, book: kind === 'book',
    rotation: 0, filter: KINDS[kind].filter || S.prefs.filter, adjust: { brightness: 0, contrast: 0 }, overlays: [],
  };
}

/**
 * PDF pages are already flat, so they skip the review and are filed straight away,
 * keeping the PDF's own text for search, Word and Excel. Returns { doc, added } or null.
 */
async function importPdfs(files, target) {
  let into = target ? await db.doc(target) : null;
  const b = busy('Opening PDF');
  let last = null, added = 0;
  try {
    for (const f of files) {
      b.set(files.length > 1 ? `Opening ${f.name}` : 'Opening PDF');
      let pdf;
      try {
        pdf = await openPdf(f, async (retry) => {
          b.hide();
          const pw = await promptDialog({
            title: retry ? 'Wrong password' : 'This PDF is locked',
            body: retry ? 'That didn’t open it. Try again.' : `Type the password for “${esc(f.name)}”.`,
            ok: 'Open', type: 'password', placeholder: 'Password',
          });
          b.show();
          return pw || null;
        });
      } catch (err) {
        if (err.message !== 'cancelled') toast(`${f.name}: ${err.message}`, { timeout: 6000 });
        continue;
      }
      const now = Date.now();
      const doc = into || { id: uid(), name: f.name.replace(/\.pdf$/i, '').trim() || defaultDocName(now), created: now, updated: now, pageIds: [], bytes: 0, text: '' };
      const recs = [];
      try {
        for (let i = 0; i < pdf.pages; i++) {
          b.set(pdf.pages > 1 ? `Reading page ${i + 1} of ${pdf.pages}` : 'Reading page', i / pdf.pages);
          const { canvas, text, words } = await pdf.render(i, PAGE_MAX);
          const g = await ingest(canvas, canvas.width, canvas.height);
          const t = fitCanvas(canvas, canvas.width, canvas.height, THUMB_MAX);
          const thumb = await canvasToBlob(t, 'image/jpeg', 0.82);
          release(canvas, t, g.preview);
          recs.push({
            id: uid(), docId: doc.id, original: g.blob, ow: g.w, oh: g.h,
            corners: fullCorners(), rotation: 0, filter: 'original', adjust: { brightness: 0, contrast: 0 }, overlays: [],
            created: now, v: 1, processed: g.blob, thumb, pw: g.w, ph: g.h,
            ocr: text, ocrLang: text ? 'pdf' : '', ocrWords: text ? packWords(words) : null,
          });
          doc.bytes = (doc.bytes || 0) + g.blob.size + thumb.size;
          await tick();
        }
      } catch (err) {
        console.error(err);
        toast(`${f.name}: some pages couldn’t be read.`, { timeout: 5000 });
      } finally {
        pdf.close();
      }
      if (!recs.length) continue;
      doc.pageIds.push(...recs.map((r) => r.id));
      doc.text = [doc.text, ...recs.map((r) => r.ocr)].filter(Boolean).join('\n').trim();
      doc.updated = Date.now();
      await db.save(doc, recs);
      if (target) into = doc;
      last = doc;
      added += recs.length;
    }
  } finally {
    b.done();
  }
  return last ? { doc: last, added } : null;
}

const packWords = (ws) => (ws || []).map((w) => [w.text, Math.round(w.x0), Math.round(w.y0), Math.round(w.x1), Math.round(w.y1), w.line]);
const unpackWords = (a) => (a || []).map(([text, x0, y0, x1, y1, line]) => ({ text, x0, y0, x1, y1, line }));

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
  const files = [...(e.clipboardData?.files || [])].filter((f) => isImage(f) || isPdf(f));
  if (files.length) { e.preventDefault(); importFiles(files, S.routeName === 'doc' ? S.doc?.id : null); }
});

// ================================================================ camera

const KINDS = {
  doc: { label: 'Document', filter: null, hint: 'Looking for a page' },
  book: { label: 'Book', filter: 'clean', hint: 'Fit both pages in' },
  idcard: { label: 'ID card', filter: 'bright', hint: 'Front side first' },
  board: { label: 'Whiteboard', filter: 'board', hint: 'Looking for the board' },
  slides: { label: 'Slides', filter: 'vivid', hint: 'Looking for the screen' },
};

function startScan(target, kind = 'doc') {
  S.scanTarget = target;
  S.camShots = [];
  S.kind = KINDS[kind] ? kind : 'doc';
  if (S.kind === 'book') S.camMode = 'batch';
  nav('#/scan');
}

const idShots = () => S.camShots.filter((p) => p.kind === 'idcard').length;

function scanHint() {
  if (S.kind === 'idcard') return idShots() ? 'Now the back side' : 'Front side first';
  return KINDS[S.kind].hint;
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
        <button class="toggle-chip ${S.camMode === 'batch' ? 'on' : ''}" data-act="cam-batch" id="cam-batch" aria-pressed="${S.camMode === 'batch'}" title="Keep shooting, then review them all" ${S.kind === 'idcard' ? 'hidden' : ''}>Batch</button>
        <button class="toggle-chip ${S.camAuto ? 'on' : ''}" data-act="cam-auto" aria-pressed="${S.camAuto}" title="Capture automatically when the page holds still">Auto</button>
      </div>
    </header>
    <footer class="cam-bottom">
      <div class="cam-modes" id="cam-modes" role="radiogroup" aria-label="What you’re scanning">
        ${Object.entries(KINDS).map(([k, v]) => `<button data-act="cam-kind" data-kind="${k}" role="radio" aria-checked="${S.kind === k}" class="${S.kind === k ? 'on' : ''}">${v.label}</button>`).join('')}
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
  setCamStatus(scanHint(), '');
  const on = $('#cam-modes .on');
  if (on) on.scrollIntoView({ inline: 'center', block: 'nearest' });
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
  if (!found) { setCamStatus(scanHint(), ''); S.camArmed = true; return; }
  if (stability < 0.25) S.camArmed = true;
  setCamStatus(S.camAuto && S.camArmed ? 'Hold still' : S.kind === 'idcard' ? 'Card found' : 'Page found', 'found');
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
    if (S.kind === 'idcard') {
      if (idShots() >= 2) camFinish();
      else toast('Front saved. Turn the card over.');
    } else if (S.camMode === 'single') camFinish();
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
      <label class="adj-flag"><span class="ital">Lift coloured pen &amp; highlighter</span><input type="checkbox" data-adj-flag="inkOut" ${p.adjust.inkOut ? 'checked' : ''}><i aria-hidden="true"></i></label>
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
    const half = p.split ? splitHalf(c, p.split) : c;
    if (half !== c) release(c);
    const r = rotate(half, p.rotation);
    if (r !== half) release(half);
    applyFilter(r, f.id, {});
    cv.width = r.width; cv.height = r.height;
    cv.getContext('2d').drawImage(r, 0, 0);
    release(r);
  }
}

/** Where a book spread splits into two pages (cached per crop). */
function gutter(p) {
  warped(p);
  if (p._gk !== p._wk) { p._gutter = findGutter(p._warp); p._gk = p._wk; }
  return p._gutter;
}

const drawEnhance = rafThrottle(async () => {
  const R = S.review;
  if (!R || R.step !== 'enhance') return;
  const p = R.pages[R.index];
  const cv = $('#enh-canvas');
  if (!cv) return;
  let out;
  if (p.book) {
    // a spread is shown as the two pages it will become
    const at = gutter(p);
    const halves = [];
    for (const part of [0, 1]) halves.push(await finishPage(cloneCanvas(warped(p)), { ...p, split: { at, part } }));
    const gap = Math.round(Math.max(halves[0].width, halves[1].width) * 0.06);
    out = makeCanvas(halves[0].width + gap + halves[1].width, Math.max(halves[0].height, halves[1].height));
    const ctx = out.getContext('2d');
    ctx.drawImage(halves[0], 0, 0);
    ctx.drawImage(halves[1], halves[0].width + gap, 0);
    release(...halves);
  } else {
    out = await finishPage(cloneCanvas(warped(p)), p);
  }
  if (S.review !== R || R.pages[R.index] !== p) { release(out); return; }
  cv.classList.toggle('book', !!p.book);
  cv.width = out.width; cv.height = out.height;
  cv.getContext('2d').drawImage(out, 0, 0);
  release(out);
});

/** Size of the page as shown (after the book split and rotation), in preview pixels. */
function shownDims(p) {
  const w = warped(p);
  let W = w.width, H = w.height;
  if (p.split) {
    const f = p.split.part ? 1 - p.split.at : p.split.at;
    if (W >= H) W = Math.round(W * f); else H = Math.round(H * f);
  }
  return (p.rotation / 90) % 2 ? [H, W] : [W, H];
}

/** Eraser strokes follow the page round: points are fractions, radius is of the long side. */
const rotateStrokes = (list, delta) => (list || []).map((st) => ({
  ...st, pts: st.pts.map(([x, y]) => (delta > 0 ? [1 - y, x] : [y, 1 - x])),
}));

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
      const [W, H] = shownDims(p);
      p.overlays = rotateOverlays(p.overlays, delta, W, H);
    }
    if (p.erase && p.erase.length) p.erase = rotateStrokes(p.erase, delta);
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
  let docId = null, saved = 1;
  try {
    if (R.target.mode === 'edit') {
      const p = R.pages[0];
      const rec = R.record;
      b.set('Processing page');
      const oldBytes = (rec.processed?.size || 0) + (rec.thumb?.size || 0);
      Object.assign(rec, { corners: p.corners, rotation: p.rotation, filter: p.filter, adjust: { ...p.adjust }, overlays: p.overlays, erase: p.erase || [], ocrWords: null });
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
      if (!doc) {
        doc = { id: uid(), name: defaultDocName(now), created: now, updated: now, pageIds: [], bytes: 0, text: '' };
        if (R.pages.every((p) => p.kind === 'idcard')) { doc.kind = 'idcard'; doc.name = doc.name.replace(/^Scan/, 'ID card'); }
        else if (R.pages.every((p) => p.kind === 'book')) doc.name = doc.name.replace(/^Scan/, 'Book');
      }
      // a book spread becomes two pages, split where the pages meet
      const jobs = R.pages.flatMap((p) => (p.book ? [0, 1].map((part) => ({ p, split: { at: gutter(p), part } })) : [{ p, split: null }]));
      const recs = [];
      for (let i = 0; i < jobs.length; i++) {
        const { p, split } = jobs[i];
        b.set(jobs.length > 1 ? `Processing page ${i + 1} of ${jobs.length}` : 'Processing page', i / jobs.length);
        await tick();
        const rec = {
          id: uid(), docId: doc.id, original: p.blob, ow: p.w, oh: p.h,
          corners: p.corners, rotation: p.rotation, filter: p.filter, adjust: { ...p.adjust }, overlays: [],
          created: now, v: 1, ocr: '',
        };
        if (split) rec.split = split;
        Object.assign(rec, await renderFinal(rec));
        recs.push(rec);
        doc.bytes = (doc.bytes || 0) + rec.original.size + rec.processed.size + rec.thumb.size;
      }
      b.set('Saving', 1);
      doc.pageIds.push(...recs.map((r) => r.id));
      doc.updated = Date.now();
      await db.save(doc, recs);
      docId = doc.id;
      saved = recs.length;
      const lastPage = R.pages[R.pages.length - 1];
      if (lastPage.kind === 'doc') { S.prefs.filter = lastPage.filter; savePrefs(); }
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
  const mode = R.target.mode, count = saved;
  dropReview();
  if (mode === 'new') {
    nav(`#/doc/${docId}`, true);
    toast(count > 1 ? `${count} pages saved` : 'Page saved');
    runAfter(await db.doc(docId));
  } else { back(`#/doc/${docId}`); toast(mode === 'edit' ? 'Page updated' : count > 1 ? `${count} pages added` : 'Page added'); }
}

async function rvCancel() {
  const R = S.review;
  if (R.step !== R.entry) { R.step = 'crop'; viewReview(); return; }
  if (R.target.mode !== 'edit') {
    const n = R.pages.length;
    const ok = await confirmDialog({ title: n > 1 ? `Discard ${n} scans?` : 'Discard this scan?', body: 'Nothing has been saved yet.', ok: 'Discard', danger: true });
    if (!ok) return;
    S.after = null;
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
      key: rec.id, blob: rec.original, w: rec.ow, h: rec.oh, preview, corners: rec.corners, detected: true, kind: 'doc',
      rotation: rec.rotation || 0, filter: rec.filter, adjust: { brightness: 0, contrast: 0, ...rec.adjust }, overlays: rec.overlays || [],
      split: rec.split || null, erase: rec.erase || [],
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
  else if (S.pendingErase) { S.pendingErase = false; setTimeout(openEraser, 200); }
}

function viewerTools() {
  return `
    <button class="tool" data-act="vw-crop">${icon('crop')}<span>Crop</span></button>
    <button class="tool" data-act="vw-filter">${icon('filter')}<span>Filters</span></button>
    <button class="tool" data-act="vw-rotate">${icon('rotate')}<span>Rotate</span></button>
    <button class="tool" data-act="vw-ocr">${icon('text')}<span>Text</span></button>
    <button class="tool" data-act="vw-sign">${icon('sign')}<span>Sign</span></button>
    <button class="tool" data-act="vw-erase">${icon('eraser')}<span>Erase</span></button>
    <button class="tool" data-act="vw-stamp">${icon('clock')}<span>Date</span></button>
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
    rec.erase = rotateStrokes(rec.erase, 90);
    rec.ocrWords = null;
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

async function openOcr(doc, index, { translate = false } = {}) {
  const recs = await db.pages(doc.pageIds);
  const multi = recs.length > 1;
  let scope = index == null ? 'all' : 'one';
  let lang = S.prefs.lang;
  const selected = () => (scope === 'all' ? recs : [recs[index]]);
  const existing = () => {
    const sel = selected();
    if (!sel.every((r) => r.ocr && (r.ocrLang === lang || r.ocrLang === 'pdf'))) return null;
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
        <button class="btn ghost sm" id="ocr-tr">${icon('translate')}<span>Translate</span></button>
      </div>
      <div class="tr-panel" id="tr-panel" hidden>
        <label class="label ital" for="tr-to">Translate into</label>
        <div class="tr-go">
          <select class="input" id="tr-to">${OCR.LANGS.map(([c, n]) => `<option value="${BCP[c]}">${n}</option>`).join('')}</select>
          <button class="btn primary" id="tr-go">${icon('translate')}<span>Translate</span></button>
        </div>
        <p class="fine" id="tr-note">${'Translator' in self ? 'Translated by your browser, on this device.' : 'This browser can’t translate on the device: the text is copied and Google Translate opens in a new tab, ready for you to paste it in.'}</p>
        <textarea class="input" id="tr-out" spellcheck="false" aria-label="Translation" hidden></textarea>
        <div class="row-gap" id="tr-acts" hidden><button class="btn ghost sm" id="tr-copy">${icon('copy')}<span>Copy translation</span></button></div>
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
    if (translate) $('#tr-panel', el).hidden = false;
  };
  const trTo = $('#tr-to', el);
  const guess = S.prefs.trTo || (navigator.language || 'en').slice(0, 2).toLowerCase();
  trTo.value = [...trTo.options].some((o) => o.value === guess) && guess !== BCP[lang] ? guess : BCP[lang] === 'en' ? 'es' : 'en';
  $('#ocr-tr', el).addEventListener('click', () => {
    const p = $('#tr-panel', el);
    p.hidden = !p.hidden;
    if (!p.hidden) p.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
  $('#tr-copy', el).addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('#tr-out', el).value); toast('Translation copied'); } catch (_) {}
  });
  // hand the text to Google Translate by clipboard, never in the address. Must run inside a tap.
  const toGoogle = (text, from, to) => {
    const note = $('#tr-note', el);
    const copy = navigator.clipboard ? navigator.clipboard.writeText(text).then(() => true, () => false) : Promise.resolve(false);
    window.open(`https://translate.google.com/?sl=${GT[from] || from}&tl=${GT[to] || to}&op=translate`, '_blank', 'noopener');
    copy.then((copied) => {
      note.textContent = copied ? 'The text is on your clipboard: paste it into Google Translate, which just opened in a new tab.'
        : 'Copy the text above and paste it into Google Translate, which just opened in a new tab.';
    });
  };
  $('#tr-go', el).addEventListener('click', async () => {
    const to = trTo.value, from = BCP[lang] || 'en';
    const text = out.value.trim();
    const note = $('#tr-note', el), btn = $('#tr-go', el);
    S.prefs.trTo = to; savePrefs();
    if (!text) return toast('There’s no text to translate yet.');
    if (to === from) return toast('The text is already in that language.');
    if (!('Translator' in self)) return toGoogle(text, from, to);
    btn.disabled = true;
    note.textContent = 'Translating…';
    try {
      const res = await deviceTranslate(text, from, to, (msg) => (note.textContent = msg));
      if (res != null) {
        const o = $('#tr-out', el);
        o.value = res; o.hidden = false;
        $('#tr-acts', el).hidden = false;
        note.textContent = 'Translated by your browser, on this device.';
        return;
      }
    } catch (err) { console.warn(err); }
    finally { btn.disabled = false; }
    // the device can't do this pair (or didn't answer): offer the hand-over as a fresh tap
    note.innerHTML = `Your browser can’t translate this on the device. <button type="button" class="link-btn" id="tr-google">Use Google Translate</button>`;
    $('#tr-google', el).addEventListener('click', () => toGoogle(text, from, to), { once: true });
  });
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
      const res = await OCR.recognize(sel.map((r) => r.processed), lang, ({ label, progress, page, pages, status }) => {
        const reading = status === 'recognizing text';
        const frac = reading ? (page + progress) / pages : progress * 0.98;
        $('.bar i', prog).style.width = Math.round(frac * 100) + '%';
        $('#ocr-label', el).textContent = reading && pages > 1 ? `Reading page ${page + 1} of ${pages}` : label + (reading ? '' : '…');
      }, { words: true });
      const texts = res.map((x) => x.text);
      sel.forEach((r, i) => { r.ocr = texts[i]; r.ocrLang = lang; r.ocrWords = packWords(res[i].words); });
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

// OCR language -> BCP 47 (browser translator) and Google Translate's codes where they differ
const BCP = {
  eng: 'en', ron: 'ro', spa: 'es', fra: 'fr', deu: 'de', ita: 'it', por: 'pt', nld: 'nl', pol: 'pl', tur: 'tr',
  hun: 'hu', ces: 'cs', ukr: 'uk', rus: 'ru', ell: 'el', ara: 'ar', hin: 'hi', chi_sim: 'zh', jpn: 'ja', kor: 'ko',
};
const GT = { zh: 'zh-CN' };

/** Translate with the browser's on-device translator; null when it can't do this pair. */
async function deviceTranslate(text, from, to, status) {
  const T = self.Translator;
  const within = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('The translator did not answer')), ms))]);
  const avail = await within(T.availability({ sourceLanguage: from, targetLanguage: to }), 6000);
  if (avail === 'unavailable') return null;
  if (avail !== 'available') status('Downloading the language pack…');
  const tr = await within(T.create({
    sourceLanguage: from, targetLanguage: to,
    monitor(m) { m.addEventListener('downloadprogress', (e) => status(`Downloading the language pack… ${Math.round((e.loaded || 0) * 100)}%`)); },
  }), avail === 'available' ? 15000 : 180000);
  try {
    let res = '';
    for (const part of text.split(/(\n\s*\n)/)) res += part.trim() ? await within(tr.translate(part), 30000) : part;
    return res;
  } finally {
    if (tr.destroy) tr.destroy();
  }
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

const FORMATS = [
  ['pdf', 'PDF', 'pages'],
  ['jpg', 'JPG', 'pictures'],
  ['long', 'Long JPG', 'one strip'],
  ['docx', 'Word', 'editable text'],
  ['xlsx', 'Excel', 'tables'],
  ['pptx', 'PowerPoint', 'slides'],
];

/** opts: { share, format, quality, focus: 'pw' | 'wm', pageIds } */
async function openExport(doc, opts = {}) {
  const o = { ...S.prefs.export, password: '', lang: S.prefs.lang };
  if (!FORMATS.some((f) => f[0] === o.format)) o.format = 'pdf';
  if (opts.format) o.format = opts.format;
  if (opts.quality) o.quality = opts.quality;
  if (doc.kind === 'idcard') o.layout = 'idcard';
  const ids = opts.pageIds || doc.pageIds;
  const n = ids.length;
  const sharable = canShareFiles();
  const seg = (key, list) => `<div class="seg" data-key="${key}">${list.map(([v, l]) => `<button type="button" data-v="${v}">${l}</button>`).join('')}</div>`;
  const m = openModal(sheet(opts.pageIds ? 'Export pages' : 'Export', `
    <div class="field"><label class="label ital" for="ex-name">File name</label>
      <input class="input" id="ex-name" value="${esc(opts.pageIds ? `${doc.name}, p. ${pageRange(ids, doc)}` : doc.name)}" autocomplete="off" spellcheck="false"></div>
    <div class="field"><span class="label ital">Format</span>
      <div class="fmts" role="radiogroup" aria-label="Format">${FORMATS.map(([v, l, sub]) => `<button type="button" data-fmt="${v}" role="radio"><b>${l}</b><span class="ital">${sub}</span></button>`).join('')}</div></div>
    <div data-for="pdf">
      <div class="field"><span class="label ital">Page size</span>${seg('size', [['auto', 'Fit to scan'], ['a4', 'A4'], ['letter', 'Letter']])}</div>
      <div class="field two">
        <div><span class="label ital">Margins</span>${seg('margin', [['none', 'None'], ['small', 'Small']])}</div>
        <div><span class="label ital">Layout</span>${seg('layout', [['single', '1 / page'], ['idcard', 'ID card']])}</div>
      </div>
      <p class="fine" id="ex-id-hint" hidden>ID card puts two scans (front and back) on one A4 page at real card size, ready to print.</p>
      <div class="field"><label class="label ital" for="ex-pw">Password <em>optional</em></label>
        <div class="pw-wrap"><input class="input" id="ex-pw" type="password" autocomplete="new-password" placeholder="None: anyone can open it" maxlength="32" spellcheck="false">
        <button type="button" class="icon-btn sm" id="ex-pw-eye" aria-label="Show password" aria-pressed="false">${icon('eye')}</button></div></div>
    </div>
    <div data-for="pdf jpg long pptx">
      <div class="field"><span class="label ital">Quality</span>${seg('quality', [['small', 'Small file'], ['balanced', 'Balanced'], ['best', 'Best']])}</div>
      <div class="field"><label class="label ital" for="ex-wm">Watermark <em>optional</em></label>
        <input class="input" id="ex-wm" value="${esc(o.watermark || '')}" placeholder="e.g. Copy — for verification only" maxlength="60"></div>
    </div>
    <div data-for="docx xlsx">
      <div class="field"><label class="label ital" for="ex-lang">Language of the text</label>
        <select class="input" id="ex-lang">${OCR.LANGS.map(([c, nm]) => `<option value="${c}" ${c === o.lang ? 'selected' : ''}>${nm}</option>`).join('')}</select></div>
      <p class="fine" id="ex-text-note"></p>
    </div>
    <div class="ex-progress" id="ex-progress" hidden><div class="bar"><i></i></div><p class="ital" id="ex-label">Preparing</p></div>
    <div class="sheet-actions">
      ${sharable ? `<button class="btn ghost" id="ex-share">${icon('share')}<span>Share</span></button>` : ''}
      <button class="btn primary" id="ex-dl">${icon('download')}<span>Download</span></button>
    </div>
  `, `${n} page${n === 1 ? '' : 's'}`), { cls: 'export-sheet' });
  const el = m.el;
  const sync = () => {
    $$('[data-for]', el).forEach((x) => (x.hidden = !x.dataset.for.split(' ').includes(o.format)));
    $('#ex-id-hint', el).hidden = o.layout !== 'idcard';
    $$('[data-fmt]', el).forEach((b) => { const on = b.dataset.fmt === o.format; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
    $$('.seg', el).forEach((sg) => $$('button', sg).forEach((b) => b.classList.toggle('on', o[sg.dataset.key] === b.dataset.v)));
    $('#ex-text-note', el).textContent = o.format === 'xlsx'
      ? 'Each line of text becomes a row and wide gaps become columns. Works best on clear, printed tables. Pages are read on this device first.'
      : 'The words are read from your scans on this device and written into a Word file you can edit. Fonts and layout aren’t copied.';
  };
  el.addEventListener('click', (e) => {
    const f = e.target.closest('[data-fmt]');
    if (f) { o.format = f.dataset.fmt; sync(); return; }
    const b = e.target.closest('.seg button');
    if (!b) return;
    o[b.closest('.seg').dataset.key] = b.dataset.v;
    sync();
  });
  $('#ex-pw-eye', el).addEventListener('click', (e) => {
    const inp = $('#ex-pw', el), btn = e.currentTarget;
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    btn.innerHTML = icon(show ? 'eyeOff' : 'eye');
    btn.setAttribute('aria-pressed', show);
    btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  });
  sync();
  if (opts.focus) setTimeout(() => $(opts.focus === 'pw' ? '#ex-pw' : '#ex-wm', el)?.focus(), 380);
  else if (opts.share && sharable) setTimeout(() => $('#ex-share', el)?.focus(), 80);

  const go = async (mode) => {
    o.watermark = $('#ex-wm', el).value.trim();
    o.password = o.format === 'pdf' ? $('#ex-pw', el).value : '';
    o.lang = $('#ex-lang', el).value;
    if (/[^\x20-\x7e\xa0-\xff]/.test(o.password)) { toast('Use Latin letters, numbers and symbols for the password.', { timeout: 5000 }); return; }
    const { password, lang, ...keep } = o;
    if (doc.kind === 'idcard') keep.layout = S.prefs.export.layout;
    S.prefs.export = keep;
    S.prefs.lang = lang;
    savePrefs();
    const name = safeFilename($('#ex-name', el).value, doc.name);
    const buttons = $$('.sheet-actions .btn', el);
    buttons.forEach((b) => (b.disabled = true));
    const prog = $('#ex-progress', el);
    prog.hidden = false;
    try {
      const file = await buildExport(doc, { ...o, pageIds: ids }, name, (i, total, label) => {
        $('.bar i', prog).style.width = Math.round((i / Math.max(1, total)) * 100) + '%';
        $('#ex-label', el).textContent = label || (i < total ? `Preparing page ${Math.floor(i) + 1} of ${total}` : 'Writing file');
      });
      await closeModal();
      await deliver(file, mode);
      if (o.password) toast(`Saved ${file.name}, locked with your password`, { timeout: 4500 });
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
  const recs = (await db.pages(o.pageIds || doc.pageIds)).filter(Boolean);
  if (o.format === 'docx' || o.format === 'xlsx') return buildTextFile(doc, recs, o, name, progress);
  const q = QUALITY[o.quality] || QUALITY.balanced;
  if (o.format === 'long') return buildLongImage(recs, o, q, name, progress);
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
  if (o.format === 'pptx') {
    const blob = buildPptx(imgs.map((im) => ({ jpeg: im.bytes, w: im.w, h: im.h })), { title: name });
    return { blob, name: name + '.pptx', type: blob.type };
  }

  const M = o.margin === 'small' ? 28 : 0;
  const fitIn = (iw, ih, bw, bh) => { const k = Math.min(bw / iw, bh / ih); return [iw * k, ih * k]; };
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
  return { blob: await buildPdf(pages, { title: name, password: o.password || '' }), name: name + '.pdf', type: 'application/pdf' };
}

/** Every page stacked into one tall picture, small enough for any phone to open. */
async function buildLongImage(recs, o, q, name, progress) {
  const ratios = recs.map((r) => (r.ph || 4) / (r.pw || 3));
  const sum = ratios.reduce((t, v) => t + v, 0);
  const gapF = 0.012;
  const height = (w) => Math.round(w * sum + w * gapF * (recs.length - 1));
  let W = Math.round(q.maxDim * 0.62);
  while (W > 240 && (W * height(W) > 16.7e6 || height(W) > 32000)) W = Math.floor(W * 0.94);
  const gap = Math.round(W * gapF), H = height(W);
  const c = makeCanvas(W, H);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#dcd8ce';
  ctx.fillRect(0, 0, W, H);
  ctx.imageSmoothingQuality = 'high';
  let y = 0;
  for (let i = 0; i < recs.length; i++) {
    progress(i, recs.length);
    const img = await blobToCanvas(recs[i].processed, Math.ceil(W * Math.max(1, ratios[i]) * 1.2));
    const h = Math.round(W * ratios[i]);
    ctx.drawImage(img, 0, y, W, h);
    release(img);
    y += h + gap;
    await tick();
  }
  progress(recs.length, recs.length);
  if (o.watermark) drawWatermark(c, o.watermark);
  const blob = await canvasToBlob(c, 'image/jpeg', q.quality);
  release(c);
  return { blob, name: name + ' (long).jpg', type: 'image/jpeg' };
}

/** Word and Excel: read the pages first (once; the text is kept), then write the file. */
async function buildTextFile(doc, recs, o, name, progress) {
  const table = o.format === 'xlsx';
  const need = recs.filter((r) => (table ? !r.ocrWords : !r.ocr));
  if (need.length) {
    const res = await OCR.recognize(need.map((r) => r.processed), o.lang, ({ label, progress: f, page, pages, status }) => {
      const reading = status === 'recognizing text';
      progress(reading ? page + f : 0, pages, reading ? (pages > 1 ? `Reading page ${page + 1} of ${pages}` : 'Reading the text') : label + '…');
    }, { words: true });
    need.forEach((r, i) => { r.ocr = res[i].text; r.ocrLang = o.lang; r.ocrWords = packWords(res[i].words); });
    await db.save(doc, need);
    doc.text = (await db.pages(doc.pageIds)).map((r) => r?.ocr || '').join('\n').trim();
    await db.putDoc(doc);
  }
  progress(1, 1, 'Writing file');
  if (!recs.some((r) => (r.ocr || '').trim())) throw new Error('No readable text was found on these pages.');
  if (!table) {
    const blob = buildDocx(recs.map((r) => r.ocr || ''), { title: name });
    return { blob, name: name + '.docx', type: blob.type };
  }
  const sheets = recs.map((r, i) => ({ name: recs.length > 1 ? `Page ${i + 1}` : 'Sheet 1', rows: wordsToRows(unpackWords(r.ocrWords), r.pw || 1000) }));
  const blob = buildXlsx(sheets, { title: name });
  return { blob, name: name + '.xlsx', type: blob.type };
}

async function deliver({ blob, name, type }, mode) {
  if (mode === 'share') {
    const file = new File([blob], name, { type });
    if (navigator.canShare && !navigator.canShare({ files: [file] })) {
      downloadBlob(blob, name);
      toast(`This kind of file can’t be shared from the browser, so it was saved: ${name}`, { timeout: 5000 });
      return;
    }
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

// ================================================================ tools

const TOOLS = [
  { sec: 'Scan', note: 'point the camera', items: [
    ['idcard', 'idcard', 'ID card', 'front and back, one page'],
    ['book', 'book', 'Book', 'one spread, two pages'],
    ['board', 'board', 'Whiteboard', 'glare out, marker bold'],
    ['slides', 'slides', 'Slides & screens', 'straight, sharp, vivid'],
    ['ocr', 'text', 'Extract text', 'copy the words off a page'],
    ['translate', 'translate', 'Translate', 'read it, then translate it'],
    ['idphoto', 'portrait', 'ID photo', 'passport and visa sizes'],
    ['stamp', 'clock', 'Timestamp', 'the date on every page'],
  ] },
  { sec: 'Import', note: 'from this device', items: [
    ['import-images', 'photos', 'Images', 'photos become pages'],
    ['import-pdf', 'file', 'PDF files', 'pages you can edit'],
  ] },
  { sec: 'Convert', note: 'into other formats', items: [
    ['pdf', 'pdf', 'To PDF', 'any size, any margin'],
    ['docx', 'word', 'To Word', 'editable text, .docx'],
    ['xlsx', 'sheet', 'To Excel', 'tables into cells, .xlsx'],
    ['pptx', 'deck', 'To PowerPoint', 'a slide per page, .pptx'],
    ['jpg', 'photos', 'To images', 'one JPG per page'],
    ['long', 'long', 'Long image', 'every page, one strip'],
  ] },
  { sec: 'Edit', note: 'pages and files', items: [
    ['sign', 'sign', 'Sign', 'draw it once, reuse it'],
    ['watermark', 'drop', 'Watermark', 'mark every exported page'],
    ['erase', 'eraser', 'Eraser', 'brush away smudges and notes'],
    ['inkout', 'marker', 'Remove ink marks', 'coloured pen, highlighter'],
    ['merge', 'merge', 'Merge files', 'several documents into one'],
    ['extract', 'extract', 'Extract pages', 'pick pages, make a new file'],
    ['reorder', 'sort', 'Reorder pages', 'drag them into place'],
    ['lock', 'lock', 'Password', 'lock the PDF you export'],
    ['compress', 'compress', 'Compress', 'smaller files to send'],
  ] },
];
const toolName = (id) => TOOLS.flatMap((g) => g.items).find((t) => t[0] === id)?.[2] || 'Tool';

function viewTools() {
  let k = 0;
  const count = TOOLS.reduce((t, g) => t + g.items.length, 0);
  app.innerHTML = `<div class="screen home tools">
    ${topbar()}
    <main class="wrap">
      <section class="intro">
        <h1><span class="display">Tools</span><span class="tape manila">${count} in the drawer</span></h1>
        <p class="meta ital">Every one of them runs on this device</p>
      </section>
      ${TOOLS.map((g) => `<section class="shelf">
        <h2 class="shelf-h"><span>${g.sec}</span><em class="ital">${g.note}</em></h2>
        <ul class="tool-grid">${g.items.map(([id, ic, nm, hint]) => `<li><button class="tool-card" data-act="tool" data-tool="${id}">
          <span class="tc-top"><span class="tc-icon">${icon(ic)}</span><span class="tc-no ital">${pad2(++k)}</span></span>
          <b>${nm}</b><span class="ital">${hint}</span></button></li>`).join('')}</ul>
      </section>`).join('')}
      ${colophon()}
    </main>
    ${dock(true)}
  </div>`;
}

function toolEntry(id) {
  S.after = null;
  if (KINDS[id]) return startScan(null, id);
  if (id === 'idphoto') return nav('#/idphoto');
  if (id === 'import-images') { S.kind = 'doc'; return pickFiles(null); }
  if (id === 'import-pdf') return pickFiles(null, { pdf: true });
  if (id === 'merge') return openMerge();
  pickDocFor(id);
}

const pickItem = (d, numbered = false) => `<li><button type="button" data-doc="${d.id}">
  <span class="pick-thumb"><img alt="" data-cover="${d.pageIds[0] || ''}"></span>
  <span class="pick-text"><b>${esc(d.name)}</b><em class="ital">${d.pageIds.length} page${d.pageIds.length === 1 ? '' : 's'} — ${fmtDay(d.updated)}</em></span>
  ${numbered ? '<i class="pick-no" aria-hidden="true"></i>' : icon('next')}</button></li>`;

/** Tools that work on a document: scan or import a new one, or pick one already filed. */
async function pickDocFor(id) {
  const docs = (await db.docs()).sort((a, b) => b.updated - a.updated);
  const m = openModal(sheet(toolName(id), `
    <div class="pick-new">
      <button class="btn primary" data-pick="scan">${icon('camera')}<span>Scan new</span></button>
      <button class="btn ghost" data-pick="import">${icon('photos')}<span>Import</span></button>
    </div>
    ${docs.length ? `<p class="label ital">or use a document you already have</p><ul class="pick-list">${docs.map((d) => pickItem(d)).join('')}</ul>` : ''}
  `, docs.length ? 'Scan something new, or pick a document' : 'Nothing filed yet: scan or import first'), { cls: 'pick-sheet' });
  loadCovers(m.el);
  m.el.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-pick], [data-doc]');
    if (!b) return;
    await closeModal();
    if (b.dataset.doc) return runTool(id, await db.doc(b.dataset.doc));
    S.after = id;
    if (b.dataset.pick === 'scan') startScan(null);
    else { S.kind = 'doc'; pickFiles(null); }
  });
}

/** A tool picked before its document existed runs once the document is saved. */
function runAfter(doc) {
  const t = S.after;
  S.after = null;
  if (t && doc) setTimeout(() => runTool(t, doc), 420);
}

const toDoc = (doc) => { if (location.hash !== `#/doc/${doc.id}`) nav(`#/doc/${doc.id}`); };

async function runTool(id, doc) {
  if (!doc) return;
  switch (id) {
    case 'ocr': return openOcr(doc, null);
    case 'translate': return openOcr(doc, null, { translate: true });
    case 'stamp': return openStamp(doc, null);
    case 'pdf': case 'docx': case 'xlsx': case 'pptx': case 'jpg': case 'long': return openExport(doc, { format: id });
    case 'watermark': return openExport(doc, { focus: 'wm' });
    case 'lock': return openExport(doc, { format: 'pdf', focus: 'pw' });
    case 'compress': return openExport(doc, { format: 'pdf', quality: 'small' });
    case 'inkout': return inkOutDoc(doc);
    case 'sign': S.pendingSign = true; return nav(`#/doc/${doc.id}/p/0`);
    case 'erase': S.pendingErase = true; return nav(`#/doc/${doc.id}/p/0`);
    case 'extract':
      if (doc.pageIds.length < 2) { toDoc(doc); return toast('This document has just one page.'); }
      if (location.hash === `#/doc/${doc.id}`) { S.selecting = new Set(); return redrawDoc(); }
      S.pendingSelect = true;
      return nav(`#/doc/${doc.id}`);
    case 'reorder':
      toDoc(doc);
      return toast(isTouch() ? 'Press and hold a page, then drag it' : 'Drag the pages into the order you want', { timeout: 4500 });
    default: return toDoc(doc);
  }
}

async function openMerge() {
  const docs = (await db.docs()).sort((a, b) => b.updated - a.updated);
  if (docs.length < 2) return toast(docs.length ? 'Merging needs at least two documents.' : 'Scan or import a few documents first.');
  const order = [];
  const m = openModal(sheet('Merge files', `
    <ul class="pick-list">${docs.map((d) => pickItem(d, true)).join('')}</ul>
    <div class="field"><label class="label ital" for="mg-name">Name of the merged document</label>
      <input class="input" id="mg-name" value="${esc(defaultDocName().replace(/^Scan/, 'Merged'))}" autocomplete="off" spellcheck="false"></div>
    <label class="check-row"><input type="checkbox" id="mg-del"><span>Delete the originals afterwards</span></label>
    <button class="btn primary block" id="mg-go" disabled>${icon('merge')}<span>Pick two or more</span></button>
  `, 'Tap them in the order they should go'), { cls: 'pick-sheet' });
  const el = m.el;
  loadCovers(el);
  const sync = () => {
    $$('[data-doc]', el).forEach((b) => {
      const k = order.indexOf(b.dataset.doc);
      b.classList.toggle('on', k >= 0);
      b.setAttribute('aria-pressed', k >= 0);
      b.querySelector('.pick-no').textContent = k >= 0 ? k + 1 : '';
    });
    const go = $('#mg-go', el);
    const pages = order.reduce((t, id) => t + docs.find((d) => d.id === id).pageIds.length, 0);
    go.disabled = order.length < 2;
    go.querySelector('span').textContent = order.length < 2 ? 'Pick two or more' : `Merge ${order.length} documents, ${pages} pages`;
  };
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-doc]');
    if (!b) return;
    const k = order.indexOf(b.dataset.doc);
    if (k >= 0) order.splice(k, 1); else order.push(b.dataset.doc);
    sync();
  });
  $('#mg-go', el).addEventListener('click', async () => {
    const name = $('#mg-name', el).value.trim() || 'Merged';
    const del = $('#mg-del', el).checked;
    const picked = order.map((id) => docs.find((d) => d.id === id));
    await closeModal();
    const b = busy('Merging');
    try {
      const doc = await copyPagesInto(name, picked.flatMap((d) => d.pageIds));
      if (del) for (const d of picked) { await db.deleteDoc(d); d.pageIds.forEach(forgetUrls); }
      b.done();
      nav(`#/doc/${doc.id}`);
      toast(`${picked.length} documents merged`);
    } catch (err) {
      b.done();
      toast('Couldn’t merge: ' + (err.message || err));
    }
  });
  sync();
}

async function inkOutDoc(doc) {
  const n = doc.pageIds.length;
  const ok = await confirmDialog({
    title: 'Remove ink marks?',
    body: `Blue, red and green pen and highlighter are lifted off ${n === 1 ? 'the page' : `all ${n} pages`}; black and grey print stays. To bring them back, open a page’s Filters, then Adjust.`,
    ok: 'Remove',
  });
  if (!ok) return;
  const recs = (await db.pages(doc.pageIds)).filter(Boolean);
  const b = busy('Removing ink');
  try {
    for (let i = 0; i < recs.length; i++) {
      b.set(recs.length > 1 ? `Cleaning page ${i + 1} of ${recs.length}` : 'Cleaning the page', i / recs.length);
      const r = recs[i];
      const oldBytes = (r.processed?.size || 0) + (r.thumb?.size || 0);
      r.adjust = { brightness: 0, contrast: 0, ...r.adjust, inkOut: true };
      Object.assign(r, await renderFinal(r));
      r.v = (r.v || 0) + 1;
      doc.bytes = Math.max(0, (doc.bytes || 0) - oldBytes + r.processed.size + r.thumb.size);
      await tick();
    }
    doc.updated = Date.now();
    await db.save(doc, recs);
    toast('Ink marks removed');
    if (['doc', 'viewer'].includes(S.routeName)) render();
  } catch (err) {
    toast('Couldn’t remove the marks: ' + (err.message || err));
  } finally {
    b.done();
  }
}

// ---------- date stamps

const STAMP_FORMATS = [
  ['day', (d) => d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })],
  ['num', (d) => d.toLocaleDateString(undefined, { day: '2-digit', month: '2-digit', year: 'numeric' })],
  ['time', (d) => `${d.toLocaleDateString(undefined, { day: '2-digit', month: '2-digit', year: 'numeric' })} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`],
];
const STAMP_COLORS = [['#e5461c', 'Vermilion'], ['#14130f', 'Ink'], ['#1f3fbf', 'Blue']];
const CORNERS = { tl: 'Top left', tr: 'Top right', bl: 'Bottom left', br: 'Bottom right' };

/** A rubber-stamp style date as a PNG, so it travels with the page like a signature. */
function stampImage(text, color) {
  const fs = 72, padX = 30, padY = 18, bw = 6;
  const font = `700 ${fs}px "Hanken Grotesk", system-ui, sans-serif`;
  const probe = makeCanvas(4, 4);
  const pc = probe.getContext('2d');
  pc.font = font;
  if ('letterSpacing' in pc) pc.letterSpacing = '3px';
  const tw = Math.ceil(pc.measureText(text).width);
  release(probe);
  const W = tw + padX * 2, H = Math.round(fs * 1.1) + padY * 2;
  const c = makeCanvas(W, H);
  const ctx = c.getContext('2d');
  ctx.font = font;
  if ('letterSpacing' in ctx) ctx.letterSpacing = '3px';
  ctx.globalAlpha = 0.9;
  ctx.strokeStyle = ctx.fillStyle = color;
  ctx.lineWidth = bw;
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(bw / 2, bw / 2, W - bw, H - bw, 18);
  else ctx.rect(bw / 2, bw / 2, W - bw, H - bw);
  ctx.stroke();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, W / 2, H / 2 + fs * 0.05);
  const src = c.toDataURL('image/png');
  release(c);
  return { src, ar: H / W };
}

function placeStamp(im, rec, corner) {
  const pw = rec.pw || 1000, ph = rec.ph || 1400;
  const hPx = Math.max(pw, ph) * 0.026;
  const w = hPx / im.ar / pw, h = hPx / ph;
  const m = Math.min(pw, ph) * 0.035;
  const x = corner[1] === 'l' ? m / pw : 1 - w - m / pw;
  const y = corner[0] === 't' ? m / ph : 1 - h - m / ph;
  return { src: im.src, x, y, w, ar: im.ar, stamp: true };
}

/** Composite an overlay onto a finished page and remember it (doc is saved by the caller). */
async function addOverlay(doc, rec, ov) {
  const c = await blobToCanvas(rec.processed);
  await drawOverlays(c, [ov]);
  const oldBytes = rec.processed.size + rec.thumb.size;
  rec.processed = await canvasToBlob(c, 'image/jpeg', 0.9);
  const t = fitCanvas(c, c.width, c.height, THUMB_MAX);
  rec.thumb = await canvasToBlob(t, 'image/jpeg', 0.82);
  release(c, t);
  rec.overlays = [...(rec.overlays || []), ov];
  rec.v = (rec.v || 0) + 1;
  doc.updated = Date.now();
  doc.bytes = Math.max(0, (doc.bytes || 0) - oldBytes + rec.processed.size + rec.thumb.size);
}

async function openStamp(doc, index) {
  const recs = (await db.pages(doc.pageIds)).filter(Boolean);
  if (!recs.length) return;
  const st = { fmt: 'day', when: 'now', corner: 'br', color: STAMP_COLORS[0][0], ...(S.prefs.stamp || {}), scope: index == null ? 'all' : 'one' };
  try { await document.fonts.load('700 72px "Hanken Grotesk"'); } catch (_) {}
  const now = new Date();
  const m = openModal(sheet('Timestamp', `
    <div class="stamp-preview"><img id="st-prev" alt=""></div>
    <div class="field"><span class="label ital">Format</span><div class="seg" data-k="fmt">${STAMP_FORMATS.map(([k, f]) => `<button type="button" data-v="${k}">${k === 'time' ? 'With time' : esc(f(now))}</button>`).join('')}</div></div>
    <div class="field stamp-opts">
      <div><span class="label ital">Corner</span>
        <div class="corner-pick" data-k="corner"><i></i><i></i><i></i>${Object.entries(CORNERS).map(([c, nm]) => `<button type="button" class="c-${c}" data-v="${c}" aria-label="${nm}"></button>`).join('')}</div></div>
      <div>
        <span class="label ital">Date</span><div class="seg" data-k="when"><button type="button" data-v="now">Today</button><button type="button" data-v="scan">Scan date</button></div>
        <span class="label ital st-ink">Ink</span><div class="swatches" data-k="color">${STAMP_COLORS.map(([c, nm]) => `<button type="button" class="swatch" data-v="${c}" style="--c:${c}" aria-label="${nm}"></button>`).join('')}</div>
      </div>
    </div>
    ${index != null && recs.length > 1 ? `<div class="field"><span class="label ital">Pages</span><div class="seg" data-k="scope"><button type="button" data-v="one">This page</button><button type="button" data-v="all">All ${recs.length} pages</button></div></div>` : ''}
    <button class="btn primary block" id="st-go">${icon('clock')}<span>Stamp</span></button>
  `, index == null ? `${recs.length} page${recs.length === 1 ? '' : 's'}` : `Page ${index + 1}`), { cls: 'stamp-sheet' });
  const el = m.el;
  const targets = () => (st.scope === 'one' && index != null ? [recs[index]] : recs);
  const textFor = (r) => STAMP_FORMATS.find((f) => f[0] === st.fmt)[1](st.when === 'scan' ? new Date(r.created || Date.now()) : new Date());
  const sync = () => {
    $$('[data-k]', el).forEach((g) => $$('[data-v]', g).forEach((b) => {
      const on = st[g.dataset.k] === b.dataset.v;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on);
    }));
    $('#st-prev', el).src = stampImage(textFor(targets()[0]), st.color).src;
    const k = targets().length;
    $('#st-go span', el).textContent = k > 1 ? `Stamp ${k} pages` : 'Stamp the page';
  };
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-k] [data-v]');
    if (!b) return;
    st[b.closest('[data-k]').dataset.k] = b.dataset.v;
    sync();
  });
  sync();
  $('#st-go', el).addEventListener('click', async () => {
    const { scope, ...keep } = st;
    S.prefs.stamp = keep;
    savePrefs();
    const list = targets();
    await closeModal();
    const b = busy('Stamping');
    try {
      for (let i = 0; i < list.length; i++) {
        b.set(list.length > 1 ? `Stamping page ${i + 1} of ${list.length}` : 'Stamping', i / list.length);
        const r = list[i];
        await addOverlay(doc, r, placeStamp(stampImage(textFor(r), st.color), r, st.corner));
        await tick();
      }
      await db.save(doc, list);
      toast(list.length > 1 ? `${list.length} pages stamped` : 'Stamped');
      if (['doc', 'viewer'].includes(S.routeName)) render();
    } catch (err) {
      toast('Couldn’t stamp: ' + (err.message || err));
    } finally {
      b.done();
    }
  });
}

// ---------- eraser

async function openEraser() {
  const V = S.viewer;
  if (!V || V.placing) return;
  const rec = V.pages[V.index];
  const fig = $(`.vw-page[data-i="${V.index}"]`);
  const img = fig.querySelector('img');
  if (!img.complete || !img.naturalWidth) await img.decode().catch(() => {});
  V.placing = true;
  document.body.classList.add('placing');
  const layer = document.createElement('canvas');
  layer.className = 'erase-layer';
  fig.appendChild(layer);
  const strokes = [];
  let size = S.eraseSize || 0.018;
  const dpr = Math.min(2, devicePixelRatio || 1);
  const redraw = () => {
    const ctx = layer.getContext('2d');
    const w = layer.width, h = layer.height, L = Math.max(w, h);
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = ctx.fillStyle = '#ff6236';
    ctx.lineCap = ctx.lineJoin = 'round';
    for (const st of strokes) {
      if (st.pts.length === 1) { ctx.beginPath(); ctx.arc(st.pts[0][0] * w, st.pts[0][1] * h, st.r * L, 0, Math.PI * 2); ctx.fill(); continue; }
      ctx.lineWidth = st.r * L * 2;
      ctx.beginPath();
      st.pts.forEach(([x, y], k) => (k ? ctx.lineTo(x * w, y * h) : ctx.moveTo(x * w, y * h)));
      ctx.stroke();
    }
  };
  const fit = () => {
    Object.assign(layer.style, { left: img.offsetLeft + 'px', top: img.offsetTop + 'px', width: img.offsetWidth + 'px', height: img.offsetHeight + 'px' });
    layer.width = Math.round(img.offsetWidth * dpr);
    layer.height = Math.round(img.offsetHeight * dpr);
    redraw();
  };
  fit();
  addEventListener('resize', fit);

  const tools = $('#vw-tools');
  tools.classList.add('placing');
  tools.innerHTML = `<p class="ital place-hint">Brush over marks, stains or notes to lift them off</p>
    <div class="row-gap erase-row">
      <div class="seg-dark" role="radiogroup" aria-label="Brush size">${[['S', 0.009], ['M', 0.018], ['L', 0.034]].map(([l, v]) => `<button type="button" data-size="${v}" class="${v === size ? 'on' : ''}">${l}</button>`).join('')}</div>
      <button class="icon-btn on-dark" id="er-undo" aria-label="Undo the last stroke">${icon('undo')}</button>
    </div>
    <div class="row-gap"><button class="btn ghost-dark" id="er-cancel">Cancel</button><button class="btn paper" id="er-ok">${icon('check')}<span>Erase</span></button></div>`;
  const sync = () => { $('#er-ok').disabled = !strokes.length; $('#er-undo').disabled = !strokes.length; };
  sync();

  let cur = null;
  const at = (e) => {
    const r = layer.getBoundingClientRect();
    return [clamp((e.clientX - r.left) / r.width, 0, 1), clamp((e.clientY - r.top) / r.height, 0, 1)];
  };
  layer.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { layer.setPointerCapture(e.pointerId); } catch (_) {}
    cur = { id: e.pointerId, st: { pts: [at(e)], r: size } };
    strokes.push(cur.st);
    redraw();
    sync();
  });
  layer.addEventListener('pointermove', (e) => {
    if (!cur || e.pointerId !== cur.id) return;
    const p = at(e), q = cur.st.pts[cur.st.pts.length - 1];
    if (Math.hypot(p[0] - q[0], p[1] - q[1]) > 0.002) { cur.st.pts.push(p); redraw(); }
  });
  const up = () => { cur = null; };
  layer.addEventListener('pointerup', up);
  layer.addEventListener('pointercancel', up);

  tools.querySelectorAll('[data-size]').forEach((b) => b.addEventListener('click', () => {
    size = +b.dataset.size;
    S.eraseSize = size;
    tools.querySelectorAll('[data-size]').forEach((x) => x.classList.toggle('on', x === b));
  }));
  $('#er-undo').addEventListener('click', () => { strokes.pop(); redraw(); sync(); });
  const finish = () => {
    layer.remove();
    removeEventListener('resize', fit);
    V.placing = false;
    document.body.classList.remove('placing');
    tools.classList.remove('placing');
    tools.innerHTML = viewerTools();
  };
  $('#er-cancel').addEventListener('click', finish);
  $('#er-ok').addEventListener('click', async () => {
    if (!strokes.length) return;
    const b = busy('Erasing');
    try {
      const oldBytes = rec.processed.size + rec.thumb.size;
      rec.erase = [...(rec.erase || []), ...strokes];
      Object.assign(rec, await renderFinal(rec));
      rec.v = (rec.v || 0) + 1;
      V.doc.updated = Date.now();
      V.doc.bytes = Math.max(0, (V.doc.bytes || 0) - oldBytes + rec.processed.size + rec.thumb.size);
      await db.save(V.doc, [rec]);
      img.src = pageUrl(rec, 'processed');
      toast('Erased');
    } catch (err) {
      toast('Couldn’t erase: ' + (err.message || err));
    } finally {
      b.done();
      finish();
    }
  });
}

// ================================================================ ID photo

function idGuide(sz) {
  const crown = sz.crown * 100, chin = sz.chin * 100;
  const cy = (crown + chin) / 2, ry = (chin - crown) / 2;
  const rx = (((sz.chin - sz.crown) * sz.h * 0.74) / 2 / sz.w) * 100;
  const eye = crown + (chin - crown) * 0.48;
  return `<ellipse cx="50" cy="${cy}" rx="${rx}" ry="${ry}"/>
    <line x1="0" y1="${crown}" x2="8" y2="${crown}"/><line x1="92" y1="${crown}" x2="100" y2="${crown}"/>
    <line x1="0" y1="${chin}" x2="8" y2="${chin}"/><line x1="92" y1="${chin}" x2="100" y2="${chin}"/>
    <line class="eye" x1="${50 - rx * 1.3}" y1="${eye}" x2="${50 + rx * 1.3}" y2="${eye}"/>`;
}

function viewIdPhoto() {
  const st = S.idp;
  if (!st) {
    app.innerHTML = `<div class="screen idp">
      <header class="rv-top">
        <button class="icon-btn on-dark" data-act="idp-close" aria-label="Close">${icon('x')}</button>
        <div class="rv-title"><span class="ital">Tools</span><strong>ID photo</strong></div><span></span>
      </header>
      <div class="idp-intro">
        <div class="idp-art" aria-hidden="true"><div class="idp-card back"></div><div class="idp-card"><span class="head"></span><span class="body"></span></div>${CLIP}</div>
        <h2 class="display-s">Passport photos, <em>at home.</em></h2>
        <p>Stand a metre from a plain wall in soft, even light. Face the camera with a neutral look and leave room above your head. You’ll frame it at the official size, and can swap the background for a plain one.</p>
        <div class="col">
          <button class="btn paper" data-act="idp-camera">${icon('camera')}<span>Take a photo</span></button>
          <button class="btn ghost-dark" data-act="idp-pick">${icon('photos')}<span>Choose a photo</span></button>
        </div>
        <p class="fine">Rules differ from office to office: check what yours asks for before you print.</p>
      </div>
    </div>`;
    return;
  }
  const sz = ID_SIZES.find((x) => x.id === st.size) || ID_SIZES[0];
  app.innerHTML = `<div class="screen idp">
    <header class="rv-top">
      <button class="icon-btn on-dark" data-act="idp-close" aria-label="Close">${icon('x')}</button>
      <div class="rv-title"><span class="ital">ID photo</span><strong id="idp-size">${sz.label}</strong></div>
      <button class="btn paper sm" data-act="idp-save"><span>Save</span>${icon('download')}</button>
    </header>
    <div class="idp-stage" id="idp-stage">
      <div class="idp-frame" id="idp-frame"><canvas id="idp-canvas"></canvas><svg class="idp-guide" id="idp-guide" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"></svg></div>
    </div>
    <footer class="rv-tools idp-tools">
      <p class="rv-hint ital">Put the face in the oval: drag to move, pinch or scroll to zoom</p>
      <label class="idp-zoom"><span class="ital">Zoom</span><input type="range" min="1" max="6" step="0.01" id="idp-z"></label>
      <div class="idp-row" role="radiogroup" aria-label="Size">${ID_SIZES.map((x) => `<button class="idp-chip ${x.id === sz.id ? 'on' : ''}" data-act="idp-size" data-id="${x.id}" role="radio" aria-checked="${x.id === sz.id}"><b>${x.label}</b><span class="ital">${x.note}</span></button>`).join('')}</div>
      <div class="idp-row" role="radiogroup" aria-label="Background">${ID_BACKS.map(([id, nm, c]) => `<button class="idp-back ${id === st.bg ? 'on' : ''}" data-act="idp-bg" data-bg="${id}" role="radio" aria-checked="${id === st.bg}" style="--c:${c || 'transparent'}"><i></i><span>${nm}</span></button>`).join('')}</div>
    </footer>
  </div>`;
  idpMount();
}

function idpMount() {
  if (S.cleanup) { try { S.cleanup(); } catch (_) {} S.cleanup = null; }
  const st = S.idp;
  const stage = $('#idp-stage'), frame = $('#idp-frame'), cv = $('#idp-canvas'), z = $('#idp-z');
  const dpr = Math.min(2, devicePixelRatio || 1);
  const draw = rafThrottle(() => {
    if (!cv.width || S.idp !== st) return;
    clampView(st, cv.width, cv.height);
    composeId(st, cv.width, cv.height, cv);
    z.value = st.zoom;
  });
  const layout = () => {
    const sz = ID_SIZES.find((x) => x.id === st.size) || ID_SIZES[0];
    const r = stage.getBoundingClientRect();
    const k = Math.max(0.5, Math.min((r.width - 48) / sz.w, (r.height - 32) / sz.h));
    const FW = Math.round(sz.w * k), FH = Math.round(sz.h * k);
    Object.assign(frame.style, { width: FW + 'px', height: FH + 'px' });
    cv.width = Math.round(FW * dpr);
    cv.height = Math.round(FH * dpr);
    $('#idp-guide').innerHTML = idGuide(sz);
    draw();
  };
  st._layout = layout;
  st._draw = draw;
  const pts = new Map();
  let last = null;
  const centre = () => {
    const a = [...pts.values()];
    if (a.length < 2) return { x: a[0].x, y: a[0].y, d: 0 };
    return { x: (a[0].x + a[1].x) / 2, y: (a[0].y + a[1].y) / 2, d: Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) };
  };
  frame.addEventListener('pointerdown', (e) => {
    try { frame.setPointerCapture(e.pointerId); } catch (_) {}
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    last = centre();
    frame.classList.add('grabbing');
  });
  frame.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const now = centre();
    if (now.d && last.d) st.zoom *= now.d / last.d;
    const k = (coverScale(st.img, cv.width, cv.height) * st.zoom) / dpr; // image px -> css px
    st.cx -= (now.x - last.x) / k;
    st.cy -= (now.y - last.y) / k;
    last = now;
    draw();
  });
  const up = (e) => {
    pts.delete(e.pointerId);
    last = pts.size ? centre() : null;
    if (!pts.size) frame.classList.remove('grabbing');
  };
  frame.addEventListener('pointerup', up);
  frame.addEventListener('pointercancel', up);
  frame.addEventListener('wheel', (e) => { e.preventDefault(); st.zoom *= Math.exp(-e.deltaY * 0.0015); draw(); }, { passive: false });
  z.addEventListener('input', () => { st.zoom = +z.value; draw(); });
  addEventListener('resize', layout);
  S.cleanup = () => removeEventListener('resize', layout);
  requestAnimationFrame(layout);
}

async function idpLoad(file) {
  const b = busy('Opening photo');
  let img;
  try { img = await blobToCanvas(file, 2000); }
  catch (_) { b.done(); return toast('That photo couldn’t be opened.'); }
  b.done();
  if (S.idp) release(S.idp.img, S.idp.mask);
  S.idp = { img, mask: null, size: S.prefs.idSize || 'eu', bg: 'keep', zoom: 1, cx: img.width / 2, cy: img.height * 0.46 };
  if (S.routeName === 'idphoto') viewIdPhoto(); else nav('#/idphoto');
}

async function idpBackground(bg) {
  const st = S.idp;
  if (!st) return;
  if (bg !== 'keep' && !st.mask) {
    const b = busy('Finding the person in the photo');
    try { st.mask = await personMask(st.img); }
    catch (err) {
      console.error(err);
      b.done();
      toast(err.message || 'Background removal didn’t work here.', { timeout: 6000 });
      return;
    }
    b.done();
  }
  st.bg = bg;
  $$('[data-act="idp-bg"]').forEach((x) => { const on = x.dataset.bg === bg; x.classList.toggle('on', on); x.setAttribute('aria-checked', on); });
  st._draw();
}

function idpSave() {
  const st = S.idp;
  if (!st) return;
  const sz = ID_SIZES.find((x) => x.id === st.size) || ID_SIZES[0];
  const fitN = (W, H, gap, margin) => Math.max(1, Math.floor((W - 2 * margin + gap) / (sz.w + gap))) * Math.max(1, Math.floor((H - 2 * margin + gap) / (sz.h + gap)));
  menu('Save the photo', [
    { icon: 'portrait', label: 'One photo', hint: 'JPG, 600 dpi', run: () => idpExport('single') },
    { icon: 'photos', label: '4 × 6 in print', hint: `${fitN(152.4, 101.6, 2.5, 4)} copies, JPG`, run: () => idpExport('4x6') },
    { icon: 'pdf', label: 'A4 sheet', hint: `${a4Layout(sz).slots.length} copies, PDF`, run: () => idpExport('a4') },
  ]);
}

async function idpExport(kind) {
  const st = S.idp;
  if (!st) return;
  const sz = ID_SIZES.find((x) => x.id === st.size) || ID_SIZES[0];
  const tag = sz.label.replace(/\s/g, '').replace('×', 'x');
  const b = busy('Preparing');
  let file;
  try {
    if (kind === 'single') {
      const c = idPhotoCanvas(st, sz, 600);
      file = { blob: await canvasToBlob(c, 'image/jpeg', 0.95), name: `ID photo ${tag}.jpg`, type: 'image/jpeg' };
      release(c);
    } else {
      const photo = idPhotoCanvas(st, sz, 300);
      if (kind === '4x6') {
        const { canvas } = printSheet(photo, sz);
        file = { blob: await canvasToBlob(canvas, 'image/jpeg', 0.95), name: `ID photos ${tag}, 4x6 in.jpg`, type: 'image/jpeg' };
        release(canvas);
      } else {
        const jpeg = new Uint8Array(await (await canvasToBlob(photo, 'image/jpeg', 0.95)).arrayBuffer());
        const L = a4Layout(sz);
        const items = L.slots.map((p) => ({ jpeg, iw: photo.width, ih: photo.height, ...p }));
        file = { blob: await buildPdf([{ width: L.width, height: L.height, items }], { title: 'ID photos' }), name: `ID photos ${tag}, A4.pdf`, type: 'application/pdf' };
      }
      release(photo);
    }
  } catch (err) {
    b.done();
    return toast('Couldn’t make the file: ' + (err.message || err));
  }
  b.done();
  deliver(file, canShareFiles() && isTouch() ? 'share' : 'download');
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
      <li><span class="ital">02</span><p>Straighten the corners, then choose a look: Clean, Bright, Gray, black &amp; white, Board for whiteboards or Vivid for slides.</p></li>
      <li><span class="ital">03</span><p>Export a PDF (with a password if you like), Word, Excel, PowerPoint or images; pull out and translate the text, sign, stamp and erase.</p></li>
    </ol>
    <div class="note">${icon('lock')}<div><strong>Private by design.</strong> There’s no account and no server. Every photo is processed on this device and saved in this browser’s storage. Clearing your browser’s site data deletes them.${storage ? `<span class="ital">${storage}</span>` : ''}</div></div>
    ${standalone ? '' : `<div class="note">${icon('install')}<div><strong>Use it like an app.</strong> ${ios ? 'In Safari, tap Share, then “Add to Home Screen”.' : S.installEvt ? 'Install it for a full-screen scanner that also works offline.' : 'Use your browser’s “Install app” or “Add to Home screen” option.'}
      ${S.installEvt ? `<button class="btn ghost sm" data-act="install">${icon('install')}<span>Install</span></button>` : ''}</div></div>`}
    <div class="note">${icon('code')}<div><strong>Open source.</strong> Every line of Wonline Scanner is public under the MIT licence. Read how it works, report a bug, suggest a feature, or host your own copy.
      <a class="btn ghost sm" href="${REPO_URL}" target="_blank" rel="noopener">${icon('code')}<span>View the code</span></a></div></div>
    <p class="fine">Text recognition by <a href="https://github.com/naptha/tesseract.js" target="_blank" rel="noopener">Tesseract.js</a>, PDF reading by <a href="https://github.com/mozilla/pdf.js" target="_blank" rel="noopener">pdf.js</a>, background removal by <a href="https://github.com/google-ai-edge/mediapipe" target="_blank" rel="noopener">MediaPipe</a> (all Apache-2.0), each downloaded only when first used.</p>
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
  import: () => { S.after = null; S.kind = 'doc'; pickFiles(null); },
  scan: () => { S.after = null; startScan(null); },
  tool: (b) => toolEntry(b.dataset.tool),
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
    if (S.selecting) {
      const id = b.closest('.page-card').dataset.id;
      if (S.selecting.has(id)) S.selecting.delete(id); else S.selecting.add(id);
      syncSelection();
      return;
    }
    const i = $$('.page-card').indexOf(b.closest('.page-card'));
    nav(`#/doc/${S.doc.id}/p/${i}`);
  },

  'sel-cancel': () => { S.selecting = null; redrawDoc(); },
  'sel-all': () => {
    const all = S.doc.pageIds;
    S.selecting = S.selecting && S.selecting.size === all.length ? new Set() : new Set(all);
    syncSelection();
  },
  'sel-extract': extractSelected,
  'sel-delete': deleteSelected,
  'sel-export': () => openExport(S.doc, { pageIds: orderedSelection() }),

  'cam-close': async () => {
    S.after = null;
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
  'cam-kind': (b) => {
    S.kind = b.dataset.kind;
    $$('[data-act="cam-kind"]').forEach((x) => { const on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-checked', on); });
    b.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
    if (S.kind === 'book') S.camMode = 'batch';
    const batch = $('#cam-batch');
    if (batch) {
      batch.hidden = S.kind === 'idcard';
      batch.classList.toggle('on', S.camMode === 'batch');
      batch.setAttribute('aria-pressed', S.camMode === 'batch');
    }
    setCamStatus(scanHint(), '');
  },
  'cam-batch': (b) => {
    S.camMode = S.camMode === 'batch' ? 'single' : 'batch';
    b.classList.toggle('on', S.camMode === 'batch');
    b.setAttribute('aria-pressed', S.camMode === 'batch');
    toast(S.camMode === 'batch' ? 'Batch: keep shooting, then tap Done' : 'Single: each shot opens straight away');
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
  'vw-erase': () => openEraser(),
  'vw-stamp': () => openStamp(S.viewer.doc, S.viewer.index),

  'idp-camera': () => selfieInput.click(),
  'idp-pick': () => photoInput.click(),
  'idp-close': () => {
    if (S.idp) release(S.idp.img, S.idp.mask);
    S.idp = null;
    back('#/tools');
  },
  'idp-size': (b) => {
    const st = S.idp;
    if (!st) return;
    st.size = b.dataset.id;
    S.prefs.idSize = st.size;
    savePrefs();
    $$('[data-act="idp-size"]').forEach((x) => { const on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-checked', on); });
    $('#idp-size').textContent = ID_SIZES.find((x) => x.id === st.size).label;
    st._layout();
  },
  'idp-bg': (b) => idpBackground(b.dataset.bg),
  'idp-save': idpSave,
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
  if (el.matches('[data-adj-flag]') && S.review) {
    const R = S.review;
    (R.applyAll ? R.pages : [R.pages[R.index]]).forEach((p) => (p.adjust[el.dataset.adjFlag] = el.checked));
    drawEnhance();
    return;
  }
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
  veil.innerHTML = `<div class="drop-card"><span class="marks"></span><span class="tape">Drop to file</span><p class="ital">images and PDFs become pages</p></div>`;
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
