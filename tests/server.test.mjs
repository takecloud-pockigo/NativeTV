// Real-socket integration tests: one loopback port serves HTTP and FAV1,
// and a short synthetic FFmpeg fixture exercises the actual encode pipeline.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createConnection } from 'node:net';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseChannels } from '../node/channels.mjs';
import { startServer } from '../node/server.mjs';

const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const work = mkdtempSync(join(tmpdir(), 'pockigo-tv-server-test-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));

function makeFixture(name, seconds) {
  const path = join(work, name);
  execFileSync(FFMPEG, [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', String(seconds),
    '-c:v', 'mpeg4', '-q:v', '5', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '64k', '-shortest',
    path,
  ], { timeout: 30_000 });
  return path;
}

makeFixture('demo.mp4', 2.5);
makeFixture('short.mp4', 0.6);
writeFileSync(join(work, 'bad.mp4'), 'not a media file\n');
writeFileSync(join(work, 'channels.txt'), [
  'demo | Demo | ./demo.mp4',
  'short | Short | ./short.mp4',
  'bad | Bad | ./bad.mp4',
  '',
].join('\n'));
const channels = parseChannels(join(work, 'channels.txt'));

async function start(overrides = {}) {
  return startServer({
    bind: '127.0.0.1',
    port: 0,
    channels,
    defaultChannel: 'demo',
    ffmpeg: FFMPEG,
    log: () => {},
    ...overrides,
  });
}

function clientPacket(kind, { session = 0, seq = 0, pts = 0, payload = Buffer.alloc(0) } = {}) {
  const header = Buffer.alloc(24);
  header.write('FAV1', 0, 'ascii');
  header[4] = 1;
  header[5] = kind;
  header.writeUInt16BE(0, 6);
  header.writeUInt32BE(session >>> 0, 8);
  header.writeUInt32BE(seq >>> 0, 12);
  header.writeUInt32BE(pts >>> 0, 16);
  header.writeUInt32BE(payload.length, 20);
  return Buffer.concat([header, payload]);
}

function helloPacket(channel) {
  return clientPacket(1, { payload: Buffer.from(JSON.stringify({ version: 1, channel })) });
}

class ClientStream {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.packets = [];
    this.raw = [];
    this.waiters = [];
    this.ended = false;
    this.error = null;
    socket.on('data', (chunk) => {
      this.raw.push(chunk);
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      this.pump();
    });
    socket.on('end', () => this.fail(new Error('stream ended')));
    socket.on('close', () => this.fail(new Error('stream closed')));
    socket.on('error', (error) => this.fail(error));
  }

  fail(error) {
    if (this.ended) return;
    this.ended = true;
    this.error = error;
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  pump() {
    while (this.buffer.length >= 24) {
      assert.equal(this.buffer.subarray(0, 4).toString('ascii'), 'FAV1');
      assert.equal(this.buffer[4], 1);
      const version = this.buffer[4];
      const kind = this.buffer[5];
      const flags = this.buffer.readUInt16BE(6);
      const session = this.buffer.readUInt32BE(8);
      const seq = this.buffer.readUInt32BE(12);
      const pts = this.buffer.readUInt32BE(16);
      const length = this.buffer.readUInt32BE(20);
      if (this.buffer.length < 24 + length) break;
      const payload = Buffer.from(this.buffer.subarray(24, 24 + length));
      this.buffer = this.buffer.subarray(24 + length);
      const packet = { version, kind, flags, session, seq, pts, length, payload, at: performance.now() };
      const waiter = this.waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(packet);
      } else {
        this.packets.push(packet);
      }
    }
  }

  next(timeoutMs = 6000) {
    if (this.packets.length) return Promise.resolve(this.packets.shift());
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('packet timeout'));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  bytes() {
    return Buffer.concat(this.raw);
  }

  close() {
    if (!this.socket.destroyed) this.socket.destroy();
  }
}

function connect(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(port, '127.0.0.1');
    const stream = new ClientStream(socket);
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.off('error', reject);
      resolve({ socket, stream });
    });
  });
}

