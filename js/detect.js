// Document edge detection without OpenCV.
//
// The frame is shrunk to ~256px and two independent guesses are made:
//   1. "paper" mask: bright, low-saturation pixels (Otsu threshold), plus its inverse
//   2. "outline" mask: strong gradients, flood-filled from the borders to find enclosed regions
// For each mask the largest blob is reduced to its convex hull, and the largest
// quadrilateral inside that hull is taken as the page. The guess whose blob fills
// its quad best (and is big enough) wins.

const FULL = [[0, 0], [1, 0], [1, 1], [0, 1]];
export const fullCorners = () => FULL.map((p) => [...p]);

let scratch = null;

function pixels(src, sw, sh, maxSide) {
  const s = Math.min(1, maxSide / Math.max(sw, sh));
  const w = Math.max(16, Math.round(sw * s));
  const h = Math.max(16, Math.round(sh * s));
  if (!scratch) scratch = document.createElement('canvas');
  if (scratch.width !== w || scratch.height !== h) { scratch.width = w; scratch.height = h; }
  const ctx = scratch.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, sw, sh, 0, 0, w, h);
  return { data: ctx.getImageData(0, 0, w, h).data, w, h };
}

/**
 * Detect a document in any drawable. Returns normalized corners [tl,tr,br,bl] or null.
 * `refine` is the resolution used to snap the sides onto the real paper edges (0 = skip).
 */
export function detectQuad(src, sw, sh, { coarse = 256, refine = 760 } = {}) {
  if (!sw || !sh) return null;
  const { data, w, h } = pixels(src, sw, sh, coarse);
  let quad = detectFromRGBA(data, w, h);
  if (!quad) return null;
  let norm = quad.map(([x, y]) => [x / w, y / h]);
  if (refine && Math.max(sw, sh) > coarse * 1.3) {
    const r = pixels(src, sw, sh, refine);
    const L = new Float32Array(r.w * r.h);
    for (let i = 0, j = 0; i < L.length; i++, j += 4) L[i] = 0.299 * r.data[j] + 0.587 * r.data[j + 1] + 0.114 * r.data[j + 2];
    const Lb = boxBlur(L, r.w, r.h, 1);
    const q = refineQuad(Lb, r.w, r.h, norm.map(([x, y]) => [x * r.w, y * r.h]), 0.05);
    norm = q.map(([x, y]) => [x / r.w, y / r.h]);
  }
  return norm.map(([x, y]) => [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))]);
}

