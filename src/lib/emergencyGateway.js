/**
 * Pasarela de Emergencias Polimaracaibo (911/171) y Módulo Móvil para Oficiales POLICE.
 *
 * - Ciudadano → `POST /api/integrations/emergency/polimaracaibo/call`
 *   Crea o reutiliza un expediente SOS `PM...` en Tickets, enlaza la conversación de chat-core
 *   y crea la llamada WebRTC (`direction: 'citizen_to_sala'`) con credenciales Cloudflare TURN.
 * - Oficial POLICE (en `smartreport_app`) → `/api/integrations/police/*`
 *   Verifica rol `POLICE` vía `smartreport_api` (`GET /api/auth/me` cacheado en `citizenAuth`),
 *   transmite GPS en servicio a Sala Situacional, consulta/actualiza/resuelve sus casos `PM...`,
 *   obtiene token `/agent` para chatear en vivo con el ciudadano e inicia llamadas WebRTC hacia
 *   el ciudadano asignado.
 */

const { authenticateRequest, isMaracaiboPlatform, signAgentToken } = require('./auth');
const { citizenAuthConfigured, resolveCitizen } = require('./citizenAuth');
const { linkConversation } = require('./integrations');
const { createCall, createCitizenEmergencyCall, toCallData } = require('./calls');
const { DELIVERY_CHANNELS, findConversationByTicketId, fetchRecentMessagesForConversation, mapMessagesToData, recordMessage } = require('./messageStore');
const { callTicketsIntegration } = require('./ticketsClient');
const { getSalaRoom } = require('./socketRooms');
const { asString } = require('./validate');
const { HttpError, badRequest, forbidden, unauthorized } = require('./errors');
const logger = require('./logger');

const POLICY_CACHE_MS = 30_000;
let policyCache = { value: null, expiresAt: 0 };

const DEFAULT_POLICY = {
  sosEnabled: true,
  cooldownSeconds: 30,
  reuseWindowMinutes: 10,
  maxNewCallsPerHour: 5,
  dispatchPushEnabled: true
};

