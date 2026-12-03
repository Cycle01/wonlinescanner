// ID and passport photos: framing at official sizes, an optional plain background,
// and print sheets. The background is separated by MediaPipe's selfie segmenter
// (Apache-2.0), downloaded the first time it is needed; the photo stays on the device.
import { makeCanvas, rctx, release } from './util.js';

export const ID_SIZES = [
  { id: 'eu', label: '35 × 45 mm', note: 'Passport, most countries', w: 35, h: 45, crown: 0.07, chin: 0.80 },
  { id: 'us', label: '2 × 2 in', note: 'US passport & visa', w: 50.8, h: 50.8, crown: 0.12, chin: 0.72 },
  { id: 'cn', label: '33 × 48 mm', note: 'China visa', w: 33, h: 48, crown: 0.08, chin: 0.72 },
  { id: 'ca', label: '50 × 70 mm', note: 'Canada passport', w: 50, h: 70, crown: 0.14, chin: 0.62 },
];

export const ID_BACKS = [
  ['keep', 'As shot', null],
  ['white', 'White', '#ffffff'],
  ['grey', 'Light grey', '#e6e6e3'],
  ['blue', 'Blue', '#4a8fd8'],
  ['red', 'Red', '#d23b2e'],
];

const MP = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const MODEL = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite';
let segmenter = null;

function loadSegmenter() {
  if (!segmenter) {
    segmenter = (async () => {
      const { FilesetResolver, ImageSegmenter } = await import(MP + '/vision_bundle.mjs');
      const files = await FilesetResolver.forVisionTasks(MP + '/wasm');
      return ImageSegmenter.createFromOptions(files, {
        baseOptions: { modelAssetPath: MODEL, delegate: 'CPU' },
        runningMode: 'IMAGE', outputCategoryMask: false, outputConfidenceMasks: true,
      });
    })();
    segmenter.catch(() => { segmenter = null; });
  }
  return segmenter;
}

/**
 * A soft alpha mask of the person in the photo (a canvas, any size: draw it stretched
 * over the photo). Throws if the segmenter can't be downloaded.
 */
export async function personMask(img) {
  let seg;
  try { seg = await loadSegmenter(); }
  catch (_) { throw new Error('Background removal could not be downloaded. Check your connection and try again.'); }
  const scale = Math.min(1, 1024 / Math.max(img.width, img.height));
  const small = makeCanvas(Math.round(img.width * scale), Math.round(img.height * scale));
  small.getContext('2d').drawImage(img, 0, 0, small.width, small.height);
  const res = seg.segment(small);
  const masks = res.confidenceMasks || [];
  const m = masks[masks.length > 1 ? 1 : 0];
  if (!m) { res.close && res.close(); release(small); throw new Error('Couldn’t find a person in this photo.'); }
  const w = m.width, h = m.height;
  const conf = m.getAsFloat32Array().slice();
  res.close && res.close();
  release(small);

  // whichever way round the model reports it, the person is in the middle, not on the edges
  let mid = 0, midN = 0, edge = 0, edgeN = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = conf[y * w + x];
    if (x > w * 0.35 && x < w * 0.65 && y > h * 0.3 && y < h * 0.7) { mid += v; midN++; }
    else if (x < w * 0.06 || x > w * 0.94 || y < h * 0.04) { edge += v; edgeN++; }
  }
  const invert = mid / Math.max(1, midN) < edge / Math.max(1, edgeN);

  const out = makeCanvas(w, h);
  const ctx = rctx(out);
  const id = ctx.createImageData(w, h);
  let any = 0;
  for (let i = 0; i < w * h; i++) {
    let v = invert ? 1 - conf[i] : conf[i];
    v = Math.min(1, Math.max(0, (v - 0.3) / 0.4));
    id.data[i * 4] = id.data[i * 4 + 1] = id.data[i * 4 + 2] = 255;
    id.data[i * 4 + 3] = Math.round(v * 255);
    if (v > 0.5) any++;
  }
  if (any < w * h * 0.02) { release(out); throw new Error('Couldn’t find a person in this photo.'); }
  ctx.putImageData(id, 0, 0);
  return out;
}

/** The scale at which the photo just covers a W x H frame. */
export const coverScale = (img, W, H) => Math.max(W / img.width, H / img.height);

