import { CanvasRenderer } from './canvas.js?v=7';
import { FILTERS, applyFilter } from './filters.js?v=7';
import { WarpField } from './warp.js?v=7';
import { SkinLayer } from './skin.js?v=7';
import { Renderer } from './renderer.js?v=7';
import { JpegWriter, readHeaders } from './jpeg.js?v=7';

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const canvas = $('view');
const ring = $('ring');

const HINTS = {
  move: matchMedia('(pointer: coarse)').matches ? 'Drag to push an area. Pinch to zoom in first.' : 'Drag to push an area. Scroll to zoom in first.',
  enlarge: 'Hold or rub to make an area bigger.',
  shrink: 'Hold or rub to make an area smaller.',
  smooth: 'Rub over skin to smooth it.',
  blemish: 'Fit the circle around a spot and tap.',
  restore: 'Rub to bring back the original.',
};

let renderer;
let field = null; // shape edits
let skin = null; // skin edits
let history = null; // { done, undone }: for each step, the layers it changed
let photo = null; // { blob, name, type, headers, width, height, k }
let saved = null; // { file, url }
let tool = 'move';
let comparing = false;
let view = { scale: 1, x: 0, y: 0 };
let fit = 1;
let framePending = false;

// ---- helpers ----------------------------------------------------------------

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const dpr = () => Math.min(window.devicePixelRatio || 1, 3);
const brushRadius = () => Number($('size').value);
const strength = () => Number($('strength').value) / 100;
const toPhoto = (x, y) => [(x - view.x) / view.scale, (y - view.y) / view.scale];

let toastTimer;
function toast(text, ms = 2600) {
  // An open dialog covers the whole page, so the message has to sit inside it.
  (document.querySelector('dialog[open]') ?? document.body).append($('toast'));
  $('toast').textContent = text;
  $('toast').classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('on'), ms);
}

function redraw() {
  if (framePending) return;
  framePending = true;
  requestAnimationFrame(() => {
    framePending = false;
    if (!field) return;
    skin.apply();
    renderer.render(view, dpr(), comparing, loupe());
  });
}

function refreshButtons() {
  $('undo').disabled = !history?.done.length;
  $('redo').disabled = !history?.undone.length;
  $('compare').disabled = !history?.done.length;
  $('fit').hidden = !field || view.scale < fit * 1.02;
  $('zoom').textContent = `${(view.scale / fit).toFixed(1)}×`;
}

// ---- loading a photo --------------------------------------------------------

// Everything needed to give the saved copy the same size, colours and details.
async function inspect(blob, name) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const headers = readHeaders(bytes);
  // iPhone photos use the wider Display P3 colours, named in plain or two-byte text.
  const profile = headers.icc.map((s) => new TextDecoder('latin1').decode(s)).join('');
  const wide = profile.includes('Display P3') || profile.includes('D\0i\0s\0p\0l\0a\0y\0 \0P\x003')
    || (blob.type === 'image/png' && /Display ?P3/.test(new TextDecoder('latin1').decode(bytes.subarray(0, 2000))));
  return { blob, name, type: blob.type === 'image/png' ? 'image/png' : 'image/jpeg', headers, wide };
}

// Put the photo on the graphics chip at its own size. Only when the phone cannot
// hold it (panoramas, very old phones) is it made smaller.
async function load(p) {
  const url = URL.createObjectURL(p.blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) throw new Error('empty image');
    let k = p.k ?? Math.min(1, renderer.maxTexture / Math.max(w, h));
    for (let tries = 0; ; tries++) {
      p.width = Math.max(1, Math.round(w * k));
      p.height = Math.max(1, Math.round(h * k));
      if (renderer.setPhoto(img, p.width, p.height, k, p.wide)) break;
      if (tries === 4 || p.k) throw new Error('not enough graphics memory');
      k *= 0.7;
    }
    p.k = k;
    p.thumb = thumbnail(img, w, h);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// A small square of the photo for the filter buttons, with a spare row above and
// below that the filter needs.
function thumbnail(img, w, h) {
  const c = document.createElement('canvas');
  c.width = 112;
  c.height = 114;
  const side = Math.min(w, h);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, (w - side) / 2, (h - side) * 0.3, side, side, 0, 0, 112, 114);
  return ctx.getImageData(0, 0, 112, 114);
}

