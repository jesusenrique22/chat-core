/**
 * Coordinador de sesiones de Cloudflare Realtime SFU y `call-media-engine` para `chat-core`.
 *
 * Responsabilidades:
 * - Cada participante (ciudadano, operador, oficial) publica su audio en su propia sesión SFU.
 * - `call-media-engine` se adjunta por WebSocket Media Adapter (Ingest para locuciones server-side
 *   y Egress para grabación Dual-Channel Estéreo directo a Cloudflare R2).
 * - Soporta conferencia a 3 (Sala + Oficial + Ciudadano), transferencia cálida (`call_leave_operator`)
 *   y reconexión del operador sin cortar la llamada del ciudadano.
 */

const Call = require('../models/Call');
const logger = require('./logger');
const {
  getSfuConfig,
  getMediaEngineConfig,
  createSfuSession,
  publishLocalTrack,
  subscribeRemoteTracks,
  renegotiateSession,
  attachIngestWebSocketAdapter,
  attachEgressWebSocketAdapter,
  initMediaRoom,
  playMediaClip,
  stopMediaAudio,
  finalizeMediaRoom,
  noticeClipName,
  farewellClipName,
  waitClipName,
} = require('./cloudflareSfu');

const callRoom = (callId) => `call-${callId}`;

/** Estado vivo por llamada en memoria (solo 1 réplica activa / estado efímero de sesión). */
const activeRooms = new Map();

function getOrCreateRoom(callId) {
  const id = String(callId);
  let room = activeRooms.get(id);
  if (!room) {
    room = {
      callId: id,
      participants: new Map(), // socketId -> { role, namespace, socketId, userId, displayName, sessionId, trackName, subscribedKeys: Set }
      systemTrack: null, // { sessionId, trackName }
      systemInitPromise: null,
      noticePlayed: false,
      noticePending: false,
      noticeTimer: null,
      farewellPending: false,
      farewellTimer: null,
      farewellFinishFn: null,
      finalized: false,
    };
    activeRooms.set(id, room);
  }
  return room;
}

function trackKey(sessionId, trackName) {
  return `${sessionId}:${trackName}`;
}

/** Inicializa `call-media-engine` y adjunta la pista Ingest (`system-audio`) al SFU una sola vez. */
async function ensureSystemMedia(call) {
  const callId = String(call._id);
  const room = getOrCreateRoom(callId);
  if (room.systemTrack) return room.systemTrack;
  if (!getMediaEngineConfig().enabled || !getSfuConfig().enabled) return null;

  if (!room.systemInitPromise) {
    room.systemInitPromise = (async () => {
      await initMediaRoom(callId, {
        ticketId: call.externalTicketId || '',
        startRecording: true,
      });
      const ingest = await attachIngestWebSocketAdapter(callId, { trackName: 'system-audio' });
      if (ingest?.sessionId) {
        room.systemTrack = { sessionId: ingest.sessionId, trackName: ingest.trackName || 'system-audio' };
        await Call.updateOne(
          { _id: call._id },
          {
            $set: {
              'sfu.appId': getSfuConfig().appId,
              'sfu.systemSessionId': room.systemTrack.sessionId,
              'sfu.systemTrackName': room.systemTrack.trackName,
            },
          },
        ).catch(() => {});
      }
      return room.systemTrack;
    })().catch((err) => {
      logger.warn('sfu_system_media_init_failed', { callId, error: err.message });
      room.systemInitPromise = null;
      return null;
    });
  }
  return room.systemInitPromise;
}

/**
 * Suscribe a un participante específico a un conjunto de pistas remotas y envía la SDP Offer
 * del SFU por su socket (`call_sfu_renegotiate`).
 */
