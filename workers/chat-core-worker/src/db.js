/**
 * Capa de acceso a datos sobre Cloudflare D1 (`conversations`, `messages`, `calls`, `call_participants`).
 * Mantiene los mismos formatos JSON que `chat-core` (MongoDB) para 100% compatibilidad con
 * `ticketsotravez` y `smartreport_app`.
 */

import { asString, formatDuration, objectIdHex } from './utils.js';

export function toCallData(row) {
  if (!row) return null;
  return {
    callId: row.id,
    conversationId: row.conversation_id,
    ticketId: row.external_ticket_id || null,
    caseNumber: row.case_number || '',
    direction: row.direction || 'agent_to_citizen',
    institutionCode: row.institution_code || '',
    callerName: row.agent_name || 'Agente',
    customerId: row.customer_id || '',
    customerName: row.customer_name || '',
    customerPhone: row.customer_phone || '',
    callerLocation:
      row.caller_lat != null && row.caller_lng != null
        ? {
            lat: Number(row.caller_lat),
            lng: Number(row.caller_lng),
            accuracy: row.caller_accuracy ?? null,
            updatedAt: row.caller_loc_updated_at || null,
          }
        : null,
    parish: row.parish || '',
    falseAlarmCount: Number(row.false_alarm_count) || 0,
    status: row.status,
    ringTimeoutMs: row.direction === 'citizen_to_sala' ? 60_000 : 45_000,
    createdAt: row.created_at,
    answeredAt: row.answered_at || null,
  };
}

export function toCallHistoryData(row) {
  let recording = null;
  if (row.recording_json) {
    try {
      const parsed = JSON.parse(row.recording_json);
      if (parsed?.key || parsed?.url) recording = parsed;
    } catch {}
  }
  return {
    ...toCallData(row),
    agentId: row.agent_id || null,
    endedAt: row.ended_at || null,
    durationMs: Number(row.duration_ms) || 0,
    endReason: row.end_reason || '',
    endedBy: row.ended_by || '',
    recording,
  };
}

export function toMessageData(row) {
  let attachment = null;
  if (row.attachment_json) {
    try { attachment = JSON.parse(row.attachment_json); } catch {}
  }
  return {
    _id: row.id,
    id: row.id,
    conversationId: row.conversation_id,
    externalTicketId: row.external_ticket_id || '',
    customerId: row.customer_id || '',
    senderType: row.sender_type,
    senderName: row.sender_name || '',
    senderAvatar: row.sender_avatar || '',
    messageType: row.message_type || 'text',
    content: row.content || '',
    attachment,
    deliveryChannel: row.delivery_channel || 'ws',
    direction: row.direction || '',
    readByCustomerAt: row.read_by_customer_at || null,
    readByAgentAt: row.read_by_agent_at || null,
    timestamp: row.timestamp,
    createdAt: row.timestamp,
  };
}

export async function findConversationByTicketId(db, ticketId, { activeOnly = false } = {}) {
  const id = String(ticketId || '').trim();
  if (!id) return null;
  const sql = activeOnly
    ? "SELECT * FROM conversations WHERE external_ticket_id = ? AND status != 'closed' ORDER BY updated_at DESC LIMIT 1"
    : 'SELECT * FROM conversations WHERE external_ticket_id = ? ORDER BY updated_at DESC LIMIT 1';
  return db.prepare(sql).bind(id).first();
}

export async function findOrCreateConversation(
  db,
  { platformId, customerId, customerName = '', customerPhone = '', customerEmail = '', externalTicketId = '' },
) {
  if (externalTicketId) {
    const existing = await findConversationByTicketId(db, externalTicketId);
    if (existing) return existing;
  }
  const id = objectIdHex();
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO conversations
       (id, platform_id, department_id, customer_id, customer_name, customer_phone, customer_email,
        external_ticket_id, status, last_message_at, created_at, updated_at)
       VALUES (?, ?, '', ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
    )
    .bind(
      id,
      String(platformId),
      String(customerId),
      asString(customerName, { max: 200 }),
      asString(customerPhone, { max: 40 }),
      asString(customerEmail, { max: 200 }),
      asString(externalTicketId, { max: 128 }),
      now,
      now,
      now,
    )
    .run();
  return db.prepare('SELECT * FROM conversations WHERE id = ?').bind(id).first();
}

