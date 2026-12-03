// The page pipeline: original photo -> flattened -> rotated -> filtered -> signed.
import { blobToCanvas, canvasToBlob, fitCanvas, makeCanvas, rctx, release, decodeBlob } from './util.js';
import { warp, rotate } from './warp.js';
import { applyFilter, paperFill } from './filters.js';

export const ORIGINAL_MAX = 2800;  // what we keep of the camera photo
export const PAGE_MAX = 2200;      // long side of a finished page
export const PREVIEW_MAX = 1400;   // working size while editing
export const THUMB_MAX = 520;

const imgCache = new Map();
async function loadImg(src) {
  if (imgCache.has(src)) return imgCache.get(src);
  const p = new Promise((res, rej) => {
    const im = new Image();
    im.onload = () => res(im);
    im.onerror = rej;
    im.src = src;
  });
  imgCache.set(src, p);
  return p;
}

/** Normalize any drawable into a stored original (JPEG blob) + an editing preview. */
export async function ingest(src, sw, sh) {
  const full = fitCanvas(src, sw, sh, ORIGINAL_MAX);
  const blob = await canvasToBlob(full, 'image/jpeg', 0.92);
  const preview = fitCanvas(full, full.width, full.height, PREVIEW_MAX);
  const w = full.width, h = full.height;
  release(full);
  return { blob, w, h, preview };
}

export async function ingestFile(file) {
  const d = await decodeBlob(file);
  try { return await ingest(d.src, d.w, d.h); } finally { d.close(); }
}

/** Composite signature/stamp overlays. Positions are fractions of the page. */
export async function drawOverlays(canvas, overlays = []) {
  if (!overlays.length) return canvas;
  const ctx = canvas.getContext('2d');
  for (const o of overlays) {
    try {
      const im = await loadImg(o.src);
      const w = o.w * canvas.width;
      const h = w * (im.naturalHeight / im.naturalWidth);
      ctx.drawImage(im, o.x * canvas.width, o.y * canvas.height, w, h);
    } catch (_) { /* skip broken overlay */ }
  }
  return canvas;
}

/** Book spreads: keep one half of a flattened spread. split = { at (0..1), part (0 | 1) } */
export function splitHalf(flat, split) {
  const across = flat.width >= flat.height; // pages side by side
  const len = across ? flat.width : flat.height;
  const cut = Math.round(len * split.at);
  const from = split.part ? cut : 0;
  const size = Math.max(1, (split.part ? len : cut) - from);
  const out = across ? makeCanvas(size, flat.height) : makeCanvas(flat.width, size);
  const ctx = out.getContext('2d');
  if (across) ctx.drawImage(flat, from, 0, size, flat.height, 0, 0, size, flat.height);
  else ctx.drawImage(flat, 0, from, flat.width, size, 0, 0, flat.width, size);
  return out;
}

/** Where a book's two pages meet: a shadowed stripe near the middle, else the middle. */
export function findGutter(flat) {
  const small = fitCanvas(flat, flat.width, flat.height, 360);
  const w = small.width, h = small.height;
  const d = rctx(small).getImageData(0, 0, w, h).data;
  release(small);
  const across = w >= h;
  const len = across ? w : h, other = across ? h : w;
  const prof = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    let s = 0, n = 0;
    for (let j = Math.floor(other * 0.08); j < other * 0.92; j++) {
      const k = (across ? j * w + i : i * w + j) * 4;
      s += 0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2]; n++;
    }
    prof[i] = s / n;
  }
  const lo = Math.floor(len * 0.38), hi = Math.ceil(len * 0.62);
  const vals = [];
  let best = -1, bv = Infinity;
  for (let i = lo; i <= hi; i++) {
    let s = 0;
    for (let k = -2; k <= 2; k++) s += prof[Math.min(len - 1, Math.max(0, i + k))];
    const v = s / 5;
    vals.push(v);
    if (v < bv) { bv = v; best = i; }
  }
  vals.sort((a, b) => a - b);
  const p75 = vals[Math.floor(vals.length * 0.75)];
  return best > 0 && bv < p75 - 14 ? best / len : 0.5;
}

/** Everything after flattening: split, rotate, filter, erase, overlays. Consumes flat. */
export async function finishPage(flat, page) {
  let c = flat;
  if (page.split) { const half = splitHalf(c, page.split); release(c); c = half; }
  const turned = rotate(c, page.rotation || 0);
  if (turned !== c) release(c);
  applyFilter(turned, page.filter, page.adjust);
  if (page.erase && page.erase.length) paperFill(turned, page.erase);
  await drawOverlays(turned, page.overlays);
  return turned;
}

/** Run the full pipeline on a source canvas (original or preview). Consumes nothing. */
export async function renderFrom(source, page, maxDim) {
  return finishPage(warp(source, page.corners, maxDim), page);
}

/** Full-quality render from the stored original. Returns blobs ready for the DB. */
export async function renderFinal(page) {
  const src = await blobToCanvas(page.original || page.blob, ORIGINAL_MAX);
  const out = await renderFrom(src, page, PAGE_MAX);
  release(src);
  const processed = await canvasToBlob(out, 'image/jpeg', 0.9);
  const thumbC = fitCanvas(out, out.width, out.height, THUMB_MAX);
  const thumb = await canvasToBlob(thumbC, 'image/jpeg', 0.82);
  const res = { processed, thumb, pw: out.width, ph: out.height };
  release(out, thumbC);
  return res;
}

/** Re-encode a finished page for export with optional watermark. */
export async function exportJpeg(blob, { maxDim = 2200, quality = 0.85, watermark = '' } = {}) {
  const c = await blobToCanvas(blob, maxDim);
  if (watermark) drawWatermark(c, watermark);
  const out = await canvasToBlob(c, 'image/jpeg', quality);
  const res = { bytes: new Uint8Array(await out.arrayBuffer()), w: c.width, h: c.height };
  release(c);
  return res;
}

export function drawWatermark(c, text) {
  const ctx = c.getContext('2d');
  const size = Math.round(Math.min(c.width, c.height) * 0.055);
  ctx.save();
  ctx.font = `700 ${size}px "Hanken Grotesk", system-ui, sans-serif`;
  ctx.fillStyle = 'rgba(30, 28, 24, 0.13)';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate(-Math.PI / 6);
  const diag = Math.hypot(c.width, c.height);
  const tw = ctx.measureText(text).width + size * 3;
  const step = size * 4.2;
  for (let y = -diag / 2; y <= diag / 2; y += step) {
    const shift = (Math.round(y / step) % 2) * tw / 2;
    for (let x = -diag / 2 - tw; x <= diag / 2 + tw; x += tw) ctx.fillText(text, x + shift, y);
  }
  ctx.restore();
}

/** Small canvas helper used by the enhance screen. */
export function blank(w, h, color = '#fff') {
  const c = makeCanvas(w, h);
  const x = rctx(c);
  x.fillStyle = color;
  x.fillRect(0, 0, w, h);
  return c;
}
