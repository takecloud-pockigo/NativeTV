#!/usr/bin/env python3
"""Feed a captured FAV1 server stream into the native TV replay receiver.

The receiver is compiled from the native-tv reference sources (television.c,
pockigo_fav1.c, miniz, video_datagram, jpeg/tjpgd and tests/replay.c) against
the host SDK headers. The capture must start at the server's CONFIG packet and
end with the FAV1 END packet (exactly what the server sends after HELLO).

Examples:
  python3 tests/replay_capture.py --native-tv /path/to/native-tv \\
      --sdk /path/to/PockiGoOS --capture session.fav1
  python3 tests/replay_capture.py --native-tv /path/to/native-tv \\
      --sdk /path/to/PockiGoOS --host 127.0.0.1 --port 8088 --channel demo
"""

import argparse
import json
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

SHIM = r'''
#include "jpeg/decode.h"
#include "native/pockigo_native.h"
static int decode_into(const uint8_t *p, size_t n, uint16_t *out,
                       unsigned w, unsigned h, unsigned pts,
                       pg_jpeg_ready_fn ready, void *context) {
    int result = pg_jpeg_decode_v1(p, n, out, w, h);
    return result == 1 ? ready(context, out, pts) : result;
}
static const pg_jpeg_v3 api = {{pg_jpeg_decode_v1, NULL}, decode_into};
const pg_jpeg_v3 *pg_jpeg_local_api(const void *host) {
    (void)host;
    return &api;
}
'''


def packet(kind, session=0, seq=0, pts=0, payload=b''):
    return struct.pack('>4sBBHIIII', b'FAV1', 1, kind, 0, session, seq, pts, len(payload)) + payload


def capture_live(host, port, channel, timeout):
    hello = packet(1, payload=json.dumps(
        {'version': 1, 'channel': channel}, separators=(',', ':')).encode())
    deadline = time.monotonic() + timeout
    complete = bytearray()
    pending = bytearray()
    last_session = 0
    last_seq = -1
    with socket.create_connection((host, port), timeout=min(5.0, timeout)) as sock:
        sock.sendall(hello)
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            sock.settimeout(remaining)
            try:
                data = sock.recv(65536)
            except socket.timeout:
                break
            if not data:
                break
            pending.extend(data)
            if len(complete) + len(pending) > 8 * 1024 * 1024:
                raise RuntimeError('capture exceeded 8 MiB')
            while len(pending) >= 24:
                if pending[0:4] != b'FAV1' or pending[4] != 1:
                    raise RuntimeError('captured stream is not FAV1 version 1')
                kind = pending[5]
                session, seq = struct.unpack('>II', pending[8:16])
                length = struct.unpack('>I', pending[20:24])[0]
                if len(pending) < 24 + length:
                    break
                complete.extend(pending[:24 + length])
                del pending[:24 + length]
                last_session = session
                last_seq = seq
                if kind == 5 and length == 0:
                    return bytes(complete), True, last_session, last_seq
    if last_session == 0 or last_seq < 0:
        raise RuntimeError('capture ended before the first FAV1 packet')
    # Live/looping streams have no END. Terminate the bounded capture with a
    # matching END packet so the native receiver can finish draining.
    next_seq = (last_seq + 1) & 0xffffffff
    complete.extend(packet(5, session=last_session, seq=next_seq, pts=0))
    return bytes(complete), False, last_session, last_seq


