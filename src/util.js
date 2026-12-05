import crypto from 'node:crypto';

export const DAY = 86400000;
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

export function randomCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

// Normaliza telefone: só dígitos. Sem DDI (10 ou 11 dígitos) assume Brasil (55).
export function normalizePhone(input) {
  const raw = String(input ?? '').trim();
  let d = raw.replace(/\D/g, '').replace(/^0+/, '');
  if (!raw.startsWith('+') && (d.length === 10 || d.length === 11)) d = '55' + d;
  if (d.length < 11 || d.length > 15) return null;
  return d;
}

// Cifra simétrica dos segredos dos bots (AES-256-GCM)
export function encrypt(masterKey, plain) {
  const key = crypto.createHash('sha256').update(masterKey).digest();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}
export function decrypt(masterKey, blob) {
  const key = crypto.createHash('sha256').update(masterKey).digest();
  const raw = Buffer.from(blob, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

// ---------- TOTP (RFC 6238) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const b of buf) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(str) {
  let bits = 0, value = 0; const out = [];
  for (const ch of String(str).toUpperCase().replace(/=+$/, '')) {
    const i = B32.indexOf(ch); if (i < 0) continue;
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
export function totpAt(secretB32, timeMs, step = 30) {
  const counter = Math.floor(timeMs / 1000 / step);
  const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', base32Decode(secretB32)).update(buf).digest();
  const o = h[h.length - 1] & 15;
  const code = ((h[o] & 127) << 24 | h[o + 1] << 16 | h[o + 2] << 8 | h[o + 3]) % 1000000;
  return String(code).padStart(6, '0');
}
export function totpVerify(secretB32, token, now = Date.now()) {
  const t = String(token ?? '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(t)) return false;
  for (const drift of [-1, 0, 1]) if (safeEqual(totpAt(secretB32, now + drift * 30000), t)) return true;
  return false;
}
export const newTotpSecret = () => base32Encode(crypto.randomBytes(20));

// ---------- limite de requisições (memória; uma única instância) ----------
export class RateLimiter {
  constructor() { this.map = new Map(); }
  // true = permitido
  hit(key, max, windowMs, now = Date.now()) {
    const arr = (this.map.get(key) || []).filter(t => now - t < windowMs);
    if (arr.length >= max) { this.map.set(key, arr); return false; }
    arr.push(now); this.map.set(key, arr);
    if (this.map.size > 20000) this.sweep(now, windowMs);
    return true;
  }
  sweep(now, windowMs) { for (const [k, v] of this.map) if (!v.some(t => now - t < windowMs)) this.map.delete(k); }
  reset() { this.map.clear(); }
}

// Remove caracteres de controle e tags simples de um texto livre
export function cleanText(s, max = 600) {
  return String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/<[^>]*>/g, '').trim().slice(0, max);
}