/** Keep the photo covering the frame: clamp zoom and centre. */
export function clampView(st, W, H) {
  st.zoom = Math.min(6, Math.max(1, st.zoom));
  const s = coverScale(st.img, W, H) * st.zoom;
  const hw = W / (2 * s), hh = H / (2 * s);
  st.cx = Math.min(st.img.width - hw, Math.max(hw, st.cx));
  st.cy = Math.min(st.img.height - hh, Math.max(hh, st.cy));
}

/** Draw the framed photo (with its new background, if any) at W x H pixels. */
export function composeId(st, W, H, into = null) {
  const out = into || makeCanvas(W, H);
  if (out.width !== W) out.width = W;
  if (out.height !== H) out.height = H;
  const ctx = out.getContext('2d');
  const s = coverScale(st.img, W, H) * st.zoom;
  const tx = W / 2 - st.cx * s, ty = H / 2 - st.cy * s;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.imageSmoothingQuality = 'high';
  const back = ID_BACKS.find((b) => b[0] === st.bg);
  if (!back || !back[2] || !st.mask) {
    ctx.setTransform(s, 0, 0, s, tx, ty);
    ctx.drawImage(st.img, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    return out;
  }
  ctx.fillStyle = back[2];
  ctx.fillRect(0, 0, W, H);
  const person = makeCanvas(W, H);
  const p = person.getContext('2d');
  p.imageSmoothingQuality = 'high';
  p.setTransform(s, 0, 0, s, tx, ty);
  p.drawImage(st.img, 0, 0);
  p.globalCompositeOperation = 'destination-in';
  p.drawImage(st.mask, 0, 0, st.img.width, st.img.height);
  ctx.drawImage(person, 0, 0);
  release(person);
  return out;
}

const mmToPx = (mm, dpi) => Math.round((mm / 25.4) * dpi);

/** One photo at print resolution. */
export function idPhotoCanvas(st, size, dpi = 600) {
  return composeId(st, mmToPx(size.w, dpi), mmToPx(size.h, dpi));
}

/**
 * Copies laid out for printing with thin cut lines. paper: [width mm, height mm].
 * Returns { canvas, count }.
 */
export function printSheet(photo, size, paper = [152.4, 101.6], dpi = 300) {
  const W = mmToPx(paper[0], dpi), H = mmToPx(paper[1], dpi);
  const pw = mmToPx(size.w, dpi), ph = mmToPx(size.h, dpi);
  const gap = mmToPx(2.5, dpi), margin = mmToPx(4, dpi);
  const cols = Math.max(1, Math.floor((W - 2 * margin + gap) / (pw + gap)));
  const rows = Math.max(1, Math.floor((H - 2 * margin + gap) / (ph + gap)));
  const c = makeCanvas(W, H);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, W, H);
  const x0 = Math.round((W - (cols * pw + (cols - 1) * gap)) / 2);
  const y0 = Math.round((H - (rows * ph + (rows - 1) * gap)) / 2);
  ctx.imageSmoothingQuality = 'high';
  ctx.strokeStyle = '#c9c6bf';
  ctx.lineWidth = 1;
  for (let r = 0; r < rows; r++) for (let k = 0; k < cols; k++) {
    const x = x0 + k * (pw + gap), y = y0 + r * (ph + gap);
    ctx.drawImage(photo, x, y, pw, ph);
    ctx.strokeRect(x - 0.5, y - 0.5, pw + 1, ph + 1);
  }
  return { canvas: c, count: rows * cols };
}

/** Positions (PDF points, origin bottom-left) for copies on an A4 page. */
export function a4Layout(size) {
  const PT = 72 / 25.4;
  const W = 210, H = 297, gap = 3, margin = 12;
  const cols = Math.max(1, Math.floor((W - 2 * margin + gap) / (size.w + gap)));
  const rows = Math.max(1, Math.floor((H - 2 * margin + gap) / (size.h + gap)));
  const x0 = (W - (cols * size.w + (cols - 1) * gap)) / 2;
  const top = margin;
  const out = [];
  for (let r = 0; r < rows; r++) for (let k = 0; k < cols; k++) {
    const x = x0 + k * (size.w + gap), y = top + r * (size.h + gap);
    out.push({ x: x * PT, y: (H - y - size.h) * PT, w: size.w * PT, h: size.h * PT });
  }
  return { width: W * PT, height: H * PT, slots: out };
}
