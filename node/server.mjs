// Single-port LAN server: one TCP listener classifies each connection from its
// first four bytes. `FAV1` enters the native TV streaming session (HELLO ->
// CONFIG/PALETTE -> paced JPEG + IMA ADPCM); HTTP method prefixes are handed
// to Node's HTTP server for `GET /channels.tsv` and `/healthz`. The same
// actually-bound port is advertised in the catalogue.
//
// Adapted from the PockiGoVideoServer Node implementation (MIT License,
// Copyright (c) 2026 FoloToy). See ../LICENSE and ../NOTICE.md.

import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer, isIP } from 'node:net';
import { randomInt } from 'node:crypto';
import { spawn } from 'node:child_process';

import {
  Kind, MAGIC, AUDIO_BYTES, AUDIO_PCM_BYTES, VIDEO_MAX,
  PacketReader, encodePacket, jsonBytes, parseJsonObject, writeAll,
} from './protocol.mjs';
import { AdpcmEncoder } from './adpcm.mjs';
import { defaultPalette } from './palette.mjs';
import {
  WIDTH, HEIGHT, FPS, SAMPLE_RATE, AUDIO_CHUNK_MS,
  JpegSplitter, StderrTail, sourceCommand,
} from './ffmpeg.mjs';
import { renderCatalogue } from './channels.mjs';

const START_DELAY_MS = 200;
const AUDIO_LEAD_MS = 320;
const PREBUFFER_SECONDS = 1.0;
const PREBUFFER_AUDIO_CHUNKS = Math.round((PREBUFFER_SECONDS * 1000) / AUDIO_CHUNK_MS);
const PREBUFFER_VIDEO_FRAMES = Math.round(PREBUFFER_SECONDS * FPS);
const STARTUP_WAIT_MS = 10_000;
const DECODER_CONNECT_TIMEOUT_MS = 10_000;
const FRAME_WRITE_DEADLINE_MS = 2_500;
const VIDEO_QUEUE_FRAMES = FPS * 16;
const AUDIO_QUEUE_CHUNKS = 400;
const AUDIO_BACKLOG_CHUNKS = 150;
const MAX_AUDIO_CATCHUP_MS = 120;
const AUDIO_BURST_CHUNKS = 2;
const PACE_BYTES = 400_000;

const CONFIG_BASE = {
  width: WIDTH,
  height: HEIGHT,
  fps: FPS,
  sample_rate: SAMPLE_RATE,
  channels: 1,
  sample_bits: 16,
  audio_codec: 'ima_adpcm',
  audio_chunk_ms: AUDIO_CHUNK_MS,
  video_max_bytes: VIDEO_MAX,
  stripe_rows: 12,
  duration_ms: 10_000,
  start_delay_ms: START_DELAY_MS,
  audio_lead_ms: AUDIO_LEAD_MS,
  video_lead_ms: 200,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

function privatePeer(address) {
  const text = String(address || '');
  if (text === '::1') return true;
  const match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text.replace(/^::ffff:/, ''));
  if (!match) return false;
  const parts = match.slice(1).map(Number);
  if (parts.some((part) => part > 255)) return false;
  const [a, b] = parts;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function httpMethodPrefix(prefix) {
  const text = prefix.toString('latin1');
  return ['GET ', 'HEAD', 'POST', 'PUT ', 'DELE', 'OPTI', 'PATC'].includes(text);
}

function readPrefix(socket, size, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('readable', onReadable);
      socket.off('error', onError);
      socket.off('close', onClose);
      socket.off('end', onClose);
      if (error) reject(error);
      else resolve(value);
    };
    const tryRead = () => {
      if (socket.destroyed) return finish(new Error('socket closed'));
      if (socket.readableLength < size) return;
      const data = socket.read(size);
      if (data) finish(null, data);
    };
    const onReadable = () => tryRead();
    const onError = (error) => finish(error);
    const onClose = () => finish(new Error('socket closed'));
    const timer = setTimeout(() => finish(new Error('prefix deadline expired')), timeoutMs);
    socket.on('readable', onReadable);
    socket.on('error', onError);
    socket.on('close', onClose);
    socket.on('end', onClose);
    tryRead();
  });
}

function listenLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

async function waitFor(predicate, timeoutMs, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return false;
    await sleep(stepMs);
  }
  return true;
}

class Fav1Session {
  constructor(socket, prefix, ctx) {
    this.socket = socket;
    this.prefix = prefix;
    this.ctx = ctx;
    this.log = ctx.log;
    this.closed = false;
    this.reason = 'closed';
    this.sessionId = 0;
    this.seq = 0;
    this.channel = null;
    this.channelId = '';
    this.reader = null;
    this.child = null;
    this.childExited = false;
    this.exitInfo = '';
    this.killTimer = null;
    this.drainTimer = null;
    this.videoListener = null;
    this.audioListener = null;
    this.videoSocket = null;
    this.audioSocket = null;
    this.videoEnded = false;
    this.audioEnded = false;
    this.sourceDone = false;
    this.audioBuffer = Buffer.alloc(0);
    this.splitter = new JpegSplitter();
    this.adpcm = new AdpcmEncoder();
    this.stderr = new StderrTail();
    this.audioQueue = [];
    this.videoQueue = [];
    this.videoEnqueued = 0;
    this.audioSent = 0;
    this.videoSent = 0;
    this.droppedVideo = 0;
    this.droppedAudio = 0;
    this.nextWriteAt = 0;
  }

  async run() {
    try {
      this.reader = new PacketReader(this.socket, this.prefix);

      let hello;
      try {
        hello = await this.reader.next(this.ctx.helloTimeoutMs);
      } catch {
        this.close('hello_timeout');
        return;
      }
      if (this.closed) return;
      if (hello.kind !== Kind.HELLO || hello.session !== 0 || hello.seq !== 0 || hello.pts !== 0) {
        this.close('expected_hello');
        return;
      }
      let fields;
      try {
        fields = parseJsonObject(hello.payload);
      } catch {
        this.close('hello_json');
        return;
      }
      if (fields.version !== 1) {
        this.close('hello_version');
        return;
      }
      const wanted = typeof fields.channel === 'string' ? fields.channel : '';
      this.channel = this.ctx.channelsById.get(wanted) || this.ctx.defaultChannel;
      this.channelId = this.channel.id;

      this.socket.on('error', () => this.close('socket_error'));
      this.socket.on('close', () => this.close('peer_closed'));
      this.socket.on('end', () => this.close('peer_closed'));
      this.startReader();

      this.sessionId = randomInt(1, 0xffffffff);
      await this.send(Kind.CONFIG, 0, jsonBytes({
        ...CONFIG_BASE,
        session: this.sessionId,
        channel: this.channelId,
        video_codec: 'jpeg',
      }));
      await this.send(Kind.PALETTE, 0, defaultPalette());

      await this.startDecoder();
      if (this.closed) return;
      if (!(await this.prebuffer())) return;
      await this.pace();
    } catch {
      if (!this.closed) this.close('session_error');
    } finally {
      if (!this.closed) {
        this.closed = true;
        this.reason = this.reason === 'closed' ? 'stopped' : this.reason;
      }
      this.cleanupPipeline();
      if (!this.socket.destroyed) this.socket.destroy();
      this.ctx.log(
        `session=${this.sessionId || 0} channel=${this.channelId || '-'} reason=${this.reason} ` +
        `audio=${this.audioSent} video=${this.videoSent}` +
        `${this.droppedVideo ? ` dropped_video=${this.droppedVideo}` : ''}` +
        `${this.droppedAudio ? ` dropped_audio=${this.droppedAudio}` : ''}`,
      );
    }
  }

  startReader() {
    (async () => {
      for (;;) {
        let packet;
        try {
          packet = await this.reader.next(0);
        } catch {
          this.close('peer_closed');
          return;
        }
        if (this.closed) return;
        if (packet.kind === Kind.END) {
          this.close('device_end');
          return;
        }
      }
    })();
  }

