[简体中文](README.zh_CN.md)

# Native TV single-port LAN server

**Run commands from the repository root, where `server.mjs` is located.** Edit `channels.txt` here. `channels.example.txt` is a first-run template; do not use it to overwrite an existing `channels.txt`.

A small self-hosted server for the PockiGo native TV player. One TCP port
(default `8088`) serves both the channel catalogue over Node HTTP
(`/channels.tsv`, `/healthz`) and the FAV1 playback stream. FFmpeg transcodes
your own local media or HTTP(S) sources to the format the player expects:
320x180 MJPEG video and 16 kHz mono IMA ADPCM audio in 24-byte FAV1 packets.

- Dependency-free Node.js code (standard library only, no `npm install`).
- Uses a local `ffmpeg` executable; no Python packages or private runtime.
- Reachable from the LAN by default; use `--bind 127.0.0.1` for local-only access.
- No authentication. Intended strictly for a trusted local network.
- The catalogue advertises the port that was actually bound, so catalogue and
  playback always use the same single port.

```
                 one TCP port (default 8088)
device ──GET /channels.tsv────────────▶ ┌──────────────────────────┐
device ──FAV1 HELLO / JPEG+ADPCM──────▶ │ Node server (this folder)│
device ──GET /healthz─────────────────▶ │  first 4 bytes classify  │
                                        └────────────┬─────────────┘
ffmpeg ◀── HTTP(S) or local file ────────────────────┘
ffmpeg ── two temporary 127.0.0.1 sockets ──▶ server (MJPEG + PCM)
```

## Requirements

- Node.js 18.3 or newer (tested with Node 23).
- FFmpeg on `PATH` (or pass `--ffmpeg /path/to/ffmpeg`; tested with FFmpeg
  7.1). `ffprobe` is not invoked by this server.
- FFmpeg must be able to decode your source and encode `mjpeg` and `pcm_s16le`.
- Sources must contain one video stream and one audio stream. Video size,
  orientation and frame rate are normalized to 320x180, 24 fps by the server.

Check installation:

```sh
node --version
ffmpeg -version
```

## Quick start (reproducible neutral demo)

Generate a short synthetic audio+video file with FFmpeg, create the channel
file, and start the server:

```sh
ffmpeg -y -f lavfi -i testsrc=size=320x180:rate=24 \
  -f lavfi -i sine=frequency=440:sample_rate=48000 -t 10 \
  -c:v mpeg4 -q:v 5 -pix_fmt yuv420p -c:a aac -b:a 64k -shortest demo.mp4

[ -e channels.txt ] || cp channels.example.txt channels.txt
node server.mjs --channels ./channels.txt --loop
```

The example channel file contains:

```text
demo | Demo | ./demo.mp4
```

By default the server listens on all IPv4 interfaces (`0.0.0.0:8088`). Verify
both HTTP endpoints locally from another terminal:

```sh
curl -sS http://127.0.0.1:8088/healthz
# {"ok":true,"channels":1}

curl -sS http://127.0.0.1:8088/channels.tsv
# 8088	demo	Demo
```

The first TSV column is the actually bound port (useful with any configured
`--port`), followed by the channel id and title.

### Serving the device on the LAN

Run `node server.mjs` with no `--bind` needed. Find the computer's LAN IPv4
address (for example `192.168.1.20`); enter that address on the device, not
`0.0.0.0`. To restrict listening to a single interface, pass its IP with
`--bind`; use `--bind 127.0.0.1` for local-only access.

On the Pocket TV channel list, tap B to open Server Settings. Select Custom,
enter the computer's LAN IPv4 address and the same `--port` value, then select
Save. The player fetches `/channels.tsv` and uses the port advertised by that
catalogue for FAV1 playback. With this server, both are `8088` by default.

Run the server only on a trusted LAN and do not forward its port on a router.
The server rejects peers whose address is not loopback or RFC 1918 private
(`10/8`, `172.16/12`, `192.168/16`), but it has no authentication or encryption.

## Channel file

UTF-8 text, one channel per line:

```text
id | title | source
```

- Blank lines and lines starting with `#` are ignored.
- `id`: `[A-Za-z0-9_.-]{1,31}`, unique.
- `title`: 1 to 72 UTF-8 bytes, no control characters or tabs; shown in the
  device catalogue.