export function detectFromRGBA(d, w, h) {
  const N = w * h;
  const L = new Float32Array(N);
  const S = new Float32Array(N);
  for (let i = 0, j = 0; i < N; i++, j += 4) {
    const r = d[j], g = d[j + 1], b = d[j + 2];
    const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
    L[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    S[i] = mx - mn;
  }
  const Lb = boxBlur(L, w, h, 2);
  const Sb = boxBlur(S, w, h, 2);
  const L1 = boxBlur(L, w, h, 1);

  const candidates = [];

  // 1. paper-ness: bright and colourless (global threshold)
  const score = new Float32Array(N);
  for (let i = 0; i < N; i++) score[i] = Lb[i] - 0.8 * Sb[i];
  const t = otsu(score);
  const maskA = new Uint8Array(N);
  const maskInv = new Uint8Array(N);
  for (let i = 0; i < N; i++) { const v = score[i] > t ? 1 : 0; maskA[i] = v; maskInv[i] = 1 - v; }
  const openA = open(maskA, w, h);
  candidates.push(analyze(openA, w, h));
  candidates.push(analyze(open(maskInv, w, h), w, h));

  // 2. outlines: hysteresis edges
  const G = sobel(L1, w, h);
  const edge = dilate(hysteresis(G, w, h), w, h, 1);

  // 2a. grow from confident paper pixels until an edge stops it (survives shadows and gradients);
  //     closing merges the pockets that lines of text split it into
  const seed = erode(openA, w, h, 2);
  candidates.push(analyze(close(grow(seed, edge, w, h), w, h, 2), w, h));

  // 2b. everything the outside can't reach without crossing an edge
  candidates.push(analyze(open(enclosed(edge, w, h), w, h), w, h));

  // Snap every guess onto nearby edges, then judge it by how much of its outline sits on a
  // real edge. Shapes made by lighting, or regions that leaked, have sides with no edge under them.
  let best = null;
  for (const c of candidates) {
    if (!c) continue;
    const q = refineQuad(L1, w, h, c.quad);
    const sup = edgeSupport(L1, w, h, q);
    const areaFrac = polyArea(q) / N;
    if (sup < 0.5 || areaFrac < 0.1 || areaFrac > 0.97) continue;
    const score = sup * sup * Math.sqrt(areaFrac) * c.fill;
    if (!best || score > best.score) best = { quad: q, score };
  }
  return best ? best.quad : null;
}

/** Fraction of each side that lies on a visible edge (mean of sides, averaged with the weakest side). */
function edgeSupport(L, w, h, q) {
  const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4;
  const cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
  const K = 28;
  let sum = 0, min = 1;
  for (let i = 0; i < 4; i++) {
    const p = q[i], r = q[(i + 1) % 4];
    const dx = r[0] - p[0], dy = r[1] - p[1], len = Math.hypot(dx, dy);
    if (len < 8) return 0;
    let nx = -dy / len, ny = dx / len;
    if (((p[0] + r[0]) / 2 - cx) * nx + ((p[1] + r[1]) / 2 - cy) * ny < 0) { nx = -nx; ny = -ny; }
    let hits = 0;
    for (let k = 0; k < K; k++) {
      const t = 0.1 + (0.8 * k) / (K - 1);
      const sx = p[0] + dx * t, sy = p[1] + dy * t;
      if (sx < 1.5 || sy < 1.5 || sx > w - 2.5 || sy > h - 2.5) continue; // frame border: nothing to see
      let best = 0;
      for (let o = -2; o <= 2; o++) {
        const D = Math.abs(sample(L, w, h, sx + nx * (o + 1), sy + ny * (o + 1)) - sample(L, w, h, sx + nx * (o - 1), sy + ny * (o - 1)));
        if (D > best) best = D;
      }
      if (best > 7) hits++;
    }
    const s = hits / K;
    sum += s;
    if (s < min) min = s;
  }
  return (sum / 4 + min) / 2;
}

// ---------- mask analysis ----------

function analyze(mask, w, h) {
  const N = w * h;
  const comp = largestComponent(mask, w, h);
  if (!comp || comp.area < N * 0.06) return null;
  // fill holes (text blocks, photos) so they don't count against the shape
  const solid = enclosed(comp.mask, w, h);
  let area = 0;
  for (let i = 0; i < N; i++) area += solid[i];
  comp.area = area;
  const hull = convexHull(comp.boundary);
  if (hull.length < 4) return null;
  let pts = hull;
  if (pts.length > 120) {
    const step = Math.ceil(pts.length / 120);
    pts = pts.filter((_, i) => i % step === 0);
  }
  const q = maxAreaQuad(pts);
  if (!q) return null;
  const quad = orderCorners(q);
  const qa = polyArea(quad);
  if (qa <= 0) return null;
  const areaFrac = qa / N;
  const fill = Math.min(1, comp.area / qa);
  if (areaFrac < 0.08 || areaFrac > 0.985) return null;
  if (fill < 0.6) return null;
  if (!isSaneQuad(quad)) return null;
  return { quad: quad.map(([x, y]) => [x + 0.5, y + 0.5]), fill, areaFrac };
}

function largestComponent(mask, w, h) {
  const N = w * h;
  const label = new Int32Array(N);
  const stack = new Int32Array(N);
  let best = null, cur = 0;
  for (let s = 0; s < N; s++) {
    if (!mask[s] || label[s]) continue;
    cur++;
    let sp = 0, area = 0;
    stack[sp++] = s;
    label[s] = cur;
    while (sp) {
      const p = stack[--sp];
      area++;
      const x = p % w, y = (p - x) / w;
      if (x > 0 && mask[p - 1] && !label[p - 1]) { label[p - 1] = cur; stack[sp++] = p - 1; }
      if (x < w - 1 && mask[p + 1] && !label[p + 1]) { label[p + 1] = cur; stack[sp++] = p + 1; }
      if (y > 0 && mask[p - w] && !label[p - w]) { label[p - w] = cur; stack[sp++] = p - w; }
      if (y < h - 1 && mask[p + w] && !label[p + w]) { label[p + w] = cur; stack[sp++] = p + w; }
    }
    if (!best || area > best.area) best = { id: cur, area };
  }
  if (!best) return null;
  const boundary = [];
  const cmask = new Uint8Array(N);
  for (let p = 0; p < N; p++) {
    if (label[p] !== best.id) continue;
    cmask[p] = 1;
    const x = p % w, y = (p - x) / w;
    if (x === 0 || y === 0 || x === w - 1 || y === h - 1 ||
        label[p - 1] !== best.id || label[p + 1] !== best.id ||
        label[p - w] !== best.id || label[p + w] !== best.id) {
      boundary.push([x, y]);
    }
  }
  return { area: best.area, boundary, mask: cmask };
}

/** Canny-style hysteresis: strong edges plus the weak edges connected to them. */
function hysteresis(G, w, h) {
  const N = w * h;
  const sorted = Float32Array.from(G).sort();
  const high = Math.max(9, sorted[Math.floor(N * 0.88)]);
  const low = high * 0.4;
  const out = new Uint8Array(N);
  const stack = new Int32Array(N);
  let sp = 0;
  for (let i = 0; i < N; i++) if (G[i] > high) { out[i] = 1; stack[sp++] = i; }
  while (sp) {
    const p = stack[--sp];
    const x = p % w, y = (p - x) / w;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= h) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx;
        if (xx < 0 || xx >= w) continue;
        const q = yy * w + xx;
        if (!out[q] && G[q] > low) { out[q] = 1; stack[sp++] = q; }
      }
    }
  }
  return out;
}

