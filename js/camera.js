// Live camera with continuous page detection.
import { detectQuad } from './detect.js';
import { makeCanvas } from './util.js';

const DETECT_EVERY = 110;   // ms between detections
const STABLE_MS = 1300;     // how long the page must hold still for auto-capture
const STILL = 0.022;        // max corner drift (fraction of frame) that still counts as still
const LOSE_AFTER = 4;       // missed detections before the outline disappears

export class Camera {
  static supported() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) && window.isSecureContext;
  }

  constructor({ video, overlay, onStatus }) {
    this.video = video;
    this.overlay = overlay;
    this.onStatus = onStatus || (() => {});
    this.target = null;     // latest detected quad (normalized)
    this.shown = null;      // smoothed quad being drawn
    this.misses = 0;
    this.stableSince = 0;
    this.last = 0;
    this.running = false;
    this.loop = this.loop.bind(this);
  }

  async start() {
    const attempts = [
      { facingMode: { ideal: 'environment' }, width: { ideal: 4096 }, height: { ideal: 3072 } },
      { facingMode: { ideal: 'environment' } },
      true,
    ];
    let err;
    for (const video of attempts) {
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
        break;
      } catch (e) {
        err = e;
        if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) throw e;
      }
    }
    if (!this.stream) throw err || new Error('No camera');
    if (this.stopped) { this.stream.getTracks().forEach((t) => t.stop()); this.stream = null; throw new Error('stopped'); }
    this.video.srcObject = this.stream;
    this.video.setAttribute('playsinline', '');
    this.video.muted = true;
    try { await this.video.play(); } catch (_) {}
    if (this.video.readyState < 2) {
      await new Promise((res) => this.video.addEventListener('loadeddata', res, { once: true }));
    }
    if (this.stopped || !this.stream) throw new Error('stopped');
    this.track = this.stream.getVideoTracks()[0];
    const caps = (this.track.getCapabilities && this.track.getCapabilities()) || {};
    this.hasTorch = !!caps.torch;
    this.running = true;
    this.raf = requestAnimationFrame(this.loop);
  }

  stop() {
    this.stopped = true;
    this.running = false;
    cancelAnimationFrame(this.raf);
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
  }

  async setTorch(on) {
    if (!this.track) return false;
    try { await this.track.applyConstraints({ advanced: [{ torch: !!on }] }); return true; } catch (_) { return false; }
  }

  loop(now) {
    if (!this.running) return;
    const v = this.video;
    if (now - this.last > DETECT_EVERY && v.readyState >= 2 && v.videoWidth) {
      this.last = now;
      let q = null;
      try { q = detectQuad(v, v.videoWidth, v.videoHeight, { coarse: 200, refine: 0 }); } catch (_) {}
      this.update(q, now);
    }
    this.draw();
    this.raf = requestAnimationFrame(this.loop);
  }

  update(q, now) {
    if (q) {
      this.misses = 0;
      const drift = this.target ? Math.max(...q.map((p, i) => Math.hypot(p[0] - this.target[i][0], p[1] - this.target[i][1]))) : 1;
      if (drift > STILL || !this.stableSince) this.stableSince = now;
      this.target = q;
      if (!this.shown) this.shown = q.map((p) => [...p]);
    } else if (++this.misses >= LOSE_AFTER) {
      this.target = null;
      this.stableSince = 0;
    }
    const stability = this.target && this.stableSince ? Math.min(1, (now - this.stableSince) / STABLE_MS) : 0;
    this.onStatus({ found: !!this.target, stability });
  }

  /** Map normalized video coordinates onto the overlay (video uses object-fit: cover). */
  mapper() {
    const r = this.overlay.getBoundingClientRect();
    const vw = this.video.videoWidth || 1, vh = this.video.videoHeight || 1;
    const s = Math.max(r.width / vw, r.height / vh);
    const ox = (r.width - vw * s) / 2, oy = (r.height - vh * s) / 2;
    return { r, map: ([x, y]) => [ox + x * vw * s, oy + y * vh * s] };
  }

  draw() {
    const cv = this.overlay;
    const { r, map } = this.mapper();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = Math.round(r.width * dpr), H = Math.round(r.height * dpr);
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, r.width, r.height);

    if (this.target) {
      if (!this.shown) this.shown = this.target.map((p) => [...p]);
      this.shown = this.shown.map((p, i) => [p[0] + (this.target[i][0] - p[0]) * 0.35, p[1] + (this.target[i][1] - p[1]) * 0.35]);
      this.alpha = Math.min(1, (this.alpha || 0) + 0.15);
    } else {
      this.alpha = Math.max(0, (this.alpha || 0) - 0.12);
      if (!this.alpha) this.shown = null;
    }
    if (!this.shown || !this.alpha) return;

    const pts = this.shown.map(map);
    ctx.globalAlpha = this.alpha;
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.fillStyle = 'rgba(255, 98, 54, 0.14)';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.stroke();

    // crop-mark brackets on each corner
    ctx.lineWidth = 3.5;
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#FF6236';
    for (let i = 0; i < 4; i++) {
      const p = pts[i], a = pts[(i + 3) % 4], b = pts[(i + 1) % 4];
      const arm = (q) => {
        const dx = q[0] - p[0], dy = q[1] - p[1], l = Math.hypot(dx, dy) || 1;
        const k = Math.min(26, l * 0.25);
        return [p[0] + (dx / l) * k, p[1] + (dy / l) * k];
      };
      const A = arm(a), B = arm(b);
      ctx.beginPath();
      ctx.moveTo(A[0], A[1]); ctx.lineTo(p[0], p[1]); ctx.lineTo(B[0], B[1]);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  /** Grab the current frame at full resolution. */
  grab() {
    const v = this.video;
    const c = makeCanvas(v.videoWidth, v.videoHeight);
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    return { canvas: c, corners: this.target ? this.target.map((p) => [...p]) : null };
  }
}
