/**
 * `chat-core-worker` — Reemplazo 100% Cloudflare de `chat-core` sobre:
 * - Cloudflare D1 (SQLite global, < 5 ms)
 * - Cloudflare Durable Objects con WebSocket Hibernation (cero Socket.IO)
 * - Cloudflare Realtime SFU + `call-media-engine` (grabación Dual-Channel en R2)
 * - Cloudflare R2 (adjuntos del chat), Queues (webhooks) y KV (caché `/auth/me`)
 */

import { authenticatePlatform, isTicketsPlatform, resolveCitizen } from './auth.js';
import {
  findConversationByTicketId,
  findOrCreateConversation,
  listMessagesByTicketOrConv,
  persistCallRecording,
  recordMessage,
  toCallData,
  toCallHistoryData,
} from './db.js';
import { RealtimeHubDO } from './RealtimeHubDO.js';
import { getIceServers } from './sfu.js';
import {
  asString,
  isObjectId,
  jsonResponse,
  normalizeCedula,
  objectIdHex,
  sha256Hex,
  signAgentToken,
  timingSafeEqual,
  verifyAgentToken,
} from './utils.js';

export { RealtimeHubDO };

function getHubStub(env) {
  return env.REALTIME_HUB.get(env.REALTIME_HUB.idFromName('global-hub-v1'));
}

async function emitHub(env, { ns, rooms, event, data }) {
  const stub = getHubStub(env);
  await stub.fetch('https://hub.internal/hub/emit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ns, rooms, event, data }),
  });
}

