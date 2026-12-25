// A small JPEG writer. The browser's own one needs the whole photo on a canvas,
// which iPhones limit to about 16.7 megapixels. This one takes the photo a strip
// at a time, so any size works, and keeps full colour detail (4:4:4).

const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];
const LUMA = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];
const CHROMA = Array.from({ length: 64 }, (_, i) => [17, 18, 24, 47, 18, 21, 26, 66, 24, 26, 56, 99, 47, 66, 99, 99][(i >> 3) * 4 + (i & 7)] ?? 99)
  .map((v, i) => ((i & 7) > 3 || i > 31 ? 99 : v));

// Standard Huffman tables: how many codes of each length, then their symbols.
const DC_BITS = [[0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0]];
const DC_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AC_BITS = [[0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d], [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77]];
const hex = (s) => s.match(/../g).map((h) => parseInt(h, 16));
const AC_VALS = [
  hex('01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9fa'),
  hex('0001020311040521310612415107617113223281081442 91a1b1c109233352f0156272d10a162434e125f11718191a262728292a35363738393a434445464748494a535455565758595a636465666768696a737475767778797a82838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae2e3e4e5e6e7e8e9eaf2f3f4f5f6f7f8f9fa'.replace(' ', '')),
];

function huffman(bits, vals) {
  const code = new Uint16Array(256);
  const size = new Uint8Array(256);
  let c = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < bits[len - 1]; i++) {
      code[vals[k]] = c++;
      size[vals[k++]] = len;
    }
    c <<= 1;
  }
  return { code, size };
}

export class JpegWriter {
  /** segments: ready-made header blocks to carry over, such as Exif and colour profile. */
  constructor(width, height, quality, segments = []) {
    this.width = width;
    this.height = height;
    this.parts = [];
    this.buf = new Uint8Array(1 << 20);
    this.n = 0;
    this.acc = 0;
    this.bits = 0;
    this.last = [0, 0, 0];
    this.block = new Float32Array(64);
    this.coef = new Int32Array(64);

    const scale = quality < 50 ? 5000 / quality : 200 - quality * 2;
    const table = (base) => base.map((v) => Math.min(255, Math.max(1, Math.floor((v * scale + 50) / 100))));
    const q = [table(LUMA), table(CHROMA)];
    const aan = [1, 1.387039845, 1.306562965, 1.175875602, 1, 0.785694958, 0.541196100, 0.275899379];
    this.divisors = q.map((t) => Float32Array.from(t, (v, i) => 1 / (v * aan[i >> 3] * aan[i & 7] * 8)));
    this.dc = DC_BITS.map((b) => huffman(b, DC_VALS));
    this.ac = AC_BITS.map((b, i) => huffman(b, AC_VALS[i]));

    this.#bytes([0xff, 0xd8]);
    if (!segments.length) this.#segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
    for (const s of segments) this.#bytes(s);
    q.forEach((t, i) => this.#segment(0xdb, [i, ...ZIGZAG.map((z) => t[z])]));
    this.#segment(0xc0, [8, height >> 8, height & 255, width >> 8, width & 255, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]);
    for (const i of [0, 1]) {
      this.#segment(0xc4, [i, ...DC_BITS[i], ...DC_VALS]);
      this.#segment(0xc4, [16 + i, ...AC_BITS[i], ...AC_VALS[i]]);
    }
    this.#segment(0xda, [3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0]);
  }

  /** Add rows of RGBA pixels. Every strip but the last must be a multiple of 8 high. */
  write(rgba, rows) {
    const { width, block } = this;
    const stride = width * 4;
    for (let by = 0; by < rows; by += 8) {
      for (let bx = 0; bx < width; bx += 8) {
        for (let c = 0; c < 3; c++) {
          let k = 0;
          for (let y = 0; y < 8; y++) {
            const row = Math.min(by + y, rows - 1) * stride;
            for (let x = 0; x < 8; x++) {
              const o = row + Math.min(bx + x, width - 1) * 4;
              const r = rgba[o];
              const g = rgba[o + 1];
              const b = rgba[o + 2];
              block[k++] = c === 0 ? 0.299 * r + 0.587 * g + 0.114 * b - 128
                : c === 1 ? -0.168736 * r - 0.331264 * g + 0.5 * b
                  : 0.5 * r - 0.418688 * g - 0.081312 * b;
            }
          }
          this.#encode(c);
        }
      }
    }
  }

  finish() {
    if (this.bits) this.#put(0x7f, 7);
    this.bits = 0;
    this.#bytes([0xff, 0xd9]);
    this.parts.push(this.buf.slice(0, this.n));
    return new Blob(this.parts, { type: 'image/jpeg' });
  }

  #encode(c) {
    const { block, coef } = this;
    const t = c ? 1 : 0;
    dct(block);
    const div = this.divisors[t];
    let end = 0;
    for (let i = 0; i < 64; i++) {
      const z = ZIGZAG[i];
      const v = Math.round(block[z] * div[z]);
      coef[i] = v;
      if (v && i) end = i;
    }
    const diff = coef[0] - this.last[c];
    this.last[c] = coef[0];
    this.#symbol(this.dc[t], 0, diff);
    const ac = this.ac[t];
    let run = 0;
    for (let i = 1; i <= end; i++) {
      if (!coef[i]) { run++; continue; }
      while (run > 15) { this.#put(ac.code[0xf0], ac.size[0xf0]); run -= 16; }
      this.#symbol(ac, run << 4, coef[i]);
      run = 0;
    }
    if (end < 63) this.#put(ac.code[0], ac.size[0]);
  }

  #symbol(table, high, value) {
    const size = 32 - Math.clz32(Math.abs(value));
    const s = high | size;
    this.#put(table.code[s], table.size[s]);
    if (size) this.#put(value < 0 ? value + (1 << size) - 1 : value, size);
  }

