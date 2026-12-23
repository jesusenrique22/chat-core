import { CallMediaRoom } from './CallMediaRoom.js';

export { CallMediaRoom };

function timingSafeEqual(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  if (!s1 || s1.length !== s2.length) return false;
  let diff = 0;
  for (let i = 0; i < s1.length; i++) {
    diff |= s1.charCodeAt(i) ^ s2.charCodeAt(i);
  }
  return diff === 0;
}

function isAuthorized(request, url, env) {
  const expected = env.MEDIA_ENGINE_SECRET || '';
  if (!expected) return false;
  const headerToken = request.headers.get('x-media-engine-secret') || '';
  const queryToken = url.searchParams.get('token') || '';
  return timingSafeEqual(headerToken, expected) || timingSafeEqual(queryToken, expected);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return new Response(
        JSON.stringify({ ok: true, service: 'chat-call-media', bucket: env.RECORDINGS_BUCKET_NAME || 'maracaibo' }),
        { headers: { 'content-type': 'application/json; charset=utf-8' } },
      );
    }

    if (!isAuthorized(request, url, env)) {
      return new Response(JSON.stringify({ ok: false, error: 'No autorizado' }), {
        status: 401,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }

    // /calls/:callId/... -> enruta al Durable Object único por callId
    const match = url.pathname.match(/^\/calls\/([^/]+)(\/.*)$/);
    if (!match) {
      return new Response(JSON.stringify({ ok: false, error: 'Ruta inválida' }), {
        status: 404,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }

    const callId = decodeURIComponent(match[1]);
    const subPath = match[2];
    const id = env.CALL_MEDIA_ROOM.idFromName(callId);
    const stub = env.CALL_MEDIA_ROOM.get(id);

    const internalUrl = new URL(request.url);
    internalUrl.pathname = subPath;
    internalUrl.searchParams.set('callId', callId);
    return stub.fetch(new Request(internalUrl.toString(), request));
  },
};
