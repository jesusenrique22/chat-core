/**
 * `RealtimeHubDO` — Durable Object con WebSocket Hibernation API (cero Socket.IO).
 *
 * Protocolo JSON sobre WebSocket nativo (`wss://`):
 *   Cliente -> Servidor: { t: "ev", e: "<evento>", d: <payload>, id?: "<ackId>" }
 *   Servidor -> Cliente: { t: "ev", e: "<evento>", d: <payload> }
 *                      | { t: "ack", id: "<ackId>", d: <respuesta> }
 *   Heartbeat hibernado: `{"t":"ping"}` -> `{"t":"pong"}` (sin despertar el Durable Object)
 *
 * Gestiona en tiempo real con latencia < 5 ms:
 *   - Chat en vivo, recibos de lectura y salas de conversación
 *   - Sala Situacional (`sala-PM`) con claim atómico en D1
 *   - Señalización Cloudflare Realtime SFU (`call_sfu_publish`, `call_sfu_renegotiate`, `call_sfu_answer`)
 *   - Conferencia a 3 (Sala + Oficial + Ciudadano) y transferencia cálida (`call_leave_operator`)
 *   - Locuciones server-side + grabación Dual-Channel Estéreo en R2 vía `call-media-engine`
 */

import {
  findConversationByTicketId,
  findOrCreateConversation,
  logCallSummaryInChat,
  persistCallRecording,
  recordMessage,
  toCallData,
} from './db.js';
import {
  attachEgressAdapter,
  attachIngestAdapter,
  createSfuSession,
  farewellClipName,
  getIceServers,
  mediaEngineControl,
  noticeClipName,
  publishLocalTrack,
  renegotiateSession,
  subscribeRemoteTracks,
  waitClipName,
} from './sfu.js';
import { asString, isObjectId, jsonResponse, sha256Hex, timingSafeEqual } from './utils.js';

const callRoom = (callId) => `call-${callId}`;
const salaRoom = (inst) => `sala-${String(inst || '').trim().toUpperCase()}`;
const customerRoom = (platformId, customerId) => `customer-${platformId}-${customerId}`;

export class RealtimeHubDO {
  constructor(state, env) {
    this.ctx = state;
    this.env = env;
    // Hibernation auto-response: el DO no se despierta ni cobra CPU por heartbeats en reposo.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
    // Estado efímero en memoria para coordinación SFU activa (solo durante llamadas vivas).
    this.sfuRooms = new Map();
  }

  async fetch(request) {
    const url = new URL(request.url);

    // 1) Upgrade WebSocket nativo (/ws/client o /ws/agent)
    if (request.headers.get('Upgrade') === 'websocket') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      const meta = JSON.parse(request.headers.get('x-ws-meta') || '{}');
      const socketId = crypto.randomUUID();
      const rooms = new Set(meta.initialRooms || []);
      const attachment = {
        socketId,
        ns: meta.ns || '/client',
        platformId: meta.platformId || '',
        customerId: meta.customerId || '',
        customerName: meta.customerName || '',
        ticketId: meta.ticketId || '',
        agentName: meta.agentName || '',
        agentId: meta.agentId || '',
        agentRole: meta.agentRole || '',
        rooms: [...rooms],
      };

      this.ctx.acceptWebSocket(server, [attachment.ns, socketId]);
      server.serializeAttachment(attachment);

      // Reenviar llamadas entrantes pendientes al ciudadano recién conectado
      if (attachment.ns === '/client' && attachment.platformId && attachment.customerId) {
        void this.emitPendingCallsToClient(server, attachment);
      }

      return new Response(null, { status: 101, webSocket: client });
    }

    // 2) Endpoints internos invocados por `src/index.js`
    if (request.method === 'POST' && url.pathname === '/hub/emit') {
      const body = await request.json().catch(() => ({}));
      this.broadcastToRooms(body.ns || '/agent', body.rooms || [], body.event, body.data);
      return jsonResponse({ ok: true });
    }

    if (request.method === 'POST' && url.pathname === '/hub/media-event') {
      const body = await request.json().catch(() => ({}));
      await this.handleMediaEvent(body);
      return jsonResponse({ ok: true });
    }

    if (request.method === 'GET' && url.pathname === '/hub/stats') {
      const sockets = this.ctx.getWebSockets();
      return jsonResponse({ ok: true, connectedSockets: sockets.length, activeSfuCalls: this.sfuRooms.size });
    }

