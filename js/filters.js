// Every filter, described once. The WebGL renderer reads these numbers as shader
// inputs and the software renderer uses applyFilter below, so both show the same.
//
// black, white, gamma  Per channel (red, green, blue): the input levels that become
//                      0 and 1, and the curve between them. White below 1 or gamma
//                      above 1 brightens.
// saturation           1 = unchanged, 0 = grey.
// luma                 0 = desaturate towards HSL lightness, 1 = towards how bright
//                      a colour looks. Use 1 for black and white.
// contrast, middle     Strength and centre of an S-curve. 0 = off.
// fade                 Lifts black towards grey, like an old print.
// shadows, highlights  Colour added to dark and to bright areas.
// vignette             Darkening towards the corners.
// detail               Sharpening. It also raises grain, so new filters leave it at 0.

const NEUTRAL = {
  black: [0, 0, 0], white: [1, 1, 1], gamma: [1, 1, 1], saturation: 1, luma: 1, contrast: 0, middle: 0.5,
  fade: 0, shadows: [0, 0, 0], highlights: [0, 0, 0], vignette: 0, detail: 0,
};

export const FILTERS = [
  // David's reference look. Do not change these numbers without asking.
  { id: 'glow', name: 'Christmas Glow', black: [0.01, 0, 0.02], white: [1.03, 1.03, 1.1], gamma: [1.03, 1.045, 0.985], saturation: 0.89, luma: 0, contrast: 2.2, middle: 0.47, vignette: 0.23, detail: 0.53 },
  { id: 'golden', name: 'Golden Hour', white: [0.97, 1, 1.09], gamma: [1.08, 1.03, 0.95], saturation: 1.06, contrast: 1.2, middle: 0.46, shadows: [0.02, 0.004, -0.012], highlights: [0.02, 0.008, -0.03], vignette: 0.08 },
  { id: 'soft', name: 'Soft Portrait', white: [0.98, 0.99, 0.99], gamma: [1.13, 1.11, 1.12], saturation: 0.93, fade: 0.035, highlights: [0.012, 0.002, 0.004] },
  { id: 'fresh', name: 'Fresh', white: [0.99, 0.975, 0.96], gamma: [1.05, 1.08, 1.11], saturation: 1.1, contrast: 1.5, middle: 0.45, shadows: [-0.008, 0, 0.012] },
  { id: 'film', name: 'Faded Film', white: [1, 1.01, 1.05], gamma: [1.05, 1.05, 1.03], saturation: 0.78, contrast: 1.4, middle: 0.48, fade: 0.085, shadows: [-0.012, 0.008, 0.018], highlights: [0.018, 0.008, -0.028], vignette: 0.08 },
  { id: 'cinema', name: 'Cinema', gamma: [1.02, 1, 0.99], saturation: 0.92, contrast: 2.4, middle: 0.46, shadows: [-0.035, 0.008, 0.035], highlights: [0.035, 0.008, -0.04], vignette: 0.16 },
  { id: 'mono', name: 'Mono', gamma: [1.06, 1.06, 1.06], saturation: 0, contrast: 2.6, middle: 0.47, vignette: 0.12 },
].map((f) => ({ ...NEUTRAL, ...f }));

const DETAIL_FROM = 0.021; // weaker detail than this is left alone

const sigmoid = (x, f) => 1 / (1 + Math.exp(f.contrast * (f.middle - x)));

/** Where the S-curve starts and ends, to stretch it back to 0 and 1. */
export const curveEnds = (f) => [sigmoid(0, f), sigmoid(1, f)];

const cache = new Map();
function tables(f) {
  let t = cache.get(f.id);
  if (t) return t;
  const table = (fn) => Float32Array.from({ length: 256 }, (_, i) => fn(i / 255));
  const [lo, hi] = curveEnds(f);
  t = {
    levels: [0, 1, 2].map((c) => table((x) => Math.min(1, Math.max(0, (x - f.black[c]) / (f.white[c] - f.black[c]))) ** (1 / f.gamma[c]))),
    curve: table((x) => (f.contrast ? (sigmoid(x, f) - lo) / (hi - lo) : x)),
  };
  cache.set(f.id, t);
  return t;
}

/**
 * Filter RGBA pixels in place. data holds one extra row above and below the
 * height rows to change, for sharpening. offsetY is the photo row of the first.
 */
export function applyFilter(data, width, height, offsetY, filter, amount) {
  if (!filter || !amount) return;
  const f = filter;
  const { levels, curve } = tables(f);
  const source = f.detail ? data.slice() : data;
  const stride = width * 4;
  const toned = f.fade || [...f.shadows, ...f.highlights].some(Boolean);
  const rows = data.length / stride - 1;
  const rgb = [0, 0, 0];
  for (let y = 1; y < rows; y++) {
    const dy = (offsetY + y - 1) / height - 0.46;
    for (let x = 0; x < width; x++) {
      const i = y * stride + x * 4;
      const r = levels[0][data[i]];
      const g = levels[1][data[i + 1]];
      const b = levels[2][data[i + 2]];
      const grey = f.luma ? 0.299 * r + 0.587 * g + 0.114 * b : (Math.max(r, g, b) + Math.min(r, g, b)) / 2;
      const base = (1 - f.saturation) * grey;
      // Between table steps, so smooth skies do not show bands.
      for (let c = 0; c < 3; c++) {
        const v = Math.min(1, Math.max(0, f.saturation * (c === 0 ? r : c === 1 ? g : b) + base)) * 255;
        const k = Math.min(254, v | 0);
        rgb[c] = curve[k] + (curve[k + 1] - curve[k]) * (v - k);
      }
      if (toned) {
        const light = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
        const dark = (1 - light) * (1 - light);
        const bright = light * light;
        for (let c = 0; c < 3; c++) rgb[c] = f.fade + rgb[c] * (1 - f.fade) + f.shadows[c] * dark + f.highlights[c] * bright;
      }
      const vignette = f.vignette ? 1 - f.vignette * (2 * ((x / width - 0.53) ** 2 + dy * dy)) ** 1.5 : 1;
      for (let c = 0; c < 3; c++) {
        const j = i + c;
        let v = rgb[c] * vignette * 255;
        if (f.detail) {
          const around = source[x ? j - 4 : j] + source[x + 1 < width ? j + 4 : j] + source[j - stride] + source[j + stride];
          const detail = source[j] - around / 4;
          if (Math.abs(detail) >= DETAIL_FROM * 255) v += f.detail * detail;
        }
        data[j] += amount * (Math.min(255, Math.max(0, v)) - data[j]);
      }
    }
  }
}