  async send(kind, pts, payload) {
    if (this.closed) throw new Error('session closed');
    const packet = encodePacket({
      kind,
      session: this.sessionId,
      seq: this.seq,
      pts,
      payload,
    });
    this.seq = (this.seq + 1) >>> 0;
    const wait = this.nextWriteAt - Date.now();
    if (wait > 0) await sleep(wait);
    if (this.closed) throw new Error('session closed');
    await writeAll(this.socket, packet, FRAME_WRITE_DEADLINE_MS);
    this.nextWriteAt = Math.max(Date.now(), this.nextWriteAt) + (packet.length / PACE_BYTES) * 1000;
  }

  async startDecoder() {
    this.videoListener = createNetServer();
    this.audioListener = createNetServer();
    const onConnection = (kind) => (socket) => {
      if (this.closed) {
        socket.destroy();
        return;
      }
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 10_000);
      if (kind === 'video') {
        if (this.videoSocket) {
          socket.destroy();
          return;
        }
        this.videoSocket = socket;
        socket.on('data', (chunk) => {
          if (this.closed) return;
          for (const frame of this.splitter.push(chunk)) this.pushFrame(frame);
        });
        this.watchDecoderSocket(socket, 'video');
      } else {
        if (this.audioSocket) {
          socket.destroy();
          return;
        }
        this.audioSocket = socket;
        socket.on('data', (chunk) => {
          if (this.closed) return;
          this.audioBuffer = this.audioBuffer.length
            ? Buffer.concat([this.audioBuffer, chunk])
            : chunk;
          while (this.audioBuffer.length >= AUDIO_PCM_BYTES) {
            const block = this.audioBuffer.subarray(0, AUDIO_PCM_BYTES);
            this.audioBuffer = this.audioBuffer.subarray(AUDIO_PCM_BYTES);
            this.pushAudio(block);
          }
        });
        this.watchDecoderSocket(socket, 'audio');
      }
    };
    this.videoListener.on('connection', onConnection('video'));
    this.audioListener.on('connection', onConnection('audio'));

    let videoPort;
    let audioPort;
    try {
      [videoPort, audioPort] = await Promise.all([
        listenLoopback(this.videoListener),
        listenLoopback(this.audioListener),
      ]);
    } catch {
      this.close('decoder_listen');
      return;
    }
    if (this.closed) return;

    const command = sourceCommand({
      ffmpeg: this.ctx.ffmpeg,
      source: this.channel.input,
      videoPort,
      audioPort,
      loop: this.ctx.loop,
    });
    const child = spawn(command[0], command.slice(1), { stdio: ['ignore', 'ignore', 'pipe'] });
    this.child = child;
    this.ctx.trackChild(child);
    child.stderr.on('data', (chunk) => this.stderr.push(chunk));
    child.on('error', (error) => {
      this.exitInfo = `spawn ${error.code || error.message}`;
      this.childExited = true;
      this.maybeSourceDone();
      this.close('decoder_spawn');
    });
    child.on('exit', (code, signal) => {
      this.exitInfo = `exit=${code ?? signal}`;
      this.childExited = true;
      if (this.killTimer) {
        clearTimeout(this.killTimer);
        this.killTimer = null;
      }
      // Let decoder sockets drain pending bytes; the timer is only a fallback.
      this.drainTimer = setTimeout(() => {
        this.videoEnded = true;
        this.audioEnded = true;
        this.maybeSourceDone();
      }, 1000);
      this.drainTimer.unref?.();
      this.maybeSourceDone();
    });

