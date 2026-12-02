// Interactive corner editor with an edge-drag mode and a magnifying loupe.
import { clamp } from './util.js';
import { isSaneQuad } from './detect.js';

const ACCENT = '#FF6236';
const BAD = '#FF3B30';
const PAD = 30;
const LOUPE = 118;
const ZOOM = 2.6;

export class CropEditor {
  constructor(host, { image, corners, onChange }) {
    this.host = host;
    this.onChange = onChange || (() => {});
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'crop-canvas';
    this.loupe = document.createElement('canvas');
    this.loupe.className = 'loupe';
    host.append(this.canvas, this.loupe);
    this.active = null;
    this.setImage(image, corners, false);

    this.ro = new ResizeObserver(() => this.layout());
    this.ro.observe(host);

    this.canvas.addEventListener('pointerdown', (e) => this.down(e));
    this.canvas.addEventListener('pointermove', (e) => this.move(e));
    this.canvas.addEventListener('pointerup', (e) => this.up(e));
    this.canvas.addEventListener('pointercancel', (e) => this.up(e));
    this.canvas.addEventListener('pointerleave', () => { if (!this.active) this.setHover(null); });
  }

  setImage(image, corners, relayout = true) {
    this.image = image;
    this.corners = corners.map((p) => [...p]);
    this.valid = isSaneQuad(this.corners);
    if (relayout) this.layout();
  }

  setCorners(corners) {
    this.corners = corners.map((p) => [...p]);
    this.valid = isSaneQuad(this.corners);
    this.draw();
    this.onChange(this.corners, this.valid);
  }

  destroy() {
    this.ro.disconnect();
    this.canvas.remove();
    this.loupe.remove();
  }

  layout() {
    const r = this.host.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const dpr = Math.min(2.5, window.devicePixelRatio || 1);
    this.dpr = dpr;
    this.cw = r.width; this.ch = r.height;
    this.canvas.width = Math.round(r.width * dpr);
    this.canvas.height = Math.round(r.height * dpr);
    this.canvas.style.width = r.width + 'px';
    this.canvas.style.height = r.height + 'px';
    this.loupe.width = this.loupe.height = Math.round(LOUPE * dpr);
    const iw = this.image.width, ih = this.image.height;
    const s = Math.min((r.width - PAD * 2) / iw, (r.height - PAD * 2) / ih);
    this.fit = { s, x: (r.width - iw * s) / 2, y: (r.height - ih * s) / 2, w: iw * s, h: ih * s };
    this.draw();
  }

  toScreen([nx, ny]) { const f = this.fit; return [f.x + nx * f.w, f.y + ny * f.h]; }