export async function recordMessage(
  db,
  {
    conversationId,
    externalTicketId = '',
    customerId = '',
    senderType = 'customer',
    senderName = '',
    senderAvatar = '',
    messageType = 'text',
    content = '',
    attachment = null,
    deliveryChannel = 'ws',
    direction = '',
  },
) {
  const id = objectIdHex();
  const now = new Date().toISOString();
  const attJson = attachment ? JSON.stringify(attachment) : null;
  await db
    .prepare(
      `INSERT INTO messages
       (id, conversation_id, external_ticket_id, customer_id, sender_type, sender_name, sender_avatar,
        message_type, content, attachment_json, delivery_channel, direction, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      String(conversationId),
      asString(externalTicketId, { max: 128 }),
      asString(customerId, { max: 128 }),
      String(senderType),
      asString(senderName, { max: 160 }),
      asString(senderAvatar, { max: 500 }),
      String(messageType || 'text'),
      asString(content, { max: 4000 }),
      attJson,
      String(deliveryChannel || 'ws'),
      String(direction || ''),
      now,
    )
    .run();

  await db
    .prepare('UPDATE conversations SET last_message_at = ?, updated_at = ? WHERE id = ?')
    .bind(now, now, String(conversationId))
    .run();

  const row = await db.prepare('SELECT * FROM messages WHERE id = ?').bind(id).first();
  return toMessageData(row);
}

export async function listMessagesByTicketOrConv(db, { conversationId = '', ticketId = '', limit = 200 }) {
  const lim = Math.min(500, Math.max(1, Number(limit) || 200));
  const res = conversationId
    ? await db
        .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY timestamp ASC LIMIT ?')
        .bind(String(conversationId), lim)
        .all()
    : await db
        .prepare('SELECT * FROM messages WHERE external_ticket_id = ? ORDER BY timestamp ASC LIMIT ?')
        .bind(String(ticketId), lim)
        .all();
  return (res.results || []).map(toMessageData);
}

export async function persistCallRecording(db, callId, recording) {
  if (!recording?.key && !recording?.url) return null;
  const payload = JSON.stringify({
    storage: recording.storage || 'r2',
    bucket: recording.bucket || 'maracaibo',
    key: recording.key || '',
    url: recording.url || '',
    mimeType: recording.mimeType || 'audio/wav',
    sizeBytes: Number(recording.sizeBytes) || 0,
    durationMs: Math.round(Number(recording.durationMs)) || 0,
    uploadedAt: new Date().toISOString(),
  });
  await db
    .prepare(
      `UPDATE calls SET recording_json = ?, updated_at = ?
       WHERE id = ? AND (recording_json IS NULL OR recording_json = '')`,
    )
    .bind(payload, new Date().toISOString(), String(callId))
    .run();
  return db.prepare('SELECT * FROM calls WHERE id = ?').bind(String(callId)).first();
}

export async function logCallSummaryInChat(db, callRow) {
  const text = callRow.answered_at
    ? `Llamada de voz ${formatDuration(callRow.duration_ms)}`
    : callRow.status === 'rejected'
      ? 'Llamada rechazada'
      : 'Llamada perdida';
  return recordMessage(db, {
    conversationId: callRow.conversation_id,
    externalTicketId: callRow.external_ticket_id || '',
    customerId: callRow.customer_id || '',
    senderType: 'agent',
    senderName: callRow.system_name || 'Sistema',
    messageType: 'text',
    content: text,
    deliveryChannel: 'ws',
  });
}
