/**
 * Autenticación de plataformas (`platforms` en D1) y ciudadanos (`SM_AUTH_ME_URL` + caché Cloudflare KV).
 */

import { asString, normalizeCedula, sha256Hex } from './utils.js';

const platformCache = new Map();

export async function authenticatePlatform(apiKey, env) {
  const key = String(apiKey || '').trim();
  if (!key) return null;
  const cached = platformCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.platform;

  const row = await env.DB.prepare('SELECT * FROM platforms WHERE api_key = ? AND active = 1 LIMIT 1')
    .bind(key)
    .first();
  if (!row) return null;
  platformCache.set(key, { platform: row, expiresAt: Date.now() + 60_000 });
  return row;
}

export function isTicketsPlatform(platform) {
  const name = String(platform?.name || '').toLowerCase();
  return name.includes('ticket') || name.includes('notific') || name.includes('soporte');
}

function extractPoliceRole(roleInfo) {
  if (!Array.isArray(roleInfo)) return { isPolice: false, role: null, level: null };
  let best = { isPolice: false, role: null, level: null };
  for (const item of roleInfo) {
    if (!item || typeof item !== 'object') continue;
    if (String(item.servicio || '').trim().toUpperCase() !== 'POLICE') continue;
    const role = String(item.role || '').trim().toLowerCase();
    if (role !== 'fiscal' && role !== 'admin') continue;
    const level = item.role_level == null ? null : Number.isFinite(Number(item.role_level)) ? Number(item.role_level) : null;
    if (
      !best.isPolice ||
      (role === 'admin' && best.role !== 'admin') ||
      (role === best.role && (level ?? -1) > (best.level ?? -1))
    ) {
      best = { isPolice: true, role, level };
    }
  }
  return best;
}

export async function resolveCitizen(rawToken, env, opts = {}) {
  const token = asString(rawToken, { max: 4096 });
  if (!token) return null;
  const meUrl = (env.SM_AUTH_ME_URL || '').trim();
  if (!meUrl) return null;

  const hash = await sha256Hex(token);
  const cacheKey = `sm:${hash}`;

  let user = null;
  if (env.AUTH_CACHE_KV) {
    const cached = await env.AUTH_CACHE_KV.get(cacheKey, 'json').catch(() => null);
    if (cached) {
      if (cached.invalid) return null;
      user = cached.user;
    }
  }

  if (!user) {
    const res = await fetch(meUrl, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
    if (res.status === 401 || res.status === 403) {
      if (env.AUTH_CACHE_KV) {
        await env.AUTH_CACHE_KV.put(cacheKey, JSON.stringify({ invalid: true }), { expirationTtl: 60 }).catch(() => {});
      }
      return null;
    }
    if (!res.ok) throw new Error('No se pudo validar la sesión');
    user = await res.json().catch(() => null);
    const baseTtl = Math.max(60, Number(env.AUTH_CACHE_TTL_SECONDS) || 300);
    const ttl = opts?.shortCache ? 60 : baseTtl;
    if (env.AUTH_CACHE_KV && user) {
      await env.AUTH_CACHE_KV.put(cacheKey, JSON.stringify({ user }), { expirationTtl: ttl }).catch(() => {});
    }
  }

  const cedula = normalizeCedula(user?.dni);
  if (!cedula) return null;
  const police = extractPoliceRole(user?.role_info);
  return {
    cedula,
    name: asString(user?.name, { max: 200 }) || '',
    email: asString(user?.email, { max: 200 }) || '',
    phone: asString(user?.phone, { max: 40 }) || '',
    customerId: asString(user?.customerId, { max: 128 }) || '',
    isPolice: police.isPolice,
    policeRole: police.role,
    policeRoleLevel: police.level,
  };
}