function rawRequest(port, parts, gapMs = 30) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(port, '127.0.0.1');
    const chunks = [];
    let done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(() => {
      socket.destroy();
      finish(new Error('raw request timeout'));
    }, 5000);
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', (error) => finish(error));
    socket.on('close', () => finish(null));
    socket.on('connect', async () => {
      for (let i = 0; i < parts.length; i++) {
        socket.write(parts[i]);
        if (i + 1 < parts.length && gapMs > 0) await sleep(gapMs);
      }
    });
  });
}

function waitClose(socket, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) return resolve();
    const timer = setTimeout(() => reject(new Error('socket did not close')), timeoutMs);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function waitUntil(predicate, timeoutMs = 3000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return false;
    await sleep(stepMs);
  }
  return true;
}

function jpegDimensions(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > bytes.length) return null;
    const length = bytes.readUInt16BE(offset);
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      if (offset + 7 > bytes.length) return null;
      return { height: bytes.readUInt16BE(offset + 3), width: bytes.readUInt16BE(offset + 5) };
    }
    offset += length;
  }
  return null;
}

function httpGet(port, path) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path, agent: false }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks),
      }));
    });
    request.on('error', reject);
    request.setTimeout(3000, () => request.destroy(new Error('http timeout')));
  });
}

async function readConfigAndPalette(stream) {
  const config = await stream.next();
  const palette = await stream.next();
  return { config, palette };
}

function checkConfig(config) {
  assert.equal(config.kind, 2);
  assert.equal(config.version, 1);
  assert.equal(config.flags, 0);
  assert.equal(config.seq, 0);
  assert.equal(config.pts, 0);
  assert.notEqual(config.session, 0);
  const fields = JSON.parse(config.payload.toString('utf8'));
  assert.equal(fields.width, 320);
  assert.equal(fields.height, 180);
  assert.equal(fields.fps, 24);
  assert.equal(fields.stripe_rows, 12);
  assert.equal(fields.sample_rate, 16000);
  assert.equal(fields.channels, 1);
  assert.equal(fields.sample_bits, 16);
  assert.equal(fields.audio_codec, 'ima_adpcm');
  assert.equal(fields.audio_chunk_ms, 40);
  assert.equal(fields.video_codec, 'jpeg');
  assert.equal(fields.video_max_bytes, 32768);
  assert.equal(fields.session, config.session);
  return fields;
}

test('default LAN listener serves Node HTTP endpoints with the actually bound port', async () => {
  const server = await start({ bind: undefined });
  try {
    assert.equal(server.bind, '0.0.0.0');
    assert.ok(server.port > 0);

    const tsv = await httpGet(server.port, '/channels.tsv');
    assert.equal(tsv.status, 200);
    assert.match(tsv.headers['content-type'], /text\/tab-separated-values/);
    const lines = tsv.body.toString('utf8').trimEnd().split('\n');
    assert.equal(lines.length, 3);
    for (const line of lines) {
      const [port, id, title] = line.split('\t');
      assert.equal(Number(port), server.port);
      assert.ok(id);
      assert.ok(title);
    }
    assert.equal(lines[0], `${server.port}\tdemo\tDemo`);

    const health = await httpGet(server.port, '/healthz');
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.body.toString('utf8')), { ok: true, channels: 3 });

    const missing = await httpGet(server.port, '/nope');
    assert.equal(missing.status, 404);

    // Fragmented first four bytes: "GE" then the rest of the request.
    const fragmented = await rawRequest(server.port, [
      'GE',
      'T /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
    ]);
    assert.match(fragmented, /^HTTP\/1\.1 200 OK/);
    assert.match(fragmented, /"ok":true/);

    // Prefix and the rest of the request in one write; extra bytes after the
    // request must not confuse the classifier.
    const coalesced = await rawRequest(server.port, [
      'GET /channels.tsv HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
    ]);
    assert.match(coalesced, /^HTTP\/1\.1 200 OK/);
    assert.match(coalesced, new RegExp(`${server.port}\\tdemo\\tDemo`));
  } finally {
    await server.close();
  }
});

test('FAV1 classification keeps bytes across a split mixed prefix', async () => {
  const server = await start();
  try {
    const { socket, stream } = await connect(server.port);
    const hello = helloPacket('demo');
    // Split inside the magic; the second write contains the rest of magic,
    // header and JSON together.
    socket.write(hello.subarray(0, 1));
    await sleep(30);
    socket.write(hello.subarray(1));

    const { config, palette } = await readConfigAndPalette(stream);
    const fields = checkConfig(config);
    assert.equal(fields.channel, 'demo');
    assert.equal(palette.kind, 7);
    assert.equal(palette.length, 512);
    assert.equal(palette.seq, 1);
    assert.equal(palette.session, config.session);
    assert.equal(palette.flags, 0);

    stream.close();
    assert.ok(await waitUntil(() => server.stats.activeSessions === 0 && server.stats.children === 0));
  } finally {
    await server.close();
  }
});