function showThumbnails({ data }) {
  for (const button of looks()) {
    const pixels = data.slice();
    applyFilter(pixels, 112, 112, 0, filterOf(button.dataset.filter), 1);
    button.firstChild.getContext('2d').putImageData(new ImageData(pixels, 112, 114), 0, -1);
  }
  $('looks').scrollLeft = 0;
}

const sizeText = (p) => `${p.width} × ${p.height}`;

async function open(blob, name) {
  if (!$('busy').hidden) return;
  $('busy').hidden = false;
  const old = photo;
  try {
    const next = await inspect(blob, name);
    endGesture();
    try {
      await load(next);
    } catch (error) {
      if (old) { // the previous photo is still open: put it back
        await load(old);
        renderer.setSkin(skin);
        redraw();
      }
      throw error;
    }
    photo = next;
    field = new WarpField(photo.width, photo.height);
    skin = new SkinLayer(photo.width, photo.height, (tx, ty) => renderer.readTile(tx, ty));
    history = { done: [], undone: [] };
    showFilter(NO_FILTER);
    remembered.clear();
    showThumbnails(photo.thumb);
    renderer.setField(field);
    renderer.setSkin(skin);
    document.body.dataset.screen = 'editor';
    layout(true);
    refreshButtons();
    if (photo.k < 1) toast(`Too large for this device. Working at ${sizeText(photo)}.`, 5000);
    else if (!filterMode) hint();
  } catch (error) {
    console.error(error);
    toast('That photo could not be opened. Try a JPEG or PNG.', 5000);
  } finally {
    $('busy').hidden = true;
  }
}

// Run an action that drops the current photo, asking first if there are edits.
let afterDiscard = null;
function leavePhoto(action) {
  if (!history?.done.length) return action();
  afterDiscard = action;
  $('discard').showModal();
}
$('discardyes').addEventListener('click', () => { $('discard').close(); afterDiscard(); });
$('discardno').addEventListener('click', () => $('discard').close());

const pick = () => leavePhoto(() => $('file').click());

$('file').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) open(file, file.name);
});
$('choose').addEventListener('click', pick);
$('open').addEventListener('click', pick);
$('sample').addEventListener('click', async () => {
  open(await (await fetch('portrait.jpg')).blob(), 'portrait.jpg');
});
$('drawing').onclick = async () => open(await (await fetch('sample.jpg')).blob(), 'sample.jpg');
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault();
  const file = [...e.dataTransfer.files].find((f) => f.type.startsWith('image/'));
  if (file) leavePhoto(() => open(file, file.name));
});

// ---- view: zoom and pan -----------------------------------------------------

function layout(reset) {
  const w = stage.clientWidth;
  const h = stage.clientHeight;
  canvas.width = Math.round(w * dpr());
  canvas.height = Math.round(h * dpr());
  if (!field) return;
  const wasFit = view.scale <= fit * 1.02;
  const centre = toPhoto(w / 2, h / 2);
  fit = Math.min((w - 16) / field.width, (h - 16) / field.height);
  if (reset || wasFit) view.scale = fit;
  view.x = w / 2 - centre[0] * view.scale;
  view.y = h / 2 - centre[1] * view.scale;
  settle();
}

function settle() {
  const w = stage.clientWidth;
  const h = stage.clientHeight;
  view.scale = clamp(view.scale, fit, Math.max(8, fit * 12));
  const pw = field.width * view.scale;
  const ph = field.height * view.scale;
  // Zoomed in, any part can be brought to the middle, away from the screen's edge.
  const zoomed = view.scale > fit * 1.02;
  view.x = zoomed ? clamp(view.x, w / 2 - pw, w / 2) : (w - pw) / 2;
  view.y = zoomed ? clamp(view.y, h / 2 - ph, h / 2) : (h - ph) / 2;
  refreshButtons();
  redraw();
}

