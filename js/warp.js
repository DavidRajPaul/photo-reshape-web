// The warp field. For every node of a grid laid over the photo it stores how far
// away (in photo pixels) the colour for that spot should be fetched from.
// Strokes only change this field; the photo itself is resampled once, from the
// original, so editing the same spot many times never makes it blurry.

const MAX_NODES = 1024;

const falloff = (q) => (q >= 1 ? 0 : (1 - q) * (1 - q)); // q = (distance / radius)^2

// Shorten a shift that points at the photo's border so it never reaches past it.
// The area by the border stretches instead of smearing its last row of pixels.
const keepInside = (pos, shift, size) => {
  if (!shift) return 0;
  const room = shift < 0 ? pos : size - pos;
  const s = Math.abs(shift);
  return room <= 0 ? 0 : (shift * room) / (room + s);
};

export class WarpField {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.cell = Math.max(1, Math.max(width, height) / (MAX_NODES - 1));
    this.cols = Math.ceil(width / this.cell) + 1;
    this.rows = Math.ceil(height / this.cell) + 1;
    this.data = new Float32Array(this.cols * this.rows * 2);
    this.before = new Float32Array(this.data.length);
    this.scratch = new Float32Array(0);
    this.undoStack = [];
    this.redoStack = [];
    this.stroke = null; // rectangle touched by the current stroke
    this.dirty = null; // rectangle the renderer has not uploaded yet
  }

  // ---- brushes -------------------------------------------------------------

  /** Push the photo from (x0,y0) to (x1,y1), like Photoshop's forward warp. */
  move(x0, y0, x1, y1, radius, strength) {
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / (radius * 0.2)));
    const dx = ((x1 - x0) / steps) * strength;
    const dy = ((y1 - y0) / steps) * strength;
    for (let i = 1; i <= steps; i++) {
      const cx = x0 + ((x1 - x0) * i) / steps;
      const cy = y0 + ((y1 - y0) * i) / steps;
      this.#warp(cx, cy, radius, (x, y, f, out) => {
        out[0] = -f * dx;
        out[1] = -f * dy;
      });
    }
  }

  /** Positive amounts enlarge what is under the brush, negative ones shrink it. */
  scale(cx, cy, radius, amount) {
    this.#warp(cx, cy, radius, (x, y, f, out) => {
      out[0] = -(x - cx) * f * amount;
      out[1] = -(y - cy) * f * amount;
    });
  }

  /** Ease the area back towards the original photo. */
  restore(cx, cy, radius, amount) {
    const r = this.#rect(cx, cy, radius);
    if (!r) return;
    const { cell, cols, data } = this;
    for (let j = r.y0; j <= r.y1; j++) {
      for (let i = r.x0; i <= r.x1; i++) {
        const ex = i * cell - cx;
        const ey = j * cell - cy;
        const f = falloff((ex * ex + ey * ey) / (radius * radius));
        if (!f) continue;
        const k = (j * cols + i) * 2;
        const keep = 1 - Math.min(1, f * amount);
        data[k] *= keep;
        data[k + 1] *= keep;
      }
    }
    this.#touch(r);
  }

  /** How far from (x, y) the colour shown there comes from. */
  at(x, y) {
    const { cell, cols, rows, data } = this;
    const gx = Math.min(cols - 1.001, Math.max(0, x / cell));
    const gy = Math.min(rows - 1.001, Math.max(0, y / cell));
    const i = Math.floor(gx);
    const j = Math.floor(gy);
    const k = (j * cols + i) * 2;
    const mix = (c) => (data[k + c] * (1 - gx + i) + data[k + 2 + c] * (gx - i)) * (1 - gy + j)
      + (data[k + cols * 2 + c] * (1 - gx + i) + data[k + cols * 2 + 2 + c] * (gx - i)) * (gy - j);
    return [mix(0), mix(1)];
  }

  #rect(cx, cy, radius) {
    const { cell, cols, rows } = this;
    const x0 = Math.max(0, Math.ceil((cx - radius) / cell));
    const y0 = Math.max(0, Math.ceil((cy - radius) / cell));
    const x1 = Math.min(cols - 1, Math.floor((cx + radius) / cell));
    const y1 = Math.min(rows - 1, Math.floor((cy + radius) / cell));
    return x0 > x1 || y0 > y1 ? null : { x0, y0, x1, y1 };
  }

  // Compose the field with a small local shift: new(p) = shift(p) + old(p + shift(p))
  #warp(cx, cy, radius, shiftAt) {
    const r = this.#rect(cx, cy, radius);
    if (!r) return;
    const { cell, cols, rows, data, width, height } = this;

    // Work from a copy of the area, since each node reads its neighbours.
    const sx0 = Math.max(0, r.x0 - 3);
    const sy0 = Math.max(0, r.y0 - 3);
    const sw = Math.min(cols - 1, r.x1 + 3) - sx0 + 1;
    const sh = Math.min(rows - 1, r.y1 + 3) - sy0 + 1;
    if (this.scratch.length < sw * sh * 2) this.scratch = new Float32Array(sw * sh * 2);
    const src = this.scratch;
    for (let j = 0; j < sh; j++) {
      const from = ((sy0 + j) * cols + sx0) * 2;
      src.set(data.subarray(from, from + sw * 2), j * sw * 2);
    }

    const shift = [0, 0];
    const wx = [0, 0, 0, 0];
    const wy = [0, 0, 0, 0];
    for (let j = r.y0; j <= r.y1; j++) {
      const y = Math.min(j * cell, height);
      for (let i = r.x0; i <= r.x1; i++) {
        const x = Math.min(i * cell, width);
        const ex = x - cx;
        const ey = y - cy;
        const f = falloff((ex * ex + ey * ey) / (radius * radius));
        if (!f) continue;
        shiftAt(x, y, f, shift);
        const tx = keepInside(x, shift[0], width);
        const ty = keepInside(y, shift[1], height);

        // Cubic lookup: linear would soften earlier fine edits a little each time.
        const gx = i + tx / cell - sx0;
        const gy = j + ty / cell - sy0;
        const ix = Math.floor(gx);
        const iy = Math.floor(gy);
        cubic(gx - ix, wx);
        cubic(gy - iy, wy);
        let a = 0;
        let b = 0;
        let loA = Infinity, hiA = -Infinity, loB = Infinity, hiB = -Infinity;
        for (let m = 0; m < 4; m++) {
          const row = Math.min(sh - 1, Math.max(0, iy + m - 1)) * sw;
          for (let n = 0; n < 4; n++) {
            const k = (row + Math.min(sw - 1, Math.max(0, ix + n - 1))) * 2;
            const w = wy[m] * wx[n];
            a += src[k] * w;
            b += src[k + 1] * w;
            if ((m === 1 || m === 2) && (n === 1 || n === 2)) {
              // Fetch positions of the four closest nodes, relative to this spot.
              const pa = src[k] + (ix + n - 1 - gx) * cell;
              const pb = src[k + 1] + (iy + m - 1 - gy) * cell;
              if (pa < loA) loA = pa;
              if (pa > hiA) hiA = pa;
              if (pb < loB) loB = pb;
              if (pb > hiB) hiB = pb;
            }
          }
        }
        // Cubic can overshoot where the photo is squeezed hard, which would fold
        // it over itself. Staying between the neighbours prevents that.
        a = Math.min(hiA, Math.max(loA, a));
        b = Math.min(hiB, Math.max(loB, b));
        const o = (j * cols + i) * 2;
        data[o] = tx + a;
        data[o + 1] = ty + b;
      }
    }
    this.#touch(r);
  }

  #touch(r) {
    this.dirty = union(this.dirty, r);
    if (this.stroke) this.stroke.rect = union(this.stroke.rect, r);
  }

  takeDirty() {
    const d = this.dirty;
    this.dirty = null;
    return d;
  }

  markAllDirty() {
    this.dirty = { x0: 0, y0: 0, x1: this.cols - 1, y1: this.rows - 1 };
  }

  // ---- strokes and history -------------------------------------------------

  beginStroke() {
    this.before.set(this.data);
    this.stroke = { rect: null };
  }

  /** Returns true if the stroke changed anything. */
  endStroke() {
    const rect = this.stroke?.rect;
    this.stroke = null;
    if (!rect) return false;
    this.undoStack.push({ rect, values: this.#copy(this.before, rect) });
    this.redoStack = [];
    // Phones have little memory: forget the oldest steps past about 96 MB.
    let total = this.undoStack.reduce((n, s) => n + s.values.byteLength, 0);
    while (total > 96e6 && this.undoStack.length > 1) total -= this.undoStack.shift().values.byteLength;
    return true;
  }

  cancelStroke() {
    const rect = this.stroke?.rect;
    this.stroke = null;
    if (rect) this.#paste(rect, this.#copy(this.before, rect));
  }

  undo() {
    return this.#swap(this.undoStack, this.redoStack);
  }

  redo() {
    return this.#swap(this.redoStack, this.undoStack);
  }

  #swap(from, to) {
    const step = from.pop();
    if (!step) return false;
    to.push({ rect: step.rect, values: this.#copy(this.data, step.rect) });
    this.#paste(step.rect, step.values);
    return true;
  }

  #copy(source, { x0, y0, x1, y1 }) {
    const w = (x1 - x0 + 1) * 2;
    const out = new Float32Array(w * (y1 - y0 + 1));
    for (let j = y0; j <= y1; j++) {
      const k = (j * this.cols + x0) * 2;
      out.set(source.subarray(k, k + w), (j - y0) * w);
    }
    return out;
  }

  #paste(rect, values) {
    const w = (rect.x1 - rect.x0 + 1) * 2;
    for (let j = rect.y0; j <= rect.y1; j++) {
      const from = (j - rect.y0) * w;
      this.data.set(values.subarray(from, from + w), (j * this.cols + rect.x0) * 2);
    }
    this.dirty = union(this.dirty, rect);
  }
}

function cubic(t, w) {
  const t2 = t * t;
  const t3 = t2 * t;
  w[0] = (-t3 + 2 * t2 - t) / 2;
  w[1] = (3 * t3 - 5 * t2 + 2) / 2;
  w[2] = (-3 * t3 + 4 * t2 + t) / 2;
  w[3] = (t3 - t2) / 2;
}

function union(a, b) {
  if (!a) return { ...b };
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}