/** Flood from seed pixels through everything that isn't a barrier. */
function grow(seed, barrier, w, h) {
  const N = w * h;
  const out = new Uint8Array(N);
  const q = new Int32Array(N);
  let qh = 0, qt = 0;
  for (let i = 0; i < N; i++) if (seed[i] && !barrier[i]) { out[i] = 1; q[qt++] = i; }
  if (!qt) return out;
  while (qh < qt) {
    const p = q[qh++];
    const x = p % w, y = (p - x) / w;
    if (x > 0 && !out[p - 1] && !barrier[p - 1]) { out[p - 1] = 1; q[qt++] = p - 1; }
    if (x < w - 1 && !out[p + 1] && !barrier[p + 1]) { out[p + 1] = 1; q[qt++] = p + 1; }
    if (y > 0 && !out[p - w] && !barrier[p - w]) { out[p - w] = 1; q[qt++] = p - w; }
    if (y < h - 1 && !out[p + w] && !barrier[p + w]) { out[p + w] = 1; q[qt++] = p + w; }
  }
  // the barrier is ~2px thick: step back out onto it
  return dilate(out, w, h, 1);
}

// ---------- refinement: snap each side onto the strongest nearby edge ----------

function sample(L, w, h, x, y) {
  if (x < 0) x = 0; else if (x > w - 1) x = w - 1;
  if (y < 0) y = 0; else if (y > h - 1) y = h - 1;
  const x0 = x | 0, y0 = y | 0;
  const x1 = x0 < w - 1 ? x0 + 1 : x0, y1 = y0 < h - 1 ? y0 + 1 : y0;
  const fx = x - x0, fy = y - y0;
  return (L[y0 * w + x0] * (1 - fx) + L[y0 * w + x1] * fx) * (1 - fy) + (L[y1 * w + x0] * (1 - fx) + L[y1 * w + x1] * fx) * fy;
}

