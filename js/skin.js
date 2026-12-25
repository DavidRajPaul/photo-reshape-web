// Skin retouching. Works on the photo's own pixels, before any reshaping, so an
// area stays clean when it is pushed around afterwards. Only the squares (tiles)
// that were touched are kept; every other pixel stays exactly as it was.

export const TILE = 256;
const UNDO_BYTES = 160e6;
const key = (tx, ty) => ty * 4096 + tx;

export class SkinLayer {
  /** readTile(tx, ty) returns the original RGBA pixels of a tile as a
   *  Uint8ClampedArray with TILE pixels per row. */
  constructor(width, height, readTile) {
    this.width = width;
    this.height = height;
    this.across = Math.ceil(width / TILE);
    this.down = Math.ceil(height / TILE);
    this.readTile = readTile;
    this.originals = new Map();
    this.edited = new Map();
    this.touched = new Set(); // every tile that was ever edited
    this.dirty = new Set(); // tiles the renderer has to upload
    this.undoStack = [];
    this.redoStack = [];
    this.stroke = null;
  }

  original(tx, ty) {
    const k = key(tx, ty);
    let t = this.originals.get(k);
    if (!t) this.originals.set(k, t = this.readTile(tx, ty));
    return t;
  }

  current(tx, ty) {
    return this.edited.get(key(tx, ty)) ?? this.original(tx, ty);
  }