- `source`: one of
  - `http://` or `https://` URL (live stream, HLS, or a self-hosted file);
  - local file path (absolute, or relative to the channel file's directory);
  - `file://` URL.
- At most 32 channels. The server does not expose a `/media/` endpoint; local
  files are passed directly to FFmpeg.
- The source must have a video stream and an audio stream.

Use your own media or sources with the needed rights. Media files, generated
channels and captures are ignored by `.gitignore`.

## Options

```text
node server.mjs [options]

  --bind <address>       Listen address, default 0.0.0.0 (all IPv4 interfaces).
  --port <port>          Single TCP port for HTTP and FAV1, default 8088.
  --channels <file>      Channel file, default ./channels.txt.
  --channel <id>         Default channel (placed first), default first line.
  --max-sessions <n>     Concurrent FAV1 playback sessions, default 4 (1-32).
  --ffmpeg <path>        ffmpeg executable, default ffmpeg on PATH.
  --loop                 Loop each channel's source.
  --check                Validate the channel file and print it, without serving.
  -h, --help             Show help.
```

`--check` validates the channel file and resolves local paths before starting
the server. It does not start FFmpeg or open a socket.

## HTTP endpoints

- `GET /channels.tsv` (also `HEAD`): catalogue lines
  `<stream-port>\t<id>\t<title>\n`, `text/tab-separated-values; charset=utf-8`,
  `Cache-Control: no-store`. The port is the bound listener port, including
  when started programmatically with port `0`.
- `GET /healthz` (also `HEAD`): `{"ok":true,"channels":N}` as JSON. It reports
  configured channels, not upstream availability.
- Other paths return `404`; methods other than `GET`/`HEAD` return `405`.
  HTTP responses use `Connection: close` and have short header/request
  timeouts.

## One-port design

A single listener accepts TCP connections with reading paused. It waits up to
3 seconds for exactly the first four bytes:

- `FAV1` starts a FAV1 playback session. The client sends its HELLO packet
  (`version: 1`, optional `channel`); the server returns CONFIG (session id,
  320x180, 24 fps, 16 kHz mono, 40 ms IMA ADPCM chunks), PALETTE, then paced
  video (JPEG, kind 4) and audio (ADPCM, kind 3) packets. Sequence numbers
  increment without gaps; video PTS strictly increases; audio PTS starts at 0
  and advances by 40 ms per chunk. The server sends END when the source ends.
- An HTTP method prefix (`GET `, `HEAD`, etc.) puts all four peeked bytes back
  and hands the paused socket to Node's own HTTP server parser for
  `/channels.tsv` and `/healthz`.
- Any other prefix, silent connection, or truncated HELLO is closed early.
  HELLO must arrive within 2 seconds.

Peeked bytes are preserved whether the first TCP segment contains only part of
the prefix or the prefix plus the rest of the request/HELLO in one segment.
Each playback session uses its own FFmpeg process and two temporary loopback
listeners on `127.0.0.1:0` for FFmpeg's MJPEG and PCM outputs; those listeners
are closed as soon as FFmpeg connects and are never reachable from the LAN.
Queues, packet writes (2.5 s deadline), 1-second prebuffer, 400 KB/s pacing,
the handshake deadlines and `--max-sessions` bound resource use. Closing the
device connection, sending FAV1 END, a source ending, a broken source, or
server shutdown all terminate FFmpeg and release its sockets.

## Troubleshooting

- **`EADDRINUSE` / address already in use**: the port is taken. Find it with
  `lsof -nP -iTCP:8088 -sTCP:LISTEN`, stop the old process, or choose another
  `--port` (the device must use the same catalogue port).
- **`EADDRNOTAVAIL`**: `--bind` is not an address on this computer. Use
  `127.0.0.1` for local checks or the actual LAN IPv4 from your network
  settings.
- **Device cannot fetch `/channels.tsv`**: use the computer's LAN IPv4 and
  server port on the device. Check that the server isn't bound to loopback only,
  both devices are on the same trusted subnet, Wi-Fi client isolation is off,
  and the host firewall allows the single TCP port.
- **Catalogue loads but playback fails**: the client must use the TSV port
  (single-port mode) rather than a hardcoded second port. Check server logs,
  `curl http://<IP>:<port>/healthz`, and run `--check`. Make sure the source
  has both video and audio and FFmpeg can decode it.
- **Connection closes immediately**: a non-private peer is rejected; invalid
  or slow first bytes are dropped; more than `--max-sessions` FAV1 sessions are
  busy; or FFmpeg failed to start/connect. Look for the session reason in the
  server log.
- **`ffmpeg not found`**: install FFmpeg or pass `--ffmpeg` with an absolute
  path. Check with `node server.mjs --check` and a manual FFmpeg run of the
  synthetic command above.
- **`/media/...` or `/` returns 404**: only `/channels.tsv` and `/healthz` are
  served. Local media is read only by the server's FFmpeg child.
- **Audio missing**: the source has no audio stream, or FFmpeg's `-map 0:a:0`
  failed; remux/re-encode the source with audio.

## Files

```text
./
├── server.mjs              # CLI entry point
├── node/
│   ├── server.mjs          # single-port classifier, HTTP, FAV1 session/FFmpeg
│   ├── protocol.mjs        # 24-byte FAV1 header, packet reader/writer
│   ├── adpcm.mjs           # IMA ADPCM encoder (324-byte blocks)
│   ├── ffmpeg.mjs          # FFmpeg command, JPEG splitter, stderr tail
│   ├── palette.mjs         # 512-byte default RGB565 palette
│   └── channels.mjs        # channel file parser and catalogue renderer
├── channels.example.txt    # neutral demo channel
└── package.json
```
