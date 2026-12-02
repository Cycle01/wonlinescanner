// Perspective correction: map a quadrilateral of the source onto a flat rectangle.
import { makeCanvas, rctx, release, fitCanvas } from './util.js';

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Solve for the homography H that maps each `from` point onto its `to` point. */
function homography(from, to) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = from[i], [u, v] = to[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  // Gaussian elimination with partial pivoting
  const n = 8;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
    const d = A[c][c] || 1e-12;
    for (let r = c + 1; r < n; r++) {
      const f = A[r][c] / d;
      if (!f) continue;
      for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const h = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < n; k++) s -= A[r][k] * h[k];
    h[r] = s / (A[r][r] || 1e-12);
  }
  return h; // [a b c d e f g h], i = 1
}

/** Output size for a quad (in source pixels), capped to maxDim on the long side. */
export function outputSize(quad, maxDim) {
  const [tl, tr, br, bl] = quad;
  let W = Math.max(dist(tl, tr), dist(bl, br));
  let H = Math.max(dist(tl, bl), dist(tr, br));
  const s = Math.min(1, maxDim / Math.max(W, H));
  return [Math.max(1, Math.round(W * s)), Math.max(1, Math.round(H * s))];
}

/**
 * Warp `src` (canvas) so the normalized quad `corners` becomes a rectangle.
 * Returns a new canvas whose long side is at most maxDim.
 */
export function warp(src, corners, maxDim = 2400) {
  const sw = src.width, sh = src.height;
  let quad = corners.map(([x, y]) => [x * sw, y * sh]);
  const [W, H] = outputSize(quad, maxDim);

  // If the output is much smaller than the region, shrink the source first to avoid aliasing.
  const [natW, natH] = outputSize(quad, 1e9);
  const ratio = Math.max(W / natW, H / natH);
  let source = src, tmp = null;
  if (ratio < 0.6) {
    const target = Math.max(sw, sh) * ratio * 1.4;
    tmp = fitCanvas(src, sw, sh, target);
    const k = tmp.width / sw;
    quad = quad.map(([x, y]) => [x * k, y * k]);
    source = tmp;
  }

  const iw = source.width, ih = source.height;
  const sd = rctx(source).getImageData(0, 0, iw, ih).data;
  const out = makeCanvas(W, H);
  const octx = rctx(out);
  const od = octx.createImageData(W, H);
  const o = od.data;

  const [a, b, c, d, e, f, g, h] = homography([[0, 0], [W, 0], [W, H], [0, H]], quad);
  const maxX = iw - 1, maxY = ih - 1;
  let oi = 0;
  for (let y = 0; y < H; y++) {
    const yy = y + 0.5;
    let nx = a * 0.5 + b * yy + c;
    let ny = d * 0.5 + e * yy + f;
    let dn = g * 0.5 + h * yy + 1;
    for (let x = 0; x < W; x++) {
      let u = nx / dn - 0.5, v = ny / dn - 0.5;
      nx += a; ny += d; dn += g;
      if (u < 0) u = 0; else if (u > maxX) u = maxX;
      if (v < 0) v = 0; else if (v > maxY) v = maxY;
      const x0 = u | 0, y0 = v | 0;
      const x1 = x0 < maxX ? x0 + 1 : x0, y1 = y0 < maxY ? y0 + 1 : y0;
      const fx = u - x0, fy = v - y0;
      const i00 = (y0 * iw + x0) << 2, i10 = (y0 * iw + x1) << 2;
      const i01 = (y1 * iw + x0) << 2, i11 = (y1 * iw + x1) << 2;
      const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
      o[oi] = sd[i00] * w00 + sd[i10] * w10 + sd[i01] * w01 + sd[i11] * w11;
      o[oi + 1] = sd[i00 + 1] * w00 + sd[i10 + 1] * w10 + sd[i01 + 1] * w01 + sd[i11 + 1] * w11;
      o[oi + 2] = sd[i00 + 2] * w00 + sd[i10 + 2] * w10 + sd[i01 + 2] * w01 + sd[i11 + 2] * w11;
      o[oi + 3] = 255;
      oi += 4;
    }
  }
  octx.putImageData(od, 0, 0);
  if (tmp) release(tmp);
  return out;
}

/** Rotate a canvas by a multiple of 90° (clockwise). Returns a new canvas, or the same one for 0. */
export function rotate(src, deg) {
  const r = ((deg % 360) + 360) % 360;
  if (!r) return src;
  const swap = r === 90 || r === 270;
  const out = makeCanvas(swap ? src.height : src.width, swap ? src.width : src.height);
  const x = rctx(out);
  x.translate(out.width / 2, out.height / 2);
  x.rotate((r * Math.PI) / 180);
  x.drawImage(src, -src.width / 2, -src.height / 2);
  return out;
}