function zoomAt(x, y, factor) {
  const [px, py] = toPhoto(x, y);
  view.scale = clamp(view.scale * factor, fit, Math.max(8, fit * 12));
  view.x = x - px * view.scale;
  view.y = y - py * view.scale;
  settle();
}

$('fit').addEventListener('click', () => {
  view.scale = fit;
  settle();
});
new ResizeObserver(() => layout(false)).observe(stage);

// ---- touch, pen and mouse ---------------------------------------------------
// One finger edits, two fingers zoom and move the photo.

const pointers = new Map();
let stroke = null; // { id, x, y, started, travelled, applied, timer }
let pinch = null;

const local = (e) => {
  const box = stage.getBoundingClientRect();
  return { x: e.clientX - box.left, y: e.clientY - box.top };
};

canvas.addEventListener('pointerdown', (e) => {
  if (!field || comparing) return;
  e.preventDefault();
  try { canvas.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
  pointers.set(e.pointerId, local(e));
  if (pointers.size === 1 && e.button === 0 && !filterMode) {
    startStroke(e);
  } else {
    // A second finger right after the first means a pinch, so undo any slip.
    if (stroke) finishStroke(performance.now() - stroke.started < 300 || stroke.travelled < 8);
    startPinch();
  }
});

canvas.addEventListener('pointermove', (e) => {
  const p = pointers.get(e.pointerId);
  if (!p) {
    if (e.pointerType === 'mouse' && !filterMode && field) showRing(local(e));
    return;
  }
  const events = stroke?.id === e.pointerId && e.getCoalescedEvents?.();
  const path = events?.length ? events : [e];
  path.forEach((ev, i) => {
    Object.assign(p, local(ev));
    if (stroke?.id !== e.pointerId) return;
    // Follow curves closely, but skip steps too small to matter for a big brush.
    const far = Math.hypot(p.x - stroke.x, p.y - stroke.y) > brushRadius() * 0.08;
    if (far || i === path.length - 1) moveStroke(p);
  });
  if (pinch) movePinch();
});

function lift(e) {
  if (!pointers.delete(e.pointerId)) return;
  if (stroke?.id === e.pointerId) finishStroke(e.type === 'pointercancel' && stroke.travelled < 8);
  pinch = null;
  if (pointers.size > 1) startPinch();
  // After a pinch the finger left on the glass must not start editing.
}
canvas.addEventListener('pointerup', lift);
canvas.addEventListener('pointercancel', lift);
canvas.addEventListener('lostpointercapture', lift);
canvas.addEventListener('pointerleave', () => { if (!stroke) ring.hidden = true; });
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('wheel', (e) => {
  if (!field) return;
  e.preventDefault();
  const { x, y } = local(e);
  zoomAt(x, y, Math.exp(-clamp(e.deltaY, -60, 60) * 0.006));
}, { passive: false });
// Safari's own page zoom would fight with ours.
for (const type of ['gesturestart', 'gesturechange']) document.addEventListener(type, (e) => e.preventDefault());
document.addEventListener('touchmove', (e) => { if (e.target === canvas) e.preventDefault(); }, { passive: false });

function startStroke(e) {
  const p = pointers.get(e.pointerId);
  $('toast').classList.remove('on'); // do not cover the photo
  if (tool === 'smooth' || tool === 'restore') skin.beginStroke(tool, photoRadius(), tool === 'restore' ? 1 : strength());
  if (tool !== 'smooth' && tool !== 'blemish') field.beginStroke();
  stroke = { id: e.pointerId, x: p.x, y: p.y, started: performance.now(), travelled: 0, applied: 0, touch: e.pointerType !== 'mouse' };
  showRing(p);
  redraw();
  if (holds()) requestAnimationFrame(hold);
}

function moveStroke(p) {
  const d = Math.hypot(p.x - stroke.x, p.y - stroke.y);
  if (!d) return;
  if (tool === 'move') {
    const r = photoRadius();
    field.move(...toPhoto(stroke.x, stroke.y), ...toPhoto(p.x, p.y), r, strength());
  }
  if (tool === 'smooth') { // dabs along the way, so quick rubs leave no gaps
    const steps = Math.ceil(d / (brushRadius() * 0.25));
    for (let i = 1; i <= steps; i++) {
      skin.dab(...onSkin(stroke.x + ((p.x - stroke.x) * i) / steps, stroke.y + ((p.y - stroke.y) * i) / steps), (0.35 * d) / (steps * brushRadius() * 0.25));
    }
    stroke.applied += 0.01;
  }
  stroke.travelled += d;
  stroke.x = p.x;
  stroke.y = p.y;
  showRing(p);
  redraw();
}

// Tools that keep working while the finger rests.
const holds = () => tool !== 'move' && tool !== 'blemish';

// Skin edits belong to the original pixels: find which ones show at this spot.
function onSkin(x, y) {
  const [px, py] = toPhoto(x, y);
  const [dx, dy] = field.at(px, py);
  return [px + dx, py + dy];
}

// The brush covers the same width of screen at any zoom, so zooming in is how
// you work on smaller areas.
const photoRadius = () => Math.max(brushRadius() / view.scale, field.cell * 3);

function press(seconds) {
  const [x, y] = toPhoto(stroke.x, stroke.y);
  const r = photoRadius();
  const amount = strength() * seconds;
  if (tool === 'enlarge') field.scale(x, y, r, amount * 1.1);
  if (tool === 'shrink') field.scale(x, y, r, -amount * 1.1);
  if (tool === 'smooth') skin.dab(...onSkin(stroke.x, stroke.y), seconds * 3);
  if (tool === 'restore') {
    skin.dab(...onSkin(stroke.x, stroke.y), amount * 6);
    field.restore(x, y, r, amount * 6);
  }
  stroke.applied += seconds;
}

function hold(now) {
  if (!stroke || !holds()) return;
  const wait = stroke.touch ? 90 : 0; // time for a second finger to land
  if (now - stroke.started >= wait) {
    press(clamp((now - (stroke.last ?? now - 16)) / 1000, 0.004, 0.05));
    stroke.last = now;
    redraw();
  }
  requestAnimationFrame(hold);
}

function finishStroke(cancel) {
  const changed = [];
  if (cancel) {
    skin.cancelStroke();
    field.cancelStroke();
  } else {
    if (holds() && !stroke.applied) press(0.12); // a quick tap
    if (tool === 'blemish') { // applied on lifting, so the circle can be placed first
      const steps = skin.undoStack.at(-1);
      skin.heal(...onSkin(stroke.x, stroke.y), photoRadius(), strength());
      if (skin.undoStack.at(-1) !== steps) changed.push(skin);
    } else if (skin.endStroke()) changed.push(skin);
    if (field.endStroke()) changed.push(field);
  }
  if (changed.length) {
    history.done.push(changed);
    history.undone = [];
    field.redoStack = [];
    skin.redoStack = [];
  }
  if (stroke.touch) ring.hidden = true;
  stroke = null;
  refreshButtons();
  redraw();
}

function endGesture() {
  if (stroke) finishStroke(true);
  pinch = null;
  pointers.clear();
}

function startPinch() {
  ring.hidden = true;
  pinch = measure();
}

function measure() {
  const [a, b = a] = [...pointers.values()];
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, gap: Math.hypot(a.x - b.x, a.y - b.y) };
}

