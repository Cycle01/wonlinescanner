// Password protection for exported PDFs: the PDF "Standard" security handler,
// revision 4 with AES-128 (readable by every current PDF viewer). MD5 and RC4 are
// needed by the key derivation the format prescribes; AES itself comes from WebCrypto.

const S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
const K = new Int32Array(64).map((_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);

export function md5(bytes) {
  const n = bytes.length;
  const blocks = ((n + 8) >>> 6) + 1;
  const buf = new Uint8Array(blocks * 64);
  buf.set(bytes);
  buf[n] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(blocks * 64 - 8, (n * 8) >>> 0, true);
  dv.setUint32(blocks * 64 - 4, Math.floor(n / 0x20000000), true);
  let a0 = 0x67452301, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476;
  const M = new Int32Array(16);
  for (let off = 0; off < buf.length; off += 64) {
    for (let j = 0; j < 16; j++) M[j] = dv.getInt32(off + j * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; }
      else { F = C ^ (B | ~D); g = (7 * i) & 15; }
      F = (F + A + K[i] + M[g]) | 0;
      A = D; D = C; C = B;
      B = (B + ((F << S[i]) | (F >>> (32 - S[i])))) | 0;
    }
    a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
  }
  const out = new Uint8Array(16);
  const ov = new DataView(out.buffer);
  ov.setInt32(0, a0, true); ov.setInt32(4, b0, true); ov.setInt32(8, c0, true); ov.setInt32(12, d0, true);
  return out;
}

function rc4(key, data) {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    const t = s[i]; s[i] = s[j]; s[j] = t;
  }
  const out = new Uint8Array(data.length);
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    const t = s[i]; s[i] = s[j]; s[j] = t;
    out[k] = data[k] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

const PAD = new Uint8Array([0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a]);

/** Passwords are Latin-1 in this revision; anything outside it becomes '?'. */
function padPassword(pw) {
  const b = new Uint8Array(32);
  const chars = [...String(pw)].slice(0, 32).map((c) => { const v = c.codePointAt(0); return v < 256 ? v : 63; });
  b.set(chars);
  b.set(PAD.subarray(0, 32 - chars.length), chars.length);
  return b;
}

const xorKey = (key, i) => key.map((v) => v ^ i);
export const hex = (u8) => [...u8].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));

/**
 * Prepare encryption for one PDF. Every permission is granted; the password only
 * guards opening the file.
 */
export async function pdfSecurity(userPassword) {
  const id = randomBytes(16);
  const P = -4;
  const ownerPassword = hex(randomBytes(12));

  // O entry (algorithm 3)
  let h = md5(padPassword(ownerPassword));
  for (let i = 0; i < 50; i++) h = md5(h);
  const ownerKey = h.subarray(0, 16);
  let O = rc4(ownerKey, padPassword(userPassword));
  for (let i = 1; i <= 19; i++) O = rc4(xorKey(ownerKey, i), O);

  // file key (algorithm 2)
  const p = new Uint8Array(4);
  new DataView(p.buffer).setInt32(0, P, true);
  let key = md5(cat(padPassword(userPassword), O, p, id));
  for (let i = 0; i < 50; i++) key = md5(key.subarray(0, 16));
  key = key.slice(0, 16);

  // U entry (algorithm 5)
  let U = rc4(key, md5(cat(PAD, id)));
  for (let i = 1; i <= 19; i++) U = rc4(xorKey(key, i), U);
  U = cat(U, new Uint8Array(16));

  const salt = new Uint8Array([0x73, 0x41, 0x6c, 0x54]);
  const objectKey = (num) => md5(cat(key, new Uint8Array([num & 255, (num >> 8) & 255, (num >> 16) & 255, 0, 0]), salt));

  return {
    id,
    dict: `<< /Filter /Standard /V 4 /R 4 /Length 128 /P ${P} /O <${hex(O)}> /U <${hex(U)}> ` +
      `/CF << /StdCF << /CFM /AESV2 /AuthEvent /DocOpen /Length 16 >> >> /StmF /StdCF /StrF /StdCF /EncryptMetadata true >>`,
    /** AES-128-CBC with a random IV in front, as AESV2 wants. */
    async encrypt(num, data) {
      const iv = randomBytes(16);
      const k = await crypto.subtle.importKey('raw', objectKey(num), { name: 'AES-CBC' }, false, ['encrypt']);
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, k, data));
      return cat(iv, ct);
    },
  };
}
