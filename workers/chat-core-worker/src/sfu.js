/**
 * Cliente Cloudflare Realtime SFU + TURN + `call-media-engine` dentro de Cloudflare Workers.
 */

const SFU_BASE = 'https://rtc.live.cloudflare.com/v1';
const FALLBACK_ICE = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
const TIME_ZONE = 'America/Caracas';

let iceCache = null;

export async function getIceServers(env) {
  const keyId = (env.CLOUDFLARE_TURN_KEY_ID || '').trim();
  const apiToken = (env.CLOUDFLARE_TURN_API_TOKEN || '').trim();
  if (!keyId || !apiToken) return FALLBACK_ICE;
  if (iceCache && iceCache.expiresAt > Date.now()) return iceCache.servers;

  try {
    const res = await fetch(
      `${SFU_BASE}/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 14400 }),
      },
    );
    if (!res.ok) return FALLBACK_ICE;
    const data = await res.json();
    const servers = (data.iceServers || [])
      .map((s) => ({ ...s, urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)) }))
      .filter((s) => s.urls.length);
    if (!servers.length) return FALLBACK_ICE;
    iceCache = { servers, expiresAt: Date.now() + 7200 * 1000 };
    return servers;
  } catch {
    return FALLBACK_ICE;
  }
}

async function sfuFetch(env, path, { method = 'POST', body } = {}) {
  const appId = (env.CLOUDFLARE_SFU_APP_ID || '').trim();
  const appSecret = (env.CLOUDFLARE_SFU_APP_SECRET || '').trim();
  if (!appId || !appSecret) throw new Error('Cloudflare Realtime SFU sin configurar');

  const headers = { Authorization: `Bearer ${appSecret}` };
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${SFU_BASE}/apps/${encodeURIComponent(appId)}${path}`, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.errorCode) {
    throw new Error(data?.errorDescription || data?.error || `SFU HTTP ${res.status}`);
  }
  return data;
}

export async function createSfuSession(env, correlationId = '') {
  const qs = correlationId ? `?correlationId=${encodeURIComponent(correlationId)}` : '';
  const data = await sfuFetch(env, `/sessions/new${qs}`, { method: 'POST' });
  if (!data?.sessionId) throw new Error('SFU no devolvió sessionId');
  return data.sessionId;
}

export function publishLocalTrack(env, sessionId, { sdp, mid = '0', trackName = 'audio' }) {
  return sfuFetch(env, `/sessions/${encodeURIComponent(sessionId)}/tracks/new`, {
    method: 'POST',
    body: {
      sessionDescription: { type: 'offer', sdp },
      tracks: [{ location: 'local', mid: String(mid), trackName: String(trackName) }],
    },
  });
}

export function subscribeRemoteTracks(env, sessionId, remoteTracks) {
  return sfuFetch(env, `/sessions/${encodeURIComponent(sessionId)}/tracks/new`, {
    method: 'POST',
    body: {
      tracks: remoteTracks.map((t) => ({
        location: 'remote',
        sessionId: t.sessionId,
        trackName: t.trackName,
      })),
    },
  });
}

export function renegotiateSession(env, sessionId, sdpAnswer) {
  return sfuFetch(env, `/sessions/${encodeURIComponent(sessionId)}/renegotiate`, {
    method: 'PUT',
    body: { sessionDescription: { type: 'answer', sdp: sdpAnswer } },
  });
}

export async function attachIngestAdapter(env, callId, trackName = 'system-audio') {
  const base = (env.CALL_MEDIA_ENGINE_URL || '').trim().replace(/\/+$/, '');
  const secret = (env.MEDIA_ENGINE_SECRET || '').trim();
  if (!base || !secret) return null;
  const wsUrl = `${base.replace(/^http/i, 'ws')}/calls/${encodeURIComponent(callId)}/ws/ingest?token=${encodeURIComponent(secret)}`;
  const data = await sfuFetch(env, '/adapters/websocket/new', {
    method: 'POST',
    body: {
      tracks: [{ location: 'local', trackName, endpoint: wsUrl, inputCodec: 'pcm', mode: 'buffer' }],
    },
  });
  const first = data?.tracks?.[0];
  return first?.sessionId ? { sessionId: first.sessionId, trackName: first.trackName || trackName } : null;
}

export async function attachEgressAdapter(env, callId, { sessionId, trackName, role }) {
  const base = (env.CALL_MEDIA_ENGINE_URL || '').trim().replace(/\/+$/, '');
  const secret = (env.MEDIA_ENGINE_SECRET || '').trim();
  if (!base || !secret || !sessionId || !trackName) return null;
  const wsUrl = `${base.replace(/^http/i, 'ws')}/calls/${encodeURIComponent(callId)}/ws/egress?role=${encodeURIComponent(role)}&token=${encodeURIComponent(secret)}`;
  try {
    const data = await sfuFetch(env, '/adapters/websocket/new', {
      method: 'POST',
      body: {
        tracks: [{ location: 'remote', sessionId, trackName, endpoint: wsUrl, outputCodec: 'pcm' }],
      },
    });
    return data?.tracks?.[0] || null;
  } catch {
    return null;
  }
}

export async function mediaEngineControl(env, callId, subPath, body = {}) {
  const base = (env.CALL_MEDIA_ENGINE_URL || '').trim().replace(/\/+$/, '');
  const secret = (env.MEDIA_ENGINE_SECRET || '').trim();
  if (!base || !secret) return null;
  try {
    const res = await fetch(`${base}/calls/${encodeURIComponent(callId)}/control/${subPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-media-engine-secret': secret },
      body: JSON.stringify(body),
    });
    return await res.json().catch(() => null);
  } catch {
    return null;
  }
}

function caracasPeriod(date = new Date()) {
  const hour = Number(
    new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: TIME_ZONE }).format(date),
  );
  if (hour >= 5 && hour < 12) return 'manana';
  if (hour >= 12 && hour < 19) return 'tarde';
  return 'noche';
}

export const isPoliceInst = (code) => String(code || '').trim().toUpperCase() === 'PM';
export const noticeClipName = (inst = '') => (isPoliceInst(inst) ? 'aviso-llamada-polimaracaibo' : `aviso-llamada-${caracasPeriod()}`);
export const farewellClipName = (inst = '') => (isPoliceInst(inst) ? null : `despedida-llamada-${caracasPeriod()}`);
export const waitClipName = (inst = '') => (isPoliceInst(inst) ? 'espera-llamada-polimaracaibo' : null);
