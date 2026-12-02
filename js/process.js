// The page pipeline: original photo -> flattened -> rotated -> filtered -> signed.
import { blobToCanvas, canvasToBlob, fitCanvas, makeCanvas, rctx, release, decodeBlob } from './util.js';
import { warp, rotate } from './warp.js';
import { applyFilter } from './filters.js';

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

/** Run the full pipeline on a source canvas (original or preview). Consumes nothing. */
export async function renderFrom(source, page, maxDim) {
  const flat = warp(source, page.corners, maxDim);
  const turned = rotate(flat, page.rotation || 0);
  if (turned !== flat) release(flat);
  applyFilter(turned, page.filter, page.adjust);
  await drawOverlays(turned, page.overlays);
  return turned;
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
