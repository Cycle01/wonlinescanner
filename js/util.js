// Small helpers shared across the app.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export const uid = () =>
  (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 10));

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
export const tick = () => new Promise((r) => setTimeout(r, 0));
export const pad2 = (n) => String(n).padStart(2, '0');

export function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

/** 2D context tuned for pixel read-back. */
export const rctx = (c) => c.getContext('2d', { willReadFrequently: true });

/** Free a canvas' backing store right away (matters a lot on iOS). */
export function release(...canvases) {
  for (const c of canvases) if (c && c.width !== undefined) { c.width = 0; c.height = 0; }
}

/**
 * Draw any drawable into a new canvas that fits inside maxDim, halving step by step
 * so large downscales stay sharp instead of aliasing.
 */
export function fitCanvas(src, sw, sh, maxDim) {
  const s = Math.min(1, maxDim / Math.max(sw, sh));
  const tw = Math.max(1, Math.round(sw * s));
  const th = Math.max(1, Math.round(sh * s));
  let cur = src, cw = sw, ch = sh, tmp = null;
  while (cw / 2 >= tw * 1.05 && cw > 64) {
    const nw = Math.round(cw / 2), nh = Math.round(ch / 2);
    const c = makeCanvas(nw, nh);
    const x = c.getContext('2d');
    x.imageSmoothingQuality = 'high';
    x.drawImage(cur, 0, 0, cw, ch, 0, 0, nw, nh);
    if (tmp) release(tmp);
    tmp = c; cur = c; cw = nw; ch = nh;
  }
  const out = makeCanvas(tw, th);
  const x = out.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.drawImage(cur, 0, 0, cw, ch, 0, 0, tw, th);
  if (tmp) release(tmp);
  return out;
}

/** Decode a Blob into something drawable. Honors EXIF orientation. */
export async function decodeBlob(blob) {
  if ('createImageBitmap' in window) {
    try {
      const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      return { src: bmp, w: bmp.width, h: bmp.height, close: () => bmp.close && bmp.close() };
    } catch (_) { /* fall back to <img> */ }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return { src: img, w: img.naturalWidth, h: img.naturalHeight, close: () => {} };
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export async function blobToCanvas(blob, maxDim = 1e9) {
  const d = await decodeBlob(blob);
  try {
    return fitCanvas(d.src, d.w, d.h, maxDim);
  } finally {
    d.close();
  }
}

export function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.9) {
  return new Promise((resolve, reject) => {
    if (canvas.toBlob) {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode image'))), type, quality);
    } else {
      const url = canvas.toDataURL(type, quality);
      fetch(url).then((r) => r.blob()).then(resolve, reject);
    }
  });
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function safeFilename(name, fallback = 'scan') {
  const s = String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (s || fallback).slice(0, 100);
}

export function fmtBytes(n) {
  if (!n) return '0 KB';
  if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + ' KB';
  return (n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + ' MB';
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function fmtDay(ts) {
  const d = new Date(ts);
  const now = new Date();
  const same = d.toDateString() === now.toDateString();
  if (same) return 'Today ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.getDate() + ' ' + MONTHS[d.getMonth()] + (d.getFullYear() !== now.getFullYear() ? ' ' + d.getFullYear() : '');
}

export function defaultDocName(ts = Date.now()) {
  const d = new Date(ts);
  return `Scan ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${pad2(d.getHours())}.${pad2(d.getMinutes())}`;
}

export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/** Coalesce calls into one per animation frame. */
export function rafThrottle(fn) {
  let queued = false, args;
  return (...a) => {
    args = a;
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; fn(...args); });
  };
}

export const isTouch = () => matchMedia('(pointer: coarse)').matches;
