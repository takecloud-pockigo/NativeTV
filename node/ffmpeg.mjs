// FFmpeg command builder (MJPEG + PCM over two temporary loopback TCP
// sockets) and a splitter that cuts the MJPEG byte stream into complete JPEG
// frames. Only 127.0.0.1 ephemeral ports are used internally; the device only
// ever connects to the server's single public port.
//
// Adapted from the PockiGoVideoServer Node implementation (MIT License,
// Copyright (c) 2026 FoloToy). See ../LICENSE and ../NOTICE.md.

export const WIDTH = 320;
export const HEIGHT = 180;
export const FPS = 24;
export const JPEG_QUALITY = 5;
export const SAMPLE_RATE = 16000;
export const AUDIO_CHUNK_MS = 40;
export const AUDIO_SAMPLES = 640; // 1280 bytes s16le mono

const NETWORK_SCHEMES = ['http://', 'https://'];

export function sourceCommand({
  ffmpeg,
  source,
  videoPort,
  audioPort,
  loop = false,
  quality = JPEG_QUALITY,
}) {
  const command = [ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'warning', '-nostats'];
  command.push('-re', '-flags', 'low_delay');
  if (NETWORK_SCHEMES.some((scheme) => source.startsWith(scheme))) {
    command.push(
      '-reconnect', '1',
      '-reconnect_streamed', '1',
      '-reconnect_delay_max', '5',
      '-rw_timeout', '15000000',
    );
  }
  if (loop) command.push('-stream_loop', '-1');
  command.push('-i', source);

  const graph = [
    `fps=${FPS}`,
    'scale=iw*sar:ih',
    'setsar=1',
    `scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease:flags=bicubic`,
    `pad=${WIDTH}:${HEIGHT}:(ow-iw)/2:(oh-ih)/2`,
    'setsar=1',
  ].join(',');
  command.push(
    '-filter_complex', `[0:v]${graph}[v]`,
    '-map', '[v]',
    '-c:v', 'mjpeg',
    '-q:v', String(quality),
    '-pix_fmt', 'yuvj420p',
    '-threads', '1',
    '-f', 'mjpeg', `tcp://127.0.0.1:${videoPort}`,
    '-map', '0:a:0',
    '-ac', '1',
    '-ar', String(SAMPLE_RATE),
    '-f', 's16le', `tcp://127.0.0.1:${audioPort}`,
  );
  return command;
}

// Concatenated JPEGs on one byte stream. In entropy-coded data every 0xFF is
// followed by 0x00, so an unstuffed FFD9 can only be the end-of-image marker.
const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);

export class JpegSplitter {
  constructor() {
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    if (!chunk.length) return [];
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const frames = [];
    for (;;) {
      const start = this.buffer.indexOf(SOI);
      if (start < 0) {
        this.buffer = this.buffer.subarray(Math.max(0, this.buffer.length - 1));
        break;
      }
      if (start > 0) this.buffer = this.buffer.subarray(start);
      const end = this.buffer.indexOf(EOI, 2);
      if (end < 0) break;
      frames.push(Buffer.from(this.buffer.subarray(0, end + 2)));
      this.buffer = this.buffer.subarray(end + 2);
    }
    return frames;
  }
}

// Keeps the last lines of decoder stderr for logs, with URL credentials masked.
export class StderrTail {
  constructor(limit = 20) {
    this.limit = limit;
    this.lines = [];
    this.partial = '';
  }

  push(chunk) {
    const text = this.partial + chunk.toString('utf8');
    const lines = text.split(/\r?\n/);
    this.partial = lines.pop();
    for (const line of lines) {
      const clean = line.trim();
      if (!clean || clean.includes('deprecated pixel format')) continue;
      this.lines.push(clean);
    }
    if (this.lines.length > this.limit) this.lines.splice(0, this.lines.length - this.limit);
  }

  text() {
    return sanitize([...this.lines, this.partial].filter(Boolean).join(' ')).slice(-300);
  }
}

function sanitize(text) {
  return text
    .replace(/([?&][A-Za-z0-9_.-]+=)[^\s&'"]+/g, '$1<redacted>')
    .replace(/(https?:\/\/)([^:@\s/]+:[^:@\s/]+@)/g, '$1<auth>@');
}