function movePinch() {
  const now = measure();
  view.x += now.x - pinch.x;
  view.y += now.y - pinch.y;
  const factor = now.gap > 10 && pinch.gap > 10 ? now.gap / pinch.gap : 1;
  pinch = now;
  zoomAt(now.x, now.y, factor);
}

function showRing({ x, y }) {
  const r = brushRadius();
  ring.hidden = false;
  ring.style.width = ring.style.height = `${r * 2}px`;
  ring.style.transform = `translate(${x - r}px, ${y - r}px)`;
}

// A finger hides what it edits, so show that spot in a corner while touching.
function loupe() {
  const glass = $('loupe');
  glass.hidden = !stroke?.touch;
  if (!stroke?.touch) return null;
  const radius = 58;
  const margin = 12;
  const right = stroke.x < stage.clientWidth / 2 && stroke.y < stage.clientHeight / 2;
  const left = right ? stage.clientWidth - radius * 2 - margin : margin;
  glass.style.left = `${left}px`;
  glass.style.top = `${margin}px`;
  const [px, py] = toPhoto(stroke.x, stroke.y);
  return { left, top: margin, radius, px, py, zoom: clamp(46 / brushRadius(), 0.6, 1.8) };
}

// ---- controls ---------------------------------------------------------------

// Beside the photo there is room for the hint. On a phone it shows briefly over
// the photo, the first time each tool is picked.
const hinted = new Set();
function hint() {
  $('hint').textContent = HINTS[tool];
  if (hinted.has(tool) || $('hint').offsetParent) return;
  hinted.add(tool);
  toast(HINTS[tool], 3200);
}

