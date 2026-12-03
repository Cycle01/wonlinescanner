// Opening PDFs. The reader (Mozilla's pdf.js, Apache-2.0) is downloaded the first time a
// PDF is imported and cached after that; the file itself never leaves the device.
import { makeCanvas } from './util.js';

const BASE = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/';
let lib = null;

function load() {
  if (!lib) {
    lib = import(BASE + 'pdf.min.mjs').then((m) => {
      m.GlobalWorkerOptions.workerSrc = BASE + 'pdf.worker.min.mjs';
      return m;
    });
    lib.catch(() => { lib = null; });
  }
  return lib;
}

/** Text runs as boxes in canvas pixels, grouped into lines by their baseline. */
function textBoxes(items, vp, scale) {
  const boxes = [];
  for (const it of items) {
    const str = (it.str || '').trim();
    if (!str || !it.transform) continue;
    const [a, b, , , e, f] = it.transform;
    const [x, y] = vp.convertToViewportPoint(e, f);
    const h = Math.max(1, Math.hypot(a, b) * scale);
    boxes.push({ text: str, x0: x, y0: y - h, x1: x + Math.max(1, (it.width || 0) * scale), y1: y, h });
  }
  boxes.sort((p, q) => p.y1 - q.y1 || p.x0 - q.x0);
  let line = -1, base = -1e9;
  for (const w of boxes) {
    if (Math.abs(w.y1 - base) > w.h * 0.5) { line++; base = w.y1; }
    w.line = line;
  }
  return boxes;
}

export const isPdf = (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '');

/**
 * Open a PDF file. askPassword(retry) resolves to a password or null to give up.
 * Returns { pages, render(i, maxDim) -> { canvas, text, words }, close() }.
 */
export async function openPdf(file, askPassword) {
  let pdfjs;
  try { pdfjs = await load(); }
  catch (_) { throw new Error('The PDF reader could not be downloaded. Check your connection and try again.'); }
  const data = new Uint8Array(await file.arrayBuffer());
  const task = pdfjs.getDocument({ data, isEvalSupported: false });
  let cancelled = false;
  task.onPassword = async (update, reason) => {
    const pw = await askPassword(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD);
    if (pw == null) { cancelled = true; task.destroy(); } else update(pw);
  };
  let doc;
  try { doc = await task.promise; }
  catch (err) {
    if (cancelled) throw new Error('cancelled');
    throw new Error(/password/i.test(err.name || '') ? 'Wrong password.' : 'This PDF couldn’t be read.');
  }
  return {
    pages: doc.numPages,
    async render(i, maxDim = 2000) {
      const page = await doc.getPage(i + 1);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(4, maxDim / Math.max(base.width, base.height));
      const vp = page.getViewport({ scale });
      const canvas = makeCanvas(Math.round(vp.width), Math.round(vp.height));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      let text = '', words = [];
      try {
        const tc = await page.getTextContent();
        text = tc.items.map((it) => (it.str || '') + (it.hasEOL ? '\n' : ' ')).join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
        words = textBoxes(tc.items, vp, scale);
      } catch (_) {}
      page.cleanup();
      return { canvas, text, words };
    },
    close() { doc.destroy(); },
  };
}
