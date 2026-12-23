/**
 * Cliente REST para Cloudflare Realtime SFU (`https://rtc.live.cloudflare.com/v1/apps/{appId}`)
 * y para el Worker `call-media-engine` (locuciones server-side + grabación Dual-Channel a R2).
 *
 * Todas las mutaciones sobre una misma `sessionId` del SFU se serializan en una cola
 * para evitar errores HTTP 406 por renegociaciones concurrentes.
 */

const logger = require('./logger');

const SFU_BASE = (process.env.CLOUDFLARE_SFU_BASE_URL || 'https://rtc.live.cloudflare.com/v1').replace(/\/+$/, '');
const SFU_TIMEOUT_MS = Number(process.env.CLOUDFLARE_SFU_TIMEOUT_MS) || 10_000;
const TIME_ZONE = 'America/Caracas';

/** Cola de promesas por sessionId para serializar mutaciones SFU (tracks/new, renegotiate, close). */
const sessionQueues = new Map();

function enqueueSession(sessionId, task) {
  const prev = sessionQueues.get(sessionId) || Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  sessionQueues.set(sessionId, next);
  next.finally(() => {
    if (sessionQueues.get(sessionId) === next) sessionQueues.delete(sessionId);
  });
  return next;
}

function getSfuConfig() {
  const appId = (process.env.CLOUDFLARE_SFU_APP_ID || '').trim();
  const appSecret = (process.env.CLOUDFLARE_SFU_APP_SECRET || '').trim();
  return { appId, appSecret, enabled: Boolean(appId && appSecret) };
}

function getMediaEngineConfig() {
  const baseUrl = (process.env.CALL_MEDIA_ENGINE_URL || '').trim().replace(/\/+$/, '');
  const secret = (process.env.MEDIA_ENGINE_SECRET || '').trim();
  return { baseUrl, secret, enabled: Boolean(baseUrl && secret) };
}

async function sfuFetch(path, { method = 'POST', body } = {}) {
  const { appId, appSecret, enabled } = getSfuConfig();
  if (!enabled) {
    throw new Error('Cloudflare Realtime SFU no está configurado (CLOUDFLARE_SFU_APP_ID / CLOUDFLARE_SFU_APP_SECRET)');
  }
  const url = `${SFU_BASE}/apps/${encodeURIComponent(appId)}${path}`;
  const headers = { Authorization: `Bearer ${appSecret}` };
  const init = { method, headers, signal: AbortSignal.timeout(SFU_TIMEOUT_MS) };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.errorCode) {
    const msg = data?.errorDescription || data?.error || `Cloudflare SFU respondió HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.sfuData = data;
    throw err;
  }
  return data;
}

/** Crea una nueva sesión WebRTC en el SFU (sin cuerpo JSON, según la especificación de Cloudflare). */
async function createSfuSession(correlationId = '') {
  const qs = correlationId ? `?correlationId=${encodeURIComponent(correlationId)}` : '';
  const data = await sfuFetch(`/sessions/new${qs}`, { method: 'POST' });
  if (!data?.sessionId) throw new Error('Cloudflare SFU no devolvió sessionId');
  return data.sessionId;
}

/**
 * Publica una pista local del cliente (navegador o app Flutter) en su sesión SFU.
 * Devuelve `{ sessionDescription, tracks }` donde `sessionDescription` es la SDP Answer del SFU.
 */
async function publishLocalTrack(sessionId, { sdp, mid, trackName }) {
  return enqueueSession(sessionId, () =>
    sfuFetch(`/sessions/${encodeURIComponent(sessionId)}/tracks/new`, {
      method: 'POST',
      body: {
        sessionDescription: { type: 'offer', sdp },
        tracks: [{ location: 'local', mid: String(mid ?? '0'), trackName: String(trackName || 'audio') }],
      },
    }),
  );
}

/**
 * Suscribe una sesión SFU a una o más pistas remotas de otras sesiones.
 * Devuelve `{ sessionDescription, requiresImmediateRenegotiation, tracks }`.
 */
async function subscribeRemoteTracks(sessionId, remoteTracks) {
  if (!Array.isArray(remoteTracks) || !remoteTracks.length) return null;
  return enqueueSession(sessionId, () =>
    sfuFetch(`/sessions/${encodeURIComponent(sessionId)}/tracks/new`, {
      method: 'POST',
      body: {
        tracks: remoteTracks.map((t) => ({
          location: 'remote',
          sessionId: t.sessionId,
          trackName: t.trackName,
        })),
      },
    }),
  );
}

/** Completa una renegociación iniciada por el SFU enviando la SDP Answer del cliente. */
async function renegotiateSession(sessionId, sdpAnswer) {
  return enqueueSession(sessionId, () =>
    sfuFetch(`/sessions/${encodeURIComponent(sessionId)}/renegotiate`, {
      method: 'PUT',
      body: {
        sessionDescription: { type: 'answer', sdp: sdpAnswer },
      },
    }),
  );
}

/** Cierra pistas en una sesión SFU (ej. al retirar al operador en warm transfer o al colgar). */
async function closeSessionTracks(sessionId, mids, { force = true } = {}) {
  if (!sessionId || !Array.isArray(mids) || !mids.length) return null;
  return enqueueSession(sessionId, () =>
    sfuFetch(`/sessions/${encodeURIComponent(sessionId)}/tracks/close`, {
      method: 'PUT',
      body: {
        tracks: mids.map((mid) => ({ mid: String(mid) })),
        force,
      },
    }),
  );
}

/**
 * Crea un WebSocket Media Adapter de INGEST (Worker -> SFU) para inyectar locuciones PCM 48 kHz.
 * Devuelve `{ sessionId, trackName }`.
 */
async function attachIngestWebSocketAdapter(callId, { trackName = 'system-audio' } = {}) {
  const { baseUrl, secret, enabled } = getMediaEngineConfig();
  if (!enabled) return null;
  const wsUrl = baseUrl.replace(/^http/i, 'ws') +
    `/calls/${encodeURIComponent(callId)}/ws/ingest?token=${encodeURIComponent(secret)}`;
  const data = await sfuFetch('/adapters/websocket/new', {
    method: 'POST',
    body: {
      tracks: [
        {
          location: 'local',
          trackName,
          endpoint: wsUrl,
          inputCodec: 'pcm',
          mode: 'buffer',
        },
      ],
    },
  });
  const first = data?.tracks?.[0];
  if (!first?.sessionId) {
    logger.warn('sfu_ingest_adapter_missing_session', { callId, data });
    return null;
  }
  return { sessionId: first.sessionId, trackName: first.trackName || trackName, adapterId: first.adapterId || '' };
}

/**
 * Crea un WebSocket Media Adapter de EGRESS (SFU -> Worker) para grabar una pista remota en R2.
 */
async function attachEgressWebSocketAdapter(callId, { sessionId, trackName, role }) {
  const { baseUrl, secret, enabled } = getMediaEngineConfig();
  if (!enabled || !sessionId || !trackName) return null;
  const wsUrl = baseUrl.replace(/^http/i, 'ws') +
    `/calls/${encodeURIComponent(callId)}/ws/egress?role=${encodeURIComponent(role)}&token=${encodeURIComponent(secret)}`;
  try {
    const data = await sfuFetch('/adapters/websocket/new', {
      method: 'POST',
      body: {
        tracks: [
          {
            location: 'remote',
            sessionId,
            trackName,
            endpoint: wsUrl,
            outputCodec: 'pcm',
          },
        ],
      },
    });
    return data?.tracks?.[0] || null;
  } catch (err) {
    logger.warn('sfu_egress_adapter_failed', { callId, role, error: err.message });
    return null;
  }
}

// ─── Control HTTP hacia `call-media-engine` ────────────────────────────────

async function mediaEngineRequest(callId, subPath, body = {}) {
  const { baseUrl, secret, enabled } = getMediaEngineConfig();
  if (!enabled) return null;
  try {
    const res = await fetch(`${baseUrl}/calls/${encodeURIComponent(callId)}/control/${subPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-media-engine-secret': secret,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SFU_TIMEOUT_MS),
    });
    return await res.json().catch(() => null);
  } catch (err) {
    logger.warn('media_engine_request_failed', { callId, subPath, error: err.message });
    return null;
  }
}