async function pushSubscriptionsToParticipant(callId, participant, remoteTracks, io) {
  const newTracks = remoteTracks.filter((t) => {
    if (!t?.sessionId || !t?.trackName) return false;
    if (t.sessionId === participant.sessionId) return false;
    return !participant.subscribedKeys.has(trackKey(t.sessionId, t.trackName));
  });
  if (!newTracks.length) return;

  for (const t of newTracks) {
    participant.subscribedKeys.add(trackKey(t.sessionId, t.trackName));
  }

  try {
    const res = await subscribeRemoteTracks(participant.sessionId, newTracks);
    const offerSdp = res?.sessionDescription?.sdp;
    if (offerSdp) {
      io.of(participant.namespace).to(participant.socketId).emit('call_sfu_renegotiate', {
        callId: String(callId),
        sessionId: participant.sessionId,
        sdp: offerSdp,
        tracks: newTracks.map((t) => ({ sessionId: t.sessionId, trackName: t.trackName, role: t.role || 'remote' })),
      });
    }
  } catch (err) {
    for (const t of newTracks) {
      participant.subscribedKeys.delete(trackKey(t.sessionId, t.trackName));
    }
    logger.warn('sfu_subscribe_failed', { callId, role: participant.role, error: err.message });
  }
}

/**
 * Sincroniza suscripciones de todos los participantes activos en una llamada:
 * - Siempre suscribe la pista `system-audio` (si existe).
 * - Si el aviso inicial ya terminó (o no aplica), cruza el audio entre todos los participantes
 *   (ciudadano ↔ operador ↔ oficial).
 */
async function syncAllSubscriptions(callId, io) {
  const room = activeRooms.get(String(callId));
  if (!room || room.finalized) return;

  const list = [...room.participants.values()];
  const tasks = [];

  for (const target of list) {
    const desired = [];
    if (room.systemTrack) {
      desired.push({ ...room.systemTrack, role: 'system' });
    }
    if (!room.noticePending && !room.farewellPending) {
      for (const other of list) {
        if (other.socketId === target.socketId) continue;
        desired.push({ sessionId: other.sessionId, trackName: other.trackName, role: other.role });
      }
    }
    tasks.push(pushSubscriptionsToParticipant(callId, target, desired, io));
  }

  await Promise.all(tasks);
}

/**
 * Un participante (ciudadano, operador u oficial) envía su SDP Offer inicial para unirse al SFU.
 */
async function publishParticipant({ call, socket, namespace, role, sdp, mid = '0', trackName, userId = '', displayName = '', io }) {
  const callId = String(call._id);
  const room = getOrCreateRoom(callId);
  const cleanTrack = String(trackName || `${role}-${Date.now()}`);

  const sessionId = await createSfuSession(`${callId}-${role}`);
  const pubRes = await publishLocalTrack(sessionId, { sdp, mid, trackName: cleanTrack });
  const answerSdp = pubRes?.sessionDescription?.sdp;
  if (!answerSdp) throw new Error('Cloudflare SFU no devolvió SDP answer al publicar');

  const participant = {
    role,
    namespace,
    socketId: socket.id,
    userId: String(userId || ''),
    displayName: String(displayName || ''),
    sessionId,
    trackName: cleanTrack,
    subscribedKeys: new Set(),
  };
  room.participants.set(socket.id, participant);

  // Persistir participante en MongoDB (auditoría + reconexión)
  await Call.updateOne(
    { _id: call._id },
    {
      $set: { 'sfu.appId': getSfuConfig().appId },
      $push: {
        'sfu.participants': {
          role,
          socketId: socket.id,
          userId: participant.userId,
          displayName: participant.displayName,
          sessionId,
          trackName: cleanTrack,
          joinedAt: new Date(),
          leftAt: null,
        },
      },
    },
  ).catch(() => {});

  // Adjuntar Egress WebSocket Adapter para grabación Dual-Channel Estéreo en R2
  void ensureSystemMedia(call).then(async () => {
    await attachEgressWebSocketAdapter(callId, { sessionId, trackName: cleanTrack, role });
  });

  // Flujo de locuciones server-side:
  const hasCitizen = [...room.participants.values()].some((p) => p.role === 'citizen');
  const hasStaff = [...room.participants.values()].some((p) => p.role === 'operator' || p.role === 'officer');

  // 1) Ciudadano en SOS esperando que la Sala conteste -> voz de espera desde servidor
  if (call.direction === 'citizen_to_sala' && role === 'citizen' && call.status === 'ringing') {
    void (async () => {
      const sys = await ensureSystemMedia(call);
      if (sys) {
        await pushSubscriptionsToParticipant(callId, participant, [{ ...sys, role: 'system' }], io);
        const clip = waitClipName(call.institutionCode);
        if (clip) await playMediaClip(callId, { clip, loop: true });
      }
    })();
  } else if (hasCitizen && hasStaff && !room.noticePlayed && !room.noticePending) {
    // 2) Ambos lados en el SFU por primera vez -> detener espera, reproducir saludo + beep, luego abrir audio
    void startNoticeThenConnect(call, io);
  } else {
    // 3) Conferencia (3er participante), reconexión de operador o aviso ya reproducido
    void (async () => {
      await ensureSystemMedia(call);
      await syncAllSubscriptions(callId, io);
    })();
  }

  return { sessionId, sdp: answerSdp, trackName: cleanTrack };
}

