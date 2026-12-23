/**
 * Cloudflare Edge Services para `chat-core`:
 * 1) Subida y entrega de adjuntos del chat directo en Cloudflare R2 ($0 egress, soporte HTTP Range).
 * 2) Cola de webhooks con reintentos exponenciales y Dead Letter Queue sobre Cloudflare Queues.
 * 3) Caché distribuida de sesiones de Servicios Maracaibo (`/api/auth/me`) sobre Cloudflare KV.
 */

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const WEBHOOK_TIMEOUT_MS = 8000;
const AUTH_TIMEOUT_MS = 5000;

export function timingSafeEqual(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  if (!s1 || s1.length !== s2.length) return false;
  let diff = 0;
  for (let i = 0; i < s1.length; i++) diff |= s1.charCodeAt(i) ^ s2.charCodeAt(i);
  return diff === 0;
}

export function sanitizeSegment(value, fallback = 'file') {
  const clean = String(value || '')
    .replace(/\.\./g, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, 120);
  return clean || fallback;
}

export function sanitizeFolder(folder, fallback = 'ticket_chat') {
  const parts = String(folder || '')
    .split('/')
    .map((p) => sanitizeSegment(p, ''))
    .filter(Boolean);
  return parts.length ? parts.join('/') : fallback;
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text));
  const hashBuf = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hashBuf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function requireEdgeAuth(request, env) {
  const expected = env.EDGE_API_KEY || '';
  const provided = request.headers.get('x-api-key') || '';
  return Boolean(expected && timingSafeEqual(provided, expected));
}

async function handleUpload(request, env, url) {
  if (!requireEdgeAuth(request, env)) return json({ success: false, error: 'No autorizado' }, 401);

  const form = await request.formData().catch(() => null);
  if (!form) return json({ success: false, error: 'Se esperaba multipart/form-data' }, 400);
  const file = form.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') {
    return json({ success: false, error: 'Campo "file" requerido' }, 400);
  }
  if (file.size <= 0 || file.size > MAX_UPLOAD_BYTES) {
    return json({ success: false, error: 'Tamaño de archivo fuera de rango (máx 25 MB)' }, 400);
  }

  const folder = sanitizeFolder(form.get('folder'), env.DEFAULT_FOLDER || 'ticket_chat');
  const fileName = sanitizeSegment(file.name || 'archivo.bin', 'archivo.bin');
  const now = new Date();
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const uuid = crypto.randomUUID();
  const key = `${folder}/${yyyy}/${mm}/${uuid}-${fileName}`;
  const contentType = String(file.type || 'application/octet-stream');
  const bytes = await file.arrayBuffer();

  await env.MEDIA_BUCKET.put(key, bytes, {
    httpMetadata: {
      contentType,
      cacheControl: 'public, max-age=31536000, immutable',
    },
    customMetadata: { originalName: fileName },
  });

  const publicBase = (env.PUBLIC_BASE_URL || `${url.protocol}//${url.host}`).replace(/\/+$/, '');
  return json(
    {
      success: true,
      key,
      url: `${publicBase}/media/${key}`,
      contentType,
      size: bytes.byteLength,
    },
    201,
  );
}

async function handleServeMedia(request, env, key) {
  const cleanKey = decodeURIComponent(key || '').replace(/^\/+/, '');
  if (!cleanKey || cleanKey.includes('..')) {
    return new Response('Not found', { status: 404 });
  }

  const rangeHeader = request.headers.get('range');
  const object = rangeHeader
    ? await env.MEDIA_BUCKET.get(cleanKey, { range: request.headers })
    : await env.MEDIA_BUCKET.get(cleanKey);

  if (!object) return new Response('Not found', { status: 404 });

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('accept-ranges', 'bytes');
  if (!headers.has('cache-control')) {
    headers.set('cache-control', 'public, max-age=31536000, immutable');
  }
  headers.set('access-control-allow-origin', '*');

  if (rangeHeader && object.range) {
    const start = object.range.offset ?? 0;
    const len = object.range.length ?? Math.max(0, object.size - start);
    const end = Math.max(start, start + len - 1);
    headers.set('content-range', `bytes ${start}-${end}/${object.size}`);
    headers.set('content-length', String(len));
    return new Response(object.body, { status: 206, headers });
  }

  headers.set('content-length', String(object.size));
  return new Response(object.body, { status: 200, headers });
}

