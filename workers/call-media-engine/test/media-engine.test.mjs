import test from 'node:test';
import assert from 'node:assert/strict';
import { encodePacket, decodePacket } from '../src/protobuf.js';
import {
  REC_FRAME_BYTES,
  REC_FRAME_SAMPLES,
  SFU_FRAME_BYTES,
  buildWavHeader,
  downsample48kStereoTo16kMono,
  encodeDualChannelFrame,
  generateBeepPcm,
} from '../src/audio.js';

test('protobuf encode/decode round-trip para Cloudflare SFU Packet', () => {
  const payload = new Uint8Array([1, 2, 3, 4, 250, 251, 252, 253]);
  const encoded = encodePacket({ sequenceNumber: 42, timestamp: 96000, payload });
  const decoded = decodePacket(encoded);
  assert.equal(decoded.sequenceNumber, 42);
  assert.equal(decoded.timestamp, 96000);
  assert.deepEqual(Array.from(decoded.payload), Array.from(payload));
});

test('Dual-Channel stereo aísla Canal L (ciudadano) y Canal R (operador + sistema)', () => {
  const citizen = new Int16Array(REC_FRAME_SAMPLES).fill(12000);
  const operator = new Int16Array(REC_FRAME_SAMPLES).fill(-8000);
  const system = new Int16Array(REC_FRAME_SAMPLES).fill(-2000);

  const stereo = encodeDualChannelFrame({
    citizenMono: citizen,
    rightChannels: [operator, system],
  });
  assert.equal(stereo.byteLength, REC_FRAME_BYTES);
  const view = new DataView(stereo.buffer);
  assert.equal(view.getInt16(0, true), 12000); // L = ciudadano
  assert.equal(view.getInt16(2, true), -10000); // R = operador + sistema
});

test('downsample 48 kHz estéreo a 16 kHz mono conserva amplitud DC', () => {
  const pcm48k = new Uint8Array(SFU_FRAME_BYTES);
  const view = new DataView(pcm48k.buffer);
  for (let i = 0; i < SFU_FRAME_BYTES; i += 4) {
    view.setInt16(i, 6000, true);
    view.setInt16(i + 2, 6000, true);
  }
  const mono16k = downsample48kStereoTo16kMono(pcm48k);
  assert.equal(mono16k.length, REC_FRAME_SAMPLES);
  assert.equal(mono16k[0], 6000);
  assert.equal(mono16k[REC_FRAME_SAMPLES - 1], 6000);
});

test('generateBeepPcm y buildWavHeader producen estructuras válidas', () => {
  const beep = generateBeepPcm(0.65);
  assert.ok(beep.byteLength > 100000);
  const hdr = buildWavHeader(32000);
  assert.equal(hdr.byteLength, 44);
  assert.equal(String.fromCharCode(...hdr.slice(0, 4)), 'RIFF');
  assert.equal(String.fromCharCode(...hdr.slice(8, 12)), 'WAVE');
});
