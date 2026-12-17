// Channel file parsing and the device catalogue.
//
// Channel file (UTF-8 text, one channel per line):
//   id | title | source
// Blank lines and lines starting with # are ignored. `source` is an
// http(s):// URL, a file:// URL, or a local path relative to the channel file.
//
// Catalogue line for the native TV player:
//   <stream port>\t<id>\t<title>\n

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_CHANNELS = 32;
export const MAX_TITLE_BYTES = 72;
const ID_PATTERN = /^[A-Za-z0-9_.-]{1,31}$/;
const CONTROL_PATTERN = /[\x00-\x1f\x7f]/;

function resolveSource(source, base) {
  if (source.startsWith('http://') || source.startsWith('https://')) {
    let url;
    try {
      url = new URL(source);
    } catch {
      return null;
    }
    if (!url.hostname) return null;
    return { input: source, localPath: null };
  }
  let path = source;
  if (source.startsWith('file://')) {
    try {
      path = fileURLToPath(source);
    } catch {
      return null;
    }
  } else if (source.includes('://')) {
    return null;
  }
  if (!isAbsolute(path)) path = resolve(base, path);
  const localPath = resolve(path);
  if (!existsSync(localPath) || !statSync(localPath).isFile()) return null;
  return { input: localPath, localPath };
}

export function parseChannels(file) {
  const text = readFileSync(file, 'utf8');
  const channels = [];
  const seen = new Set();
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const lineno = index + 1;
    const fields = line.split('|').map((part) => part.trim());
    if (fields.length !== 3) {
      throw new Error(`${file}:${lineno}: expected 'id | title | source'`);
    }
    const [id, title, source] = fields;
    if (!ID_PATTERN.test(id)) {
      throw new Error(`${file}:${lineno}: id must match [A-Za-z0-9_.-]{1,31}`);
    }
    if (seen.has(id)) throw new Error(`${file}:${lineno}: duplicate id '${id}'`);
    if (!title || CONTROL_PATTERN.test(title) || Buffer.byteLength(title, 'utf8') > MAX_TITLE_BYTES) {
      throw new Error(`${file}:${lineno}: title must be 1..${MAX_TITLE_BYTES} UTF-8 bytes without control characters`);
    }
    if (!source || CONTROL_PATTERN.test(source)) {
      throw new Error(`${file}:${lineno}: missing or invalid source`);
    }
    const resolved = resolveSource(source, dirname(file));
    if (!resolved) {
      throw new Error(`${file}:${lineno}: source must be http(s), file://, or an existing local file`);
    }
    if (channels.length >= MAX_CHANNELS) {
      throw new Error(`${file}:${lineno}: at most ${MAX_CHANNELS} channels are supported`);
    }
    seen.add(id);
    channels.push({ id, title, source, input: resolved.input, localPath: resolved.localPath });
  });
  if (!channels.length) throw new Error(`${file}: no channels configured`);
  return channels;
}

export function renderCatalogue(channels, streamPort) {
  if (!Number.isInteger(streamPort) || streamPort < 1 || streamPort > 65535) {
    throw new Error('catalogue stream port must be 1..65535');
  }
  return Buffer.from(
    channels.map((channel) => `${streamPort}\t${channel.id}\t${channel.title}\n`).join(''),
    'utf8',
  );
}
