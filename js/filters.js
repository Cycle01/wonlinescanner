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
  { id: 'board', label: 'Board' },
  { id: 'vivid', label: 'Vivid' },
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
  if (filter === 'original' && !b && !c && !adjust.inkOut) return canvas;
  const w = canvas.width, h = canvas.height;
  const ctx = rctx(canvas);
  const id = ctx.getImageData(0, 0, w, h);
  const d = id.data, n = d.length;
  const adj = adjustLut(b, c);
  const bg = filter === 'vivid' && !adjust.inkOut ? null : background(canvas);
  if (adjust.inkOut) removeInk(d, bg);

  if (filter === 'original') {
    for (let i = 0; i < n; i += 4) { d[i] = adj[d[i]]; d[i + 1] = adj[d[i + 1]]; d[i + 2] = adj[d[i + 2]]; }
    ctx.putImageData(id, 0, 0);
    return canvas;
  }

  if (filter === 'vivid') {
    vivid(d, w, h, adj);
    ctx.putImageData(id, 0, 0);
    return canvas;
  }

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
    // clean, bright, and board (a whiteboard: glare and grey board to white, markers bold)
    const bright = filter === 'bright', board = filter === 'board';
    const cv = board ? curve(0.3, 0.84, 1.7) : bright ? curve(0.04, 0.95, 1.05) : curve(0.16, 0.9, 1.35);
    const sat = board ? 1.9 : bright ? 1.08 : 1.4;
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

/**
 * Coloured ink and highlighter out, black print kept: strongly coloured pixels are
 * pulled back to the paper colour behind them.
 */
function removeInk(d, bg) {
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
    const chroma = mx - mn;
    if (chroma < 26) continue;
    let t = (chroma - 26) / 34;
    t = t > 1 ? 1 : t * t * (3 - 2 * t);
    d[i] += (bg[i] - r) * t; d[i + 1] += (bg[i + 1] - g) * t; d[i + 2] += (bg[i + 2] - b) * t;
  }
}

/** Slides, screens, photos: stretch the levels, lift the colour, sharpen a touch. */
function vivid(d, w, h, adj) {
  const hist = new Uint32Array(256);
  const n = w * h;
  for (let i = 0; i < d.length; i += 4) hist[(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) | 0]++;
  let lo = 0, hi = 255, acc = 0;
  for (; lo < 255; lo++) { acc += hist[lo]; if (acc > n * 0.006) break; }
  for (acc = 0; hi > 0; hi--) { acc += hist[hi]; if (acc > n * 0.006) break; }
  if (hi - lo < 40) { lo = Math.max(0, lo - 20); hi = Math.min(255, hi + 20); }
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) lut[v] = adj[byte(Math.pow(Math.min(1, Math.max(0, (v - lo) / (hi - lo))), 0.95) * 255)];
  const src = new Uint8ClampedArray(d);
  const at = (x, y, ch) => src[((y < 0 ? 0 : y >= h ? h - 1 : y) * w + (x < 0 ? 0 : x >= w ? w - 1 : x)) * 4 + ch];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    const px = [0, 0, 0];
    for (let ch = 0; ch < 3; ch++) {
      const v = src[i + ch];
      const sharp = v * 2 - (at(x - 1, y, ch) + at(x + 1, y, ch) + at(x, y - 1, ch) + at(x, y + 1, ch)) / 4;
      px[ch] = lut[byte(v + (sharp - v) * 0.45)];
    }
    const l = 0.299 * px[0] + 0.587 * px[1] + 0.114 * px[2];
    d[i] = byte(l + (px[0] - l) * 1.22); d[i + 1] = byte(l + (px[1] - l) * 1.22); d[i + 2] = byte(l + (px[2] - l) * 1.22);
  }
}

/**
 * Paint over brush strokes with the paper colour around them.
 * strokes: [{ pts: [[x, y], ...], r }] with x, y as fractions of the page and r of its long side.
 */
export function paperFill(canvas, strokes) {
  if (!strokes || !strokes.length) return canvas;
  const w = canvas.width, h = canvas.height;
  const mask = makeCanvas(w, h);
  const m = mask.getContext('2d');
  m.lineCap = 'round'; m.lineJoin = 'round'; m.strokeStyle = '#fff'; m.fillStyle = '#fff';
  const L = Math.max(w, h);
  for (const s of strokes) {
    const r = s.r * L;
    if (s.pts.length === 1) { m.beginPath(); m.arc(s.pts[0][0] * w, s.pts[0][1] * h, r, 0, Math.PI * 2); m.fill(); continue; }
    m.lineWidth = r * 2;
    m.beginPath();
    s.pts.forEach(([x, y], k) => (k ? m.lineTo(x * w, y * h) : m.moveTo(x * w, y * h)));
    m.stroke();
  }
  const md = m.getImageData(0, 0, w, h).data;
  release(mask);
  const ctx = rctx(canvas);
  const id = ctx.getImageData(0, 0, w, h);
  const d = id.data;
  const bg = background(canvas);
  // the page's paper colour: the average of its brightest tenth
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 16) hist[(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) | 0]++;
  let total = 0; for (const v of hist) total += v;
  let cut = 255; for (let acc = 0; cut > 0; cut--) { acc += hist[cut]; if (acc > total * 0.1) break; }
  let pr = 0, pg = 0, pb = 0, pn = 0;
  for (let i = 0; i < d.length; i += 16) {
    if (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] >= cut) { pr += d[i]; pg += d[i + 1]; pb += d[i + 2]; pn++; }
  }
  const paper = pn ? [pr / pn, pg / pn, pb / pn] : [255, 255, 255];
  const paperL = 0.299 * paper[0] + 0.587 * paper[1] + 0.114 * paper[2];
  for (let i = 0; i < d.length; i += 4) {
    const a = md[i + 3] / 255;
    if (!a) continue;
    // where the erased thing was big enough to darken the local estimate, use the page paper
    const local = 0.299 * bg[i] + 0.587 * bg[i + 1] + 0.114 * bg[i + 2] >= paperL - 28;
    const fr = local ? bg[i] : paper[0], fg = local ? bg[i + 1] : paper[1], fb = local ? bg[i + 2] : paper[2];
    d[i] += (fr - d[i]) * a; d[i + 1] += (fg - d[i + 1]) * a; d[i + 2] += (fb - d[i + 2]) * a;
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
