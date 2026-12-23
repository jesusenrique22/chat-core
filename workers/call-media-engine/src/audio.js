/**
 * Utilidades de audio PCM para Cloudflare Realtime SFU:
 * - El SFU WebSocket Adapter intercambia PCM 48 kHz estéreo 16-bit Little Endian.
 * - La grabación en R2 se guarda en formato WAV Dual-Channel Estéreo 16 kHz 16-bit LE
 *   (estándar 911 / NENA i3):
 *     Canal Izquierdo (L) = Ciudadano
 *     Canal Derecho   (R) = Operador / Oficial + locuciones del sistema
 */

export const SFU_SAMPLE_RATE = 48000;
export const SFU_CHANNELS = 2;
export const SFU_FRAME_SAMPLES = 960; // 20 ms a 48 kHz
export const SFU_FRAME_BYTES = SFU_FRAME_SAMPLES * SFU_CHANNELS * 2; // 3840 bytes por frame de 20 ms

export const REC_SAMPLE_RATE = 16000; // HD Voice 16 kHz (downsample exacto 3:1 desde 48 kHz)
export const REC_CHANNELS = 2; // Dual-Channel: L = ciudadano, R = agente/sistema
export const REC_FRAME_SAMPLES = 320; // 20 ms a 16 kHz
export const REC_FRAME_BYTES = REC_FRAME_SAMPLES * REC_CHANNELS * 2; // 1280 bytes por frame de 20 ms

export function clampInt16(v) {
  if (v > 32767) return 32767;
  if (v < -32768) return -32768;
  return v | 0;
}

/**
 * Genera el tono suave "piiip" (1 kHz, ~0.65 s) en PCM 48 kHz estéreo 16-bit LE,
 * con rampa de entrada/salida para evitar chasquidos.
 */
export function generateBeepPcm(durationSec = 0.65, freqHz = 1000, amplitude = 0.28) {
  const totalSamples = Math.floor(SFU_SAMPLE_RATE * durationSec);
  const buf = new Uint8Array(totalSamples * SFU_CHANNELS * 2);
  const view = new DataView(buf.buffer);
  const fadeInSamples = Math.floor(SFU_SAMPLE_RATE * 0.03);
  const fadeOutStart = Math.floor(SFU_SAMPLE_RATE * Math.max(0.05, durationSec - 0.12));

  for (let i = 0; i < totalSamples; i++) {
    let env = 1;
    if (i < fadeInSamples) env = i / fadeInSamples;
    else if (i > fadeOutStart) env = Math.max(0, (totalSamples - i) / (totalSamples - fadeOutStart));
    const sample = clampInt16(Math.sin((2 * Math.PI * freqHz * i) / SFU_SAMPLE_RATE) * 32767 * amplitude * env);
    const off = i * 4;
    view.setInt16(off, sample, true);
    view.setInt16(off + 2, sample, true);
  }
  return buf;
}

/** Genera silencio en PCM 48 kHz estéreo. */
export function generateSilencePcm(durationSec = 0.3) {
  const totalSamples = Math.floor(SFU_SAMPLE_RATE * durationSec);
  return new Uint8Array(totalSamples * SFU_CHANNELS * 2);
}

/**
 * Convierte un frame PCM 48 kHz estéreo 16-bit LE (3840 bytes = 20 ms)
 * a mono 16 kHz (Int16Array de 320 muestras) promediando L+R y decimando 3:1.
 */
export function downsample48kStereoTo16kMono(pcm48kStereoBytes) {
  const out = new Int16Array(REC_FRAME_SAMPLES);
  if (!pcm48kStereoBytes || pcm48kStereoBytes.byteLength < 12) return out;
  const view = new DataView(
    pcm48kStereoBytes.buffer,
    pcm48kStereoBytes.byteOffset,
    pcm48kStereoBytes.byteLength,
  );
  const available48kFrames = Math.floor(pcm48kStereoBytes.byteLength / 4);
  const count = Math.min(REC_FRAME_SAMPLES, Math.floor(available48kFrames / 3));

  for (let i = 0; i < count; i++) {
    let sum = 0;
    const base = i * 3;
    for (let k = 0; k < 3; k++) {
      const off = (base + k) * 4;
      const l = view.getInt16(off, true);
      const r = view.getInt16(off + 2, true);
      sum += (l + r) * 0.5;
    }
    out[i] = clampInt16(Math.round(sum / 3));
  }
  return out;
}

/**
 * Mezcla un frame de 20 ms en Dual-Channel Estéreo 16 kHz (1280 bytes):
 * - Canal L: ciudadano
 * - Canal R: suma acotada de operador + oficial + locuciones del sistema
 */
export function encodeDualChannelFrame({ citizenMono, rightChannels = [] }) {
  const buf = new Uint8Array(REC_FRAME_BYTES);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < REC_FRAME_SAMPLES; i++) {
    const left = citizenMono ? citizenMono[i] || 0 : 0;
    let right = 0;
    for (let c = 0; c < rightChannels.length; c++) {
      const ch = rightChannels[c];
      if (ch) right += ch[i] || 0;
    }
    const off = i * 4;
    view.setInt16(off, clampInt16(left), true);
    view.setInt16(off + 2, clampInt16(right), true);
  }
  return buf;
}

/** Construye un encabezado RIFF/WAVE estándar (44 bytes) para PCM 16-bit LE. */
export function buildWavHeader(pcmByteLength, sampleRate = REC_SAMPLE_RATE, channels = REC_CHANNELS) {
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const bitsPerSample = 16;
  const blockAlign = (channels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;

  const writeAscii = (offset, str) => {
    for (let i = 0; i < str.length; i++) header[offset + i] = str.charCodeAt(i);
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + pcmByteLength, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, 'data');
  view.setUint32(40, pcmByteLength, true);
  return header;
}