function fitLine(pts) {
  // total least squares through the points
  let mx = 0, my = 0;
  for (const p of pts) { mx += p.x; my += p.y; }
  mx /= pts.length; my /= pts.length;
  let sxx = 0, syy = 0, sxy = 0;
  for (const p of pts) { const dx = p.x - mx, dy = p.y - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
  const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return { x: mx, y: my, ux: Math.cos(ang), uy: Math.sin(ang) };
}

const dist2line = (l, p) => Math.abs((p.x - l.x) * l.uy - (p.y - l.y) * l.ux);

function intersect(a, b) {
  const det = a.ux * b.uy - a.uy * b.ux;
  if (Math.abs(det) < 1e-6) return null;
  const t = ((b.x - a.x) * b.uy - (b.y - a.y) * b.ux) / det;
  return [a.x + a.ux * t, a.y + a.uy * t];
}

/**
 * RANSAC over pairs of edge points from different samples along a side. Only lines within
 * ~25° of the side are considered. Returns the best line and one inlier per sample.
 */
function ransac(pts, K, tol, ux, uy) {
  if (pts.length < 2) return null;
  let seed = 1234567;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const stamp = new Int32Array(K);
  let mark = 0, best = null;
  for (let t = 0; t < 500; t++) {
    const a = pts[(rnd() * pts.length) | 0], b = pts[(rnd() * pts.length) | 0];
    if (Math.abs(a.k - b.k) < 4) continue;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 1e-3) continue;
    const l = { x: a.x, y: a.y, ux: (b.x - a.x) / len, uy: (b.y - a.y) / len };
    if (Math.abs(l.ux * uy - l.uy * ux) > 0.42) continue;
    mark++;
    let n = 0;
    for (const p of pts) if (stamp[p.k] !== mark && dist2line(l, p) <= tol) { stamp[p.k] = mark; n++; }
    if (!best || n > best.n) best = { l, n };
  }
  if (!best) return null;
  const byK = new Map();
  for (const p of pts) {
    const d = dist2line(best.l, p);
    if (d <= tol && (!byK.has(p.k) || d < byK.get(p.k).d)) byK.set(p.k, { p, d });
  }
  const inl = [...byK.values()].map((v) => v.p);
  return inl.length >= 2 ? { line: fitLine(inl), n: inl.length, inl } : null;
}

/**
 * Snap each side of a rough quad onto the real paper edge nearby.
 * Every sample along a side collects all edge peaks with the expected brightness direction,
 * RANSAC pulls out the straight lines among them, and the line that is a true *step*
 * (different on either side, unlike a line of text or wood grain) wins.
 */