test('early invalid, silent and truncated connections are closed', async () => {
  const server = await start({ prefixTimeoutMs: 150, helloTimeoutMs: 150 });
  try {
    const silent = await connect(server.port);
    const silentClosed = waitClose(silent.socket);
    await sleep(30);
    silent.socket.write('GE');
    await silentClosed;

    const invalid = await connect(server.port);
    const invalidClosed = waitClose(invalid.socket);
    invalid.socket.write('ABCD');
    await invalidClosed;
    assert.equal(invalid.stream.raw.length, 0);

    const truncated = await connect(server.port);
    const truncatedClosed = waitClose(truncated.socket);
    truncated.socket.write('FAV1');
    await truncatedClosed;
    assert.equal(truncated.stream.raw.length, 0);
  } finally {
    await server.close();
  }
});

test('FAV1 stream has valid headers, JPEG/ADPCM data, and paced timing', async () => {
  const server = await start();
  try {
    const { socket, stream } = await connect(server.port);
    const hello = helloPacket('demo');
    socket.write(hello);

    const { config, palette } = await readConfigAndPalette(stream);
    checkConfig(config);
    assert.equal(palette.kind, 7);
    assert.equal(palette.length, 512);
    assert.equal(palette.seq, 1);
    assert.equal(palette.session, config.session);

    const audio = [];
    const video = [];
    let expectedSeq = 2;
    let expectedAudioPts = 0;
    let lastVideoPts = -1;
    const deadline = Date.now() + 10_000;
    while (audio.length < 22 || video.length < 10) {
      assert.ok(Date.now() < deadline, 'timed out waiting for media packets');
      const packet = await stream.next(8000);
      assert.equal(packet.kind === 3 || packet.kind === 4, true, `unexpected kind ${packet.kind}`);
      assert.equal(packet.session, config.session);
      assert.equal(packet.seq, expectedSeq, 'packet sequence must stay contiguous');
      expectedSeq = (expectedSeq + 1) >>> 0;
      assert.equal(packet.flags, 0);
      assert.equal(packet.length, packet.payload.length);
      if (packet.kind === 3) {
        assert.equal(packet.length, 324);
        assert.ok(packet.payload[2] <= 88);
        assert.equal(packet.payload[3], 0);
        assert.equal(packet.pts, expectedAudioPts, 'audio PTS advances by 40 ms');
        expectedAudioPts += 40;
        audio.push(packet);
      } else {
        assert.ok(packet.length >= 4 && packet.length <= 32768);
        assert.equal(packet.payload[0], 0xff);
        assert.equal(packet.payload[1], 0xd8);
        assert.equal(packet.payload.at(-2), 0xff);
        assert.equal(packet.payload.at(-1), 0xd9);
        const dims = jpegDimensions(packet.payload);
        assert.deepEqual(dims, { width: 320, height: 180 });
        assert.ok(packet.pts > lastVideoPts, 'video PTS must strictly increase');
        lastVideoPts = packet.pts;
        video.push(packet);
      }
    }

    const averageGap = (items) => {
      let total = 0;
      for (let i = 1; i < items.length; i++) total += items[i].at - items[i - 1].at;
      return total / (items.length - 1);
    };
    const audioGap = averageGap(audio);
    const videoGap = averageGap(video);
    assert.ok(audioGap >= 28 && audioGap <= 60, `audio cadence was ${audioGap.toFixed(1)} ms`);
    assert.ok(videoGap >= 28 && videoGap <= 70, `video cadence was ${videoGap.toFixed(1)} ms`);

    stream.close();
    assert.ok(await waitUntil(() => server.stats.activeSessions === 0 && server.stats.children === 0, 4000));
  } finally {
    await server.close();
  }
});

