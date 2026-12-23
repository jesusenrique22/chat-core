/**
 * Utilidades criptográficas y de formato para `chat-core-worker` (Web Crypto API).
 */

export function objectIdHex() {
  const bytes = new Uint8Array(12);
  const ts = Math.floor(Date.now() / 1000);
  bytes[0] = (ts >>> 24) & 0xff;
  bytes[1] = (ts >>> 16) & 0xff;
  bytes[2] = (ts >>> 8) & 0xff;
  bytes[3] = ts & 0xff;
  crypto.getRandomValues(bytes.subarray(4));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function isObjectId(val) {
  const s = String(val || '').trim();
  return /^[a-f0-9]{24}$/i.test(s) ? s : '';
}

export function asString(val, { max = 500 } = {}) {
  if (val === null || val === undefined) return '';
  return String(val).trim().slice(0, max);
}

export function normalizeCedula(raw) {
  const s = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!s) return '';
  if (/^[VEJPG]\d+$/.test(s)) return s;
  if (/^\d+$/.test(s)) return `V${s}`;
  return s;
}

export function timingSafeEqual(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  if (!s1 || s1.length !== s2.length) return false;
  let diff = 0;
  for (let i = 0; i < s1.length; i++) diff |= s1.charCodeAt(i) ^ s2.charCodeAt(i);
  return diff === 0;
}

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function base64UrlEncode(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacSign(secret, data) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return base64UrlEncode(new Uint8Array(sig));
}

/** Firma un token de agente compatible con `ticketsotravez` y `chat-core` (`payloadB64.sigB64`). */
export async function signAgentToken(payload, secret, ttlSec = 12 * 3600) {
  const body = { ...payload, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + ttlSec };
  const encoded = base64UrlEncode(new TextEncoder().encode(JSON.stringify(body)));
  const sig = await hmacSign(secret, encoded);
  return `${encoded}.${sig}`;
}

/** Verifica un token de agente (`payloadB64.sigB64` o JWT HS256 `header.payload.sig`). */
export async function verifyAgentToken(token, secret) {
  if (!token || !secret) return null;
  const parts = String(token).trim().split('.');
  try {
    if (parts.length === 2) {
      const [payloadB64, sig] = parts;
      const expected = await hmacSign(secret, payloadB64);
      if (!timingSafeEqual(sig, expected)) return null;
      const data = JSON.parse(new TextDecoder().decode(base64UrlDecode(payloadB64)));
      if (data.exp && data.exp < Math.floor(Date.now() / 1000)) return null;
      return data;
    }
    if (parts.length === 3) {
      const [hdrB64, payloadB64, sig] = parts;
      const expected = await hmacSign(secret, `${hdrB64}.${payloadB64}`);
      if (!timingSafeEqual(sig, expected)) return null;
      const data = JSON.parse(new TextDecoder().decode(base64UrlDecode(payloadB64)));
      if (data.exp && data.exp < Math.floor(Date.now() / 1000)) return null;
      return data;
    }
  } catch {
    return null;
  }
  return null;
}

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'Content-Type, Authorization, X-Api-Key, x-media-engine-secret',
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      ...extraHeaders,
    },
  });
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