    const deadline = Date.now() + DECODER_CONNECT_TIMEOUT_MS;
    while (!this.closed && !(this.videoSocket && this.audioSocket)) {
      if (this.childExited) {
        this.close('decoder_failed');
        return;
      }
      if (Date.now() > deadline) {
        this.close('decoder_connect_timeout');
        return;
      }
      await sleep(25);
    }
    if (this.closed) return;
    try { this.videoListener?.close(); } catch { /* not listening */ }
    try { this.audioListener?.close(); } catch { /* not listening */ }
    this.videoListener = null;
    this.audioListener = null;
  }

  watchDecoderSocket(socket, kind) {
    const markEnded = () => {
      if (kind === 'video') this.videoEnded = true;
      else this.audioEnded = true;
      this.maybeSourceDone();
    };
    socket.on('error', () => {
      markEnded();
      if (!this.closed) this.close('decoder_socket');
    });
    socket.on('end', markEnded);
    socket.on('close', markEnded);
  }

  maybeSourceDone() {
    if (this.sourceDone) return;
    if (!this.childExited) return;
    if (this.videoSocket && !this.videoEnded) return;
    if (this.audioSocket && !this.audioEnded) return;
    this.sourceDone = true;
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
  }

  pushFrame(frame) {
    if (this.closed) return;
    if (frame.length < 4 || frame.length > VIDEO_MAX) {
      this.droppedVideo++;
      return;
    }
    const pts = Math.round((this.videoEnqueued * 1000) / FPS);
    this.videoEnqueued++;
    this.videoQueue.push({ frame, pts });
    if (this.videoQueue.length > VIDEO_QUEUE_FRAMES) {
      this.videoQueue.shift();
      this.droppedVideo++;
    }
  }

  pushAudio(block) {
    if (this.closed) return;
    const payload = this.adpcm.encodePcm(block);
    if (payload.length !== AUDIO_BYTES) return;
    this.audioQueue.push(payload);
    if (this.audioQueue.length > AUDIO_QUEUE_CHUNKS) {
      this.close('audio_backlog');
      return;
    }
    if (this.audioQueue.length > AUDIO_BACKLOG_CHUNKS) {
      const excess = this.audioQueue.length - AUDIO_BACKLOG_CHUNKS;
      this.audioQueue.splice(0, excess);
      this.droppedAudio += excess;
    }
  }

  async prebuffer() {
    const deadline = Date.now() + STARTUP_WAIT_MS;
    while (!this.closed) {
      if (
        this.audioQueue.length >= PREBUFFER_AUDIO_CHUNKS &&
        this.videoQueue.length >= PREBUFFER_VIDEO_FRAMES
      ) {
        return true;
      }
      if (this.sourceDone) {
        if (this.audioQueue.length > 0 && this.videoQueue.length > 0) return true;
        this.close('no_media');
        return false;
      }
      if (Date.now() > deadline) {
        this.close('no_media');
        return false;
      }
      await sleep(20);
    }
    return false;
  }

  async pace() {
    let origin = Date.now() + Math.max(START_DELAY_MS, AUDIO_LEAD_MS);
    let audioIndex = 0;
    let lastVideoSlot = -1;

    for (;;) {
      if (this.closed) return;
      if (this.sourceDone && !this.audioQueue.length && !this.videoQueue.length) {
        await this.finishSourceEnd();
        return;
      }

      const now = Date.now();
      if (this.videoQueue.length > PREBUFFER_VIDEO_FRAMES * 2) {
        const excess = this.videoQueue.length - PREBUFFER_VIDEO_FRAMES;
        this.videoQueue.splice(0, excess);
        this.droppedVideo += excess;
      }

      for (let burst = 0; burst < AUDIO_BURST_CHUNKS && this.audioQueue.length; burst++) {
        const due = origin + audioIndex * AUDIO_CHUNK_MS - AUDIO_LEAD_MS;
        if (due > Date.now()) break;
        if (Date.now() - due > MAX_AUDIO_CATCHUP_MS) {
          origin += Date.now() - due;
          lastVideoSlot = Math.floor(((Date.now() - origin) * FPS) / 1000) - 1;
        }
        const payload = this.audioQueue.shift();
        await this.send(Kind.AUDIO, audioIndex * AUDIO_CHUNK_MS, payload);
        audioIndex++;
        this.audioSent++;
      }

      const slot = Math.floor(((Date.now() - origin) * FPS) / 1000);
      if (slot > lastVideoSlot && this.videoQueue.length) {
        const { frame, pts } = this.videoQueue.shift();
        await this.send(Kind.VIDEO, pts, frame);
        this.videoSent++;
        lastVideoSlot = slot;
      }

      await sleep(5);
    }
  }

  async finishSourceEnd() {
    await this.send(Kind.END, 0, Buffer.alloc(0));
    this.closed = true;
    this.reason = 'source_end';
    this.cleanupPipeline();
    try { this.socket.end(); } catch { /* already closed */ }
    await new Promise((resolve) => {
      if (this.socket.destroyed) return resolve();
      const timer = setTimeout(() => {
        try { this.socket.destroy(); } catch { /* already closed */ }
        resolve();
      }, 200);
      this.socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    this.reason = reason;
    this.cleanupPipeline();
    if (!this.socket.destroyed) this.socket.destroy();
  }

  cleanupPipeline() {
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      if (!this.killTimer) {
        this.killTimer = setTimeout(() => {
          this.killTimer = null;
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL'); } catch { /* already gone */ }
          }
        }, 1000);
        this.killTimer.unref?.();
      }
    }
    try { this.videoListener?.close(); } catch { /* not listening */ }
    try { this.audioListener?.close(); } catch { /* not listening */ }
    this.videoListener = null;
    this.audioListener = null;
    try { this.videoSocket?.destroy(); } catch { /* already closed */ }
    try { this.audioSocket?.destroy(); } catch { /* already closed */ }
  }
}

