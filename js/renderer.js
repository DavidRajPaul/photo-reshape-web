// Draws the photo through the warp field with WebGL 2.

import { TILE } from './skin.js?v=7';
import { curveEnds } from './filters.js?v=7';

const VERTEX = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D photo;
uniform sampler2D field;
uniform vec2 size;      // photo size in pixels
uniform vec2 nodes;     // grid size
uniform float cell;     // photo pixels between grid nodes
uniform vec2 corner;    // top left of the drawn area, in device pixels from the bottom left
uniform vec2 origin;    // photo position shown at that corner
uniform float perPixel; // photo pixels per device pixel
uniform float amount;   // 1 = edited, 0 = original
uniform float circle;   // radius of a round crop in device pixels, 0 = none
uniform float strength; // of the filter, 0 = none
// What these mean is explained in filters.js.
uniform vec3 black, white, gamma, shadows, highlights;
uniform float saturation, luma, contrast, middle, fade, vignette, detail;
uniform vec2 ends;
out vec4 color;

const vec3 EYE = vec3(.299, .587, .114);
vec3 grade(vec3 rgb, vec2 position) {
  vec3 c = pow(clamp((rgb - black) / (white - black), 0., 1.), 1. / gamma);
  float grey = luma > .5 ? dot(c, EYE) : .5 * (max(c.r, max(c.g, c.b)) + min(c.r, min(c.g, c.b)));
  c = clamp(mix(vec3(grey), c, saturation), 0., 1.);
  if (contrast > 0.) c = (1. / (1. + exp(contrast * (middle - c))) - ends.x) / (ends.y - ends.x);
  float light = dot(c, EYE);
  c = fade + c * (1. - fade) + shadows * (1. - light) * (1. - light) + highlights * light * light;
  vec2 v = position - vec2(.53, .46);
  return c * (1. - vignette * pow(2. * dot(v, v), 1.5));
}
void main() {
  vec2 d = vec2(gl_FragCoord.x - corner.x, corner.y - gl_FragCoord.y);
  vec2 p = origin + d * perPixel;
  vec2 shift = texture(field, (p / cell + 0.5) / nodes).rg * amount;
  color = texture(photo, (p + shift) / size, -0.4);
  if (strength > 0. && color.a > 0.) {
    // Pixels are stored multiplied by their opacity; filters need the plain colour.
    vec3 plain = color.rgb / color.a;
    vec3 film = grade(plain, p / size);
    if (detail > 0.) {
      vec2 uv = (p + shift) / size;
      vec2 t = vec2(1.25, 0.) / size;
      vec2 b = vec2(0., 1.25) / size;
      vec3 blur = .25 * (texture(photo, uv + t, -.4).rgb + texture(photo, uv - t, -.4).rgb
                       + texture(photo, uv + b, -.4).rgb + texture(photo, uv - b, -.4).rgb);
      vec3 fine = color.rgb - blur;
      film += detail * fine * step(.021, abs(fine));
    }
    color.rgb = mix(plain, clamp(film, 0., 1.), strength) * color.a;
  }
  if (any(lessThan(p, vec2(0.0))) || any(greaterThan(p, size))) color = vec4(0.0);
  if (circle > 0.0) {
    color = mix(vec4(0.08, 0.08, 0.08, 1.0), color, color.a);
    color *= clamp(circle - distance(d, vec2(circle)), 0.0, 1.0);
  }
}`;

const VECTORS = ['black', 'white', 'gamma', 'shadows', 'highlights'];
const NUMBERS = ['saturation', 'luma', 'contrast', 'middle', 'fade', 'vignette', 'detail'];
const PIECE = 2048; // largest square handled in one go

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: true });
    if (!gl) throw new Error('webgl');
    this.gl = gl;
    this.setup();
  }

  get maxTexture() {
    return this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) || 4096;
  }

  setup() {
    const { gl } = this;
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
      throw new Error(gl.getProgramInfoLog(program));
    }
    gl.useProgram(program);
    this.u = {};
    for (const name of ['photo', 'field', 'size', 'nodes', 'cell', 'corner', 'origin', 'perPixel', 'amount', 'circle', 'strength', 'ends', ...VECTORS, ...NUMBERS]) {
      this.u[name] = gl.getUniformLocation(program, name);
    }
    gl.uniform1i(this.u.photo, 0);
    gl.uniform1i(this.u.field, 1);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    this.photo = null;
    this.fieldTexture = null;
  }

  /** Load a decoded image element, scaled by k. Goes piece by piece, since phones do
   *  not allow a canvas as large as their own photos. Returns false if out of memory. */
  setPhoto(img, width, height, k, wide) {
    const { gl } = this;
    this.wide = wide && 'drawingBufferColorSpace' in gl && 'unpackColorSpace' in gl;
    const space = this.wide ? 'display-p3' : 'srgb';
    if ('drawingBufferColorSpace' in gl) gl.drawingBufferColorSpace = space;
    if ('unpackColorSpace' in gl) gl.unpackColorSpace = space;
    this.width = width;
    this.height = height;
    if (this.photo) gl.deleteTexture(this.photo);
    while (gl.getError() && !gl.isContextLost());
    this.photo = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.photo);
    gl.texStorage2D(gl.TEXTURE_2D, Math.floor(Math.log2(Math.max(width, height))) + 1, gl.RGBA8, width, height);
    if (gl.getError()) return false;
    const c = document.createElement('canvas');
    c.width = Math.min(PIECE, width);
    c.height = Math.min(PIECE, height);
    const ctx = c.getContext('2d', this.wide ? { colorSpace: space } : undefined);
    ctx.imageSmoothingQuality = 'high';
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    for (let y = 0; y < height; y += PIECE) {
      for (let x = 0; x < width; x += PIECE) {
        const w = Math.min(PIECE, width - x);
        const h = Math.min(PIECE, height - y);
        if (c.width !== w) c.width = w;
        if (c.height !== h) c.height = h;
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(img, x / k, y / k, w / k, h / k, 0, 0, w, h);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, gl.RGBA, gl.UNSIGNED_BYTE, c);
      }
    }
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    c.width = c.height = 0;
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return !gl.getError();
  }

  /** Pixels of one tile straight from the loaded photo. */
  readTile(tx, ty) {
    const { gl } = this;
    const out = new Uint8ClampedArray(TILE * TILE * 4);
    const buffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, buffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.photo, 0);
    gl.pixelStorei(gl.PACK_ROW_LENGTH, TILE);
    const x = tx * TILE;
    const y = ty * TILE;
    gl.readPixels(x, y, Math.min(TILE, this.width - x), Math.min(TILE, this.height - y), gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(buffer);
    return out;
  }

  setSkin(skin) {
    this.skin = skin;
    this.showing = 'edited';
    skin.markEdited();
  }

  setField(field) {
    const { gl } = this;
    this.field = field;
    if (this.fieldTexture) gl.deleteTexture(this.fieldTexture);
    this.fieldTexture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.fieldTexture);
    // Half floats: every WebGL 2 phone can smooth between them, unlike full floats.
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG16F, field.cols, field.rows);
    for (const [k, v] of [
      [gl.TEXTURE_MIN_FILTER, gl.LINEAR],
      [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
      [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
    ]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    field.markAllDirty();
  }

  #sync(original = false) {
    const { gl, field, skin } = this;
    const showing = original ? 'original' : 'edited';
    if (showing !== this.showing) skin.markEdited();
    this.showing = showing;
    if (skin.dirty.size) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.photo);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, TILE);
      for (const { tx, ty, pixels } of skin.takeDirty(original)) {
        const x = tx * TILE;
        const y = ty * TILE;
        gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, Math.min(TILE, this.width - x), Math.min(TILE, this.height - y), gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      }
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.generateMipmap(gl.TEXTURE_2D);
    }
    const r = field.takeDirty();
    if (!r) return;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.fieldTexture);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, field.cols);
    gl.texSubImage2D(
      gl.TEXTURE_2D, 0, r.x0, r.y0, r.x1 - r.x0 + 1, r.y1 - r.y0 + 1,
      gl.RG, gl.FLOAT, field.data, (r.y0 * field.cols + r.x0) * 2,
    );
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
  }

  #draw({ left, top, width, height, originX, originY, perPixel, amount = 1, circle = 0, surface = this.canvas.height }) {
    const { gl, u, field } = this;
    gl.viewport(left, surface - top - height, width, height);
    gl.uniform2f(u.size, field.width, field.height);
    gl.uniform2f(u.nodes, field.cols, field.rows);
    gl.uniform1f(u.cell, field.cell);
    gl.uniform2f(u.corner, left, surface - top);
    gl.uniform2f(u.origin, originX, originY);
    gl.uniform1f(u.perPixel, perPixel);
    gl.uniform1f(u.amount, amount);
    const { filter } = this;
    gl.uniform1f(u.strength, filter ? amount * this.strength : 0);
    if (filter) {
      for (const name of VECTORS) gl.uniform3fv(u[name], filter[name]);
      for (const name of NUMBERS) gl.uniform1f(u[name], filter[name]);
      gl.uniform2fv(u.ends, curveEnds(filter));
    }
    gl.uniform1f(u.circle, circle);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** view: {scale, x, y} in CSS pixels. loupe: {left, top, radius, px, py, zoom} or null. */
  render(view, dpr, original, loupe) {
    const { gl, canvas } = this;
    if (!this.photo || gl.isContextLost()) return;
    this.#sync(original);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const amount = original ? 0 : 1;
    this.#draw({
      left: 0, top: 0, width: canvas.width, height: canvas.height,
      originX: -view.x / view.scale, originY: -view.y / view.scale,
      perPixel: 1 / (view.scale * dpr), amount,
    });
    if (loupe) {
      const r = Math.round(loupe.radius * dpr);
      const perPixel = 1 / (view.scale * loupe.zoom * dpr);
      this.#draw({
        left: Math.round(loupe.left * dpr), top: Math.round(loupe.top * dpr), width: r * 2, height: r * 2,
        originX: loupe.px - r * perPixel, originY: loupe.py - r * perPixel,
        perPixel, amount, circle: r,
      });
    }
  }

  /** The finished photo from top to bottom, as {pixels, rows} strips at full size. */
  *strips(rows) {
    const { gl, width, height } = this;
    if (gl.isContextLost()) throw new Error('context lost');
    this.#sync();
    const w = Math.min(PIECE, width);
    const texture = gl.createTexture();
    const buffer = gl.createFramebuffer();
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, rows);
    const piece = new Uint8Array(w * rows * 4);
    const strip = new Uint8ClampedArray(width * rows * 4);
    try {
      for (let y = 0; y < height; y += rows) {
        const h = Math.min(rows, height - y);
        // The screen may be drawn between strips, so set everything up again.
        gl.bindFramebuffer(gl.FRAMEBUFFER, buffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        for (let x = 0; x < width; x += w) {
          const pw = Math.min(w, width - x);
          gl.clearColor(0, 0, 0, 0);
          gl.clear(gl.COLOR_BUFFER_BIT);
          this.#draw({ left: 0, top: 0, width: pw, height: h, originX: x, originY: y, perPixel: 1, surface: h });
          gl.readPixels(0, 0, pw, h, gl.RGBA, gl.UNSIGNED_BYTE, piece);
          for (let j = 0; j < h; j++) { // WebGL reads from the bottom up
            const from = (h - 1 - j) * pw * 4;
            strip.set(piece.subarray(from, from + pw * 4), (j * width + x) * 4);
          }
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (gl.isContextLost() || gl.getError()) throw new Error('drawing failed');
        yield { pixels: strip, rows: h, y };
      }
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(buffer);
      gl.deleteTexture(texture);
    }
  }
}
