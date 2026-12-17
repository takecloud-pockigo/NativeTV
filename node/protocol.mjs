// FAV1 fixed-length packets used by the native TV player.
// Header (24 bytes, big-endian): !4sBBHIIII (magic, version, kind, flags,
// session, sequence, pts, payload length).
//
// Adapted from PockiGoVideoServer. Upstream MIT notice: see ../LICENSE.

export const MAGIC = Buffer.from('FAV1');
export const VERSION = 1;
export const HEADER_BYTES = 24;

export const Kind = Object.freeze({
  HELLO: 1,
  CONFIG: 2,
  AUDIO: 3,
  VIDEO: 4,
  END: 5,
  ERROR: 6,
  PALETTE: 7,
  SWITCH: 8,
  STATUS: 9,
});

export const CONTROL_MAX = 24 * 1024;
export const VIDEO_MAX = 32 * 1024;
const READER_BUFFER_MAX = 256 * 1024;
export const AUDIO_PCM_BYTES = 1280;
export const AUDIO_BYTES = 324;

const KNOWN_KINDS = new Set(Object.values(Kind));

export class ProtocolError extends Error {}

export function validateLength(kind, size) {
  let valid;
  switch (kind) {
    case Kind.HELLO:
    case Kind.CONFIG:
    case Kind.ERROR:
    case Kind.SWITCH:
    case Kind.STATUS:
      valid = size > 0 && size <= CONTROL_MAX;
      break;
    case Kind.AUDIO:
      valid = size === AUDIO_BYTES;
      break;
    case Kind.VIDEO:
    case Kind.PALETTE:
      valid = size > 0 && size <= VIDEO_MAX;
      break;
    case Kind.END:
      valid = size === 0;
      break;
    default:
      valid = false;
  }
  if (!valid) throw new ProtocolError('invalid payload length or type');
}

export function encodePacket({ kind, session = 0, seq = 0, pts = 0, payload = Buffer.alloc(0), flags = 0 }) {
  validateLength(kind, payload.length);
  if (flags) throw new ProtocolError('flags are not supported for server packets');
  const header = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(header, 0);
  header.writeUInt8(VERSION, 4);
  header.writeUInt8(kind, 5);
  header.writeUInt16BE(flags, 6);
  header.writeUInt32BE(session >>> 0, 8);
  header.writeUInt32BE(seq >>> 0, 12);
  header.writeUInt32BE(pts >>> 0, 16);
  header.writeUInt32BE(payload.length, 20);
  return Buffer.concat([header, payload]);
}

// Escape non-ASCII code units so the firmware's byte-sized JSON parser sees
// the same size regardless of the build's Unicode support.
function asciiJson(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (char) =>
    `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function jsonBytes(value) {
  const raw = Buffer.from(asciiJson(value), 'ascii');
  validateLength(Kind.CONFIG, raw.length);
  return raw;
}

export function parseJsonObject(raw) {
  let value;
  try {
    value = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new ProtocolError('invalid control JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ProtocolError('control JSON must be an object');
  }
  return value;
}

// Reads FAV1 packets from a stream socket. `initial` holds bytes already
// consumed during protocol classification; any bytes still buffered by the
// socket follow in order.
export class PacketReader {
  constructor(socket, initial = Buffer.alloc(0)) {
    this.socket = socket;
    this.buffer = initial;
    this.error = null;
    this.waiter = null;
    socket.on('data', (chunk) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      if (this.buffer.length > READER_BUFFER_MAX) {
        this.#fail(new ProtocolError('packet buffer limit exceeded'));
        return;
      }
      this.#pump();
    });
    socket.on('end', () => this.#fail(new Error('peer disconnected')));
    socket.on('close', () => this.#fail(new Error('peer disconnected')));
    socket.on('error', (error) => this.#fail(error));
  }

  #fail(error) {
    if (this.error) return;
    this.error = error;
    const waiter = this.waiter;
    this.waiter = null;
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  #take() {
    if (this.buffer.length < HEADER_BYTES) return null;
    const header = this.buffer;
    if (!header.subarray(0, 4).equals(MAGIC)) throw new ProtocolError('unsupported packet header');
    if (header.readUInt8(4) !== VERSION) throw new ProtocolError('unsupported packet header');
    const kind = header.readUInt8(5);
    if (!KNOWN_KINDS.has(kind)) throw new ProtocolError('unknown packet type');
    const flags = header.readUInt16BE(6);
    if (flags) throw new ProtocolError('unsupported packet flags');
    const session = header.readUInt32BE(8);
    const seq = header.readUInt32BE(12);
    const pts = header.readUInt32BE(16);
    const length = header.readUInt32BE(20);
    validateLength(kind, length);
    if (this.buffer.length < HEADER_BYTES + length) return null;
    const payload = this.buffer.subarray(HEADER_BYTES, HEADER_BYTES + length);
    this.buffer = this.buffer.subarray(HEADER_BYTES + length);
    return { kind, flags, session, seq, pts, payload };
  }

  #pump() {
    if (!this.waiter) return;
    const waiter = this.waiter;
    try {
      const packet = this.#take();
      if (!packet) return;
      this.waiter = null;
      clearTimeout(waiter.timer);
      waiter.resolve(packet);
    } catch (error) {
      this.#fail(error);
    }
  }

  // timeoutMs <= 0 waits indefinitely.
  next(timeoutMs = 0) {
    return new Promise((resolve, reject) => {
      if (this.error) return reject(this.error);
      try {
        const packet = this.#take();
        if (packet) return resolve(packet);
      } catch (error) {
        this.#fail(error);
        return reject(error);
      }
      const waiter = { resolve, reject, timer: null };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (this.waiter !== waiter) return;
          this.waiter = null;
          reject(new Error('packet deadline expired'));
        }, timeoutMs);
      }
      this.waiter = waiter;
    });
  }
}

// One write, one packet. Resolves when the kernel accepted the bytes; rejects
// on error/close or when the deadline expires (a half-written packet is fatal).
export function writeAll(socket, data, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) return reject(new Error('peer disconnected'));
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('error', onError);
      socket.off('close', onClose);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error('packet deadline expired')), timeoutMs);
    const onError = (error) => finish(error);
    const onClose = () => finish(new Error('peer disconnected'));
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.write(data, () => finish(null));
  });
}
