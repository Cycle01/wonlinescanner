// Text recognition. The engine (Tesseract.js, Apache-2.0) runs inside the browser and is
// only downloaded the first time someone asks for it. Images never leave the device.

const CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';

export const LANGS = [
  ['eng', 'English'],
  ['ron', 'Română'],
  ['spa', 'Español'],
  ['fra', 'Français'],
  ['deu', 'Deutsch'],
  ['ita', 'Italiano'],
  ['por', 'Português'],
  ['nld', 'Nederlands'],
  ['pol', 'Polski'],
  ['tur', 'Türkçe'],
  ['hun', 'Magyar'],
  ['ces', 'Čeština'],
  ['ukr', 'Українська'],
  ['rus', 'Русский'],
  ['ell', 'Ελληνικά'],
  ['ara', 'العربية'],
  ['hin', 'हिन्दी'],
  ['chi_sim', '中文 (简体)'],
  ['jpn', '日本語'],
  ['kor', '한국어'],
];

let loading = null;
function loadEngine() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!loading) {
    loading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = CDN;
      s.async = true;
      s.crossOrigin = 'anonymous';
      s.onload = () => resolve(window.Tesseract);
      s.onerror = () => { loading = null; s.remove(); reject(new Error('The text engine could not be downloaded. Check your connection and try again.')); };
      document.head.appendChild(s);
    });
  }
  return loading;
}

let worker = null, workerLang = '', report = () => {};

const STAGES = {
  'loading tesseract core': 'Loading engine',
  'initializing tesseract': 'Starting engine',
  'loading language traineddata': 'Loading language',
  'loading language traineddata (from cache)': 'Loading language',
  'initializing api': 'Starting engine',
  'recognizing text': 'Reading',
};

/** Word boxes in reading order, each tagged with the text line it belongs to. */
function collectWords(data) {
  const out = [];
  let line = 0;
  const take = (ws) => {
    for (const w of ws || []) {
      const t = (w.text || '').trim();
      if (t && w.bbox) out.push({ text: t, x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1, line });
    }
    line++;
  };
  for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) take(l.words);
  if (!out.length) for (const l of data.lines || []) take(l.words);
  return out;
}

/**
 * images: Blob[]; onProgress({ label, progress (0..1), page, pages })
 * Returns one string per image, or { text, words } per image when opts.words is set.
 */
export async function recognize(images, lang, onProgress = () => {}, opts = {}) {
  const T = await loadEngine();
  const pages = images.length;
  let page = 0;
  report = (m) => onProgress({ label: STAGES[m.status] || 'Working', progress: m.progress || 0, page, pages, status: m.status });
  if (!worker || workerLang !== lang) {
    if (worker) { try { await worker.terminate(); } catch (_) {} }
    worker = null;
    onProgress({ label: 'Loading engine', progress: 0, page, pages });
    worker = await T.createWorker(lang, 1, { logger: (m) => report(m) });
    workerLang = lang;
  }
  const out = [];
  for (page = 0; page < pages; page++) {
    onProgress({ label: 'Reading', progress: 0, page, pages, status: 'recognizing text' });
    const { data } = await worker.recognize(images[page], {}, opts.words ? { text: true, blocks: true } : undefined);
    const text = (data.text || '').replace(/\n{3,}/g, '\n\n').trim();
    out.push(opts.words ? { text, words: collectWords(data) } : text);
  }
  return out;
}

export async function shutdown() {
  if (worker) { try { await worker.terminate(); } catch (_) {} }
  worker = null; workerLang = '';
}