  draw() {
    if (!this.fit) return;
    const { canvas, dpr, fit } = this;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.cw, this.ch);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.image, fit.x, fit.y, fit.w, fit.h);

    const pts = this.corners.map((p) => this.toScreen(p));
    // shade everything outside the page
    ctx.save();
    ctx.beginPath();
    ctx.rect(fit.x, fit.y, fit.w, fit.h);
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 3; i >= 1; i--) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
    ctx.fillStyle = 'rgba(8, 8, 6, 0.58)';
    ctx.fill('evenodd');
    ctx.restore();

    const color = this.valid ? ACCENT : BAD;
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.lineWidth = 2;
    ctx.strokeStyle = color;
    ctx.stroke();

    // edge handles: short bars along each side
    for (let i = 0; i < 4; i++) {
      const a = pts[i], b = pts[(i + 1) % 4];
      const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
      const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
      const on = this.active?.type === 'edge' && this.active.i === i || this.hover?.type === 'edge' && this.hover.i === i;
      ctx.save();
      ctx.translate(mx, my);
      ctx.rotate(ang);
      ctx.fillStyle = on ? color : '#fff';
      ctx.shadowColor = 'rgba(0,0,0,.35)';
      ctx.shadowBlur = 6;
      roundRect(ctx, -13, -3.5, 26, 7, 3.5);
      ctx.fill();
      ctx.restore();
    }

    // corner handles
    pts.forEach(([x, y], i) => {
      const on = this.active?.type === 'corner' && this.active.i === i || this.hover?.type === 'corner' && this.hover.i === i;
      ctx.beginPath();
      ctx.arc(x, y, on ? 13 : 10.5, 0, Math.PI * 2);
      ctx.fillStyle = on ? 'rgba(255, 98, 54, .28)' : 'rgba(255,255,255,.16)';
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = on ? color : '#fff';
      ctx.stroke();
    });
  }

  local(e) {
    const r = this.canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  hit([x, y]) {
    const pts = this.corners.map((p) => this.toScreen(p));
    const R = 30;
    let best = null, bd = R;
    pts.forEach((p, i) => { const d = Math.hypot(p[0] - x, p[1] - y); if (d < bd) { bd = d; best = { type: 'corner', i }; } });
    if (best) return best;
    for (let i = 0; i < 4; i++) {
      const a = pts[i], b = pts[(i + 1) % 4];
      const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const d = Math.hypot(m[0] - x, m[1] - y);
      if (d < 26 && d < bd) { bd = d; best = { type: 'edge', i }; }
    }
    return best;
  }

  setHover(h) {
    const k = (v) => (v ? v.type + v.i : '');
    if (k(h) === k(this.hover)) return;
    this.hover = h;
    this.canvas.style.cursor = h ? (h.type === 'corner' ? 'grab' : 'move') : 'default';
    this.draw();
  }

  down(e) {
    const p = this.local(e);
    const h = this.hit(p);
    if (!h) return;
    e.preventDefault();
    this.canvas.setPointerCapture(e.pointerId);
    this.active = { ...h, start: p, orig: this.corners.map((c) => [...c]), id: e.pointerId };
    this.canvas.style.cursor = 'grabbing';
    this.draw();
    this.showLoupe();
  }

  move(e) {
    const p = this.local(e);
    if (!this.active) { if (e.pointerType === 'mouse') this.setHover(this.hit(p)); return; }
    if (e.pointerId !== this.active.id) return;
    const { fit } = this;
    const dx = (p[0] - this.active.start[0]) / fit.w;
    const dy = (p[1] - this.active.start[1]) / fit.h;
    const c = this.active.orig.map((q) => [...q]);
    if (this.active.type === 'corner') {
      const i = this.active.i;
      c[i] = [clamp(c[i][0] + dx, 0, 1), clamp(c[i][1] + dy, 0, 1)];
    } else {
      // move the side along its normal (in screen space), keeping its direction
      const i = this.active.i, j = (i + 1) % 4;
      const a = this.toScreen(this.active.orig[i]), b = this.toScreen(this.active.orig[j]);
      let nx = -(b[1] - a[1]), ny = b[0] - a[0];
      const len = Math.hypot(nx, ny) || 1; nx /= len; ny /= len;
      const k = (p[0] - this.active.start[0]) * nx + (p[1] - this.active.start[1]) * ny;
      const ox = (k * nx) / fit.w, oy = (k * ny) / fit.h;
      c[i] = [clamp(c[i][0] + ox, 0, 1), clamp(c[i][1] + oy, 0, 1)];
      c[j] = [clamp(c[j][0] + ox, 0, 1), clamp(c[j][1] + oy, 0, 1)];
    }
    this.corners = c;
    this.valid = isSaneQuad(c);
    this.draw();
    this.showLoupe();
    this.onChange(this.corners, this.valid);
  }

  up(e) {
    if (!this.active || e.pointerId !== this.active.id) return;
    this.active = null;
    this.canvas.style.cursor = 'grab';
    this.loupe.classList.remove('on');
    this.draw();
  }

  showLoupe() {
    const a = this.active;
    if (!a) return;
    // the point being placed: the corner, or the middle of the dragged side
    let focus;
    if (a.type === 'corner') focus = this.corners[a.i];
    else { const p = this.corners[a.i], q = this.corners[(a.i + 1) % 4]; focus = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]; }
    const [sx, sy] = this.toScreen(focus);
    const left = sx < this.cw / 2 && sy < LOUPE + 40 ? this.cw - LOUPE - 14 : 14;
    this.loupe.style.left = left + 'px';
    this.loupe.style.top = '14px';
    this.loupe.classList.add('on');

    const ctx = this.loupe.getContext('2d');
    const dpr = this.dpr, R = LOUPE / 2;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, LOUPE, LOUPE);
    ctx.save();
    ctx.beginPath();
    ctx.arc(R, R, R, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = '#111';
    ctx.fillRect(0, 0, LOUPE, LOUPE);
    const s = this.fit.s * ZOOM;
    const ix = focus[0] * this.image.width, iy = focus[1] * this.image.height;
    ctx.translate(R - ix * s, R - iy * s);
    ctx.scale(s, s);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.image, 0, 0);
    ctx.beginPath();
    this.corners.forEach(([x, y], i) => {
      const px = x * this.image.width, py = y * this.image.height;
      i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
    });
    ctx.closePath();
    ctx.lineWidth = 1.6 / s;
    ctx.strokeStyle = this.valid ? ACCENT : BAD;
    ctx.stroke();
    ctx.restore();
    // crosshair
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(R - 8, R); ctx.lineTo(R + 8, R);
    ctx.moveTo(R, R - 8); ctx.lineTo(R, R + 8);
    ctx.stroke();
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