export const DEFAULT_BIND = '0.0.0.0';

export async function startServer(options = {}) {
  const {
    bind = DEFAULT_BIND,
    port = 8088,
    channels,
    defaultChannel,
    ffmpeg = 'ffmpeg',
    loop = false,
    maxSessions = 4,
    prefixTimeoutMs = 3000,
    helloTimeoutMs = 2000,
    log = () => {},
  } = options;

  if (!Array.isArray(channels) || channels.length === 0) {
    throw new Error('at least one channel is required');
  }
  if (isIP(bind) === 0) throw new Error('bind must be an IP address (for example 127.0.0.1 or a LAN IPv4)');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('port must be between 0 and 65535');
  if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 32) {
    throw new Error('maxSessions must be between 1 and 32');
  }
  if (!Number.isInteger(prefixTimeoutMs) || prefixTimeoutMs < 1) throw new Error('invalid prefixTimeoutMs');
  if (!Number.isInteger(helloTimeoutMs) || helloTimeoutMs < 1) throw new Error('invalid helloTimeoutMs');

  const channelList = channels.slice();
  const defaultId = defaultChannel || channelList[0].id;
  const defaultEntry = channelList.find((channel) => channel.id === defaultId);
  if (!defaultEntry) throw new Error(`unknown default channel: ${defaultId}`);
  if (defaultEntry !== channelList[0]) {
    const index = channelList.indexOf(defaultEntry);
    channelList.splice(index, 1);
    channelList.unshift(defaultEntry);
  }
  const channelsById = new Map(channelList.map((channel) => [channel.id, channel]));

  const sockets = new Set();
  const sessions = new Set();
  const children = new Set();
  let closing = false;
  let actualPort = port;
  let catalogueBody = Buffer.alloc(0);
  let healthBody = Buffer.from(JSON.stringify({ ok: true, channels: channelList.length }));

  const respond = (response, status, type, payload, head) => {
    response.writeHead(status, {
      'Content-Type': type,
      'Content-Length': payload.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      Connection: 'close',
    });
    response.end(head ? undefined : payload);
  };

  const handleHttp = (request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, {
        'Allow': 'GET, HEAD',
        'Content-Length': '0',
        Connection: 'close',
      });
      response.end();
      return;
    }
    let pathname;
    try {
      pathname = new URL(request.url, 'http://localhost').pathname;
    } catch {
      respond(response, 400, 'text/plain; charset=utf-8', Buffer.from('bad request\n'), false);
      return;
    }
    const head = request.method === 'HEAD';
    if (pathname === '/channels.tsv') {
      respond(response, 200, 'text/tab-separated-values; charset=utf-8', catalogueBody, head);
    } else if (pathname === '/healthz') {
      respond(response, 200, 'application/json; charset=utf-8', healthBody, head);
    } else {
      respond(response, 404, 'text/plain; charset=utf-8', Buffer.from('not found\n'), head);
    }
  };

  const httpServer = createHttpServer(handleHttp);
  httpServer.headersTimeout = 5000;
  httpServer.requestTimeout = 5000;
  httpServer.keepAliveTimeout = 1000;
  httpServer.on('clientError', (_error, socket) => {
    if (!socket.destroyed && socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    } else {
      socket.destroy();
    }
  });

  const trackChild = (child) => {
    children.add(child);
    const remove = () => children.delete(child);
    child.once('exit', remove);
    child.once('close', remove);
    child.once('error', remove);
  };

  const ctx = {
    channelsById,
    defaultChannel: defaultEntry,
    ffmpeg,
    loop,
    log,
    prefixTimeoutMs,
    helloTimeoutMs,
    trackChild,
  };

  const handleFav1 = (socket, prefix) => {
    if (closing || sessions.size >= maxSessions) {
      log(`rejected FAV1 connection: ${sessions.size}/${maxSessions} sessions busy`);
      socket.destroy();
      return Promise.resolve();
    }
    const session = new Fav1Session(socket, prefix, ctx);
    sessions.add(session);
    const done = session.run()
      .catch(() => {})
      .finally(() => { sessions.delete(session); });
    session.done = done;
    return done;
  };

  const classify = async (socket) => {
    let prefix;
    try {
      prefix = await readPrefix(socket, 4, prefixTimeoutMs);
    } catch {
      if (!socket.destroyed) socket.destroy();
      return;
    }
    if (closing || socket.destroyed) {
      if (!socket.destroyed) socket.destroy();
      return;
    }
    if (prefix.equals(MAGIC)) {
      await handleFav1(socket, prefix);
      return;
    }
    if (httpMethodPrefix(prefix)) {
      // Put the four peeked bytes back in front of anything the socket still
      // holds, then let Node's own HTTP parser process the connection.
      const deadline = setTimeout(() => socket.destroy(), 5000);
      deadline.unref();
      socket.once('close', () => clearTimeout(deadline));
      socket.unshift(prefix);
      httpServer.emit('connection', socket);
      return;
    }
    socket.destroy();
  };

  const server = createNetServer({ pauseOnConnect: true }, (socket) => {
    if (closing || !privatePeer(socket.remoteAddress)) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15_000);
    classify(socket).catch(() => {
      if (!socket.destroyed) socket.destroy();
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(port, bind, () => {
      server.off('error', onError);
      actualPort = server.address().port;
      catalogueBody = renderCatalogue(channelList, actualPort);
      healthBody = Buffer.from(JSON.stringify({ ok: true, channels: channelList.length }));
      resolve();
    });
  });
  server.on('error', (error) => log(`listener error: ${error.message}`));

  const stats = {
    get activeSessions() { return sessions.size; },
    get children() { return children.size; },
    get sockets() { return sockets.size; },
  };

  let closePromise = null;
  const close = async () => {
    if (closing) return closePromise;
    closing = true;
    closePromise = (async () => {
      for (const socket of [...sockets]) {
        try { socket.destroy(); } catch { /* already closed */ }
      }
      const pending = [...sessions];
      for (const session of pending) session.close('shutdown');
      await Promise.allSettled(pending.map((session) => session.done));
      await new Promise((resolve) => server.close(() => resolve()));
      for (const child of children) {
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
      }
      if (!(await waitFor(() => children.size === 0, 1500))) {
        for (const child of children) {
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }
        await waitFor(() => children.size === 0, 1000);
      }
    })();
    return closePromise;
  };

  return {
    server,
    httpServer,
    bind,
    port: actualPort,
    channels: channelList,
    stats,
    close,
  };
}