/** Lee la política SOS desde `smartreport_api` (`/api/calls/emergency-policy`), con fallback seguro. */
async function getEmergencyPolicy() {
  if (policyCache.value && policyCache.expiresAt > Date.now()) {
    return policyCache.value;
  }
  const pushUrl = (process.env.CALLS_PUSH_URL || '').trim();
  const key = (process.env.CALLS_PUSH_KEY || '').trim();
  if (!pushUrl || !key) return DEFAULT_POLICY;

  try {
    const policyUrl = pushUrl.replace(/\/push\/?$/, '/emergency-policy');
    const res = await fetch(policyUrl, {
      headers: { Accept: 'application/json', 'x-internal-key': key },
      signal: AbortSignal.timeout(2500)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const merged = { ...DEFAULT_POLICY, ...(data || {}) };
    policyCache = { value: merged, expiresAt: Date.now() + POLICY_CACHE_MS };
    return merged;
  } catch (err) {
    logger.warn('emergency_policy_fallback', { error: err.message });
    return policyCache.value || DEFAULT_POLICY;
  }
}

/** API Key de Servicios Maracaibo + sesión PASETO / token ciudadano. */
async function requireMaracaiboUser(req) {
  if (!citizenAuthConfigured()) {
    throw new HttpError(503, 'Autenticación ciudadana no configurada');
  }
  const platform = await authenticateRequest(req);
  if (!isMaracaiboPlatform(platform)) {
    throw forbidden('Solo Servicios Maracaibo puede usar esta ruta');
  }
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const citizen = await resolveCitizen(token);
  if (!citizen) throw unauthorized('Token de sesión inválido o vencido');
  return { platform, citizen };
}

/** Verifica además que el usuario autenticado tenga rol operativo `POLICE` (`fiscal` o `admin`). */
async function requirePoliceOfficer(req) {
  const ctx = await requireMaracaiboUser(req);
  if (!ctx.citizen.isPolice) {
    throw forbidden('Esta función es exclusiva para funcionarios activos de Polimaracaibo');
  }
  return ctx;
}

function relay(res, { status, data }) {
  if (status >= 500) {
    logger.error('tickets_emergency_api_error', { status, error: data?.error });
    throw new HttpError(502, 'La Sala Situacional no está disponible en este momento');
  }
  return res.status(status).json(data);
}

function cleanLocation(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const lat = Number(raw.lat ?? raw.latitude);
  const lng = Number(raw.lng ?? raw.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
  const accuracy = Number.isFinite(Number(raw.accuracy)) ? Number(raw.accuracy) : null;
  const address = asString(raw.address, { max: 240 }) || '';
  return { lat, lng, accuracy, address };
}

function registerEmergencyGatewayRoutes(expressApp, io) {
  // ─── 1. Ciudadano → Llamada SOS / Alerta Silenciosa a Polimaracaibo ────────

  expressApp.post('/api/integrations/emergency/polimaracaibo/call', async (req, res) => {
    const { platform, citizen } = await requireMaracaiboUser(req);
    const policy = await getEmergencyPolicy();
    if (!policy.sosEnabled) {
      throw new HttpError(503, 'La línea de emergencia Polimaracaibo está temporalmente deshabilitada');
    }

    const location = cleanLocation(req.body?.location);
    const silent = req.body?.silent === true;
    const note = asString(req.body?.note, { max: 400 }) || '';
    const customerName = citizen.name || asString(req.body?.customerName, { max: 200 }) || 'Ciudadano';
    const customerPhone = citizen.phone || asString(req.body?.phone, { max: 40 }) || '';

    const ticketResult = await callTicketsIntegration('/emergency/polimaracaibo', {
      method: 'POST',
      body: {
        cedula: citizen.cedula,
        customerName,
        customer_email: citizen.email || asString(req.body?.customer_email, { max: 200 }) || '',
        phone: customerPhone,
        location,
        silent,
        note,
        reuseWindowMinutes: policy.reuseWindowMinutes
      }
    });
    if (ticketResult.status >= 400) return relay(res, ticketResult);

    const payload = ticketResult.data?.data || {};
    const ticket = payload.ticket || payload;
    const ticketId = String(ticket?._id || '');
    const caseNumber = String(ticket?.denuncia?.code || ticket?.ticketNumber || '');
    const parish = String(ticket?.denuncia?.parish || payload.parish || '');
    const falseAlarmCount = Number(payload.falseAlarmCount) || 0;
    const reused = Boolean(payload.reused);

    if (!ticketId) {
      throw new HttpError(502, 'No se pudo registrar el expediente de emergencia');
    }

    const conversation = await linkConversation({
      ticketId,
      customerId: citizen.cedula,
      customerName,
      sourceChannel: 'maracaibo_app'
    });

    if (silent) {
      await recordMessage(
        {
          conversationId: conversation._id,
          senderType: 'customer',
          messageType: 'text',
          content: note
            ? `ALERTA SILENCIOSA SOS: ${note}`
            : 'ALERTA SILENCIOSA SOS: Necesito asistencia policial urgente, no puedo hablar en este momento.',
          senderName: customerName,
          deliveryChannel: DELIVERY_CHANNELS.SOCKET_CLIENT
        },
        io
      ).catch((err) => logger.warn('silent_sos_message_failed', { error: err.message }));

      io.of('/agent').to(getSalaRoom('PM')).emit('sala_silent_sos', {
        ticketId,
        caseNumber,
        conversationId: String(conversation._id),
        customerId: citizen.cedula,
        customerName,
        customerPhone,
        callerLocation: location,
        parish,
        falseAlarmCount,
        note,
        createdAt: new Date().toISOString()
      });

      return res.status(201).json({
        success: true,
        mode: 'silent',
        ticketId,
        caseNumber,
        conversationId: String(conversation._id),
        parish,
        reused,
        ticket
      });
    }

    const { call, iceServers, reused: callReused } = await createCitizenEmergencyCall(
      {
        platformId: platform._id,
        conversationId: conversation._id,
        ticketId,
        caseNumber,
        institutionCode: 'PM',
        customerId: citizen.cedula,
        customerName,
        customerPhone,
        callerLocation: location,
        parish,
        falseAlarmCount
      },
      io
    );

    return res.status(201).json({
      success: true,
      mode: 'call',
      ...toCallData(call),
      reused: reused || callReused,
      iceServers,
      ticket
    });
  });

  // Actualización de GPS en vivo del ciudadano para su emergencia activa (Live Breadcrumb)
  expressApp.post('/api/integrations/emergency/polimaracaibo/:ticketId/location', async (req, res) => {
    const { citizen } = await requireMaracaiboUser(req);
    const ticketId = asString(req.params.ticketId, { max: 128 });
    const location = cleanLocation(req.body?.location || req.body);
    if (!ticketId || !location) throw badRequest('ticketId y ubicación válidos son obligatorios');

    const result = await callTicketsIntegration(`/emergency/polimaracaibo/${encodeURIComponent(ticketId)}/location`, {
      method: 'POST',
      body: { cedula: citizen.cedula, location }
    });
    if (result.status >= 400) return relay(res, result);

    io.of('/agent').to(getSalaRoom('PM')).emit('emergency_location_updated', {
      ticketId,
      location,
      updatedAt: new Date().toISOString()
    });
    return res.json({ success: true, location });
  });

  // ─── 2. Oficial POLICE en `smartreport_app` (Patrullaje GPS + Despachos) ───

  expressApp.post('/api/integrations/police/location', async (req, res) => {
    const { citizen } = await requirePoliceOfficer(req);
    const clear = req.body?.clear === true;
    const location = clear ? null : cleanLocation(req.body);
    if (!clear && !location) throw badRequest('Ubicación GPS inválida');

    const result = await callTicketsIntegration('/police/location', {
      method: 'POST',
      body: {
        cedula: citizen.cedula,
        name: citizen.name,
        email: citizen.email,
        phone: citizen.phone,
        policeRole: citizen.policeRole,
        clear,
        ...(location || {})
      }
    });
    return relay(res, result);
  });

  expressApp.get('/api/integrations/police/cases', async (req, res) => {
    const { citizen } = await requirePoliceOfficer(req);
    const scope = req.query.scope === 'closed' ? 'closed' : 'open';
    const result = await callTicketsIntegration('/police/cases', {
      method: 'GET',
      query: {
        cedula: citizen.cedula,
        name: citizen.name,
        email: citizen.email,
        phone: citizen.phone,
        scope
      }
    });
    return relay(res, result);
  });

  expressApp.get('/api/integrations/police/cases/:ticketId', async (req, res) => {
    const { citizen } = await requirePoliceOfficer(req);
    const ticketId = asString(req.params.ticketId, { max: 128 });
    if (!ticketId) throw badRequest('ticketId inválido');

    const result = await callTicketsIntegration(`/police/cases/${encodeURIComponent(ticketId)}`, {
      method: 'GET',
      query: { cedula: citizen.cedula, name: citizen.name, email: citizen.email }
    });
    return relay(res, result);
  });

  expressApp.post('/api/integrations/police/cases/:ticketId/stage', async (req, res) => {
    const { citizen } = await requirePoliceOfficer(req);
    const ticketId = asString(req.params.ticketId, { max: 128 });
    const stage = asString(req.body?.stage, { max: 40 });
    const note = asString(req.body?.note, { max: 300 }) || undefined;
    if (!ticketId || !stage) throw badRequest('ticketId y stage son obligatorios');

    const result = await callTicketsIntegration(`/police/cases/${encodeURIComponent(ticketId)}/stage`, {
      method: 'POST',
      body: { cedula: citizen.cedula, name: citizen.name, email: citizen.email, stage, note }
    });
    return relay(res, result);
  });

  expressApp.post('/api/integrations/police/cases/:ticketId/resolve', async (req, res) => {
    const { citizen } = await requirePoliceOfficer(req);
    const ticketId = asString(req.params.ticketId, { max: 128 });
    const resolution = asString(req.body?.resolution, { max: 40 });
    const notes = asString(req.body?.notes, { max: 1000 });
    if (!ticketId || !resolution || !notes) {
      throw badRequest('ticketId, resolution y notes son obligatorios');
    }

    const result = await callTicketsIntegration(`/police/cases/${encodeURIComponent(ticketId)}/resolve`, {
      method: 'POST',
      body: { cedula: citizen.cedula, name: citizen.name, email: citizen.email, resolution, notes }
    });
    return relay(res, result);
  });

  expressApp.post('/api/integrations/police/cases/:ticketId/support', async (req, res) => {
    const { citizen } = await requirePoliceOfficer(req);
    const ticketId = asString(req.params.ticketId, { max: 128 });
    const note = asString(req.body?.note, { max: 300 }) || 'Oficial solicita apoyo en el sitio';
    if (!ticketId) throw badRequest('ticketId inválido');

    const result = await callTicketsIntegration(`/police/cases/${encodeURIComponent(ticketId)}/support`, {
      method: 'POST',
      body: { cedula: citizen.cedula, name: citizen.name, email: citizen.email, note }
    });
    if (result.status >= 400) return relay(res, result);

    io.of('/agent').to(getSalaRoom('PM')).emit('police_support_requested', {
      ticketId,
      caseNumber: result.data?.data?.caseNumber || '',
      officerName: citizen.name,
      officerCedula: citizen.cedula,
      note,
      createdAt: new Date().toISOString()
    });
    return res.json(result.data);
  });

  /** Historial y conversationId del chat de un caso `PM...` asignado al oficial POLICE. */
  expressApp.get('/api/integrations/police/cases/:ticketId/messages', async (req, res) => {
    const { citizen } = await requirePoliceOfficer(req);
    const ticketId = asString(req.params.ticketId, { max: 128 });
    if (!ticketId) throw badRequest('ticketId inválido');

    const check = await callTicketsIntegration(`/police/cases/${encodeURIComponent(ticketId)}`, {
      method: 'GET',
      query: { cedula: citizen.cedula, name: citizen.name, email: citizen.email }
    });
    if (check.status >= 400) return relay(res, check);

    const ticket = check.data?.data;
    let conversation = await findConversationByTicketId(ticketId);
    if (!conversation && ticket?.cedula) {
      conversation = await linkConversation({
        ticketId,
        customerId: ticket.cedula,
        customerName: ticket?.denuncia?.citizen?.name || ticket?.customerName || 'Ciudadano',
        sourceChannel: 'maracaibo_app'
      });
    }
    if (!conversation) {
      return res.json({ success: true, conversationId: null, status: 'active', messages: [] });
    }
    const recent = await fetchRecentMessagesForConversation(conversation._id);
    return res.json({
      success: true,
      conversationId: String(conversation._id),
      status: conversation.status,
      messages: mapMessagesToData(recent)
    });
  });

  /** Token `/agent` de corta duración para que el oficial POLICE chatee y llame desde `smartreport_app`. */
  expressApp.get('/api/integrations/police/agent-token', async (req, res) => {
    const { citizen } = await requirePoliceOfficer(req);
    const officerSync = await callTicketsIntegration('/police/cases', {
      method: 'GET',
      query: { cedula: citizen.cedula, name: citizen.name, email: citizen.email, scope: 'open' }
    });
    const officer = officerSync.status === 200 ? officerSync.data?.officer : null;
    const displayName = officer?.rank
      ? `${officer.rank} ${officer.name || citizen.name} - Polimaracaibo`
      : `${officer?.name || citizen.name || 'Oficial'} - Polimaracaibo`;
    const sub = officer?.id || `police:${citizen.cedula}`;
    const token = signAgentToken({ sub, name: displayName }, 6 * 60 * 60);
    return res.json({ success: true, token, officerName: displayName, officerId: sub });
  });

  /** Oficial POLICE asignado inicia llamada WebRTC directa al ciudadano del caso `PM...`. */
  expressApp.post('/api/integrations/police/cases/:ticketId/call', async (req, res) => {
    const { citizen } = await requirePoliceOfficer(req);
    const ticketId = asString(req.params.ticketId, { max: 128 });
    if (!ticketId) throw badRequest('ticketId inválido');

    // Verificar en Tickets que el caso existe, está activo y pertenece a este oficial.
    const check = await callTicketsIntegration(`/police/cases/${encodeURIComponent(ticketId)}`, {
      method: 'GET',
      query: { cedula: citizen.cedula, name: citizen.name, email: citizen.email }
    });
    if (check.status >= 400) return relay(res, check);

    const ticket = check.data?.data;
    const officer = check.data?.officer;
    const stage = ticket?.denuncia?.stage;
    if (!ticket || stage === 'resuelto' || stage === 'cerrado') {
      throw badRequest('El caso ya está cerrado; no se puede iniciar llamada');
    }

    const agentName = officer?.rank
      ? `${officer.rank} ${officer.name || citizen.name} - Polimaracaibo`
      : `${officer?.name || citizen.name || 'Oficial'} - Polimaracaibo`;

    const { call, agentToken, iceServers } = await createCall(
      {
        ticketId,
        agentName,
        agentId: officer?.id || `police:${citizen.cedula}`,
        systemName: 'Polimaracaibo',
        caseNumber: ticket?.denuncia?.code || '',
        direction: 'officer_to_citizen',
        institutionCode: 'PM'
      },
      io
    );

    return res.status(201).json({
      success: true,
      ...toCallData(call),
      agentToken,
      iceServers,
      calleeName: ticket?.denuncia?.citizen?.name || ticket?.customerName || 'Ciudadano'
    });
  });
}

module.exports = { registerEmergencyGatewayRoutes };
