// A pressure-feel signature pad: stroke width follows pen speed.

export class SignaturePad {
  constructor(canvas, { color = '#14130F', onChange } = {}) {
    this.canvas = canvas;
    this.color = color;
    this.onChange = onChange || (() => {});
    this.strokes = [];
    this.cur = null;
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas);
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    canvas.addEventListener('pointercancel', (e) => this.up(e));
    this.resize();
  }

  destroy() { this.ro.disconnect(); }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width) return;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    this.dpr = dpr;
    this.w = r.width; this.h = r.height;
    this.canvas.width = Math.round(r.width * dpr);
    this.canvas.height = Math.round(r.height * dpr);
    this.redraw();
  }

  isEmpty() { return !this.strokes.length; }

  clear() { this.strokes = []; this.redraw(); this.onChange(); }

  undo() { this.strokes.pop(); this.redraw(); this.onChange(); }

  setColor(c) { this.color = c; this.strokes.forEach((s) => (s.color = c)); this.redraw(); }

  pt(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height, t: e.timeStamp, p: e.pressure };
  }

  down(e) {
    e.preventDefault();
    this.canvas.setPointerCapture(e.pointerId);
    this.cur = { color: this.color, pts: [this.pt(e)] };
    this.strokes.push(this.cur);
    this.redraw();
  }

  move(e) {
    if (!this.cur) return;
    const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of events) this.cur.pts.push(this.pt(ev));
    this.redraw();
  }

  up() {
    if (!this.cur) return;
    this.cur = null;
    this.onChange();
  }

  redraw() {
    const ctx = this.canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    drawStrokes(ctx, this.strokes, this.w * this.dpr, this.h * this.dpr, this.dpr);
  }

  /** PNG with transparent background, cropped tight to the ink. */
  toTrimmedDataURL(scale = 2.5) {
    if (this.isEmpty()) return null;
    const W = Math.round(this.w * scale), H = Math.round(this.h * scale);
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    drawStrokes(ctx, this.strokes, W, H, scale);
    const d = ctx.getImageData(0, 0, W, H).data;
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (d[(y * W + x) * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    if (x1 < 0) return null;
    const pad = Math.round(6 * scale);
    x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad);
    x1 = Math.min(W - 1, x1 + pad); y1 = Math.min(H - 1, y1 + pad);
    const out = document.createElement('canvas');
    out.width = x1 - x0 + 1; out.height = y1 - y0 + 1;
    out.getContext('2d').drawImage(c, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
    return out.toDataURL('image/png');
  }
}

function drawStrokes(ctx, strokes, W, H, unit) {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const base = 2.6 * unit;
  for (const s of strokes) {
    const pts = s.pts;
    ctx.strokeStyle = ctx.fillStyle = s.color;
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0].x * W, pts[0].y * H, base * 0.6, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    let width = base;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const dx = (b.x - a.x) * W, dy = (b.y - a.y) * H;
      const dt = Math.max(1, b.t - a.t);
      const speed = Math.hypot(dx, dy) / unit / dt; // css px per ms
      const target = Math.max(base * 0.45, Math.min(base * 1.25, base * (1.3 - speed * 0.35)));
      width = width * 0.7 + target * 0.3;
      ctx.lineWidth = width;
      const prev = pts[i - 2] || a;
      const m1 = [((prev.x + a.x) / 2) * W, ((prev.y + a.y) / 2) * H];
      const m2 = [((a.x + b.x) / 2) * W, ((a.y + b.y) / 2) * H];
      ctx.beginPath();
      ctx.moveTo(m1[0], m1[1]);
      ctx.quadraticCurveTo(a.x * W, a.y * H, m2[0], m2[1]);
      ctx.stroke();
    }
  }
}