function initMediaRoom(callId, { ticketId = '', startRecording = true } = {}) {
  return mediaEngineRequest(callId, 'init', { callId, ticketId, startRecording });
}

function playMediaClip(callId, { clip, loop = false, beepAfter = false, callbackEvent = '' }) {
  return mediaEngineRequest(callId, 'play', { clip, loop, beepAfter, callbackEvent });
}

function stopMediaAudio(callId) {
  return mediaEngineRequest(callId, 'stop-audio', {});
}

function finalizeMediaRoom(callId, { ticketId = '' } = {}) {
  return mediaEngineRequest(callId, 'finalize', { callId, ticketId });
}

// ─── Selección de locuciones según hora de Caracas e institución ───────────

function caracasPeriod(date = new Date()) {
  const hour = Number(
    new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: TIME_ZONE }).format(date),
  );
  if (hour >= 5 && hour < 12) return 'manana';
  if (hour >= 12 && hour < 19) return 'tarde';
  return 'noche';
}

function isPoliceInstitution(institutionCode) {
  return String(institutionCode || '').trim().toUpperCase() === 'PM';
}

function noticeClipName(institutionCode = '', date = new Date()) {
  if (isPoliceInstitution(institutionCode)) return 'aviso-llamada-polimaracaibo';
  return `aviso-llamada-${caracasPeriod(date)}`;
}

function farewellClipName(institutionCode = '', date = new Date()) {
  if (isPoliceInstitution(institutionCode)) return null;
  return `despedida-llamada-${caracasPeriod(date)}`;
}

function waitClipName(institutionCode = '') {
  if (isPoliceInstitution(institutionCode)) return 'espera-llamada-polimaracaibo';
  return null;
}

module.exports = {
  getSfuConfig,
  getMediaEngineConfig,
  createSfuSession,
  publishLocalTrack,
  subscribeRemoteTracks,
  renegotiateSession,
  closeSessionTracks,
  attachIngestWebSocketAdapter,
  attachEgressWebSocketAdapter,
  initMediaRoom,
  playMediaClip,
  stopMediaAudio,
  finalizeMediaRoom,
  noticeClipName,
  farewellClipName,
  waitClipName,
  isPoliceInstitution,
};