def compile_receiver(app, sdk, out_dir):
    include = sdk / 'components' / 'pockigo_lua' / 'include'
    if not (include / 'native' / 'pockigo_native.h').is_file():
        raise RuntimeError(f'missing SDK header: {include / "native" / "pockigo_native.h"}')
    sources = [
        app / 'television.c',
        app / 'pockigo_fav1.c',
        app / 'vendor' / 'miniz_tinfl.c',
        app / 'video_datagram.c',
        app / 'jpeg' / 'decode.c',
        app / 'jpeg' / 'tjpgd.c',
        app / 'tests' / 'replay.c',
    ]
    for source in sources:
        if not source.is_file():
            raise RuntimeError(f'missing native source: {source}')
    extra = []
    # Newer replay.c provides pg_jpeg_local_api itself; older ones need the
    # thin tjpgd-backed shim so television.c links without the ESP JPEG lib.
    if 'pg_jpeg_local_api' not in (app / 'tests' / 'replay.c').read_text(encoding='utf-8'):
        shim = out_dir / 'jpeg_shim.c'
        shim.write_text(SHIM, encoding='utf-8')
        extra.append(str(shim))
    binary = out_dir / 'replay_native'
    command = [
        'cc', '-std=c11', '-Os',
        '-I', str(include),
        '-I', str(app),
        '-I', str(app / 'jpeg'),
        '-I', str(app / 'jpeg' / 'esp'),
        '-DJSMN_PARENT_LINKS', '-DMINIZ_NO_MALLOC', '-DMINIZ_NO_STDIO',
        '-DMINIZ_NO_TIME', '-DNDEBUG',
        *[str(source) for source in sources],
        *extra,
        '-o', str(binary),
    ]
    result = subprocess.run(command, capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(f'native receiver compile failed:\n{result.stderr}')
    return binary


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--native-tv', required=True, type=Path,
                        help='path to experiments/native-tv (television.c, pockigo_fav1.c, ...)')
    parser.add_argument('--sdk', required=True, type=Path,
                        help='path to the SDK/OS checkout containing components/pockigo_lua/include')
    parser.add_argument('--capture', type=Path, help='existing captured FAV1 server byte stream')
    parser.add_argument('--host', default='127.0.0.1', help='live server address to capture from')
    parser.add_argument('--port', type=int, help='live server port to capture from')
    parser.add_argument('--channel', default='demo', help='channel id for live HELLO')
    parser.add_argument('--timeout', type=float, default=5.0,
                        help='live capture window seconds (a bounded capture gets a matching END)')
    parser.add_argument('--stream-out', type=Path, help='save the live captured stream here')
    parser.add_argument('--rgb', type=Path, help='copy decoded RGB565 frames here')
    parser.add_argument('--pcm', type=Path, help='copy decoded PCM samples here')
    args = parser.parse_args()

    if args.capture:
        data = args.capture.read_bytes()
    elif args.port:
        data, ended, _session, _seq = capture_live(
            args.host, args.port, args.channel, args.timeout)
        if not ended:
            print('note: live capture window elapsed; appended a matching FAV1 END',
                  file=sys.stderr)
        if args.stream_out:
            args.stream_out.write_bytes(data)
    else:
        parser.error('pass --capture FILE or --port PORT (with --host/--channel)')

    if not data.startswith(b'FAV1'):
        raise RuntimeError('capture must start with the CONFIG packet (FAV1 header)')

    with tempfile.TemporaryDirectory(prefix='fav1-native-replay-') as temp:
        out_dir = Path(temp)
        binary = compile_receiver(args.native_tv, args.sdk, out_dir)
        rgb_path = out_dir / 'rgb.raw'
        pcm_path = out_dir / 'pcm.raw'
        result = subprocess.run([str(binary), str(rgb_path), str(pcm_path)],
                                input=data, capture_output=True, timeout=120)
        if result.returncode != 0:
            detail = result.stderr.decode('utf-8', 'replace').strip()
            raise RuntimeError(f'native replay failed with exit {result.returncode}: {detail}')
        rgb = rgb_path.read_bytes() if rgb_path.exists() else b''
        pcm = pcm_path.read_bytes() if pcm_path.exists() else b''
        frame_bytes = 320 * 180 * 2
        if not rgb or len(rgb) % frame_bytes:
            raise RuntimeError(f'decoded RGB output is invalid ({len(rgb)} bytes)')
        if not pcm or len(pcm) % 1280:
            raise RuntimeError(f'decoded PCM output is invalid ({len(pcm)} bytes)')
        if args.rgb:
            shutil.copyfile(rgb_path, args.rgb)
        if args.pcm:
            shutil.copyfile(pcm_path, args.pcm)
        print(
            f'PLAYBACK OK: source={len(data)} bytes frames={len(rgb) // frame_bytes} '
            f'pcm_chunks={len(pcm) // 1280}'
        )


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(f'ERROR: {error}', file=sys.stderr)
        sys.exit(1)