  #put(value, count) {
    this.acc = (this.acc << count) | value;
    this.bits += count;
    while (this.bits >= 8) {
      const byte = (this.acc >> (this.bits - 8)) & 255;
      if (this.n + 2 > this.buf.length) this.#flush();
      this.buf[this.n++] = byte;
      if (byte === 255) this.buf[this.n++] = 0;
      this.bits -= 8;
    }
    this.acc &= (1 << this.bits) - 1;
  }

  #flush() {
    this.parts.push(this.buf.slice(0, this.n));
    this.n = 0;
  }

  #bytes(bytes) {
    if (this.n + bytes.length > this.buf.length) this.#flush();
    this.buf.set(bytes, this.n);
    this.n += bytes.length;
  }

  #segment(marker, body) {
    const n = body.length + 2;
    this.#bytes([0xff, marker, n >> 8, n & 255, ...body]);
  }
}

// Fast cosine transform (Arai, Agui and Nakajima). Its scaling is undone by the divisors.
function dct(d) {
  for (let pass = 0; pass < 2; pass++) {
    const s = pass ? 8 : 1;
    const step = pass ? 1 : 8;
    for (let i = 0, o = 0; i < 8; i++, o += step) {
      const a0 = d[o] + d[o + 7 * s], a7 = d[o] - d[o + 7 * s];
      const a1 = d[o + s] + d[o + 6 * s], a6 = d[o + s] - d[o + 6 * s];
      const a2 = d[o + 2 * s] + d[o + 5 * s], a5 = d[o + 2 * s] - d[o + 5 * s];
      const a3 = d[o + 3 * s] + d[o + 4 * s], a4 = d[o + 3 * s] - d[o + 4 * s];
      const b0 = a0 + a3, b3 = a0 - a3, b1 = a1 + a2, b2 = a1 - a2;
      d[o] = b0 + b1;
      d[o + 4 * s] = b0 - b1;
      const z1 = (b2 + b3) * 0.707106781;
      d[o + 2 * s] = b3 + z1;
      d[o + 6 * s] = b3 - z1;
      const c0 = a4 + a5, c1 = a5 + a6, c2 = a6 + a7;
      const z5 = (c0 - c2) * 0.382683433;
      const z2 = 0.541196100 * c0 + z5;
      const z4 = 1.306562965 * c2 + z5;
      const z3 = c1 * 0.707106781;
      const e = a7 + z3, f = a7 - z3;
      d[o + 5 * s] = f + z2;
      d[o + 3 * s] = f - z2;
      d[o + s] = e + z4;
      d[o + 7 * s] = e - z4;
    }
  }
}

// ---- reading what to carry over from the original --------------------------------

const starts = (b, at, text) => [...text].every((ch, i) => b[at + i] === ch.charCodeAt(0));

/** The Exif block (date, place, camera) and colour profile blocks of a JPEG file. */
export function readHeaders(b) {
  const out = { exif: null, icc: [] };
  if (b[0] !== 0xff || b[1] !== 0xd8) return out;
  let p = 2;
  while (p + 4 <= b.length && b[p] === 0xff) {
    const marker = b[p + 1];
    if (marker === 0xff) { p++; continue; }
    if (marker === 0xda || marker === 0xd9) break;
    const end = p + 2 + (b[p + 2] << 8 | b[p + 3]);
    if (end > b.length) break;
    if (marker === 0xe1 && !out.exif && starts(b, p + 4, 'Exif\0\0')) out.exif = tidyExif(b.slice(p, end));
    if (marker === 0xe2 && starts(b, p + 4, 'ICC_PROFILE\0')) out.icc.push(b.slice(p, end));
    p = end;
  }
  return out;
}

// The saved pixels are already upright, and the small preview inside would still
// show the unedited photo. So reset the rotation and blank the preview.
function tidyExif(seg) {
  try {
    const v = new DataView(seg.buffer, seg.byteOffset + 10);
    const le = v.getUint16(0) === 0x4949;
    const u16 = (o) => v.getUint16(o, le);
    const u32 = (o) => v.getUint32(o, le);
    const ifd0 = u32(4);
    const count = u16(ifd0);
    for (let i = 0; i < count; i++) {
      const e = ifd0 + 2 + i * 12;
      if (u16(e) === 0x0112) v.setUint16(e + 8, 1, le);
    }
    const next = ifd0 + 2 + count * 12;
    const ifd1 = u32(next);
    if (ifd1) {
      let at = 0;
      let size = 0;
      for (let i = 0, n = u16(ifd1); i < n; i++) {
        const e = ifd1 + 2 + i * 12;
        if (u16(e) === 0x0201) at = u32(e + 8);
        if (u16(e) === 0x0202) size = u32(e + 8);
      }
      if (at && size) seg.fill(0, 10 + at, 10 + at + size);
      v.setUint32(next, 0, le);
    }
    return seg;
  } catch {
    return null; // damaged details are left out rather than copied
  }
}