// Skin tools remember their own size and strength, apart from the shape tools.
const settings = { shape: ['42', '55'], smooth: ['36', '70'], blemish: ['16', '100'] };
const group = (t) => (t in settings ? t : 'shape');

function setTool(next) {
  if (stroke) finishStroke(false);
  settings[group(tool)] = [$('size').value, $('strength').value];
  tool = next;
  [$('size').value, $('strength').value] = settings[group(tool)];
  for (const id of ['size', 'strength']) paintSlider($(id));
  for (const b of document.querySelectorAll('[data-tool]')) b.setAttribute('aria-pressed', b.dataset.tool === tool);
  hint();
}
for (const b of document.querySelectorAll('[data-tool]')) b.addEventListener('click', () => setTool(b.dataset.tool));

function paintSlider(input) {
  $(input.id + 'Value').textContent = input.value + (input.id === 'size' ? ' px' : '%');
  input.style.setProperty('--at', `${((input.value - input.min) / (input.max - input.min)) * 100}%`);
}

let ringTimer;
for (const id of ['size', 'strength']) {
  const input = $(id);
  input.addEventListener('input', () => {
    paintSlider(input);
    if (id !== 'size') return;
    showRing({ x: stage.clientWidth / 2, y: stage.clientHeight / 2 });
    clearTimeout(ringTimer);
    ringTimer = setTimeout(() => { if (!stroke) ring.hidden = true; }, 700);
  });
  paintSlider(input);
}

let filterMode = false;
const NO_FILTER = { id: '', value: 0 };
let applied = NO_FILTER; // the filter in use and its intensity in percent
const remembered = new Map(); // last intensity of each filter, for when it is tapped again
const filterOf = (id) => FILTERS.find((f) => f.id === id) ?? null;
const looks = () => $('looks').children;

for (const { id, name } of [{ id: '', name: 'None' }, ...FILTERS]) {
  const button = document.createElement('button');
  const picture = document.createElement('canvas');
  picture.width = picture.height = 112;
  button.append(picture, name);
  button.dataset.filter = id;
  button.setAttribute('aria-pressed', !id);
  button.onclick = () => {
    commitFilter(id ? { id, value: (applied.id === id && applied.value) || remembered.get(id) || 100 } : NO_FILTER);
    button.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
  };
  $('looks').append(button);
}
function mode(filters) {
  endGesture();
  filterMode = filters;
  ring.hidden = true;
  $('brushes').hidden = filters;
  $('filters').hidden = !filters;
  $('brushTab').setAttribute('aria-pressed', !filters);
  $('filterTab').setAttribute('aria-pressed', filters);
  $('toast').classList.remove('on');
}
$('brushTab').onclick = () => mode(false);
$('filterTab').onclick = () => mode(true);
function showFilter(next) {
  applied = next;
  const { id, value } = next;
  if (value) remembered.set(id, value);
  renderer.filter = filterOf(id);
  renderer.strength = value / 100;
  $('intensity').disabled = !id;
  $('intensity').value = value;
  paintSlider($('intensity'));
  for (const button of looks()) button.setAttribute('aria-pressed', button.dataset.filter === id);
  $('filterTab').classList.toggle('active', !!id);
  redraw();
  return true;
}
function commitFilter(next) {
  const prior = applied;
  if (next.id !== prior.id || next.value !== prior.value) {
    history.done.push([{ undo: () => showFilter(prior), redo: () => showFilter(next) }]);
    history.undone = [];
    field.redoStack = [];
    skin.redoStack = [];
  }
  showFilter(next);
  refreshButtons();
}
$('intensity').oninput = (e) => {
  renderer.strength = Number(e.target.value) / 100;
  paintSlider(e.target);
  redraw();
};
$('intensity').onchange = (e) => commitFilter({ id: applied.id, value: Number(e.target.value) });

