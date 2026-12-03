// Tiny, dependency-free writers for PDF (JPEG pages) and ZIP (stored files).
import { pdfSecurity, hex } from './crypt.js';

const enc = new TextEncoder();

/** PDF text string bytes that survive any characters: UTF-16BE with a BOM. */
function textBytes(s) {
  const out = [0xfe, 0xff];
  for (const ch of String(s)) {
    let cp = ch.codePointAt(0);
    if (cp > 0xffff) {
      const v = cp - 0x10000;
      const hi = 0xd800 + (v >> 10), lo = 0xdc00 + (v & 0x3ff);
      out.push(hi >> 8, hi & 255, lo >> 8, lo & 255);
    } else out.push(cp >> 8, cp & 255);
  }
  return new Uint8Array(out);
}

function pdfDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return enc.encode(`D:${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`);
}

const num = (n) => (Math.round(n * 100) / 100).toString();

/**
 * pages: [{ width, height, items: [{ jpeg: Uint8Array, iw, ih, x, y, w, h }] }]
 * Coordinates are PDF points with the origin at the bottom-left.
 * With a password the file is encrypted (AES-128) and needs it to open.
 */
export async function buildPdf(pages, { title = 'Scan', author = '', password = '' } = {}) {
  const chunks = [];
  let offset = 0;
  const offsets = [];
  const push = (data) => {
    const u = typeof data === 'string' ? enc.encode(data) : data;
    chunks.push(u);
    offset += u.length;
  };
  const sec = password ? await pdfSecurity(password) : null;
  const str = async (id, bytes) => `<${hex(sec ? await sec.encrypt(id, bytes) : bytes)}>`;
  const stream = async (id, bytes) => (sec ? sec.encrypt(id, bytes) : bytes);

  // object ids: 1 catalog, 2 page tree, 3 info, then per page: page, content, images...
  // the same image placed several times (a sheet of ID photos) is stored once
  let next = 4;
  const seen = new Map();
  const plan = pages.map((p) => {
    const pid = next++, cid = next++;
    const imgs = p.items.map((it) => {
      let id = seen.get(it.jpeg);
      const fresh = !id;
      if (fresh) { id = next++; seen.set(it.jpeg, id); }
      return { id, fresh };
    });
    return { p, pid, cid, imgs };
  });
  const encId = sec ? next++ : 0;

  push('%PDF-1.6\n%âãÏÓ\n');

  const begin = (id) => { offsets[id] = offset; push(`${id} 0 obj\n`); };
  const end = () => push('\nendobj\n');

  begin(1); push('<< /Type /Catalog /Pages 2 0 R >>'); end();
  begin(2); push(`<< /Type /Pages /Kids [${plan.map((x) => x.pid + ' 0 R').join(' ')}] /Count ${plan.length} >>`); end();
  const info = `<< /Title ${await str(3, textBytes(title))} /Producer ${await str(3, textBytes('Wonline Scanner'))} ` +
    `/Creator ${await str(3, textBytes('Wonline Scanner'))}` +
    (author ? ` /Author ${await str(3, textBytes(author))}` : '') + ` /CreationDate ${await str(3, pdfDate())} >>`;
  begin(3); push(info); end();

  for (const { p, pid, cid, imgs } of plan) {
    const xo = imgs.map(({ id }, k) => `/Im${k} ${id} 0 R`).join(' ');
    begin(pid);
    push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(p.width)} ${num(p.height)}] ` +
      `/Resources << /XObject << ${xo} >> /ProcSet [/PDF /ImageC /ImageB] >> /Contents ${cid} 0 R >>`);
    end();

    const content = await stream(cid, enc.encode(p.items.map((it, k) =>
      `q ${num(it.w)} 0 0 ${num(it.h)} ${num(it.x)} ${num(it.y)} cm /Im${k} Do Q`).join('\n')));
    begin(cid);
    push(`<< /Length ${content.length} >>\nstream\n`);
    push(content);
    push('\nendstream');
    end();

    for (let k = 0; k < p.items.length; k++) {
      const it = p.items[k];
      if (!imgs[k].fresh) continue;
      const data = await stream(imgs[k].id, it.jpeg);
      begin(imgs[k].id);
      push(`<< /Type /XObject /Subtype /Image /Width ${it.iw} /Height ${it.ih} /ColorSpace /DeviceRGB ` +
        `/BitsPerComponent 8 /Filter /DCTDecode /Length ${data.length} >>\nstream\n`);
      push(data);
      push('\nendstream');
      end();
    }
  }

  if (sec) { begin(encId); push(sec.dict); end(); }

  const xref = offset;
  let x = `xref\n0 ${next}\n0000000000 65535 f \n`;
  for (let i = 1; i < next; i++) x += String(offsets[i] || 0).padStart(10, '0') + ' 00000 n \n';
  push(x);
  const id = sec ? sec.id : crypto.getRandomValues(new Uint8Array(16));
  push(`trailer\n<< /Size ${next} /Root 1 0 R /Info 3 0 R /ID [<${hex(id)}> <${hex(id)}>]${sec ? ` /Encrypt ${encId} 0 R` : ''} >>\n` +
    `startxref\n${xref}\n%%EOF\n`);

  return new Blob(chunks, { type: 'application/pdf' });
}

// ---------- ZIP (store only: JPEGs don't compress anyway) ----------

let CRC_TABLE;
function crc32(u8) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** files: [{ name, data: Uint8Array }] */
export function buildZip(files) {
  const parts = [], central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();

  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const size = f.data.length;

    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);
    lh.setUint16(6, 0x0800, true); // UTF-8 names
    lh.setUint16(8, 0, true);
    lh.setUint16(10, dosTime, true);
    lh.setUint16(12, dosDate, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, size, true);
    lh.setUint32(22, size, true);
    lh.setUint16(26, name.length, true);
    lh.setUint16(28, 0, true);
    parts.push(new Uint8Array(lh.buffer), name, f.data);

    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, 0, true);
    ch.setUint16(12, dosTime, true);
    ch.setUint16(14, dosDate, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, size, true);
    ch.setUint32(24, size, true);
    ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);

    offset += 30 + name.length + size;
  }
  const cdSize = central.reduce((s, u) => s + u.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
}
