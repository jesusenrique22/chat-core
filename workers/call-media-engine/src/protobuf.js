/**
 * Codificador/decodificador Protobuf sin dependencias para Cloudflare Realtime SFU
 * WebSocket Media Adapter:
 *
 *   message Packet {
 *     uint32 sequenceNumber = 1;
 *     uint32 timestamp = 2;
 *     bytes payload = 5;
 *   }
 */

function encodeVarint(value, out) {
  let v = value >>> 0;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
}

function decodeVarint(bytes, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < bytes.length) {
    const byte = bytes[pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result >>> 0, offset: pos };
    }
    shift += 7;
    if (shift > 35) throw new Error('Varint overflow');
  }
  throw new Error('Unexpected EOF reading varint');
}

export function encodePacket({ sequenceNumber = 0, timestamp = 0, payload }) {
  const payloadBytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload || 0);
  const header = [];
  if (sequenceNumber) {
    header.push(0x08); // field 1, wire type 0 (varint)
    encodeVarint(sequenceNumber, header);
  }
  if (timestamp) {
    header.push(0x10); // field 2, wire type 0 (varint)
    encodeVarint(timestamp, header);
  }
  if (payloadBytes.byteLength > 0) {
    header.push(0x2a); // field 5, wire type 2 (length-delimited)
    encodeVarint(payloadBytes.byteLength, header);
  }
  const out = new Uint8Array(header.length + payloadBytes.byteLength);
  out.set(header, 0);
  if (payloadBytes.byteLength > 0) {
    out.set(payloadBytes, header.length);
  }
  return out;
}

export function decodePacket(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let offset = 0;
  let sequenceNumber = 0;
  let timestamp = 0;
  let payload = new Uint8Array(0);

  while (offset < bytes.length) {
    const tagInfo = decodeVarint(bytes, offset);
    offset = tagInfo.offset;
    const fieldNumber = tagInfo.value >>> 3;
    const wireType = tagInfo.value & 0x07;

    if (wireType === 0) {
      const valInfo = decodeVarint(bytes, offset);
      offset = valInfo.offset;
      if (fieldNumber === 1) sequenceNumber = valInfo.value;
      else if (fieldNumber === 2) timestamp = valInfo.value;
    } else if (wireType === 2) {
      const lenInfo = decodeVarint(bytes, offset);
      offset = lenInfo.offset;
      const end = offset + lenInfo.value;
      if (end > bytes.length) throw new Error('Packet payload truncated');
      if (fieldNumber === 5) {
        payload = bytes.subarray(offset, end);
      }
      offset = end;
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      throw new Error(`Unsupported protobuf wireType ${wireType}`);
    }
  }

  return { sequenceNumber, timestamp, payload };
}
