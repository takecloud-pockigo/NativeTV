// The native TV player's fixed 3-3-2 palette as 256 big-endian RGB565 entries
// (512 bytes). MJPEG playback does not index it, but the player expects the
// PALETTE packet after CONFIG.
//
// Adapted from the PockiGoVideoServer Node implementation (MIT License,
// Copyright (c) 2026 FoloToy). See ../LICENSE and ../NOTICE.md.

export function defaultPalette() {
  const out = Buffer.alloc(512);
  for (let k = 0; k < 256; k++) {
    const r = 36 * ((k >> 5) & 7);
    const g = 36 * ((k >> 2) & 7);
    const b = 85 * (k & 3);
    const value = ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
    out.writeUInt16BE(value, 2 * k);
  }
  return out;
}