/** Detiene la espera, reproduce el aviso de grabación + beep y al terminar cruza el audio bidireccional. */
async function startNoticeThenConnect(call, io) {
  const callId = String(call._id);
  const room = activeRooms.get(callId);
  if (!room || room.noticePlayed || room.noticePending) return;

  const sys = await ensureSystemMedia(call);
  if (!sys) {
    room.noticePlayed = true;
    await syncAllSubscriptions(callId, io);
    return;
  }

  room.noticePending = true;
  await stopMediaAudio(callId);
  // Suscribir a todos a `system-audio` para que tanto ciudadano como operador oigan el aviso y el beep
  await syncAllSubscriptions(callId, io);

  io.of('/agent').to(callRoom(callId)).emit('call_announcing', { callId, announcing: true });
  io.of('/client').to(callRoom(callId)).emit('call_announcing', { callId, announcing: true });

  const clip = noticeClipName(call.institutionCode);
  const res = await playMediaClip(callId, {
    clip,
    loop: false,
    beepAfter: true,
    callbackEvent: 'notice_done',
  });

  if (!res?.ok) {
    await completeNotice(callId, io);
    return;
  }

  // Timeout de seguridad por si el callback HTTP se retrasa
  const safetyMs = Math.max(3000, (Number(res.durationMs) || 7000) + 2500);
  clearTimeout(room.noticeTimer);
  room.noticeTimer = setTimeout(() => {
    void completeNotice(callId, io);
  }, safetyMs);
  if (room.noticeTimer.unref) room.noticeTimer.unref();
}

async function completeNotice(callId, io) {
  const room = activeRooms.get(String(callId));
  if (!room || room.noticePlayed) return;
  clearTimeout(room.noticeTimer);
  room.noticeTimer = null;
  room.noticePending = false;
  room.noticePlayed = true;

  io.of('/agent').to(callRoom(callId)).emit('call_announcing', { callId: String(callId), announcing: false });
  io.of('/client').to(callRoom(callId)).emit('call_announcing', { callId: String(callId), announcing: false });
  await syncAllSubscriptions(callId, io);
}

/** Completa una renegociación iniciada por el SFU tras `call_sfu_renegotiate`. */
async function submitRenegotiateAnswer({ callId, socketId, sessionId, sdp }) {
  const room = activeRooms.get(String(callId));
  const participant = room?.participants.get(socketId);
  const targetSessionId = sessionId || participant?.sessionId;
  if (!targetSessionId || !sdp) throw new Error('sessionId y sdp son obligatorios');
  await renegotiateSession(targetSessionId, sdp);
  return { ok: true };
}

/** Retira a un participante (ej. warm transfer donde la Sala sale y queda Ciudadano ↔ Oficial). */
async function removeParticipant(callId, socketId) {
  const room = activeRooms.get(String(callId));
  if (!room) return;
  const p = room.participants.get(socketId);
  if (!p) return;
  room.participants.delete(socketId);
  await Call.updateOne(
    { _id: callId, 'sfu.participants.sessionId': p.sessionId },
    { $set: { 'sfu.participants.$.leftAt': new Date() } },
  ).catch(() => {});
}

/** Devuelve los participantes vivos en memoria de una llamada (para saber si sigue con oficial, etc.). */
function getActiveParticipants(callId) {
  const room = activeRooms.get(String(callId));
  return room ? [...room.participants.values()] : [];
}

