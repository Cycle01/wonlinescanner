// Image clean-up filters for scanned pages.
//
// Every "document" filter starts the same way: estimate the paper colour across the
// page (lighting, shadows, colour cast) at very low resolution, then divide each pixel
// by it. Paper turns white, ink keeps its colour, uneven light mostly disappears.
import { makeCanvas, rctx, release, fitCanvas } from './util.js';

export const FILTERS = [
  { id: 'original', label: 'Original' },
  { id: 'clean', label: 'Clean' },
  { id: 'bright', label: 'Bright' },
  { id: 'gray', label: 'Gray' },
  { id: 'bw', label: 'B&W' },
];

const BG_SIDE = 84;   // long side of the paper-colour map
const BG_MAX_R = 3;   // removes text/lines up to ~8% of the page
const BG_FLOOR = 70;  // don't let very dark areas explode

function background(src) {
  const w = src.width, h = src.height;
  const small = fitCanvas(src, w, h, BG_SIDE);
  const sw = small.width, sh = small.height;
  const sctx = rctx(small);
  const id = sctx.getImageData(0, 0, sw, sh);
  const d = id.data;
  const plane = new Float32Array(sw * sh);
  for (let ch = 0; ch < 3; ch++) {
    for (let i = 0; i < plane.length; i++) plane[i] = d[i * 4 + ch];
    let p = maxFilter(plane, sw, sh, BG_MAX_R);
    p = blur(p, sw, sh, 2);
    p = blur(p, sw, sh, 2);
    for (let i = 0; i < plane.length; i++) d[i * 4 + ch] = p[i];
  }
  sctx.putImageData(id, 0, 0);
  const big = makeCanvas(w, h);
  const bctx = rctx(big);
  bctx.imageSmoothingEnabled = true;
  bctx.imageSmoothingQuality = 'high';
  bctx.drawImage(small, 0, 0, w, h);
  const bd = bctx.getImageData(0, 0, w, h).data;
  release(big, small);
  return bd;
}

function maxFilter(src, w, h, r) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 0;
    for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) { const v = src[y * w + k]; if (v > m) m = v; }
    tmp[y * w + x] = m;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 0;
    for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) { const v = tmp[k * w + x]; if (v > m) m = v; }
    out[y * w + x] = m;
  }
  return out;
}

function blur(src, w, h, r) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) { s += src[y * w + k]; n++; }
    tmp[y * w + x] = s / n;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) { s += tmp[k * w + x]; n++; }
    out[y * w + x] = s / n;
  }
  return out;
}

/** ratio (pixel / paper, sampled at 1/512 steps up to 2.0) -> 0..255 */
function curve(lo, hi, gamma) {
  const lut = new Uint8ClampedArray(1025);
  for (let i = 0; i <= 1024; i++) {
    let t = (i / 512 - lo) / (hi - lo);
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    lut[i] = Math.round(Math.pow(t, gamma) * 255);
  }
  return lut;
}

function adjustLut(brightness = 0, contrast = 0) {
  const lut = new Uint8ClampedArray(256);
  const C = contrast * 2;
  const f = (259 * (C + 255)) / (255 * (259 - C));
  for (let i = 0; i < 256; i++) lut[i] = Math.round(f * (i - 128) + 128 + brightness * 2);
  return lut;
}

const idx = (v, b) => { const k = (v * 512 / b) | 0; return k > 1024 ? 1024 : k; };
const byte = (v) => (v < 0 ? 0 : v > 255 ? 255 : v | 0);

/** Apply a filter in place. Returns the same canvas. */
export function applyFilter(canvas, filter = 'original', adjust = {}) {
  const b = adjust.brightness || 0, c = adjust.contrast || 0;
  if (filter === 'original' && !b && !c) return canvas;
  const w = canvas.width, h = canvas.height;
  const ctx = rctx(canvas);
  const id = ctx.getImageData(0, 0, w, h);
  const d = id.data, n = d.length;
  const adj = adjustLut(b, c);

  if (filter === 'original') {
    for (let i = 0; i < n; i += 4) { d[i] = adj[d[i]]; d[i + 1] = adj[d[i + 1]]; d[i + 2] = adj[d[i + 2]]; }
    ctx.putImageData(id, 0, 0);
    return canvas;
  }

  const bg = background(canvas);

  if (filter === 'bw') {
    const th = 0.75 - b * 0.005;
    const wd = Math.max(0.012, 0.065 * (1 - c / 60));
    const lut = new Uint8ClampedArray(1025);
    for (let i = 0; i <= 1024; i++) {
      let t = (i / 512 - (th - wd)) / (2 * wd);
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      lut[i] = Math.round(t * t * (3 - 2 * t) * 255);
    }
    for (let i = 0; i < n; i += 4) {
      const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      const lb = Math.max(BG_FLOOR, 0.299 * bg[i] + 0.587 * bg[i + 1] + 0.114 * bg[i + 2]);
      const v = lut[idx(l, lb)];
      d[i] = d[i + 1] = d[i + 2] = v;
    }
  } else if (filter === 'gray') {
    const cv = curve(0.14, 0.9, 1.45);
    for (let i = 0; i < n; i += 4) {
      const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      const lb = Math.max(BG_FLOOR, 0.299 * bg[i] + 0.587 * bg[i + 1] + 0.114 * bg[i + 2]);
      const v = adj[cv[idx(l, lb)]];
      d[i] = d[i + 1] = d[i + 2] = v;
    }
  } else {
    const bright = filter === 'bright';
    const cv = bright ? curve(0.04, 0.95, 1.05) : curve(0.16, 0.9, 1.35);
    const sat = bright ? 1.08 : 1.4;
    for (let i = 0; i < n; i += 4) {
      let r = cv[idx(d[i], Math.max(BG_FLOOR, bg[i]))];
      let g = cv[idx(d[i + 1], Math.max(BG_FLOOR, bg[i + 1]))];
      let bl = cv[idx(d[i + 2], Math.max(BG_FLOOR, bg[i + 2]))];
      const l = 0.299 * r + 0.587 * g + 0.114 * bl;
      r = l + (r - l) * sat; g = l + (g - l) * sat; bl = l + (bl - l) * sat;
      d[i] = adj[byte(r)]; d[i + 1] = adj[byte(g)]; d[i + 2] = adj[byte(bl)];
    }
  }
  ctx.putImageData(id, 0, 0);
  return canvas;
}

/** Copy a canvas (optionally scaled to fit maxDim). */
export function cloneCanvas(src, maxDim = 1e9) {
  if (Math.max(src.width, src.height) > maxDim) return fitCanvas(src, src.width, src.height, maxDim);
  const c = makeCanvas(src.width, src.height);
  rctx(c).drawImage(src, 0, 0);
  return c;
}