async function handleWebhookEnqueue(request, env) {
  if (!requireEdgeAuth(request, env)) return json({ success: false, error: 'No autorizado' }, 401);
  if (!env.WEBHOOK_QUEUE) return json({ success: false, error: 'WEBHOOK_QUEUE no configurada' }, 503);

  const body = await request.json().catch(() => null);
  const targetUrl = String(body?.url || '').trim();
  if (!/^https?:\/\//i.test(targetUrl) || !body?.payload) {
    return json({ success: false, error: 'url y payload son obligatorios' }, 400);
  }

  await env.WEBHOOK_QUEUE.send({
    url: targetUrl,
    payload: body.payload,
    label: String(body.label || '').slice(0, 120),
    enqueuedAt: new Date().toISOString(),
  });
  return json({ success: true, queued: true }, 202);
}

async function handleAuthResolve(request, env) {
  if (!requireEdgeAuth(request, env)) return json({ success: false, error: 'No autorizado' }, 401);
  const body = await request.json().catch(() => null);
  const token = String(body?.token || '').trim();
  if (!token || token.length > 4096) return json({ success: false, error: 'token inválido' }, 400);

  const meUrl = String(body?.meUrl || env.SM_AUTH_ME_URL || '').trim();
  if (!meUrl) return json({ success: false, error: 'SM_AUTH_ME_URL no configurado' }, 503);

  const hash = await sha256Hex(token);
  const cacheKey = `sm:${hash}`;

  if (env.AUTH_CACHE_KV) {
    const cached = await env.AUTH_CACHE_KV.get(cacheKey, 'json').catch(() => null);
    if (cached) {
      if (cached.invalid) return json({ ok: false, cached: true, user: null }, 401);
      return json({ ok: true, cached: true, user: cached.user }, 200);
    }
  }

  let res;
  try {
    res = await fetch(meUrl, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
  } catch {
    return json({ ok: false, error: 'API de autenticación no disponible' }, 503);
  }

  if (res.status === 401 || res.status === 403) {
    if (env.AUTH_CACHE_KV) {
      await env.AUTH_CACHE_KV.put(cacheKey, JSON.stringify({ invalid: true }), { expirationTtl: 60 }).catch(() => {});
    }
    return json({ ok: false, cached: false, user: null }, 401);
  }

  if (!res.ok) {
    return json({ ok: false, error: `Upstream auth HTTP ${res.status}` }, 503);
  }

  const user = await res.json().catch(() => null);
  const ttl = Math.max(60, Number(env.AUTH_CACHE_TTL_SECONDS) || 300);
  if (env.AUTH_CACHE_KV && user) {
    await env.AUTH_CACHE_KV.put(cacheKey, JSON.stringify({ user }), { expirationTtl: ttl }).catch(() => {});
  }
  return json({ ok: true, cached: false, user }, 200);
}

export function isRetryableWebhookStatus(status) {
  return status >= 500 || status === 408 || status === 429;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return json({
        ok: true,
        service: 'chat-edge-services',
        bucket: env.MEDIA_BUCKET_NAME || 'maracaibo',
        queue: Boolean(env.WEBHOOK_QUEUE),
        kv: Boolean(env.AUTH_CACHE_KV),
      });
    }

    if (request.method === 'POST' && url.pathname === '/upload') {
      return handleUpload(request, env, url);
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname.startsWith('/media/')) {
      return handleServeMedia(request, env, url.pathname.slice('/media/'.length));
    }

    if (request.method === 'POST' && url.pathname === '/webhooks/enqueue') {
      return handleWebhookEnqueue(request, env);
    }

    if (request.method === 'POST' && url.pathname === '/auth/resolve') {
      return handleAuthResolve(request, env);
    }

    return json({ ok: false, error: 'Ruta no encontrada' }, 404);
  },

  async queue(batch, env) {
    for (const msg of batch.messages) {
      const { url, payload } = msg.body || {};
      if (!url || !payload) {
        msg.ack();
        continue;
      }
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Api-Key': env.NOTIFICATIONS_API_KEY || '',
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
        });
        if (res.ok) {
          await res.arrayBuffer().catch(() => {});
          msg.ack();
        } else if (isRetryableWebhookStatus(res.status)) {
          const delaySeconds = Math.min(600, Math.pow(2, msg.attempts || 1));
          msg.retry({ delaySeconds });
        } else {
          // 4xx definitivo (ej. 404 ticket no encontrado): no reintentar
          msg.ack();
        }
      } catch {
        const delaySeconds = Math.min(600, Math.pow(2, msg.attempts || 1));
        msg.retry({ delaySeconds });
      }
    }
  },
};