test('short FFmpeg source ends with FAV1 END and cleans up', async () => {
  const server = await start();
  try {
    const { socket, stream } = await connect(server.port);
    socket.write(helloPacket('short'));
    const { config, palette } = await readConfigAndPalette(stream);
    checkConfig(config);
    assert.equal(palette.kind, 7);
    assert.equal(palette.session, config.session);

    let expectedSeq = 2;
    let audio = 0;
    let video = 0;
    let sawEnd = false;
    const deadline = Date.now() + 12_000;
    while (!sawEnd) {
      assert.ok(Date.now() < deadline, 'timed out waiting for END');
      const packet = await stream.next(10_000);
      assert.equal(packet.session, config.session);
      assert.equal(packet.seq, expectedSeq);
      expectedSeq = (expectedSeq + 1) >>> 0;
      if (packet.kind === 3) audio++;
      else if (packet.kind === 4) video++;
      else if (packet.kind === 5) {
        assert.equal(packet.length, 0);
        assert.equal(packet.pts, 0);
        sawEnd = true;
      } else {
        assert.fail(`unexpected kind ${packet.kind}`);
      }
    }
    assert.ok(audio > 0, 'short clip produced audio packets');
    assert.ok(video > 0, 'short clip produced video packets');
    await waitClose(socket, 3000);
    assert.ok(await waitUntil(() => server.stats.activeSessions === 0 && server.stats.children === 0, 4000));

    const out = process.env.FAV1_CAPTURE_OUT;
    if (out) {
      const raw = stream.bytes();
      // Includes CONFIG through END; suitable for the native replay receiver.
      writeFileSync(out, raw);
    }
  } finally {
    await server.close();
  }
});

test('broken FFmpeg source closes early and releases resources', async () => {
  const server = await start();
  try {
    const { socket, stream } = await connect(server.port);
    socket.write(helloPacket('bad'));
    const { config } = await readConfigAndPalette(stream);
    assert.equal(config.kind, 2);
    await waitClose(socket, 6000);
    assert.equal(stream.packets.filter((packet) => packet.kind === 3 || packet.kind === 4).length, 0);
    assert.ok(await waitUntil(() => server.stats.activeSessions === 0 && server.stats.children === 0, 4000));
  } finally {
    await server.close();
  }
});

test('device END and session limit release playback resources', async () => {
  const server = await start({ maxSessions: 1 });
  try {
    const first = await connect(server.port);
    first.socket.write(helloPacket('demo'));
    const { config } = await readConfigAndPalette(first.stream);
    checkConfig(config);
    await first.stream.next(8000);

    const second = await connect(server.port);
    const secondClosed = waitClose(second.socket, 2000);
    second.socket.write(helloPacket('demo'));
    await secondClosed;
    assert.equal(second.stream.raw.length, 0);

    first.socket.write(clientPacket(5));
    await waitClose(first.socket, 2000);
    assert.ok(await waitUntil(() => server.stats.activeSessions === 0 && server.stats.children === 0, 4000));

    const third = await connect(server.port);
    third.socket.write(helloPacket('short'));
    const { config: config3 } = await readConfigAndPalette(third.stream);
    assert.equal(config3.kind, 2);
    third.stream.close();
    assert.ok(await waitUntil(() => server.stats.activeSessions === 0 && server.stats.children === 0, 4000));
  } finally {
    await server.close();
  }
});

test('optional native replay compatibility', { skip: !(process.env.NATIVE_TV_APP && process.env.POCKIGO_SDK) }, async () => {
  const capture = join(work, 'native-capture.fav1');
  const server = await start();
  try {
    const { socket, stream } = await connect(server.port);
    socket.write(helloPacket('short'));
    const deadline = Date.now() + 12_000;
    let ended = false;
    while (!ended) {
      assert.ok(Date.now() < deadline, 'capture timed out');
      const packet = await stream.next(10_000);
      if (packet.kind === 5) ended = true;
    }
    writeFileSync(capture, stream.bytes());
  } finally {
    await server.close();
  }
  const replay = spawnSync('python3', [
    join(ROOT, 'tests', 'replay_capture.py'),
    '--native-tv', process.env.NATIVE_TV_APP,
    '--sdk', process.env.POCKIGO_SDK,
    '--capture', capture,
  ], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(replay.status, 0, `${replay.stdout}\n${replay.stderr}`);
  assert.match(replay.stdout, /PLAYBACK OK/);
});
