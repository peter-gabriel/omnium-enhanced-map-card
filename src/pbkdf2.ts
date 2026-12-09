// PBKDF2-HMAC-SHA-256 in plain JavaScript, for pages served over plain http, where WebCrypto's
// crypto.subtle is not available (it needs a secure context). Gives the same bits as WebCrypto.

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
  0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
  0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const IV = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
const W = new Uint32Array(64);

/** one SHA-256 compression of the 16-word block `m` into state `h` */
function compress(h: Uint32Array, m: Uint32Array) {
  for (let i = 0; i < 16; i++) W[i] = m[i];
  for (let i = 16; i < 64; i++) {
    const a = W[i - 15], b = W[i - 2];
    const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
    const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
    W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
  }
  let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], k = h[7];
  for (let i = 0; i < 64; i++) {
    const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const t1 = (k + S1 + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
    const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    k = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += k;
}

/** SHA-256 state after absorbing `data` (a whole number of 64-byte blocks is not required) */
function sha256(data: Uint8Array, state = new Uint32Array(IV), prefixLen = 0): Uint32Array {
  const total = prefixLen + data.length;
  const padded = new Uint8Array(Math.ceil((data.length + 9) / 64) * 64);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 4, (total * 8) >>> 0);
  view.setUint32(padded.length - 8, Math.floor((total * 8) / 2 ** 32));
  const m = new Uint32Array(16);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) m[i] = view.getUint32(off + i * 4);
    compress(state, m);
  }
  return state;
}

const toBytes = (h: Uint32Array) => {
  const out = new Uint8Array(32);
  const v = new DataView(out.buffer);
  h.forEach((x, i) => v.setUint32(i * 4, x));
  return out;
};

/** PBKDF2-HMAC-SHA-256 with a 32-byte output (one block) */
export function pbkdf2Sha256(password: Uint8Array, salt: Uint8Array, iterations: number): Uint8Array {
  let key = password;
  if (key.length > 64) key = toBytes(sha256(key));
  const pad = (x: number) => {
    const p = new Uint8Array(64).fill(x);
    key.forEach((b, i) => (p[i] ^= b));
    return p;
  };
  // states after the key pads, reused by every HMAC
  const blockOf = (bytes: Uint8Array) => {
    const st = new Uint32Array(IV);
    const v = new DataView(bytes.buffer);
    compress(st, Uint32Array.from({ length: 16 }, (_, i) => v.getUint32(i * 4)));
    return st;
  };
  const inner = blockOf(pad(0x36));
  const outer = blockOf(pad(0x5c));
  const hmac = (msg: Uint8Array) => toBytes(sha256(toBytes(sha256(msg, new Uint32Array(inner), 64)), new Uint32Array(outer), 64));

  // fast path for the iterations: every message is one 32-byte digest, so the padded block is fixed
  const m = new Uint32Array(16);
  m[8] = 0x80000000;
  m[15] = (64 + 32) * 8;
  const hmacWords = (u: Uint32Array) => {
    const st = new Uint32Array(inner);
    m.set(u, 0);
    compress(st, m);
    const out = new Uint32Array(outer);
    m.set(st, 0);
    compress(out, m);
    return out;
  };

  const first = new Uint8Array(salt.length + 4);
  first.set(salt);
  first[first.length - 1] = 1;
  let u = hmac(first);
  const v = new DataView(u.buffer);
  let uw = Uint32Array.from({ length: 8 }, (_, i) => v.getUint32(i * 4));
  const acc = new Uint32Array(uw);
  for (let i = 1; i < iterations; i++) {
    uw = hmacWords(uw);
    for (let j = 0; j < 8; j++) acc[j] ^= uw[j];
  }
  return toBytes(acc);
}