function step(kind) {
  if (!field || stroke) return;
  const [from, to] = kind === 'undo' ? [history.done, history.undone] : [history.undone, history.done];
  const layers = from.pop();
  if (!layers) return;
  // A layer forgets its oldest steps when memory runs short.
  if (layers.map((layer) => layer[kind]()).some(Boolean)) to.push(layers);
  else {
    from.length = 0;
    toast('Earlier steps are no longer kept.');
  }
  refreshButtons();
  redraw();
}
$('undo').addEventListener('click', () => step('undo'));
$('redo').addEventListener('click', () => step('redo'));

const compare = (on) => {
  if (on && stroke) return;
  comparing = on;
  $('compare').classList.toggle('held', on);
  $('original').hidden = !on;
  redraw();
};
$('compare').addEventListener('pointerdown', (e) => {
  if (e.currentTarget.disabled) return;
  e.currentTarget.setPointerCapture(e.pointerId);
  compare(true);
});
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) $('compare').addEventListener(type, () => compare(false));
$('compare').addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') compare(true); });
$('compare').addEventListener('keyup', () => compare(false));
$('compare').addEventListener('contextmenu', (e) => e.preventDefault());

addEventListener('keydown', (e) => {
  if (!field || document.querySelector('dialog[open]')) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    step(e.shiftKey ? 'redo' : 'undo');
  } else if (!filterMode && (e.key === '[' || e.key === ']')) {
    $('size').value = brushRadius() + (e.key === ']' ? 5 : -5);
    $('size').dispatchEvent(new Event('input'));
  }
});

// ---- saving -----------------------------------------------------------------
// Preparing the picture takes a moment, and Safari only opens the share sheet
// straight from a tap. So one tap prepares it and the next one saves it.

// PNG keeps every pixel exactly, but needs one canvas for the whole picture.
// Returns null when the device cannot make one that large.
async function savePng(pause) {
  const c = document.createElement('canvas');
  c.width = photo.width;
  c.height = photo.height;
  const space = renderer.wide ? { colorSpace: 'display-p3' } : undefined;
  const ctx = c.getContext('2d', space);
  if (!ctx) return null;
  ctx.fillRect(c.width - 1, c.height - 1, 1, 1);
  if (!ctx.getImageData(c.width - 1, c.height - 1, 1, 1).data[3]) return null;
  for (const { pixels, rows, y } of renderer.strips(256)) {
    for (let i = 3; i < pixels.length; i += 4) {
      const a = pixels[i];
      if (a && a < 255) for (let n = 1; n < 4; n++) pixels[i - n] = (pixels[i - n] * 255) / a;
    }
    ctx.putImageData(new ImageData(pixels, photo.width, 256, space), 0, y, 0, 0, photo.width, rows);
    await pause();
  }
  const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
  c.width = c.height = 0;
  return blob;
}

// JPEG has no transparency, so put see-through pictures on white.
function onWhite(pixels) {
  for (let i = 0; i < pixels.length; i += 4) {
    const rest = 255 - pixels[i + 3];
    if (rest) for (let n = 0; n < 3; n++) pixels[i + n] += rest;
  }
}

