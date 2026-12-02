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

/**
 * images: Blob[]; onProgress({ label, progress (0..1), page, pages })
 * Returns an array of strings, one per image.
 */
export async function recognize(images, lang, onProgress = () => {}) {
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
    const { data } = await worker.recognize(images[page]);
    out.push((data.text || '').replace(/\n{3,}/g, '\n\n').trim());
  }
  return out;
}

export async function shutdown() {
  if (worker) { try { await worker.terminate(); } catch (_) {} }
  worker = null; workerLang = '';
}
