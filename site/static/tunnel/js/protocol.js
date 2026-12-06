// ESPARGOS UART protocol (host side). JS port of pyespargos/espargos/uart.py.
// Pure and transport-agnostic: the client encodes requests and decodes the device's replies.

export const UART_PROTOCOL_VERSION = 1;

export const FRAME = {
  HELLO_REQ: 0x01,
  HELLO_RESP: 0x02,
  RPC_REQ: 0x10,
  RPC_RESP: 0x11,
  CSI_DATA: 0x20,
  STREAM_CTRL: 0x21,
  LOG: 0x30,
};

export const STREAM_ID = { TRANSPORT: 0, CSI: 1 };
export const RPC_METHOD = { GET: 0, POST: 1 };

const enc = new TextEncoder();
const dec = new TextDecoder();

// ---- COBS (Consistent Overhead Byte Stuffing) ----

export function cobsEncode(data) {
  const out = new Uint8Array(data.length + Math.floor(data.length / 254) + 1);
  let codeIndex = 0;
  let end = 1;
  for (const byte of data) {
    if (byte === 0) {
      out[codeIndex] = end - codeIndex;
      codeIndex = end++;
    } else {
      out[end++] = byte;
      if (end - codeIndex === 255) {
        out[codeIndex] = 255;
        codeIndex = end++;
      }
    }
  }
  out[codeIndex] = end - codeIndex;
  return out.subarray(0, end);
}

export function cobsDecode(data) {
  if (!data.length) throw new Error("Received empty COBS frame");
  const out = new Uint8Array(data.length);
  let written = 0;
  for (let i = 0; i < data.length;) {
    const code = data[i++];
    if (!code) throw new Error("COBS frame contains zero byte");
    const end = i + code - 1;
    if (end > data.length) throw new Error("COBS frame is truncated");
    while (i < end) out[written++] = data[i++];
    if (code !== 255 && i < data.length) out[written++] = 0;
  }
  return out.subarray(0, written);
}

// ---- Frame build/parse (COBS + 0x00 delimiter, <BBHI> header) ----

export function buildFrame(frameType, requestId, payload) {
  const body = new Uint8Array(8 + payload.length);
  const dv = new DataView(body.buffer);
  dv.setUint8(0, UART_PROTOCOL_VERSION);
  dv.setUint8(1, frameType);
  dv.setUint16(2, requestId & 0xffff, true);
  dv.setUint32(4, payload.length, true);
  body.set(payload, 8);
  const encoded = cobsEncode(body);
  const frame = new Uint8Array(encoded.length + 1);
  frame.set(encoded, 0);
  frame[encoded.length] = 0x00;
  return frame;
}

export function parseFrame(rawFrame) {
  const decoded = cobsDecode(rawFrame);
  if (decoded.length < 8) throw new Error("Frame too short");
  const dv = new DataView(decoded.buffer, decoded.byteOffset, decoded.byteLength);
  const version = dv.getUint8(0);
  if (version !== UART_PROTOCOL_VERSION)
    throw new Error(`Unsupported UART protocol version ${version}`);
  const frameType = dv.getUint8(1);
  const requestId = dv.getUint16(2, true);
  const payloadLen = dv.getUint32(4, true);
  const payload = decoded.subarray(8);
  if (payload.length !== payloadLen) throw new Error("Frame payload length mismatch");
  return { frameType, requestId, payload };
}

// A reply can contain an entire file from the 3 MiB web partition plus framing.
const MAX_ENCODED_FRAME = 4 * 1024 * 1024;

export class FrameDecoder {
  constructor() {
    this.buffer = new Uint8Array(0);
    this.length = 0;
    this.discarding = false;
  }

  // Used only when a request deadline expires mid-transfer. The first four
  // decoded bytes always fit in five wire bytes, before any full COBS block.
  get partialReplyId() {
    if (this.discarding || this.length < 5) return null;
    const prefix = this.buffer.slice(1, 5);
    for (let i = this.buffer[0]; i <= prefix.length; i += this.buffer[i]) prefix[i - 1] = 0;
    return prefix[0] === UART_PROTOCOL_VERSION && prefix[1] === FRAME.RPC_RESP
      ? prefix[2] | (prefix[3] << 8) : null;
  }

  push(chunk) {
    const frames = [];
    for (let start = 0; start < chunk.length;) {
      const delimiter = chunk.indexOf(0, start);
      const end = delimiter < 0 ? chunk.length : delimiter;
      const length = this.length + end - start;
      if (length > MAX_ENCODED_FRAME) this.discarding = true;
      if (!this.discarding && length) {
        let bytes = chunk.subarray(start, end);
        if (this.length || delimiter < 0) {
          if (length > this.buffer.length) {
            const capacity = Math.min(MAX_ENCODED_FRAME, Math.max(256, length, this.buffer.length * 2));
            const buffer = new Uint8Array(capacity);
            buffer.set(this.buffer.subarray(0, this.length));
            this.buffer = buffer;
          }
          this.buffer.set(bytes, this.length);
          this.length = length;
          bytes = this.buffer.subarray(0, length);
        }
        if (delimiter >= 0) {
          try {
            frames.push(parseFrame(bytes));
          } catch {
            // Console output and interrupted frames can precede a valid reply.
          }
        }
      }
      if (delimiter < 0) break;
      this.length = 0;
      this.discarding = false;
      start = delimiter + 1;
    }
    return frames;
  }
}

// ---- RPC payload pack/unpack ----

export function packRpcRequest(method, path, body) {
  const methodId = method.toUpperCase() === "GET" ? RPC_METHOD.GET : RPC_METHOD.POST;
  const pathBytes = enc.encode(path);
  const bodyBytes = body == null ? new Uint8Array(0) : body instanceof Uint8Array ? body : enc.encode(String(body));
  const out = new Uint8Array(7 + pathBytes.length + bodyBytes.length);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, methodId); // <BHI
  dv.setUint16(1, pathBytes.length, true);
  dv.setUint32(3, bodyBytes.length, true);
  out.set(pathBytes, 7);
  out.set(bodyBytes, 7 + pathBytes.length);
  return out;
}

export function unpackRpcResponse(payload) {
  if (payload.length < 8) throw new Error("RPC response too short");
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const status = dv.getUint16(0, true);
  const ctLen = dv.getUint16(2, true);
  const bodyLen = dv.getUint32(4, true);
  const expected = 8 + ctLen + bodyLen;
  if (payload.length !== expected) throw new Error("RPC response length mismatch");
  return {
    status,
    contentType: dec.decode(payload.subarray(8, 8 + ctLen)),
    body: payload.subarray(8 + ctLen, expected),
  };
}

// ---- HELLO unpack ----

export function unpackHello(payload) {
  if (payload.length === 0) return {};
  if (payload.length < 8) throw new Error("HELLO response too short");
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const deviceLen = dv.getUint16(0, true);
  const revisionLen = dv.getUint16(2, true);
  const apiMajor = dv.getUint16(4, true);
  const apiMinor = dv.getUint16(6, true);
  const expected = 8 + deviceLen + revisionLen;
  if (payload.length !== expected) throw new Error("HELLO response has invalid payload length");
  return {
    device: dec.decode(payload.subarray(8, 8 + deviceLen)),
    revision: dec.decode(payload.subarray(8 + deviceLen, expected)),
    apiMajor,
    apiMinor,
  };
}

export function packStreamCtrl(streamId, enable) {
  return Uint8Array.from([streamId, enable ? 1 : 0]);
}
