import {
  REC_CHANNELS,
  REC_FRAME_BYTES,
  REC_FRAME_SAMPLES,
  REC_SAMPLE_RATE,
  SFU_FRAME_BYTES,
  SFU_FRAME_SAMPLES,
  buildWavHeader,
  downsample48kStereoTo16kMono,
  encodeDualChannelFrame,
  generateBeepPcm,
  generateSilencePcm,
} from './audio.js';
import { decodePacket, encodePacket } from './protobuf.js';

const MAX_RECORDING_PCM_BYTES = 48 * 1024 * 1024; // ~12.5 min de audio Dual-Channel 16 kHz 16-bit
const TICK_MS = 20;
const SAFETY_ALARM_MS = 15 * 60 * 1000;

const SILENCE_48K_FRAME = new Uint8Array(SFU_FRAME_BYTES);
const BEEP_48K_PCM = generateBeepPcm(0.65, 1000, 0.28);
const PAUSE_BEFORE_BEEP_PCM = generateSilencePcm(0.25);

/**
 * Cola de PCM 48 kHz por pista remota (citizen / operator / officer),
 * para extraer exactamente un frame de 20 ms (3840 bytes) por tick.
 */
class PcmByteQueue {
  constructor(maxBytes = SFU_FRAME_BYTES * 50) {
    this.chunks = [];
    this.totalBytes = 0;
    this.maxBytes = maxBytes;
  }

  push(bytes) {
    if (!bytes || bytes.byteLength === 0) return;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    this.chunks.push(copy);
    this.totalBytes += copy.byteLength;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 1) {
      const dropped = this.chunks.shift();
      this.totalBytes -= dropped.byteLength;
    }
  }

  popFrame(frameBytes = SFU_FRAME_BYTES) {
    if (this.totalBytes < frameBytes) return null;
    const out = new Uint8Array(frameBytes);
    let filled = 0;
    while (filled < frameBytes && this.chunks.length > 0) {
      const head = this.chunks[0];
      const need = frameBytes - filled;
      if (head.byteLength <= need) {
        out.set(head, filled);
        filled += head.byteLength;
        this.chunks.shift();
      } else {
        out.set(head.subarray(0, need), filled);
        this.chunks[0] = head.subarray(need);
        filled += need;
      }
    }
    this.totalBytes -= filled;
    return out;
  }

  clear() {
    this.chunks = [];
    this.totalBytes = 0;
  }
}

