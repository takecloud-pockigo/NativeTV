// IMA ADPCM in the 324-byte FAV1 audio block layout:
// 4-byte header (big-endian s16 predictor, u8 step index, zero) then 4-bit
// codes, the earlier sample of each pair in the low nibble. The decoder
// restarts from the header on every block.
//
// Adapted from PockiGoVideoServer. Upstream MIT notice: see ../LICENSE.

const STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
  253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
  3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442,
  11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
  32767,
];
const INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8];
const INDEX_MAX = 88;

export class AdpcmEncoder {
  constructor(predictor = 0, index = 0) {
    this.predictor = predictor;
    this.index = index;
  }

  // pcm: little-endian s16 mono, an even number of samples (640 -> 324 bytes).
  encodePcm(pcm) {
    if (pcm.length % 4) throw new Error('PCM must hold an even number of 16-bit samples');
    const samples = pcm.length / 2;
    const codes = new Uint8Array(samples);
    const out = Buffer.alloc(4 + samples / 2);
    out.writeInt16BE(this.predictor, 0);
    out.writeUInt8(this.index, 2);
    out.writeUInt8(0, 3);
    let pred = this.predictor;
    let index = this.index;
    for (let i = 0; i < samples; i++) {
      const sample = pcm.readInt16LE(i * 2);
      const step = STEP_TABLE[index];
      let diff = sample - pred;
      let sign = 0;
      if (diff < 0) {
        sign = 8;
        diff = -diff;
      }
      let code = 0;
      let delta = step >> 3;
      if (diff >= step) {
        code = 4;
        diff -= step;
        delta += step;
      }
      const half = step >> 1;
      if (diff >= half) {
        code |= 2;
        diff -= half;
        delta += half;
      }
      const quarter = step >> 2;
      if (diff >= quarter) {
        code |= 1;
        delta += quarter;
      }
      pred += sign ? -delta : delta;
      if (pred < -32768) pred = -32768;
      else if (pred > 32767) pred = 32767;
      index += INDEX_TABLE[code];
      if (index < 0) index = 0;
      else if (index > INDEX_MAX) index = INDEX_MAX;
      codes[i] = code | sign;
    }
    for (let i = 0; i < samples / 2; i++) {
      out[4 + i] = codes[2 * i] | (codes[2 * i + 1] << 4);
    }
    this.predictor = pred;
    this.index = index;
    return out;
  }
}
