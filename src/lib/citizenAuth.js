/**
 * Identidad del ciudadano en las rutas de la app.
 *
 * El accessToken de Servicios Maracaibo (PASETO v*.local) está cifrado con una clave suya: chat-core
 * no puede leerlo, así que le pregunta a su API de quién es (SM_AUTH_ME_URL). La cédula nunca se toma
 * de lo que envía la app. El resultado se guarda unos minutos para no consultar en cada petición:
 * una sesión revocada sigue sirviendo aquí hasta que venza esa caché.
 */

const crypto = require('crypto');
const { verifyCitizenToken } = require('./auth');
const { HttpError } = require('./errors');
const { asString } = require('./validate');
const logger = require('./logger');

const SESSION_TOKEN = /^v\d+\.local\./;
const MAX_TOKEN_LENGTH = 4096;
const TIMEOUT_MS = Number(process.env.SM_AUTH_TIMEOUT_MS) || 5000;
const VALID_TTL_MS = Number(process.env.SM_AUTH_CACHE_MS) || 5 * 60 * 1000;
const INVALID_TTL_MS = 10 * 1000;
const MAX_CACHE_ENTRIES = 5000;

const cache = new Map(); // sha256(token) → { citizen|null, expiresAt }

function meUrl() {
  return (process.env.SM_AUTH_ME_URL || '').trim();
}

function citizenAuthConfigured() {
  return Boolean(meUrl() || process.env.CITIZEN_TOKEN_SECRET);
}

function isSessionToken(token) {
  return typeof token === 'string' && SESSION_TOKEN.test(token);
}

function remember(key, citizen) {
  if (cache.size >= MAX_CACHE_ENTRIES) cache.clear();
  cache.set(key, { citizen, expiresAt: Date.now() + (citizen ? VALID_TTL_MS : INVALID_TTL_MS) });
  return citizen;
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

/** Intenta resolver la sesión vía Cloudflare Edge KV cache; devuelve undefined si no está activo o falló. */
async function resolveViaCloudflareKv(token, url) {
  const edgeUrl = (process.env.CLOUDFLARE_EDGE_URL || '').trim().replace(/\/+$/, '');
  const edgeKey = (process.env.CLOUDFLARE_EDGE_KEY || '').trim();
  if (!edgeUrl || !edgeKey) return undefined;
  try {
    const res = await fetch(`${edgeUrl}/auth/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': edgeKey },
      body: JSON.stringify({ token, meUrl: url }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (res.status === 401 || res.status === 403) return null;
    if (!res.ok) return undefined;
    const data = await res.json().catch(() => null);
    return data?.ok ? data.user : undefined;
  } catch {
    return undefined;
  }
}

/** Devuelve { cedula, name, email, phone, customerId, isPolice, ... } o null. Si la API de SM no responde lanza 503. */
async function resolveSessionToken(token) {
  const url = meUrl();
  if (!url) return null;

  const key = crypto.createHash('sha256').update(token).digest('hex');
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.citizen;

  let user = await resolveViaCloudflareKv(token, url);
  if (user === null) return remember(key, null);

  if (user === undefined) {
    let res;
    try {
      res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
    } catch (err) {
      logger.error('sm_auth_unreachable', { error: err.message });
      throw new HttpError(503, 'No se pudo validar la sesión');
    }

    if (res.status === 401 || res.status === 403) return remember(key, null);
    if (!res.ok) {
      logger.error('sm_auth_error', { status: res.status });
      throw new HttpError(503, 'No se pudo validar la sesión');
    }

    user = await res.json().catch(() => null);
  }
  const cedula = asString(user?.dni, { max: 128 });
  if (!cedula) {
    logger.warn('sm_auth_without_dni');
    return remember(key, null);
  }
  const police = extractPoliceRole(user?.role_info);
  return remember(key, {
    cedula,
    name: asString(user?.name, { max: 200 }) || '',
    email: asString(user?.email, { max: 200 }) || '',
    phone: asString(user?.phone, { max: 40 }) || '',
    customerId: asString(user?.customerId, { max: 128 }) || '',
    isPolice: police.isPolice,
    policeRole: police.role,
    policeRoleLevel: police.level
  });
}

/** Acepta la sesión de SM o, si hay CITIZEN_TOKEN_SECRET, un token firmado. */
async function resolveCitizen(rawToken) {
  const token = asString(rawToken, { max: MAX_TOKEN_LENGTH });
  if (!token) return null;
  return isSessionToken(token) ? resolveSessionToken(token) : verifyCitizenToken(token);
}

module.exports = { citizenAuthConfigured, isSessionToken, resolveCitizen };