function refineQuad(L, w, h, quad, bandFrac = 0.06) {
  const M = Math.max(w, h);
  const B = Math.max(5, Math.round(M * bandFrac));
  const tol = Math.max(1.2, M / 500);
  const delta = Math.max(3, M * 0.022);
  const K = 40;
  const S = (x, y) => sample(L, w, h, x, y);
  const cx = quad.reduce((s, p) => s + p[0], 0) / 4;
  const cy = quad.reduce((s, p) => s + p[1], 0) / 4;
  const D = new Float32Array(2 * B + 1);
  const lines = [];
  for (let i = 0; i < 4; i++) {
    const p = quad[i], r = quad[(i + 1) % 4];
    const dx = r[0] - p[0], dy = r[1] - p[1], len = Math.hypot(dx, dy);
    if (len < 12) return quad;
    const ux = dx / len, uy = dy / len;
    let nx = -uy, ny = ux;
    if (((p[0] + r[0]) / 2 - cx) * nx + ((p[1] + r[1]) / 2 - cy) * ny < 0) { nx = -nx; ny = -ny; }

    // is it darker or brighter beyond this side?
    let din = 0, dout = 0;
    for (let k = 0; k < K; k++) {
      const t = 0.08 + (0.84 * k) / (K - 1);
      const sx = p[0] + dx * t, sy = p[1] + dy * t;
      din += S(sx - nx * B, sy - ny * B);
      dout += S(sx + nx * B, sy + ny * B);
    }
    const pol = Math.abs(dout - din) / K > 6 ? Math.sign(dout - din) : 0;
    const val = (d) => (pol ? pol * d : Math.abs(d));

    const pts = [];
    for (let k = 0; k < K; k++) {
      const t = 0.08 + (0.84 * k) / (K - 1);
      const sx = p[0] + dx * t, sy = p[1] + dy * t;
      for (let o = -B; o <= B; o++) D[o + B] = S(sx + nx * (o + 1.5), sy + ny * (o + 1.5)) - S(sx + nx * (o - 1.5), sy + ny * (o - 1.5));
      for (let j = 1; j < 2 * B; j++) {
        const v = val(D[j]);
        if (v > 6 && v >= val(D[j - 1]) && v > val(D[j + 1])) {
          const o = j - B;
          pts.push({ x: sx + nx * o, y: sy + ny * o, k });
        }
      }
    }

    let pool = pts, pick = null;
    for (let it = 0; it < 4 && pool.length >= 2; it++) {
      const res = ransac(pool, K, tol, ux, uy);
      if (!res || res.n < K * 0.4) break;
      let st = 0;
      for (const q of res.inl) st += S(q.x + nx * delta, q.y + ny * delta) - S(q.x - nx * delta, q.y - ny * delta);
      st /= res.inl.length;
      st = pol ? st * pol : Math.abs(st);
      const score = st * (res.n / K);
      if (st > 5 && (!pick || score > pick.score)) pick = { line: res.line, score };
      pool = pool.filter((q) => dist2line(res.line, q) > tol * 2.5);
    }
    lines.push(pick ? pick.line : null);
  }
  const out = quad.map((q) => [...q]);
  for (let i = 0; i < 4; i++) {
    const a = lines[(i + 3) % 4], b = lines[i];
    if (!a || !b) continue;
    const c = intersect(a, b);
    if (c && Math.hypot(c[0] - quad[i][0], c[1] - quad[i][1]) < B * 3 && c[0] > -2 && c[1] > -2 && c[0] < w + 2 && c[1] < h + 2) out[i] = c;
  }
  return isSaneQuad(out) ? out : quad;
}

/** Region not reachable from the image border without crossing an edge pixel. */
function enclosed(edge, w, h) {
  const N = w * h;
  const out = new Uint8Array(N);
  const q = new Int32Array(N);
  let qh = 0, qt = 0;
  const push = (p) => { if (!edge[p] && !out[p]) { out[p] = 1; q[qt++] = p; } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (qh < qt) {
    const p = q[qh++];
    const x = p % w, y = (p - x) / w;
    if (x > 0) push(p - 1);
    if (x < w - 1) push(p + 1);
    if (y > 0) push(p - w);
    if (y < h - 1) push(p + w);
  }
  const inside = new Uint8Array(N);
  for (let i = 0; i < N; i++) inside[i] = out[i] ? 0 : 1;
  return inside;
}

// ---------- geometry ----------

function cross(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }

function convexHull(points) {
  if (points.length < 3) return points.slice();
  const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  upper.pop(); lower.pop();
  return lower.concat(upper);
}

const tri = (a, b, c) => Math.abs(cross(a, b, c)) / 2;

/** Largest-area quadrilateral with vertices on a convex polygon. O(n^3), n <= 120. */
function maxAreaQuad(P) {
  const n = P.length;
  if (n < 4) return null;
  if (n === 4) return P.slice();
  let best = -1, pick = null;
  for (let i = 0; i < n; i++) {
    for (let k = i + 2; k < n; k++) {
      if (i === 0 && k === n - 1) continue;
      let aj = -1, bj = -1;
      for (let j = i + 1; j < k; j++) { const a = tri(P[i], P[j], P[k]); if (a > aj) { aj = a; bj = j; } }
      let al = -1, bl = -1;
      for (let l = k + 1; l < i + n; l++) { const ll = l % n; const a = tri(P[k], P[ll], P[i]); if (a > al) { al = a; bl = ll; } }
      if (bj < 0 || bl < 0) continue;
      if (aj + al > best) { best = aj + al; pick = [i, bj, k, bl]; }
    }
  }
  return pick ? pick.map((x) => P[x]) : null;
}

/** Order four points as top-left, top-right, bottom-right, bottom-left. */
export function orderCorners(q) {
  const cx = q.reduce((s, p) => s + p[0], 0) / 4;
  const cy = q.reduce((s, p) => s + p[1], 0) / 4;
  const sorted = q.slice().sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  let first = 0, min = Infinity;
  sorted.forEach((p, i) => { if (p[0] + p[1] < min) { min = p[0] + p[1]; first = i; } });
  return [0, 1, 2, 3].map((k) => sorted[(first + k) % 4]);
}

export function polyArea(q) {
  let a = 0;
  for (let i = 0; i < q.length; i++) {
    const p = q[i], n = q[(i + 1) % q.length];
    a += p[0] * n[1] - n[0] * p[1];
  }
  return Math.abs(a) / 2;
}

/** Convex, and every interior angle between ~20° and ~160°. Works in any units. */
export function isSaneQuad(q) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    const cr = cross(a, b, c);
    if (Math.abs(cr) < 1e-9) return false;
    const sg = Math.sign(cr);
    if (sign && sg !== sign) return false;
    sign = sg;
    const v1 = [a[0] - b[0], a[1] - b[1]], v2 = [c[0] - b[0], c[1] - b[1]];
    const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / ((Math.hypot(...v1) * Math.hypot(...v2)) || 1);
    const ang = Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
    if (ang < 20 || ang > 160) return false;
  }
  return true;
}