    return jsonResponse({ ok: false, error: 'Ruta DO no encontrada' }, 404);
  }

  getMeta(ws) {
    return ws.deserializeAttachment() || { socketId: '', ns: '/client', rooms: [] };
  }

  joinRoom(ws, room) {
    if (!room) return;
    const meta = this.getMeta(ws);
    if (!meta.rooms.includes(room)) {
      meta.rooms.push(room);
      ws.serializeAttachment(meta);
    }
  }

  leaveRoom(ws, room) {
    if (!room) return;
    const meta = this.getMeta(ws);
    meta.rooms = meta.rooms.filter((r) => r !== room);
    ws.serializeAttachment(meta);
  }

  sendEvent(ws, event, data) {
    try {
      ws.send(JSON.stringify({ t: 'ev', e: event, d: data }));
    } catch {}
  }

  sendAck(ws, id, data) {
    if (!id) return;
    try {
      ws.send(JSON.stringify({ t: 'ack', id, d: data }));
    } catch {}
  }

  broadcastToRooms(ns, rooms, event, data, { excludeSocketId = '' } = {}) {
    const roomSet = new Set(Array.isArray(rooms) ? rooms : [rooms]);
    for (const ws of this.ctx.getWebSockets(ns)) {
      const meta = this.getMeta(ws);
      if (excludeSocketId && meta.socketId === excludeSocketId) continue;
      if (meta.rooms.some((r) => roomSet.has(r))) {
        this.sendEvent(ws, event, data);
      }
    }
  }

  findSocketById(ns, socketId) {
    for (const ws of this.ctx.getWebSockets(ns)) {
      if (this.getMeta(ws).socketId === socketId) return ws;
    }
    return null;
  }

  countSocketsInRoom(ns, room) {
    let n = 0;
    for (const ws of this.ctx.getWebSockets(ns)) {
      if (this.getMeta(ws).rooms.includes(room)) n++;
    }
    return n;
  }

  async emitPendingCallsToClient(ws, meta) {
    try {
      const cutoff = new Date(Date.now() - 45_000).toISOString();
      const rows = await this.env.DB.prepare(
        `SELECT * FROM calls
         WHERE platform_id = ? AND customer_id = ? AND direction != 'citizen_to_sala'
           AND status = 'ringing' AND invited_at IS NOT NULL AND created_at > ?`,
      )
        .bind(meta.platformId, meta.customerId, cutoff)
        .all();
      for (const row of rows.results || []) {
        this.sendEvent(ws, 'call_incoming', toCallData(row));
      }
    } catch {}
  }

  async emitPendingSalaCalls(ws, inst) {
    try {
      const cutoff = new Date(Date.now() - 60_000).toISOString();
      const rows = await this.env.DB.prepare(
        `SELECT * FROM calls
         WHERE direction = 'citizen_to_sala' AND institution_code = ?
           AND status = 'ringing' AND invited_at IS NOT NULL AND created_at > ?
         ORDER BY created_at ASC`,
      )
        .bind(inst, cutoff)
        .all();
      for (const row of rows.results || []) {
        this.sendEvent(ws, 'sala_call_incoming', toCallData(row));
      }
    } catch {}
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string') return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.t !== 'ev' || !msg.e) return;

    const meta = this.getMeta(ws);
    const ack = (res) => this.sendAck(ws, msg.id, res);
    const data = msg.d && typeof msg.d === 'object' ? msg.d : {};

    try {
      if (meta.ns === '/agent') {
        await this.handleAgentEvent(ws, meta, msg.e, data, ack);
      } else {
        await this.handleClientEvent(ws, meta, msg.e, data, ack);
      }
    } catch (err) {
      ack({ success: false, error: err?.message || 'Error interno' });
    }
  }

  async webSocketClose(ws) {
    await this.handleSocketDisconnect(ws);
  }

  async webSocketError(ws) {
    await this.handleSocketDisconnect(ws);
  }

  async handleSocketDisconnect(ws) {
    const meta = this.getMeta(ws);
    for (const room of meta.rooms) {
      if (!room.startsWith('call-')) continue;
      const callId = room.slice(5);
      const sfuRoom = this.sfuRooms.get(callId);
      if (sfuRoom) sfuRoom.participants.delete(meta.socketId);
      const otherNs = meta.ns === '/agent' ? '/client' : '/agent';
      this.broadcastToRooms(otherNs, [room], 'call_peer_disconnected', { callId });
    }
  }

  // ─── Eventos /agent (Panel Sala Situacional + Oficial POLICE) ──────────────

  async handleAgentEvent(ws, meta, event, data, ack) {
    if (event === 'join_sala') {
      const inst = String(data.institutionCode || '').trim().toUpperCase();
      if (!inst) return ack({ success: false, error: 'institutionCode requerido' });
      // Un oficial POLICE solo puede unirse a sala-PM, nunca a salas de otras instituciones
      if (meta.agent?.role === 'POLICE' && inst !== 'PM') {
        return ack({ success: false, error: 'Sala no autorizada para este rol' });
      }
      const room = salaRoom(inst);
      this.joinRoom(ws, room);
      ack({ success: true, salaRoom: room });
      await this.emitPendingSalaCalls(ws, inst);
      return;
    }

    if (event === 'leave_sala') {
      const inst = String(data.institutionCode || '').trim().toUpperCase();
      if (inst) this.leaveRoom(ws, salaRoom(inst));
      return ack({ success: true });
    }

    if (event === 'join_conversation' || event === 'agent_join') {
      const convId = asString(data.conversationId || data.ticketId, { max: 128 });
      if (!convId) return ack({ success: false, error: 'conversationId o ticketId requerido' });
      if (meta.agent?.scopedTicketId && convId !== meta.agent.scopedTicketId) {
        const conv = await findConversationByTicketId(this.env.DB, meta.agent.scopedTicketId).catch(() => null);
        if (!conv || conv.id !== convId) {
          return ack({ success: false, error: 'Conversación fuera del alcance del token' });
        }
      }
      this.joinRoom(ws, convId);
      return ack({ success: true });
    }

    if (event === 'send_message' || event === 'agent_send_message') {
      return this.handleSendMessage(ws, meta, data, 'agent', ack);
    }

    if (event === 'call_join') {
      const callId = isObjectId(data.callId);
      const token = asString(data.token, { max: 128 });
      if (!callId || !token) return ack({ success: false, error: 'callId y token son obligatorios' });
      const row = await this.env.DB.prepare('SELECT * FROM calls WHERE id = ?').bind(callId).first();
      const hash = await sha256Hex(token);
      if (!row || !row.agent_token_hash || !timingSafeEqual(row.agent_token_hash, hash)) {
        return ack({ success: false, error: 'Llamada no autorizada' });
      }
      if (!['ringing', 'active'].includes(row.status)) {
        return ack({ success: false, error: 'La llamada ya terminó', status: row.status });
      }
      this.joinRoom(ws, callRoom(callId));
      if (!row.invited_at && row.status === 'ringing') {
        const now = new Date().toISOString();
        await this.env.DB.prepare("UPDATE calls SET invited_at = ?, updated_at = ? WHERE id = ? AND invited_at IS NULL")
          .bind(now, now, callId)
          .run();
        const fresh = await this.env.DB.prepare('SELECT * FROM calls WHERE id = ?').bind(callId).first();
        this.broadcastToRooms('/client', [customerRoom(fresh.platform_id, fresh.customer_id), fresh.conversation_id], 'call_incoming', toCallData(fresh));
        void this.sendCallPush(fresh, 'call');
        return ack({ success: true, call: toCallData(fresh) });
      }
      return ack({ success: true, call: toCallData(row) });
    }

    if (event === 'sala_call_claim') {
      const callId = isObjectId(data.callId);
      if (!callId) return ack({ success: false, error: 'callId es obligatorio' });
      const agentName = asString(data.agentName, { max: 120 }) || meta.agentName || 'Sala Polimaracaibo';
      const agentId = asString(data.agentId, { max: 64 }) || meta.agentId || '';
      const now = new Date().toISOString();

      // Claim atómico en D1 SQLite: exactamente 1 operador gana.
      const res = await this.env.DB.prepare(
        `UPDATE calls SET status = 'active', answered_at = ?, agent_name = ?, agent_id = ?, updated_at = ?
         WHERE id = ? AND direction = 'citizen_to_sala' AND status = 'ringing'`,
      )
        .bind(now, agentName, agentId, now, callId)
        .run();

      if (!res.meta?.changes) {
        return ack({ success: false, error: 'La llamada ya fue contestada por otro operador o finalizó' });
      }
      const call = await this.env.DB.prepare('SELECT * FROM calls WHERE id = ?').bind(callId).first();
      this.joinRoom(ws, callRoom(callId));
      if (call.institution_code) {
        this.broadcastToRooms(
          '/agent',
          [salaRoom(call.institution_code)],
          'sala_call_claimed',
          { callId, ticketId: call.external_ticket_id || null, caseNumber: call.case_number || '', claimedBy: agentName },
          { excludeSocketId: meta.socketId },
        );
      }
      this.broadcastToRooms('/client', [callRoom(callId)], 'call_accepted', { callId, callerName: agentName });
      return ack({ success: true, call: toCallData(call), iceServers: await getIceServers(this.env) });
    }

    if (event === 'call_sfu_publish') {
      const role = String(data.role || '').toLowerCase() === 'officer' || meta.agentRole === 'POLICE' ? 'officer' : 'operator';
      const res = await this.handleSfuPublish(ws, meta, data, role);
      return ack({ success: true, ...res });
    }

    if (event === 'call_sfu_answer') {
      await this.handleSfuAnswer(meta, data);
      return ack({ success: true });
    }

    if (event === 'call_join_conference') {
      const callId = isObjectId(data.callId);
      const ticketId = asString(data.ticketId, { max: 128 });
      const call = callId
        ? await this.env.DB.prepare("SELECT * FROM calls WHERE id = ? AND status = 'active'").bind(callId).first()
        : ticketId
          ? await this.env.DB.prepare("SELECT * FROM calls WHERE external_ticket_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1")
              .bind(ticketId)
              .first()
          : null;
      if (!call) return ack({ success: false, error: 'No hay una llamada activa para unirse' });
      this.joinRoom(ws, callRoom(call.id));
      const joinedEvt = {
        callId: call.id,
        role: meta.agentRole === 'POLICE' ? 'officer' : 'operator',
        displayName: asString(data.agentName, { max: 120 }) || meta.agentName || 'Oficial',
      };
      this.broadcastToRooms('/agent', [callRoom(call.id)], 'call_participant_joined', joinedEvt);
      this.broadcastToRooms('/client', [callRoom(call.id)], 'call_participant_joined', joinedEvt);
      return ack({ success: true, call: toCallData(call), iceServers: await getIceServers(this.env) });
    }

    if (event === 'call_leave_operator') {
      const callId = isObjectId(data.callId);
      if (!callId) return ack({ success: false, error: 'callId requerido' });
      this.sfuRooms.get(callId)?.participants.delete(meta.socketId);
      this.leaveRoom(ws, callRoom(callId));
      this.broadcastToRooms('/agent', [callRoom(callId)], 'call_participant_left', { callId, role: 'operator' });
      return ack({ success: true });
    }

    if (event === 'call_end') {
      const callId = isObjectId(data.callId);
      if (!callId) return ack({ success: false, error: 'callId requerido' });
      const call = await this.env.DB.prepare('SELECT * FROM calls WHERE id = ?').bind(callId).first();
      if (!call || !['ringing', 'active'].includes(call.status)) return ack({ success: true, ended: false });

      const farewellClip = !data.force && call.status === 'active' ? farewellClipName(call.institution_code) : null;
      const sfuRoom = this.sfuRooms.get(callId);
      if (farewellClip && sfuRoom?.systemTrack && !sfuRoom.farewellPending) {
        sfuRoom.farewellPending = true;
        this.broadcastToRooms('/agent', [callRoom(callId)], 'call_farewell', { callId, farewell: true });
        await mediaEngineControl(this.env, callId, 'play', {
          clip: farewellClip,
          loop: false,
          beepAfter: false,
          callbackEvent: 'farewell_done',
        });
        return ack({ success: true, ended: false, farewell: true });
      }
      await this.finishCall(callId, {
        status: call.status === 'ringing' ? 'cancelled' : 'ended',
        reason: call.status === 'ringing' ? 'caller_cancelled' : 'hangup',
        endedBy: 'agent',
      });
      return ack({ success: true, ended: true });
    }

    ack({ success: false, error: `Evento /agent no soportado: ${event}` });
  }

  // ─── Eventos /client (App del Ciudadano) ─────────────────────────────────

  async handleClientEvent(ws, meta, event, data, ack) {
    if (event === 'join_conversation' || event === 'join_chat') {
      const ticketId = asString(data.ticketId || meta.ticketId, { max: 128 });
      const convId = asString(data.conversationId, { max: 128 });
      let conv = convId
        ? await this.env.DB.prepare('SELECT * FROM conversations WHERE id = ?').bind(convId).first()
        : ticketId
          ? await findConversationByTicketId(this.env.DB, ticketId)
          : null;
      if (!conv && meta.platformId && meta.customerId && ticketId) {
        conv = await findOrCreateConversation(this.env.DB, {
          platformId: meta.platformId,
          customerId: meta.customerId,
          customerName: meta.customerName,
          externalTicketId: ticketId,
        });
      }
      if (conv) {
        this.joinRoom(ws, conv.id);
        if (conv.external_ticket_id) this.joinRoom(ws, conv.external_ticket_id);
        const rows = await this.env.DB.prepare(
          'SELECT * FROM messages WHERE conversation_id = ? ORDER BY timestamp ASC LIMIT 200',
        )
          .bind(conv.id)
          .all();
        const messages = (rows.results || []).map((r) => ({
          _id: r.id,
          id: r.id,
          conversationId: r.conversation_id,
          senderType: r.sender_type,
          senderName: r.sender_name || '',
          senderAvatar: r.sender_avatar || '',
          messageType: r.message_type || 'text',
          content: r.content || '',
          attachment: r.attachment_json ? JSON.parse(r.attachment_json) : null,
          timestamp: r.timestamp,
          createdAt: r.timestamp,
        }));
        return ack({ success: true, conversationId: conv.id, status: conv.status, messages });
      }
      if (ticketId) this.joinRoom(ws, ticketId);
      return ack({ success: true, conversationId: null, status: 'open', messages: [] });
    }

    if (event === 'send_message') {
      return this.handleSendMessage(ws, meta, data, 'customer', ack);
    }

    if (event === 'call_accept') {
      const callId = isObjectId(data.callId);
      if (!callId) return ack({ success: false, error: 'callId es obligatorio' });
      const now = new Date().toISOString();
      const res = await this.env.DB.prepare(
        "UPDATE calls SET status = 'active', answered_at = ?, updated_at = ? WHERE id = ? AND status = 'ringing' AND customer_id = ?",
      )
        .bind(now, now, callId, meta.customerId)
        .run();
      if (!res.meta?.changes) return ack({ success: false, error: 'La llamada ya no está disponible' });
      const call = await this.env.DB.prepare('SELECT * FROM calls WHERE id = ?').bind(callId).first();
      this.joinRoom(ws, callRoom(callId));
      this.broadcastToRooms(
        '/client',
        [customerRoom(meta.platformId, meta.customerId)],
        'call_answered_elsewhere',
        { callId },
        { excludeSocketId: meta.socketId },
      );
      this.broadcastToRooms('/agent', [callRoom(callId)], 'call_accepted', { callId });
      void this.sendCallPush(call, 'call_end');
      return ack({ success: true, call: toCallData(call), iceServers: await getIceServers(this.env) });
    }

    if (event === 'call_reject') {
      const callId = isObjectId(data.callId);
      if (!callId) return ack({ success: false, error: 'callId es obligatorio' });
      await this.finishCall(callId, { status: 'rejected', reason: 'rejected', endedBy: 'customer' });
      return ack({ success: true });
    }

    if (event === 'call_resume') {
      const callId = isObjectId(data.callId);
      const call = callId
        ? await this.env.DB.prepare("SELECT * FROM calls WHERE id = ? AND status = 'active' AND customer_id = ?")
            .bind(callId, meta.customerId)
            .first()
        : null;
      if (!call) return ack({ success: false, error: 'La llamada ya terminó' });
      this.joinRoom(ws, callRoom(callId));
      return ack({ success: true, call: toCallData(call), iceServers: await getIceServers(this.env) });
    }

    if (event === 'call_dial') {
      const callId = isObjectId(data.callId);
      if (!callId) return ack({ success: false, error: 'callId es obligatorio' });
      const call = await this.env.DB.prepare(
        "SELECT * FROM calls WHERE id = ? AND direction = 'citizen_to_sala' AND customer_id = ?",
      )
        .bind(callId, meta.customerId)
        .first();
      if (!call || !['ringing', 'active'].includes(call.status)) {
        return ack({ success: false, error: 'Llamada de emergencia no encontrada o finalizada' });
      }
      this.joinRoom(ws, callRoom(callId));
      if (!call.invited_at && call.status === 'ringing') {
        const now = new Date().toISOString();
        await this.env.DB.prepare('UPDATE calls SET invited_at = ?, updated_at = ? WHERE id = ? AND invited_at IS NULL')
          .bind(now, now, callId)
          .run();
        const fresh = await this.env.DB.prepare('SELECT * FROM calls WHERE id = ?').bind(callId).first();
        if (fresh.institution_code) {
          this.broadcastToRooms('/agent', [salaRoom(fresh.institution_code)], 'sala_call_incoming', toCallData(fresh));
        }
      }
      const inst = call.institution_code || 'PM';
      return ack({
        success: true,
        call: toCallData(call),
        operatorsOnline: this.countSocketsInRoom('/agent', salaRoom(inst)),
        sfuEnabled: Boolean(this.env.CLOUDFLARE_SFU_APP_ID),
        serverWaitVoice: Boolean(this.env.CALL_MEDIA_ENGINE_URL && this.env.MEDIA_ENGINE_SECRET),
        waitAudioUrl: `${(this.env.TICKETS_API_URL || '').replace(/\/+$/, '')}/sounds/espera-llamada-polimaracaibo.m4a`,
        iceServers: await getIceServers(this.env),
      });
    }

    if (event === 'call_sfu_publish') {
      const res = await this.handleSfuPublish(ws, meta, data, 'citizen');
      return ack({ success: true, ...res });
    }

    if (event === 'call_sfu_answer') {
      await this.handleSfuAnswer(meta, data);
      return ack({ success: true });
    }

    if (event === 'call_location_update') {
      const callId = isObjectId(data.callId);
      const lat = Number(data.lat);
      const lng = Number(data.lng);
      if (!callId || !Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return;
      const accuracy = Number.isFinite(Number(data.accuracy)) ? Number(data.accuracy) : null;
      const now = new Date().toISOString();
      await this.env.DB.prepare(
        `UPDATE calls SET caller_lat = ?, caller_lng = ?, caller_accuracy = ?, caller_loc_updated_at = ?, updated_at = ?
         WHERE id = ? AND customer_id = ?`,
      )
        .bind(lat, lng, accuracy, now, now, callId, meta.customerId)
        .run();
      const call = await this.env.DB.prepare('SELECT * FROM calls WHERE id = ?').bind(callId).first();
      if (call) {
        const rooms = [callRoom(callId)];
        if (call.institution_code) rooms.push(salaRoom(call.institution_code));
        this.broadcastToRooms('/agent', rooms, 'call_location_updated', {
          callId,
          ticketId: call.external_ticket_id || null,
          caseNumber: call.case_number || '',
          location: { lat, lng, accuracy },
        });
      }
      return;
    }

    if (event === 'call_end') {
      const callId = isObjectId(data.callId);
      if (!callId) return ack({ success: false, error: 'callId requerido' });
      const call = await this.env.DB.prepare('SELECT * FROM calls WHERE id = ?').bind(callId).first();
      if (call && ['ringing', 'active'].includes(call.status)) {
        await this.finishCall(callId, {
          status: call.status === 'ringing' ? 'cancelled' : 'ended',
          reason: call.status === 'ringing' ? 'caller_cancelled' : 'hangup',
          endedBy: 'customer',
        });
      }
      return ack({ success: true, ended: true });
    }

    ack({ success: false, error: `Evento /client no soportado: ${event}` });
  }

  // ─── Mensajería de chat en vivo (D1 + Queues) ────────────────────────────

  async handleSendMessage(ws, meta, data, senderType, ack) {
    const ticketId = asString(data.ticketId || meta.ticketId, { max: 128 });
    let convId = asString(data.conversationId, { max: 128 });
    let conv = convId
      ? await this.env.DB.prepare('SELECT * FROM conversations WHERE id = ?').bind(convId).first()
      : ticketId
        ? await findConversationByTicketId(this.env.DB, ticketId)
        : null;

    if (!conv && meta.platformId && meta.customerId) {
      conv = await findOrCreateConversation(this.env.DB, {
        platformId: meta.platformId,
        customerId: meta.customerId,
        customerName: meta.customerName,
        externalTicketId: ticketId,
      });
    }
    if (!conv) return ack({ success: false, error: 'Conversación no encontrada' });
    if (conv.status === 'closed') return ack({ success: false, error: 'La conversación está cerrada' });

    const saved = await recordMessage(this.env.DB, {
      conversationId: conv.id,
      externalTicketId: conv.external_ticket_id || ticketId,
      customerId: conv.customer_id,
      senderType,
      senderName: senderType === 'agent' ? data.senderName || meta.agentName || 'Agente' : meta.customerName || 'Ciudadano',
      senderAvatar: asString(data.senderAvatar, { max: 500 }),
      messageType: asString(data.messageType, { max: 20 }) || 'text',
      content: asString(data.content, { max: 4000 }),
      attachment: data.attachment || null,
    });

    const targetRooms = [conv.id];
    if (conv.external_ticket_id) targetRooms.push(conv.external_ticket_id);
    this.broadcastToRooms('/agent', targetRooms, 'new_message', saved);
    this.broadcastToRooms('/client', [...targetRooms, customerRoom(conv.platform_id, conv.customer_id)], 'new_message', saved);

    // Encolar notificación hacia `ticketsotravez` vía Cloudflare Queues
    if (senderType === 'customer' && this.env.WEBHOOK_QUEUE && this.env.NOTIFICATIONS_API_URL) {
      await this.env.WEBHOOK_QUEUE.send({
        url: this.env.NOTIFICATIONS_API_URL,
        label: `new_message:${conv.external_ticket_id || conv.id}`,
        payload: { event: 'new_message', ticketId: conv.external_ticket_id, conversationId: conv.id, message: saved },
      }).catch(() => {});
    }

    ack({ success: true, message: saved });
  }

  // ─── Coordinador Cloudflare Realtime SFU + `call-media-engine` ───────────

  getOrCreateSfuRoom(callId) {
    let room = this.sfuRooms.get(callId);
    if (!room) {
      room = {
        callId,
        participants: new Map(), // socketId -> { role, ns, socketId, sessionId, trackName, subscribedKeys: Set }
        systemTrack: null,
        noticePlayed: false,
        noticePending: false,
        farewellPending: false,
      };
      this.sfuRooms.set(callId, room);
    }
    return room;
  }

  async ensureSystemMedia(call) {
    const room = this.getOrCreateSfuRoom(call.id);
    if (room.systemTrack) return room.systemTrack;
    if (!this.env.CALL_MEDIA_ENGINE_URL || !this.env.MEDIA_ENGINE_SECRET) return null;

    await mediaEngineControl(this.env, call.id, 'init', {
      callId: call.id,
      ticketId: call.external_ticket_id || '',
      startRecording: true,
    });
    const ingest = await attachIngestAdapter(this.env, call.id, 'system-audio');
    if (ingest?.sessionId) {
      room.systemTrack = ingest;
    }
    return room.systemTrack;
  }

  async pushSubscriptions(callId, participant, tracks) {
    const fresh = tracks.filter((t) => {
      if (!t?.sessionId || !t?.trackName || t.sessionId === participant.sessionId) return false;
      const k = `${t.sessionId}:${t.trackName}`;
      return !participant.subscribedKeys.has(k);
    });
    if (!fresh.length) return;
    for (const t of fresh) participant.subscribedKeys.add(`${t.sessionId}:${t.trackName}`);

    try {
      const res = await subscribeRemoteTracks(this.env, participant.sessionId, fresh);
      const sdp = res?.sessionDescription?.sdp;
      if (sdp) {
        const ws = this.findSocketById(participant.ns, participant.socketId);
        if (ws) {
          this.sendEvent(ws, 'call_sfu_renegotiate', {
            callId,
            sessionId: participant.sessionId,
            sdp,
            tracks: fresh,
          });
        }
      }
    } catch {
      for (const t of fresh) participant.subscribedKeys.delete(`${t.sessionId}:${t.trackName}`);
    }
  }

  async syncSubscriptions(callId) {
    const room = this.sfuRooms.get(callId);
    if (!room) return;
    const list = [...room.participants.values()];
    for (const target of list) {
      const desired = [];
      if (room.systemTrack) desired.push({ ...room.systemTrack, role: 'system' });
      if (!room.noticePending && !room.farewellPending) {
        for (const other of list) {
          if (other.socketId !== target.socketId) {
            desired.push({ sessionId: other.sessionId, trackName: other.trackName, role: other.role });
          }
        }
      }
      await this.pushSubscriptions(callId, target, desired);
    }
  }

  async handleSfuPublish(ws, meta, data, role) {
    const callId = isObjectId(data.callId);
    const sdp = asString(data.sdp, { max: 65536 });
    const mid = asString(data.mid, { max: 16 }) || '0';
    if (!callId || !sdp) throw new Error('callId y sdp son obligatorios');

    const call = await this.env.DB.prepare('SELECT * FROM calls WHERE id = ?').bind(callId).first();
    if (!call || !['ringing', 'active'].includes(call.status)) throw new Error('La llamada ya terminó');

    const trackName = asString(data.trackName, { max: 64 }) || `${role}-${meta.socketId.slice(0, 8)}`;
    const sessionId = await createSfuSession(this.env, `${callId}-${role}`);
    const pub = await publishLocalTrack(this.env, sessionId, { sdp, mid, trackName });
    const answerSdp = pub?.sessionDescription?.sdp;
    if (!answerSdp) throw new Error('SFU no devolvió SDP answer');

    const room = this.getOrCreateSfuRoom(callId);
    const participant = {
      role,
      ns: meta.ns,
      socketId: meta.socketId,
      sessionId,
      trackName,
      subscribedKeys: new Set(),
    };
    room.participants.set(meta.socketId, participant);

    await this.env.DB.prepare(
      `INSERT INTO call_participants (call_id, role, socket_id, user_id, display_name, session_id, track_name, joined_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(callId, role, meta.socketId, meta.agentId || meta.customerId || '', meta.agentName || meta.customerName || '', sessionId, trackName, new Date().toISOString())
      .run();

    // Adjuntar Egress al media-engine para grabación Dual-Channel Estéreo en R2
    const sys = await this.ensureSystemMedia(call);
    void attachEgressAdapter(this.env, callId, { sessionId, trackName, role });

    const hasCitizen = [...room.participants.values()].some((p) => p.role === 'citizen');
    const hasStaff = [...room.participants.values()].some((p) => p.role === 'operator' || p.role === 'officer');

    if (call.direction === 'citizen_to_sala' && role === 'citizen' && call.status === 'ringing' && sys) {
      await this.pushSubscriptions(callId, participant, [{ ...sys, role: 'system' }]);
      const clip = waitClipName(call.institution_code);
      if (clip) void mediaEngineControl(this.env, callId, 'play', { clip, loop: true });
    } else if (hasCitizen && hasStaff && !room.noticePlayed && !room.noticePending) {
      if (sys) {
        room.noticePending = true;
        await mediaEngineControl(this.env, callId, 'stop-audio', {});
        await this.syncSubscriptions(callId);
        this.broadcastToRooms('/agent', [callRoom(callId)], 'call_announcing', { callId, announcing: true });
        this.broadcastToRooms('/client', [callRoom(callId)], 'call_announcing', { callId, announcing: true });
        const playRes = await mediaEngineControl(this.env, callId, 'play', {
          clip: noticeClipName(call.institution_code),
          loop: false,
          beepAfter: true,
          callbackEvent: 'notice_done',
        });
        if (!playRes?.ok) {
          room.noticePending = false;
          room.noticePlayed = true;
          await this.syncSubscriptions(callId);
        }
      } else {
        room.noticePlayed = true;
        await this.syncSubscriptions(callId);
      }
    } else {
      await this.syncSubscriptions(callId);
    }

    return { sessionId, sdp: answerSdp, trackName };
  }

  async handleSfuAnswer(meta, data) {
    const callId = isObjectId(data.callId);
    const sdp = asString(data.sdp, { max: 65536 });
    const room = this.sfuRooms.get(callId);
    const sessionId = asString(data.sessionId, { max: 128 }) || room?.participants.get(meta.socketId)?.sessionId;
    if (!sessionId || !sdp) throw new Error('sessionId y sdp son obligatorios');
    await renegotiateSession(this.env, sessionId, sdp);
  }

  async handleMediaEvent({ callId, event, recording }) {
    const room = this.sfuRooms.get(callId);
    if (event === 'notice_done' && room && !room.noticePlayed) {
      room.noticePending = false;
      room.noticePlayed = true;
      this.broadcastToRooms('/agent', [callRoom(callId)], 'call_announcing', { callId, announcing: false });
      this.broadcastToRooms('/client', [callRoom(callId)], 'call_announcing', { callId, announcing: false });
      await this.syncSubscriptions(callId);
    } else if (event === 'farewell_done') {
      await this.finishCall(callId, { status: 'ended', reason: 'hangup', endedBy: 'agent' });
    } else if (event === 'recording_ready' && recording) {
      await persistCallRecording(this.env.DB, callId, recording);
    }
  }

  async finishCall(callId, { status, reason, endedBy }) {
    const now = new Date();
    const row = await this.env.DB.prepare('SELECT * FROM calls WHERE id = ?').bind(callId).first();
    if (!row || !['ringing', 'active'].includes(row.status)) return;

    const durationMs = row.answered_at ? Math.max(0, now.getTime() - new Date(row.answered_at).getTime()) : 0;
    await this.env.DB.prepare(
      `UPDATE calls SET status = ?, end_reason = ?, ended_by = ?, ended_at = ?, duration_ms = ?, updated_at = ?
       WHERE id = ? AND status IN ('ringing', 'active')`,
    )
      .bind(status, reason, endedBy, now.toISOString(), durationMs, now.toISOString(), callId)
      .run();

    this.sfuRooms.delete(callId);

    const payload = {
      callId,
      ticketId: row.external_ticket_id || null,
      caseNumber: row.case_number || '',
      direction: row.direction || 'agent_to_citizen',
      institutionCode: row.institution_code || '',
      status,
      reason,
      durationMs,
    };
    this.broadcastToRooms('/agent', [callRoom(callId)], 'call_ended', payload);
    if (row.direction === 'citizen_to_sala' && row.institution_code) {
      this.broadcastToRooms('/agent', [salaRoom(row.institution_code)], 'sala_call_ended', payload);
    }
    this.broadcastToRooms('/client', [callRoom(callId), customerRoom(row.platform_id, row.customer_id)], 'call_ended', payload);

    const fresh = await this.env.DB.prepare('SELECT * FROM calls WHERE id = ?').bind(callId).first();
    if (fresh) {
      void logCallSummaryInChat(this.env.DB, fresh);
      void this.sendCallPush(fresh, 'call_end');
    }

    const finRes = await mediaEngineControl(this.env, callId, 'finalize', { callId, ticketId: row.external_ticket_id || '' });
    if (finRes?.saved && finRes?.key) {
      await persistCallRecording(this.env.DB, callId, finRes);
    }
  }

  async sendCallPush(call, type) {
    const url = (this.env.CALLS_PUSH_URL || '').trim();
    const key = (this.env.CALLS_PUSH_KEY || '').trim();
    if (!url || !key) return;
    try {
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-key': key },
        body: JSON.stringify({
          type,
          cedula: call.customer_id,
          callId: call.id,
          callerName: call.agent_name,
          ticketId: call.external_ticket_id || '',
          caseNumber: call.case_number || '',
        }),
      });
    } catch {}
  }
}