$('save').addEventListener('click', async () => {
  if (!field || !$('busy').hidden) return;
  if (stroke) finishStroke(false);
  $('busy').hidden = false;
  const pause = () => new Promise((r) => setTimeout(r, 0)); // keeps the page alive
  await new Promise((r) => setTimeout(r, 30)); // let the spinner show
  try {
    const { width, height, wide, headers } = photo;
    let blob = null;
    if (photo.type === 'image/png') blob = await savePng(pause);
    if (!blob) {
      const keep = [...(headers.exif ? [headers.exif] : []), ...(wide && renderer.wide ? headers.icc : [])];
      const jpeg = new JpegWriter(width, height, 96, keep);
      for (const { pixels, rows } of renderer.strips(256)) {
        if (photo.blob.type !== 'image/jpeg') onWhite(pixels);
        jpeg.write(pixels, rows);
        await pause();
      }
      blob = jpeg.finish();
    }
    redraw();
    const name = `${photo.name.replace(/\.[^.]*$/, '') || 'photo'}-reshaped.${blob.type === 'image/png' ? 'png' : 'jpg'}`;
    if (saved) URL.revokeObjectURL(saved.url);
    saved = { file: new File([blob], name, { type: blob.type }), url: URL.createObjectURL(blob) };
    $('result').src = saved.url;
    $('savedinfo').textContent = `${blob.type === 'image/png' ? 'PNG' : 'JPEG'} · ${sizeText(photo)} · ${(blob.size / 1e6).toFixed(1)} MB`;
    $('savedsize').textContent = photo.k < 1 ? 'Your original was too large for this device to keep in full size.' : 'Same size as your original';
    $('download').href = saved.url;
    $('download').download = name;
    const share = matchMedia('(pointer: coarse)').matches && !!navigator.canShare?.({ files: [saved.file] });
    $('share').hidden = !share;
    $('sharehelp').hidden = !share;
    $('download').className = share ? 'secondary' : 'primary';
    $('sheet').showModal();
  } catch (error) {
    console.error(error);
    toast('Saving did not work. Your edits are still here, so please try again.', 5000);
  } finally {
    $('busy').hidden = true;
  }
});
$('share').addEventListener('click', async () => {
  try {
    await navigator.share({ files: [saved.file] });
    $('sheet').close();
  } catch (error) {
    if (error.name !== 'AbortError') toast('Sharing did not open. Use Download instead.', 5000);
  }
});
$('back').addEventListener('click', () => $('sheet').close());

addEventListener('beforeunload', (e) => { if (history?.done.length) e.preventDefault(); });

// ---- start screen -----------------------------------------------------------
// The sample portrait with and without the filter, with a line to drag across.

$('split').addEventListener('input', (e) => $('cover').style.setProperty('--split', `${e.target.value}%`));
$('before').decode().then(() => {
  const img = $('before');
  const c = $('after');
  const w = c.width = img.naturalWidth;
  const h = c.height = img.naturalHeight;
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 1, w, h - 2);
  const pixels = ctx.getImageData(0, 0, w, h);
  applyFilter(pixels.data, w, h - 2, 0, filterOf('glow'), 1);
  ctx.putImageData(pixels, 0, 0);
  for (const id of ['after', 'divider', 'split']) $(id).hidden = false;
  $('cover').classList.add('ready');
}).catch(() => {}); // without it the plain portrait stays

// ---- start ------------------------------------------------------------------

try {
  renderer = canvas.getContext('webgl2', { antialias: false, alpha: true }) ? new Renderer(canvas) : new CanvasRenderer(canvas);
  // iPhones can drop the graphics memory of a page in the background.
  canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', async () => {
    renderer.setup();
    if (!photo) return;
    await load(photo);
    renderer.setField(field);
    renderer.setSkin(skin);
    redraw();
  });
} catch (error) {
  console.error(error);
  $('drawing').disabled = $('choose').disabled = $('sample').disabled = true;
  $('unsupported').hidden = false;
}

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