/**
 * Al colgar un agente en Centro de Ayuda (no Polimaracaibo), reproduce la despedida server-side
 * antes de ejecutar `finishFn()`. En Polimaracaibo (`PM`) cuelga de inmediato sin despedida.
 */
async function endCallWithOptionalFarewell({ call, endedBy, io, finishFn }) {
  const callId = String(call._id);
  const room = activeRooms.get(callId);
  const farewellClip = endedBy === 'agent' && call.status === 'active' ? farewellClipName(call.institutionCode) : null;

  if (!room || !room.systemTrack || !farewellClip || room.farewellPending) {
    return finishFn();
  }

  room.farewellPending = true;
  room.farewellFinishFn = finishFn;
  io.of('/agent').to(callRoom(callId)).emit('call_farewell', { callId, farewell: true });

  const res = await playMediaClip(callId, {
    clip: farewellClip,
    loop: false,
    beepAfter: false,
    callbackEvent: 'farewell_done',
  });

  if (!res?.ok) {
    room.farewellPending = false;
    room.farewellFinishFn = null;
    return finishFn();
  }

  const safetyMs = Math.max(2500, (Number(res.durationMs) || 5000) + 2000);
  clearTimeout(room.farewellTimer);
  room.farewellTimer = setTimeout(() => {
    void completeFarewell(callId);
  }, safetyMs);
  if (room.farewellTimer.unref) room.farewellTimer.unref();
  return null;
}

async function completeFarewell(callId) {
  const room = activeRooms.get(String(callId));
  if (!room || !room.farewellPending) return;
  clearTimeout(room.farewellTimer);
  room.farewellTimer = null;
  room.farewellPending = false;
  const fn = room.farewellFinishFn;
  room.farewellFinishFn = null;
  if (fn) await fn();
}

/** Persiste la grabación Dual-Channel guardada por `call-media-engine` en R2. */
async function persistServerRecording(callId, recording) {
  if (!recording?.saved || !recording?.key) return null;
  const updated = await Call.findOneAndUpdate(
    { _id: callId, 'recording.key': { $in: ['', null] } },
    {
      $set: {
        recording: {
          storage: 'r2',
          bucket: String(recording.bucket || 'maracaibo'),
          key: String(recording.key),
          url: '',
          mimeType: String(recording.mimeType || 'audio/wav'),
          sizeBytes: Number(recording.sizeBytes) || 0,
          durationMs: Math.round(Number(recording.durationMs)) || 0,
          uploadedAt: new Date(),
        },
      },
    },
    { returnDocument: 'after' },
  ).lean();
  if (updated) {
    logger.info('sfu_server_recording_saved', {
      callId: String(callId),
      key: recording.key,
      sizeBytes: recording.sizeBytes,
    });
  }
  return updated;
}

/** Webhook entrante desde `call-media-engine` (`notice_done`, `farewell_done`, `recording_ready`). */
async function handleMediaEngineEvent({ callId, event, recording, io }) {
  if (event === 'notice_done') {
    await completeNotice(callId, io);
  } else if (event === 'farewell_done') {
    await completeFarewell(callId);
  } else if (event === 'recording_ready' && recording) {
    await persistServerRecording(callId, recording);
  }
}

/** Finaliza el room de `call-media-engine`, guarda la grabación en Mongo y limpia memoria. */
async function finalizeCallMedia(call) {
  const callId = String(call._id);
  const room = activeRooms.get(callId);
  if (room) {
    clearTimeout(room.noticeTimer);
    clearTimeout(room.farewellTimer);
    room.finalized = true;
    activeRooms.delete(callId);
  }
  if (!getMediaEngineConfig().enabled) return;
  try {
    const res = await finalizeMediaRoom(callId, { ticketId: call.externalTicketId || '' });
    if (res?.saved && res?.key) {
      await persistServerRecording(callId, res);
    }
  } catch (err) {
    logger.warn('sfu_finalize_media_failed', { callId, error: err.message });
  }
}

module.exports = {
  publishParticipant,
  submitRenegotiateAnswer,
  removeParticipant,
  getActiveParticipants,
  endCallWithOptionalFarewell,
  handleMediaEngineEvent,
  finalizeCallMedia,
  syncAllSubscriptions,
};