function bearerToken(request) {
  const auth = request.headers.get('authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

async function ticketsProxyFetch(env, path, { method = 'GET', body } = {}) {
  const base = (env.TICKETS_API_URL || '').trim().replace(/\/+$/, '');
  const key = (env.NOTIFICATIONS_API_KEY || '').trim();
  const headers = { 'X-Api-Key': key, Accept: 'application/json' };
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${base}${path}`, init);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

async function createCallRow(env, { conversation, direction = 'agent_to_citizen', institutionCode = '', agentName = 'Agente', agentId = '', systemName = '', caseNumber = '', customerPhone = '', callerLocation = null, parish = '', falseAlarmCount = 0 }) {
  const id = objectIdHex();
  const now = new Date().toISOString();
  const rawToken = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const tokenHash = await sha256Hex(rawToken);
  const lat = Number.isFinite(Number(callerLocation?.lat)) ? Number(callerLocation.lat) : null;
  const lng = Number.isFinite(Number(callerLocation?.lng)) ? Number(callerLocation.lng) : null;
  const acc = Number.isFinite(Number(callerLocation?.accuracy)) ? Number(callerLocation.accuracy) : null;

  await env.DB.prepare(
    `INSERT INTO calls
     (id, conversation_id, platform_id, direction, institution_code, customer_id, customer_name, customer_phone,
      external_ticket_id, caller_lat, caller_lng, caller_accuracy, caller_loc_updated_at, parish, false_alarm_count,
      agent_name, system_name, case_number, agent_id, agent_token_hash, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ringing', ?, ?)`,
  )
    .bind(
      id,
      conversation.id,
      conversation.platform_id,
      direction,
      String(institutionCode || '').toUpperCase(),
      conversation.customer_id,
      conversation.customer_name || 'Ciudadano',
      asString(customerPhone || conversation.customer_phone, { max: 40 }),
      conversation.external_ticket_id || '',
      lat,
      lng,
      acc,
      lat != null && lng != null ? now : null,
      asString(parish, { max: 120 }),
      Math.max(0, Number(falseAlarmCount) || 0),
      asString(agentName, { max: 120 }) || 'Agente',
      asString(systemName, { max: 120 }),
      asString(caseNumber, { max: 40 }),
      asString(agentId, { max: 64 }),
      tokenHash,
      now,
      now,
    )
    .run();

  const row = await env.DB.prepare('SELECT * FROM calls WHERE id = ?').bind(id).first();
  return { row, agentToken: rawToken, iceServers: await getIceServers(env) };
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return jsonResponse({ ok: true }, 204);
    const url = new URL(request.url);
    const p = url.pathname;

    // ─── Salud (mínima, sin exponer detalles internos de infraestructura) ──
    if (p === '/health' || p === '/api/integrations/health') {
      return jsonResponse({ ok: true, status: 'live' });
    }

    // ─── WebSocket Nativo (/ws/client y /ws/agent) ─────────────────────────
    if (p === '/ws/client' && request.headers.get('Upgrade') === 'websocket') {
      const apiKey = url.searchParams.get('apiKey') || request.headers.get('x-api-key') || '';
      const platform = await authenticatePlatform(apiKey, env);
      if (!platform) return jsonResponse({ error: 'API Key no autorizada' }, 401);

      const rawTok = url.searchParams.get('token') || bearerToken(request);
      let customerId = normalizeCedula(url.searchParams.get('customerId') || '');
      let customerName = asString(url.searchParams.get('customerName') || '', { max: 200 });
      if (rawTok) {
        const citizen = await resolveCitizen(rawTok, env).catch(() => null);
        if (!citizen) return jsonResponse({ error: 'Sesión inválida' }, 401);
        customerId = citizen.cedula;
        if (citizen.name) customerName = citizen.name;
      }
      if (!customerId) return jsonResponse({ error: 'customerId requerido' }, 400);

      const ticketId = asString(url.searchParams.get('ticketId') || '', { max: 128 });
      const rooms = [`customer-${platform.id}-${customerId}`];
      if (ticketId) {
        rooms.push(ticketId);
        const conv = await findConversationByTicketId(env.DB, ticketId);
        if (conv) rooms.push(conv.id);
      }

      const headers = new Headers(request.headers);
      headers.set(
        'x-ws-meta',
        JSON.stringify({
          ns: '/client',
          platformId: platform.id,
          customerId,
          customerName: customerName || 'Ciudadano',
          ticketId,
          initialRooms: rooms,
        }),
      );
      return getHubStub(env).fetch(new Request(request.url, { headers }));
    }

    if (p === '/ws/agent' && request.headers.get('Upgrade') === 'websocket') {
      const token = url.searchParams.get('token') || bearerToken(request);
      const apiKey = url.searchParams.get('apiKey') || request.headers.get('x-api-key') || '';
      let agentName = asString(url.searchParams.get('agentName') || '', { max: 120 });
      let agentId = '';
      let agentRole = '';

      if (token) {
        const payload = await verifyAgentToken(token, env.AGENT_TOKEN_SECRET || '');
        if (!payload) return jsonResponse({ error: 'Token de agente inválido' }, 401);
        agentName = payload.name || agentName || 'Agente';
        agentId = String(payload.sub || payload.id || '');
        agentRole = String(payload.role || '');
      } else if (apiKey) {
        const platform = await authenticatePlatform(apiKey, env);
        if (!platform || !isTicketsPlatform(platform)) return jsonResponse({ error: 'No autorizado' }, 401);
        agentName = agentName || 'Agente';
      } else {
        return jsonResponse({ error: 'Token de agente requerido' }, 401);
      }

      const headers = new Headers(request.headers);
      headers.set(
        'x-ws-meta',
        JSON.stringify({ ns: '/agent', agentName, agentId, agentRole, initialRooms: [] }),
      );
      return getHubStub(env).fetch(new Request(request.url, { headers }));
    }

    // ─── Webhook interno desde `call-media-engine` ─────────────────────────
    const mediaEvtMatch = p.match(/^\/api\/integrations\/calls\/([a-f0-9]{24})\/media-event$/i);
    if (request.method === 'POST' && mediaEvtMatch) {
      const expected = (env.MEDIA_ENGINE_SECRET || '').trim();
      const provided = (request.headers.get('x-media-engine-secret') || '').trim();
      if (!expected || !timingSafeEqual(provided, expected)) return jsonResponse({ error: 'No autorizado' }, 401);
      const body = await request.json().catch(() => ({}));
      await getHubStub(env).fetch('https://hub.internal/hub/media-event', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ callId: mediaEvtMatch[1], ...body }),
      });
      return jsonResponse({ success: true });
    }

    // ─── Subidas directas a R2 (`/api/uploads/image|audio|file`) ───────────
    if (request.method === 'POST' && /^\/api\/uploads\/(image|audio|file)$/.test(p)) {
      const platform = await authenticatePlatform(request.headers.get('x-api-key'), env);
      if (!platform) return jsonResponse({ success: false, error: 'API Key no autorizada' }, 401);
      const form = await request.formData().catch(() => null);
      if (!form) return jsonResponse({ error: 'multipart/form-data requerido' }, 400);
      const file = form.get('image') || form.get('audio') || form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function') return jsonResponse({ error: 'Archivo requerido' }, 400);
      if (file.size > 25 * 1024 * 1024) return jsonResponse({ error: 'El archivo supera 25 MB' }, 400);

      const folder = env.BUCKET_FOLDER || 'ticket_chat';
      const now = new Date();
      const cleanName = String(file.name || 'archivo.bin').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
      const key = `${folder}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${crypto.randomUUID()}-${cleanName}`;
      const bytes = await file.arrayBuffer();
      const mimeType = String(file.type || 'application/octet-stream');
      await env.MEDIA_BUCKET.put(key, bytes, {
        httpMetadata: { contentType: mimeType, cacheControl: 'public, max-age=31536000, immutable' },
      });
      const publicBase = (env.PUBLIC_MEDIA_URL || '').replace(/\/+$/, '');
      return jsonResponse(
        { success: true, key, url: `${publicBase}/media/${key}`, mimeType, sizeBytes: bytes.byteLength, fileName: cleanName },
        201,
      );
    }

    // ─── Rutas autenticadas por API Key de Plataforma ──────────────────────
    const platform = await authenticatePlatform(request.headers.get('x-api-key'), env);
    if (!platform) return jsonResponse({ success: false, error: 'API Key no autorizada' }, 401);

    // 1) Llamadas (Sistema de Tickets)
    if (p === '/api/integrations/calls' && request.method === 'POST') {
      if (!isTicketsPlatform(platform)) return jsonResponse({ error: 'Solo el Sistema de Tickets puede iniciar llamadas' }, 403);
      const body = await request.json().catch(() => ({}));
      const conv = await findConversationByTicketId(env.DB, body.ticketId, { activeOnly: true });
      if (!conv) return jsonResponse({ error: 'El caso no tiene un chat activo con el ciudadano' }, 404);
      const { row, agentToken, iceServers } = await createCallRow(env, {
        conversation: conv,
        direction: 'agent_to_citizen',
        institutionCode: body.institutionCode || '',
        agentName: body.agentName || 'Agente',
        agentId: body.agentId || '',
        systemName: body.systemName || '',
        caseNumber: body.caseNumber || '',
      });
      return jsonResponse({ success: true, ...toCallData(row), agentToken, iceServers }, 201);
    }

    if (p === '/api/integrations/calls' && request.method === 'GET') {
      if (!isTicketsPlatform(platform)) return jsonResponse({ error: 'No autorizado' }, 403);
      const ticketId = asString(url.searchParams.get('ticketId'), { max: 128 });
      if (!ticketId) return jsonResponse({ error: 'ticketId es obligatorio' }, 400);
      const res = await env.DB.prepare('SELECT * FROM calls WHERE external_ticket_id = ? ORDER BY created_at DESC LIMIT 50')
        .bind(ticketId)
        .all();
      return jsonResponse({ success: true, calls: (res.results || []).map(toCallHistoryData) });
    }

    const recMatch = p.match(/^\/api\/integrations\/calls\/([a-f0-9]{24})\/recording$/i);
    if (recMatch && request.method === 'POST') {
      if (!isTicketsPlatform(platform)) return jsonResponse({ error: 'No autorizado' }, 403);
      const body = await request.json().catch(() => ({}));
      const saved = await persistCallRecording(env.DB, recMatch[1], body);
      if (!saved) return jsonResponse({ error: 'Llamada no encontrada' }, 404);
      return jsonResponse({ success: true, call: toCallHistoryData(saved) }, 201);
    }

    // 2) Conversaciones y Mensajes (Sistema de Tickets)
    if (p === '/api/integrations/conversations/link' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const conv = await findOrCreateConversation(env.DB, {
        platformId: platform.id,
        customerId: normalizeCedula(body.customerId || body.cedula),
        customerName: body.customerName || '',
        customerPhone: body.customerPhone || '',
        externalTicketId: body.ticketId || body.externalTicketId || '',
      });
      return jsonResponse({ success: true, conversationId: conv.id, conversation: conv });
    }

    const convMsgMatch = p.match(/^\/api\/integrations\/conversations\/([^/]+)\/messages$/);
    if (convMsgMatch && request.method === 'GET') {
      const idOrTicket = decodeURIComponent(convMsgMatch[1]);
      const conv =
        (await env.DB.prepare('SELECT * FROM conversations WHERE id = ? OR external_ticket_id = ? LIMIT 1')
          .bind(idOrTicket, idOrTicket)
          .first()) || null;
      const messages = conv ? await listMessagesByTicketOrConv(env.DB, { conversationId: conv.id }) : [];
      return jsonResponse({ success: true, conversationId: conv?.id || null, status: conv?.status || 'open', messages });
    }

    const convCloseMatch = p.match(/^\/api\/integrations\/conversations\/([^/]+)\/close$/);
    if (convCloseMatch && request.method === 'POST') {
      const idOrTicket = decodeURIComponent(convCloseMatch[1]);
      const now = new Date().toISOString();
      await env.DB.prepare("UPDATE conversations SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ? OR external_ticket_id = ?")
        .bind(now, now, idOrTicket, idOrTicket)
        .run();
      await emitHub(env, { ns: '/client', rooms: [idOrTicket], event: 'conversation_closed', data: { ticketId: idOrTicket } });
      return jsonResponse({ success: true });
    }

    if (p === '/api/integrations/messages' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const conv = body.conversationId
        ? await env.DB.prepare('SELECT * FROM conversations WHERE id = ?').bind(body.conversationId).first()
        : await findConversationByTicketId(env.DB, body.ticketId);
      if (!conv) return jsonResponse({ error: 'Conversación no encontrada' }, 404);
      const saved = await recordMessage(env.DB, {
        conversationId: conv.id,
        externalTicketId: conv.external_ticket_id || body.ticketId || '',
        customerId: conv.customer_id,
        senderType: body.senderType || 'agent',
        senderName: body.senderName || 'Agente',
        senderAvatar: body.senderAvatar || '',
        messageType: body.messageType || 'text',
        content: body.content || '',
        attachment: body.attachment || null,
      });
      const rooms = [conv.id, ...(conv.external_ticket_id ? [conv.external_ticket_id] : [])];
      await emitHub(env, { ns: '/agent', rooms, event: 'new_message', data: saved });
      await emitHub(env, { ns: '/client', rooms: [...rooms, `customer-${conv.platform_id}-${conv.customer_id}`], event: 'new_message', data: saved });
      return jsonResponse({ success: true, message: saved }, 201);
    }

    // 3) Emergencias Polimaracaibo SOS (App del Ciudadano)
    if (p === '/api/integrations/emergency/polimaracaibo/call' || p === '/api/integrations/emergency/polimaracaibo/silent') {
      if (request.method !== 'POST') return jsonResponse({ error: 'Método no permitido' }, 405);
      const citizen = await resolveCitizen(bearerToken(request), env).catch(() => null);
      if (!citizen) return jsonResponse({ error: 'Sesión requerida' }, 401);

      const mode = p.endsWith('/silent') ? 'silent' : 'call';
      const body = await request.json().catch(() => ({}));
      const tk = await ticketsProxyFetch(env, '/integrations/chat-core/emergency/polimaracaibo', {
        method: 'POST',
        body: {
          mode,
          cedula: citizen.cedula,
          name: citizen.name,
          email: citizen.email,
          phone: citizen.phone,
          location: body.location || null,
          description: body.description || '',
        },
      });
      if (!tk.ok) return jsonResponse(tk.data, tk.status);

      const ticketId = String(tk.data?.ticketId || tk.data?.data?._id || '');
      const caseNumber = String(tk.data?.caseNumber || tk.data?.data?.id || '');
      const conv = await findOrCreateConversation(env.DB, {
        platformId: platform.id,
        customerId: citizen.cedula,
        customerName: citizen.name,
        customerPhone: citizen.phone,
        externalTicketId: ticketId,
      });

      if (mode === 'silent') {
        await emitHub(env, {
          ns: '/agent',
          rooms: ['sala-PM'],
          event: 'sala_silent_sos',
          data: { ticketId, caseNumber, customerName: citizen.name, customerId: citizen.cedula, location: body.location || null },
        });
        return jsonResponse({ success: true, mode: 'silent', ticketId, caseNumber, conversationId: conv.id }, 201);
      }

      const { row, iceServers } = await createCallRow(env, {
        conversation: conv,
        direction: 'citizen_to_sala',
        institutionCode: 'PM',
        agentName: 'Sala Situacional Polimaracaibo',
        systemName: 'Polimaracaibo',
        caseNumber,
        customerPhone: citizen.phone,
        callerLocation: body.location || null,
        parish: tk.data?.parish || '',
        falseAlarmCount: tk.data?.falseAlarmCount || 0,
      });

      return jsonResponse(
        {
          success: true,
          mode: 'call',
          ...toCallData(row),
          iceServers,
        },
        201,
      );
    }

    // 4) Pasarela Ciudadana de Tickets (`/api/integrations/tickets*`)
    if (p === '/api/integrations/tickets' || p.startsWith('/api/integrations/tickets/')) {
      const citizen = await resolveCitizen(bearerToken(request), env).catch(() => null);
      if (!citizen) return jsonResponse({ error: 'Sesión requerida' }, 401);
      const qs = new URLSearchParams(url.search);
      qs.set('cedula', citizen.cedula);
      const subPath = `${p.replace('/api/integrations', '/integrations/chat-core')}?${qs.toString()}`;
      const body = request.method === 'GET' ? undefined : { ...(await request.json().catch(() => ({}))), cedula: citizen.cedula, name: citizen.name, email: citizen.email, phone: citizen.phone };
      const tk = await ticketsProxyFetch(env, subPath, { method: request.method, body });
      return jsonResponse(tk.data, tk.status);
    }

    // 5) Pasarela Policial `POLICE` (`/api/integrations/police/*`)
    if (p.startsWith('/api/integrations/police/')) {
      const citizen = await resolveCitizen(bearerToken(request), env, { shortCache: true }).catch(() => null);
      if (!citizen) return jsonResponse({ error: 'Sesión requerida' }, 401);
      if (!citizen.isPolice) return jsonResponse({ error: 'Acceso exclusivo para funcionarios de Polimaracaibo' }, 403);

      const officerId = citizen.customerId || citizen.cedula;
      const isValidTicketId = (id) => /^[A-Za-z0-9_-]{4,64}$/.test(id);
      const verifyOfficerCaseAccess = async (ticketId) => {
        if (!isValidTicketId(ticketId)) return { ok: false, status: 400, error: 'ticketId inválido' };
        const qsCheck = new URLSearchParams({ cedula: citizen.cedula, officerId });
        const check = await ticketsProxyFetch(
          env,
          `/integrations/chat-core/police/cases/${encodeURIComponent(ticketId)}?${qsCheck.toString()}`,
          { method: 'GET' },
        );
        if (!check.ok) {
          return { ok: false, status: check.status === 404 ? 404 : 403, error: 'No tienes autorización sobre este caso policial' };
        }
        return { ok: true, data: check.data };
      };

      if (p === '/api/integrations/police/agent-token' && request.method === 'GET') {
        const requestedTicketId = (url.searchParams.get('ticketId') || '').trim();
        let scopedTicketId = null;
        if (requestedTicketId) {
          const access = await verifyOfficerCaseAccess(requestedTicketId);
          if (!access.ok) return jsonResponse({ error: access.error }, access.status);
          scopedTicketId = requestedTicketId;
        }
        const token = await signAgentToken(
          {
            sub: officerId,
            name: citizen.name || 'Oficial Polimaracaibo',
            role: 'POLICE',
            cedula: citizen.cedula,
            ...(scopedTicketId ? { scopedTicketId } : {}),
          },
          env.AGENT_TOKEN_SECRET || '',
          2 * 3600, // 2h en lugar de 12h
        );
        return jsonResponse({ success: true, token, officerName: citizen.name || 'Polimaracaibo' });
      }

      const offCallMatch = p.match(/^\/api\/integrations\/police\/cases\/([^/]+)\/call$/);
      if (offCallMatch && request.method === 'POST') {
        const ticketId = decodeURIComponent(offCallMatch[1]);
        const access = await verifyOfficerCaseAccess(ticketId);
        if (!access.ok) return jsonResponse({ error: access.error }, access.status);
        const conv = await findConversationByTicketId(env.DB, ticketId, { activeOnly: true });
        if (!conv) return jsonResponse({ error: 'El caso no tiene chat activo' }, 404);
        const { row, agentToken, iceServers } = await createCallRow(env, {
          conversation: conv,
          direction: 'officer_to_citizen',
          institutionCode: 'PM',
          agentName: `${citizen.name || 'Oficial'} - Polimaracaibo`,
          agentId: officerId,
          systemName: 'Polimaracaibo',
        });
        return jsonResponse({ success: true, ...toCallData(row), agentToken, iceServers }, 201);
      }

      const offMsgMatch = p.match(/^\/api\/integrations\/police\/cases\/([^/]+)\/messages$/);
      if (offMsgMatch && request.method === 'GET') {
        const ticketId = decodeURIComponent(offMsgMatch[1]);
        const access = await verifyOfficerCaseAccess(ticketId);
        if (!access.ok) return jsonResponse({ error: access.error }, access.status);
        const conv = await findConversationByTicketId(env.DB, ticketId);
        const messages = conv ? await listMessagesByTicketOrConv(env.DB, { conversationId: conv.id }) : [];
        return jsonResponse({ success: true, conversationId: conv?.id || null, status: conv?.status || 'open', messages });
      }

      const qs = new URLSearchParams(url.search);
      qs.set('cedula', citizen.cedula);
      qs.set('officerId', officerId);
      const safePath = p
        .split('/')
        .map((seg, idx) => (idx === 0 ? '' : encodeURIComponent(decodeURIComponent(seg))))
        .join('/');
      const subPath = `${safePath.replace('/api/integrations', '/integrations/chat-core')}?${qs.toString()}`;
      const body = request.method === 'GET' ? undefined : { ...(await request.json().catch(() => ({}))), cedula: citizen.cedula, officerName: citizen.name, officerId };
      const tk = await ticketsProxyFetch(env, subPath, { method: request.method, body });
      if (p.endsWith('/support') && tk.ok) {
        await emitHub(env, { ns: '/agent', rooms: ['sala-PM'], event: 'police_support_requested', data: { ...tk.data, officerName: citizen.name } });
      }
      return jsonResponse(tk.data, tk.status);
    }

    // 6) Notificaciones en tiempo real desde Tickets (`ticket_status_changed`, etc.)
    if (p === '/api/integrations/notify' && request.method === 'POST') {
      if (!isTicketsPlatform(platform)) return jsonResponse({ error: 'No autorizado' }, 403);
      const body = await request.json().catch(() => ({}));
      const rooms = [];
      if (body.ticketId) rooms.push(String(body.ticketId));
      if (body.cedula) rooms.push(`customer-${platform.id}-${normalizeCedula(body.cedula)}`);
      if (rooms.length && body.event) {
        await emitHub(env, { ns: '/client', rooms, event: body.event, data: body.data || body });
      }
      return jsonResponse({ success: true });
    }

    return jsonResponse({ error: 'Ruta no encontrada' }, 404);
  },
};
