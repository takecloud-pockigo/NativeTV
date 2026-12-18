#!/usr/bin/env node
// Single-port LAN server for the native TV player.
//
// One TCP port (default 8088) serves both the channel catalogue HTTP endpoints
// (/channels.tsv, /healthz) and FAV1 playback. The listener peeks at the first
// four bytes of each connection to route it; the catalogue always advertises
// the port that was actually bound.

import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

import { parseChannels } from './node/channels.mjs';
import { DEFAULT_BIND, startServer } from './node/server.mjs';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

function ffmpegAvailable(ffmpeg) {
  if (ffmpeg.includes('/') || ffmpeg.includes('\\')) return existsSync(ffmpeg);
  const result = spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' });
  return result.status === 0;
}

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        bind: { type: 'string', default: DEFAULT_BIND },
        port: { type: 'string', default: '8088' },
        channels: { type: 'string', default: resolve(ROOT, 'channels.txt') },
        channel: { type: 'string' },
        'max-sessions': { type: 'string', default: '4' },
        ffmpeg: { type: 'string', default: 'ffmpeg' },
        loop: { type: 'boolean', default: false },
        check: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }));
  } catch (error) {
    fail(error.message);
  }

  if (values.help) {
    console.log(`Usage: node server.mjs [options]

  --bind <address>       Listen address, default ${DEFAULT_BIND} (all IPv4 interfaces).
                         Pass 127.0.0.1 for local-only access.
  --port <port>          Single TCP port for HTTP and FAV1, default 8088 (1-65535).
  --channels <file>      Channel file, default ./channels.txt.
  --channel <id>         Default channel (placed first), default the first line.
  --max-sessions <n>     Concurrent FAV1 playback sessions, default 4 (1-32).
  --ffmpeg <path>        ffmpeg executable, default ffmpeg on PATH.
  --loop                 Loop each channel's source.
  --check                Validate the channel file and print it, without serving.
  -h, --help             Show this help.`);
    return;
  }

  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port must be between 1 and 65535');
  const maxSessions = Number(values['max-sessions']);
  if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 32) {
    fail('--max-sessions must be between 1 and 32');
  }
  if (isIP(values.bind) === 0) {
    fail('--bind must be an IP address, for example 127.0.0.1 or your LAN IPv4');
  }

  const channelsPath = resolve(values.channels);
  if (!existsSync(channelsPath)) {
    fail(`channel file not found: ${channelsPath} (copy channels.example.txt first)`);
  }

  let channels;
  try {
    channels = parseChannels(channelsPath);
  } catch (error) {
    fail(error.message);
  }

  const defaultChannel = values.channel || channels[0].id;
  if (!channels.some((channel) => channel.id === defaultChannel)) {
    fail(`unknown channel id: ${defaultChannel}`);
  }

  if (values.check) {
    for (const channel of channels) {
      console.log(`${channel.id}\t${channel.title}\t${channel.input}`);
    }
    console.log(`OK: ${channels.length} channel(s), default ${defaultChannel}`);
    return;
  }

  if (!ffmpegAvailable(values.ffmpeg)) {
    fail('ffmpeg not found; install it or pass --ffmpeg /path/to/ffmpeg');
  }

  const log = (message) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${message}`);
  run({ values, channels, defaultChannel, port, maxSessions, log }).catch((error) => fail(error.message));
}

async function run({ values, channels, defaultChannel, port, maxSessions, log }) {
  const handle = await startServer({
    bind: values.bind,
    port,
    channels,
    defaultChannel,
    ffmpeg: values.ffmpeg,
    loop: values.loop,
    maxSessions,
    log,
  });
  const host = handle.bind === '0.0.0.0' || handle.bind === '::' ? '127.0.0.1' : handle.bind;
  const base = `http://${host}:${handle.port}`;
  log(`listening on ${handle.bind}:${handle.port} (HTTP + FAV1, single port)`);
  log(`catalogue: ${base}/channels.tsv`);
  log(`health:    ${base}/healthz`);
  log(`channels:  ${handle.channels.length}, default ${defaultChannel}, max sessions ${maxSessions}`);
  if (values.loop) log('loop: enabled');

  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    log(`received ${signal}, stopping`);
    handle.close()
      .then(() => process.exit(0))
      .catch(() => process.exit(0));
    const force = setTimeout(() => process.exit(0), 4000);
    force.unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main();