  /** Originals that were only looked at can be read again; drop them so big photos
   *  fit in memory. Once a tile was edited the renderer no longer has its original. */
  #trimOriginals() {
    for (const k of this.originals.keys()) if (!this.touched.has(k)) this.originals.delete(k);
  }

  // ---- strokes -------------------------------------------------------------

  /** kind: 'smooth' or 'restore'. radius is the brush radius in photo pixels. */
  beginStroke(kind, radius, amount) {
    const cell = Math.max(2, 2 ** Math.floor(Math.log2(Math.max(2, radius / 10))));
    const cols = Math.ceil(this.width / cell) + 2;
    const rows = Math.ceil(this.height / cell) + 2;
    this.stroke = {
      kind, radius, amount, cell, cols, before: new Map(), changed: null,
      mask: kind === 'heal' ? null : new Float32Array(cols * rows),
      rows, targets: new Map(), low: new Map(),
    };
    if (kind === 'smooth') {
      // Filter over a distance that fits the brush: zoomed in on a face or not.
      const r = Math.max(2, radius * 0.3);
      const s = Math.min(64, 2 ** Math.max(0, Math.floor(Math.log2(r / 4))));
      this.stroke.shrink = s;
      this.stroke.reach = Math.max(1, Math.round(r / s));
    }
  }

  dab(cx, cy, flow) {
    const { mask, cell, cols, rows, radius, changed } = this.stroke;
    const x0 = Math.max(0, Math.ceil((cx - radius) / cell));
    const x1 = Math.min(cols - 1, Math.floor((cx + radius) / cell));
    const y0 = Math.max(0, Math.ceil((cy - radius) / cell));
    const y1 = Math.min(rows - 1, Math.floor((cy + radius) / cell));
    if (x0 > x1 || y0 > y1) return;
    for (let j = y0; j <= y1; j++) {
      for (let i = x0; i <= x1; i++) {
        const q = ((i * cell - cx) ** 2 + (j * cell - cy) ** 2) / (radius * radius);
        if (q >= 1) continue;
        const k = j * cols + i;
        mask[k] = 1 - (1 - mask[k]) * (1 - Math.min(1, flow) * (1 - q) * (1 - q));
      }
    }
    const r = { x0: (x0 - 1) * cell, y0: (y0 - 1) * cell, x1: (x1 + 1) * cell, y1: (y1 + 1) * cell };
    this.stroke.changed = changed
      ? { x0: Math.min(changed.x0, r.x0), y0: Math.min(changed.y0, r.y0), x1: Math.max(changed.x1, r.x1), y1: Math.max(changed.y1, r.y1) }
      : r;
  }

  /** Bring the pixels up to date with the dabs so far. Called once per frame. */
  apply() {
    const s = this.stroke;
    const r = s?.changed;
    if (!r) return;
    s.changed = null;
    const { mask, cell, cols, amount } = s;
    const X0 = Math.max(0, r.x0);
    const Y0 = Math.max(0, r.y0);
    const X1 = Math.min(this.width, r.x1);
    const Y1 = Math.min(this.height, r.y1);
    for (let ty = Math.floor(Y0 / TILE); ty * TILE < Y1; ty++) {
      for (let tx = Math.floor(X0 / TILE); tx * TILE < X1; tx++) {
        const k = key(tx, ty);
        if (s.kind === 'restore' && !this.edited.has(k)) continue;
        const ax = Math.max(X0, tx * TILE);
        const bx = Math.min(X1, (tx + 1) * TILE);
        const ay = Math.max(Y0, ty * TILE);
        const by = Math.min(Y1, (ty + 1) * TILE);
        let out = null;
        let from;
        let target;
        for (let y = ay; y < by; y++) {
          const gy = y / cell;
          const j = Math.floor(gy);
          const fy = gy - j;
          for (let x = ax; x < bx; x++) {
            const gx = x / cell;
            const i = Math.floor(gx);
            const m = j * cols + i;
            const fx = gx - i;
            const w = ((mask[m] * (1 - fx) + mask[m + 1] * fx) * (1 - fy) + (mask[m + cols] * (1 - fx) + mask[m + cols + 1] * fx) * fy) * amount;
            if (w <= 0) continue;
            if (!out) {
              out = this.#writable(tx, ty);
              from = s.before.get(k) ?? this.original(tx, ty);
              target = s.kind === 'restore' ? this.original(tx, ty) : this.#smoothTile(tx, ty);
            }
            const o = ((y - ty * TILE) * TILE + x - tx * TILE) * 4;
            out[o] = from[o] + (target[o] - from[o]) * w;
            out[o + 1] = from[o + 1] + (target[o + 1] - from[o + 1]) * w;
            out[o + 2] = from[o + 2] + (target[o + 2] - from[o + 2]) * w;
          }
        }
        if (out) this.dirty.add(k);
      }
    }
  }

  #writable(tx, ty) {
    const k = key(tx, ty);
    const { before } = this.stroke;
    if (!before.has(k)) {
      this.touched.add(k);
      before.set(k, this.edited.get(k) ?? null);
      this.edited.set(k, this.current(tx, ty).slice());
    }
    return this.edited.get(k);
  }

  #atStart(tx, ty) {
    const b = this.stroke.before.get(key(tx, ty));
    return b ?? (b === null ? this.original(tx, ty) : this.current(tx, ty));
  }

  // ---- smoothing -------------------------------------------------------------
  // A guided filter: evens out soft changes such as redness and spots, but leaves
  // strong edges such as eyes, lips and hair. It runs on averages of small squares,
  // which gives the same look for much less work.

  #lowTile(tx, ty) {
    const { low, shrink: s } = this.stroke;
    const k = key(tx, ty);
    let out = low.get(k);
    if (out) return out;
    const src = this.#atStart(tx, ty);
    const n = TILE / s;
    const w = Math.min(TILE, this.width - tx * TILE);
    const h = Math.min(TILE, this.height - ty * TILE);
    out = new Float32Array(n * n * 6); // mean and mean square of r, g, b
    for (let j = 0; j * s < h; j++) {
      for (let i = 0; i * s < w; i++) {
        const o = (j * n + i) * 6;
        const xe = Math.min(w, (i + 1) * s);
        const ye = Math.min(h, (j + 1) * s);
        for (let y = j * s; y < ye; y++) {
          for (let x = i * s, p = (y * TILE + x) * 4; x < xe; x++, p += 4) {
            for (let c = 0; c < 3; c++) {
              const v = src[p + c];
              out[o + c] += v;
              out[o + c + 3] += v * v;
            }
          }
        }
        const area = (xe - i * s) * (ye - j * s);
        for (let c = 0; c < 6; c++) out[o + c] /= area;
      }
    }
    low.set(k, out);
    return out;
  }

  #smoothTile(tx, ty) {
    const { targets, shrink: s, reach } = this.stroke;
    const k = key(tx, ty);
    let out = targets.get(k);
    if (out) return out;
    const n = TILE / s;
    const pad = reach * 2 + 1;
    const size = n + pad * 2;
    const lastX = Math.ceil(this.width / s) - 1;
    const lastY = Math.ceil(this.height / s) - 1;
    const src = this.#atStart(tx, ty);
    out = src.slice();
    const w = Math.min(TILE, this.width - tx * TILE);
    const h = Math.min(TILE, this.height - ty * TILE);

    const area = new Float32Array(size * size * 6);
    for (let j = 0; j < size; j++) {
      const gy = Math.min(lastY, Math.max(0, ty * n + j - pad));
      for (let i = 0; i < size; i++) {
        const gx = Math.min(lastX, Math.max(0, tx * n + i - pad));
        const t = this.#lowTile(Math.floor(gx / n), Math.floor(gy / n));
        const from = ((gy % n) * n + (gx % n)) * 6;
        const o = (j * size + i) * 6;
        for (let c = 0; c < 6; c++) area[o + c] = t[from + c];
      }
    }
    boxBlur(area, size, 6, reach);
    const EPS = 14 * 14; // contrast up to about this much counts as skin texture
    for (let o = 0; o < area.length; o += 6) {
      // One answer for all three colours, or dark hair would pick up a tint.
      let variance = 0;
      for (let c = 0; c < 3; c++) variance = Math.max(variance, area[o + c + 3] - area[o + c] ** 2);
      const a = (variance * variance) / (variance * variance + EPS * EPS);
      for (let c = 0; c < 3; c++) {
        area[o + c + 3] = area[o + c] * (1 - a);
        area[o + c] = a;
      }
    }
    boxBlur(area, size, 6, reach);

    for (let y = 0; y < h; y++) {
      const gy = (y + 0.5) / s - 0.5 + pad;
      const j = Math.floor(gy);
      const fy = gy - j;
      for (let x = 0; x < w; x++) {
        const gx = (x + 0.5) / s - 0.5 + pad;
        const i = Math.floor(gx);
        const fx = gx - i;
        const o = (j * size + i) * 6;
        const d = o + size * 6;
        const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
        const p = (y * TILE + x) * 4;
        for (let c = 0; c < 3; c++) {
          const a = area[o + c] * w00 + area[o + 6 + c] * w10 + area[d + c] * w01 + area[d + 6 + c] * w11;
          const b = area[o + c + 3] * w00 + area[o + 9 + c] * w10 + area[d + c + 3] * w01 + area[d + 9 + c] * w11;
          const v = src[p + c];
          const even = a * v + b;
          // Keep a little of the finest texture, so skin does not look like plastic.
          const fine = v - even;
          out[p + c] = even + fine * 0.4 * Math.exp(-(fine * fine) / 100);
        }
      }
    }
    targets.set(k, out);
    return out;
  }

  // ---- removing a spot -------------------------------------------------------
  // Copies clean skin from close by and shifts its colour smoothly so that it
  // meets the skin around the spot without a visible edge.

  heal(cx, cy, radius, amount) {
    const R = Math.max(3, radius);
    const far = Math.ceil(R * 4 + 4);
    const x0 = Math.max(0, Math.floor(cx) - far);
    const y0 = Math.max(0, Math.floor(cy) - far);
    const x1 = Math.min(this.width, Math.ceil(cx) + far);
    const y1 = Math.min(this.height, Math.ceil(cy) + far);
    if (cx < 0 || cy < 0 || cx >= this.width || cy >= this.height) return;
    const w = x1 - x0;
    const h = y1 - y0;
    const px = this.#region(x0, y0, w, h);
    const at = (x, y, c) => px[(Math.min(h - 1, Math.max(0, Math.round(y - y0))) * w + Math.min(w - 1, Math.max(0, Math.round(x - x0)))) * 4 + c];
    const spread = Math.max(1, R * 0.08);
    const soft = (x, y, c) => (at(x, y, c) * 2 + at(x - spread, y, c) + at(x + spread, y, c) + at(x, y - spread, c) + at(x, y + spread, c)) / 6;

    const N = 32;
    const ring = Array.from({ length: N }, (_, i) => {
      const a = (i / N) * Math.PI * 2;
      const x = cx + Math.cos(a) * R;
      const y = cy + Math.sin(a) * R;
      return { a, x, y, inside: x >= 0 && y >= 0 && x < this.width && y < this.height, v: [soft(x, y, 0), soft(x, y, 1), soft(x, y, 2)] };
    });
    // Where the circle touches something else, such as an eyebrow, leave that part out.
    const usual = [0, 1, 2].map((c) => ring.map((p) => p.v[c]).sort((a, b) => a - b)[N / 2]);
    for (const p of ring) p.other = p.v.some((v, c) => Math.abs(v - usual[c]) > 38);
    const others = ring.filter((p) => p.other);

    // Try places around the spot. Best is even skin whose rim looks like this rim.
    let best = null;
    for (const dist of [2.1, 2.8]) {
      for (let k = 0; k < 16; k++) {
        const ox = Math.round(Math.cos((k / 16) * Math.PI * 2) * R * dist);
        const oy = Math.round(Math.sin((k / 16) * Math.PI * 2) * R * dist);
        if (cx + ox - R < 0 || cy + oy - R < 0 || cx + ox + R >= this.width || cy + oy + R >= this.height) continue;
        let cost = 0;
        for (let c = 0; c < 3; c++) {
          for (const p of ring) if (!p.other) cost += (soft(p.x + ox, p.y + oy, c) - p.v[c]) ** 2 / N;
          let sum = 0;
          let squares = 0;
          for (let i = 0; i < 25; i++) {
            const v = soft(cx + ox + ((i % 5) - 2) * R * 0.38, cy + oy + (Math.floor(i / 5) - 2) * R * 0.38, c);
            sum += v;
            squares += v * v;
          }
          cost += (squares / 25 - (sum / 25) ** 2) * 2;
        }
        if (!best || cost < best.cost) best = { cost, ox, oy };
      }
    }
    if (!best) return;
    const { ox, oy } = best;
    const gaps = ring.map((p) => p.v.map((v, c) => (p.inside && !p.other ? v - soft(p.x + ox, p.y + oy, c) : 0)));

    this.beginStroke('heal', R, amount);
    const wt = new Float64Array(N);
    const tans = new Float64Array(N);
    for (let y = Math.max(0, Math.ceil(cy - R)); y <= Math.min(this.height - 1, cy + R); y++) {
      for (let x = Math.max(0, Math.ceil(cx - R)); x <= Math.min(this.width - 1, cx + R); x++) {
        const d = Math.hypot(x - cx, y - cy) / R;
        if (d >= 1) continue;
        // Mean value weights: each rim point counts more the closer it is.
        let total = 0;
        for (let i = 0; i < N; i++) {
          const a = ring[i];
          const b = ring[(i + 1) % N];
          const ax = a.x - x, ay = a.y - y, bx = b.x - x, by = b.y - y;
          const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
          tans[i] = (la * lb - (ax * bx + ay * by)) / Math.max(1e-6, ax * by - ay * bx);
          wt[i] = 1 / Math.max(1e-3, la);
        }
        for (let i = 0; i < N; i++) {
          wt[i] *= ring[i].other ? 0 : tans[i] + tans[(i + N - 1) % N];
          total += wt[i];
        }
        let edge = Math.min(1, (1 - d) / 0.18);
        for (const p of others) edge = Math.min(edge, Math.max(0, Math.hypot(x - p.x, y - p.y) / R - 0.25) / 0.35);
        const mix = edge * edge * (3 - 2 * edge) * amount;
        const tx = Math.floor(x / TILE);
        const ty = Math.floor(y / TILE);
        const out = this.#writable(tx, ty);
        this.dirty.add(key(tx, ty));
        const o = ((y - ty * TILE) * TILE + x - tx * TILE) * 4;
        for (let c = 0; c < 3; c++) {
          let shift = 0;
          for (let i = 0; i < N; i++) shift += wt[i] * gaps[i][c];
          const v = at(x + ox, y + oy, c) + shift / total;
          out[o + c] = out[o + c] * (1 - mix) + v * mix;
        }
      }
    }
    this.endStroke();
  }

  #region(x0, y0, w, h) {
    const out = new Uint8ClampedArray(w * h * 4);
    for (let ty = Math.floor(y0 / TILE); ty * TILE < y0 + h; ty++) {
      for (let tx = Math.floor(x0 / TILE); tx * TILE < x0 + w; tx++) {
        const t = this.current(tx, ty);
        const ax = Math.max(x0, tx * TILE);
        const bx = Math.min(x0 + w, (tx + 1) * TILE);
        for (let y = Math.max(y0, ty * TILE); y < Math.min(y0 + h, (ty + 1) * TILE); y++) {
          const from = ((y - ty * TILE) * TILE + ax - tx * TILE) * 4;
          out.set(t.subarray(from, from + (bx - ax) * 4), ((y - y0) * w + ax - x0) * 4);
        }
      }
    }
    return out;
  }

  // ---- history ---------------------------------------------------------------

  /** Returns true if the stroke changed anything. */
  endStroke() {
    if (!this.stroke) return false;
    this.apply();
    const { before } = this.stroke;
    this.stroke = null;
    this.#trimOriginals();
    if (!before.size) return false;
    this.undoStack.push(before);
    this.redoStack = [];
    let total = this.undoStack.reduce((n, s) => n + s.size, 0) * TILE * TILE * 4;
    while (total > UNDO_BYTES && this.undoStack.length > 1) total -= this.undoStack.shift().size * TILE * TILE * 4;
    return true;
  }

  cancelStroke() {
    const before = this.stroke?.before;
    this.stroke = null;
    if (before) this.#exchange(before);
    this.#trimOriginals();
  }

  undo() { return this.#swap(this.undoStack, this.redoStack); }
  redo() { return this.#swap(this.redoStack, this.undoStack); }

  #swap(from, to) {
    const step = from.pop();
    if (!step) return false;
    to.push(this.#exchange(step));
    return true;
  }

  #exchange(step) {
    const now = new Map();
    for (const [k, tile] of step) {
      now.set(k, this.edited.get(k) ?? null);
      if (tile) this.edited.set(k, tile);
      else this.edited.delete(k);
      this.dirty.add(k);
    }
    return now;
  }

  /** Tiles to upload, as {tx, ty, pixels}. showOriginal is for the compare button. */
  *takeDirty(showOriginal) {
    const list = [...this.dirty];
    this.dirty.clear();
    for (const k of list) {
      const tx = k % 4096;
      const ty = Math.floor(k / 4096);
      yield { tx, ty, pixels: showOriginal ? this.original(tx, ty) : this.current(tx, ty) };
    }
  }

  markEdited() {
    for (const k of this.edited.keys()) this.dirty.add(k);
  }
}

// Average over (2r+1) squares in both directions, repeating the border values.
function boxBlur(data, size, channels, r) {
  const line = new Float32Array(size);
  const span = 2 * r + 1;
  for (let pass = 0; pass < 2; pass++) {
    const step = (pass ? size : 1) * channels;
    const next = (pass ? 1 : size) * channels;
    for (let l = 0; l < size; l++) {
      for (let c = 0; c < channels; c++) {
        const start = l * next + c;
        for (let i = 0; i < size; i++) line[i] = data[start + i * step];
        let sum = line[0] * (r + 1);
        for (let i = 1; i <= r; i++) sum += line[Math.min(size - 1, i)];
        for (let i = 0; i < size; i++) {
          data[start + i * step] = sum / span;
          sum += line[Math.min(size - 1, i + r + 1)] - line[Math.max(0, i - r)];
        }
      }
    }
  }
}