export class CallMediaRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;

    this.callId = '';
    this.ticketId = '';
    this.finalized = false;

    // WebSocket Ingest (envía audio del sistema hacia el SFU)
    this.ingestWs = null;
    this.seq = 1;
    this.ts = 0;

    // Reproducción activa en el Ingest
    this.playback = null; // { clipName, pcm, offset, loop, callbackEvent }
    this.soundCache = new Map();

    // WebSockets Egress (reciben PCM 48 kHz desde el SFU por rol)
    this.egressSockets = new Map(); // role -> Set<WebSocket>
    this.roleQueues = {
      citizen: new PcmByteQueue(),
      operator: new PcmByteQueue(),
      officer: new PcmByteQueue(),
    };

    // Grabación Dual-Channel Estéreo 16 kHz (L = ciudadano, R = operador/oficial + sistema)
    this.recordingEnabled = false;
    this.recordingStartedAt = 0;
    this.recordedChunks = [];
    this.recordedPcmBytes = 0;
    this.recordedFrames = 0;

    this.ticker = null;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/');
    // Rutas internas:
    //   WS  /ws/ingest?callId=...&token=...
    //   WS  /ws/egress?callId=...&role=citizen|operator|officer&token=...
    //   POST /control/init
    //   POST /control/play
    //   POST /control/stop-audio
    //   POST /control/recording/start
    //   POST /control/finalize
    //   GET  /control/status
    if (parts[0] === 'ws') {
      return this.handleWebSocketUpgrade(request, parts[1], url);
    }

    if (parts[0] === 'control') {
      if (request.method === 'GET' && parts[1] === 'status') {
        return this.json({
          ok: true,
          callId: this.callId,
          ticketId: this.ticketId,
          ingestConnected: Boolean(this.ingestWs),
          egressRoles: [...this.egressSockets.keys()],
          recordingEnabled: this.recordingEnabled,
          recordedDurationMs: this.recordedFrames * TICK_MS,
          recordedPcmBytes: this.recordedPcmBytes,
          playing: this.playback?.clipName || null,
          finalized: this.finalized,
        });
      }

      if (request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        if (parts[1] === 'init') return this.handleInit(body);
        if (parts[1] === 'play') return this.handlePlay(body);
        if (parts[1] === 'stop-audio') return this.handleStopAudio();
        if (parts[1] === 'recording' && parts[2] === 'start') return this.handleStartRecording(body);
        if (parts[1] === 'finalize') return this.handleFinalize(body);
      }
    }

    return this.json({ ok: false, error: 'Ruta no encontrada en CallMediaRoom' }, 404);
  }

  json(data, status = 200) {
    return new Response(JSON.stringify(data), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }

  async handleInit(body) {
    this.callId = String(body.callId || this.callId || '');
    this.ticketId = String(body.ticketId || this.ticketId || '');
    this.finalized = false;
    if (body.startRecording) {
      this.recordingEnabled = true;
      this.recordingStartedAt ||= Date.now();
    }
    this.ensureTicker();
    await this.state.storage.setAlarm(Date.now() + SAFETY_ALARM_MS);
    return this.json({ ok: true, callId: this.callId, ticketId: this.ticketId });
  }

  async loadSoundPcm(clipName) {
    if (this.soundCache.has(clipName)) return this.soundCache.get(clipName);
    const prefix = this.env.SOUNDS_PREFIX || 'llamadas-sounds/';
    const key = `${prefix}${clipName}.pcm`;
    const obj = await this.env.RECORDINGS_BUCKET.get(key);
    if (!obj) return null;
    const bytes = new Uint8Array(await obj.arrayBuffer());
    this.soundCache.set(clipName, bytes);
    return bytes;
  }

  async handlePlay(body) {
    const clipName = String(body.clip || '').trim();
    const loop = Boolean(body.loop);
    const beepAfter = Boolean(body.beepAfter);
    const callbackEvent = String(body.callbackEvent || '').trim();
    if (!clipName) return this.json({ ok: false, error: 'clip es obligatorio' }, 400);

    const clipPcm = await this.loadSoundPcm(clipName);
    if (!clipPcm) {
      // Si el audio no existe en R2, avisamos enseguida para no bloquear la llamada.
      if (callbackEvent) void this.notifyChatCore(callbackEvent, { clipName, missing: true });
      return this.json({ ok: false, error: `Clip ${clipName}.pcm no encontrado en R2` }, 404);
    }

    let finalPcm = clipPcm;
    if (beepAfter) {
      finalPcm = new Uint8Array(clipPcm.byteLength + PAUSE_BEFORE_BEEP_PCM.byteLength + BEEP_48K_PCM.byteLength);
      finalPcm.set(clipPcm, 0);
      finalPcm.set(PAUSE_BEFORE_BEEP_PCM, clipPcm.byteLength);
      finalPcm.set(BEEP_48K_PCM, clipPcm.byteLength + PAUSE_BEFORE_BEEP_PCM.byteLength);
    }

    this.playback = {
      clipName,
      pcm: finalPcm,
      offset: 0,
      loop,
      callbackEvent,
    };
    this.ensureTicker();
    const durationMs = Math.round((finalPcm.byteLength / SFU_FRAME_BYTES) * TICK_MS);
    return this.json({ ok: true, clipName, durationMs, loop, beepAfter });
  }

  handleStopAudio() {
    this.playback = null;
    return this.json({ ok: true });
  }

  handleStartRecording(body) {
    if (body.callId) this.callId = String(body.callId);
    if (body.ticketId) this.ticketId = String(body.ticketId);
    this.recordingEnabled = true;
    this.recordingStartedAt ||= Date.now();
    this.ensureTicker();
    return this.json({ ok: true, recordingEnabled: true });
  }

  handleWebSocketUpgrade(request, kind, url) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Se esperaba WebSocket Upgrade', { status: 426 });
    }
    const callId = url.searchParams.get('callId') || '';
    if (callId && !this.callId) this.callId = callId;
    const ticketId = url.searchParams.get('ticketId') || '';
    if (ticketId && !this.ticketId) this.ticketId = ticketId;

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    if (kind === 'ingest') {
      if (this.ingestWs && this.ingestWs !== server) {
        try { this.ingestWs.close(1000, 'replaced'); } catch {}
      }
      this.ingestWs = server;
      server.addEventListener('close', () => {
        if (this.ingestWs === server) this.ingestWs = null;
      });
      server.addEventListener('error', () => {
        if (this.ingestWs === server) this.ingestWs = null;
      });
      this.ensureTicker();
    } else if (kind === 'egress') {
      const rawRole = (url.searchParams.get('role') || 'citizen').toLowerCase();
      const role = rawRole === 'operator' || rawRole === 'officer' ? rawRole : 'citizen';
      if (!this.egressSockets.has(role)) this.egressSockets.set(role, new Set());
      this.egressSockets.get(role).add(server);

      server.addEventListener('message', (event) => {
        if (!(event.data instanceof ArrayBuffer)) return;
        try {
          const pkt = decodePacket(new Uint8Array(event.data));
          if (pkt.payload.byteLength > 0) {
            this.roleQueues[role].push(pkt.payload);
          }
        } catch {
          // Paquete malformado: se ignora para no tumbar el stream
        }
      });

      const cleanup = () => {
        this.egressSockets.get(role)?.delete(server);
      };
      server.addEventListener('close', cleanup);
      server.addEventListener('error', cleanup);
      this.ensureTicker();
    } else {
      server.close(1008, 'Unknown WS kind');
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  ensureTicker() {
    if (this.ticker || this.finalized) return;
    this.ticker = setInterval(() => this.onTick(), TICK_MS);
  }

  stopTicker() {
    if (!this.ticker) return;
    clearInterval(this.ticker);
    this.ticker = null;
  }

  onTick() {
    // 1. Extraer frame 48 kHz del sistema (si hay locución activa) y enviarlo al SFU Ingest
    let system48kFrame = null;
    if (this.playback) {
      const pb = this.playback;
      const remaining = pb.pcm.byteLength - pb.offset;
      if (remaining >= SFU_FRAME_BYTES) {
        system48kFrame = pb.pcm.subarray(pb.offset, pb.offset + SFU_FRAME_BYTES);
        pb.offset += SFU_FRAME_BYTES;
      } else if (remaining > 0) {
        const padded = new Uint8Array(SFU_FRAME_BYTES);
        padded.set(pb.pcm.subarray(pb.offset), 0);
        system48kFrame = padded;
        pb.offset = pb.pcm.byteLength;
      }

      if (pb.offset >= pb.pcm.byteLength) {
        if (pb.loop) {
          pb.offset = 0;
        } else {
          const doneEvent = pb.callbackEvent;
          const doneClip = pb.clipName;
          this.playback = null;
          if (doneEvent) void this.notifyChatCore(doneEvent, { clipName: doneClip });
        }
      }
    }

    if (this.ingestWs && this.ingestWs.readyState === 1) {
      const payload = system48kFrame || SILENCE_48K_FRAME;
      try {
        const packet = encodePacket({
          sequenceNumber: this.seq++,
          timestamp: this.ts,
          payload,
        });
        this.ts = (this.ts + SFU_FRAME_SAMPLES) >>> 0;
        this.ingestWs.send(packet);
      } catch {
        this.ingestWs = null;
      }
    }

    // 2. Mezclar Dual-Channel Estéreo 16 kHz (L = ciudadano, R = operador + oficial + sistema)
    if (this.recordingEnabled && this.recordedPcmBytes + REC_FRAME_BYTES <= MAX_RECORDING_PCM_BYTES) {
      const citizen48k = this.roleQueues.citizen.popFrame(SFU_FRAME_BYTES);
      const operator48k = this.roleQueues.operator.popFrame(SFU_FRAME_BYTES);
      const officer48k = this.roleQueues.officer.popFrame(SFU_FRAME_BYTES);

      const hasAnyAudio = Boolean(citizen48k || operator48k || officer48k || system48kFrame);
      if (hasAnyAudio || this.recordedFrames > 0) {
        const citizenMono = citizen48k ? downsample48kStereoTo16kMono(citizen48k) : null;
        const rightChannels = [];
        if (operator48k) rightChannels.push(downsample48kStereoTo16kMono(operator48k));
        if (officer48k) rightChannels.push(downsample48kStereoTo16kMono(officer48k));
        if (system48kFrame) rightChannels.push(downsample48kStereoTo16kMono(system48kFrame));

        const stereoFrame = encodeDualChannelFrame({ citizenMono, rightChannels });
        this.recordedChunks.push(stereoFrame);
        this.recordedPcmBytes += stereoFrame.byteLength;
        this.recordedFrames += 1;
      }
    }
  }

  async notifyChatCore(event, extra = {}) {
    const baseUrl = (this.env.CHAT_CORE_WEBHOOK_URL || '').replace(/\/+$/, '');
    const secret = this.env.MEDIA_ENGINE_SECRET || '';
    if (!baseUrl || !secret || !this.callId) return;
    try {
      await fetch(`${baseUrl}/api/integrations/calls/${encodeURIComponent(this.callId)}/media-event`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-media-engine-secret': secret,
        },
        body: JSON.stringify({ event, callId: this.callId, ...extra }),
      });
    } catch {
      // No interrumpir el ticker
    }
  }

  async handleFinalize(body = {}) {
    if (body.callId) this.callId = String(body.callId);
    if (body.ticketId) this.ticketId = String(body.ticketId);
    const result = await this.finalizeRecording();
    return this.json({ ok: true, ...result });
  }

  async finalizeRecording() {
    if (this.finalized) {
      return { saved: false, reason: 'already_finalized' };
    }
    this.finalized = true;
    this.playback = null;
    this.recordingEnabled = false;
    this.stopTicker();

    if (this.ingestWs) {
      try { this.ingestWs.close(1000, 'call_ended'); } catch {}
      this.ingestWs = null;
    }
    for (const sockets of this.egressSockets.values()) {
      for (const ws of sockets) {
        try { ws.close(1000, 'call_ended'); } catch {}
      }
    }
    this.egressSockets.clear();
    this.roleQueues.citizen.clear();
    this.roleQueues.operator.clear();
    this.roleQueues.officer.clear();

    if (!this.recordedPcmBytes || !this.callId) {
      return { saved: false, reason: 'no_audio' };
    }

    const header = buildWavHeader(this.recordedPcmBytes, REC_SAMPLE_RATE, REC_CHANNELS);
    const wav = new Uint8Array(header.byteLength + this.recordedPcmBytes);
    wav.set(header, 0);
    let offset = header.byteLength;
    for (const chunk of this.recordedChunks) {
      wav.set(chunk, offset);
      offset += chunk.byteLength;
    }
    this.recordedChunks = [];

    const now = new Date();
    const yyyy = now.getUTCFullYear();
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const folder = this.ticketId || 'sin-ticket';
    const key = `llamadas/${yyyy}/${mm}/${folder}/${this.callId}.wav`;
    const bucket = this.env.RECORDINGS_BUCKET_NAME || 'maracaibo';
    const durationMs = Math.round((this.recordedPcmBytes / REC_FRAME_BYTES) * TICK_MS);

    await this.env.RECORDINGS_BUCKET.put(key, wav, {
      httpMetadata: { contentType: 'audio/wav' },
      customMetadata: {
        callId: this.callId,
        ticketId: this.ticketId,
        channels: 'dual-stereo-L-citizen-R-agent',
        durationMs: String(durationMs),
      },
    });

    const recording = {
      saved: true,
      storage: 'r2',
      bucket,
      key,
      mimeType: 'audio/wav',
      sizeBytes: wav.byteLength,
      durationMs,
    };

    void this.notifyChatCore('recording_ready', { recording });
    return recording;
  }

  async alarm() {
    if (!this.finalized) {
      await this.finalizeRecording();
    }
  }
}