// ---------- image ops on small float/byte buffers ----------

function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  const win = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let acc = 0;
    for (let x = -r; x <= r; x++) acc += src[row + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = acc / win;
      acc += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc / win;
      acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
    }
  }
  return out;
}

function sobel(L, w, h) {
  const G = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = -L[i - w - 1] - 2 * L[i - 1] - L[i + w - 1] + L[i - w + 1] + 2 * L[i + 1] + L[i + w + 1];
      const gy = -L[i - w - 1] - 2 * L[i - w] - L[i - w + 1] + L[i + w - 1] + 2 * L[i + w] + L[i + w + 1];
      G[i] = Math.sqrt(gx * gx + gy * gy) / 4;
    }
  }
  return G;
}

function otsu(vals) {
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < vals.length; i++) { const v = vals[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
  if (mx - mn < 1e-6) return mn;
  const bins = 256, hist = new Float64Array(bins);
  const sc = (bins - 1) / (mx - mn);
  for (let i = 0; i < vals.length; i++) hist[Math.round((vals[i] - mn) * sc)]++;
  const total = vals.length;
  let sum = 0;
  for (let i = 0; i < bins; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, th = 0;
  for (let i = 0; i < bins; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; th = i; }
  }
  return mn + (th + 0.5) / sc;
}

function erode(m, w, h, r) { return morph(m, w, h, r, true); }
function dilate(m, w, h, r) { return morph(m, w, h, r, false); }

function morph(m, w, h, r, isErode) {
  // separable square structuring element
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = isErode ? 1 : 0;
      for (let k = -r; k <= r; k++) {
        const xx = x + k;
        const s = xx < 0 || xx >= w ? (isErode ? 0 : 0) : m[y * w + xx];
        if (isErode ? !s : s) { v = isErode ? 0 : 1; break; }
      }
      tmp[y * w + x] = v;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = isErode ? 1 : 0;
      for (let k = -r; k <= r; k++) {
        const yy = y + k;
        const s = yy < 0 || yy >= h ? 0 : tmp[yy * w + x];
        if (isErode ? !s : s) { v = isErode ? 0 : 1; break; }
      }
      out[y * w + x] = v;
    }
  }
  return out;
}

function open(m, w, h) { return dilate(erode(m, w, h, 1), w, h, 1); }
function close(m, w, h, r) { return erode(dilate(m, w, h, r), w, h, r); }
