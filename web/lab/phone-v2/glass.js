// Liquid Glass refraction.
//
// Chromium can run an SVG filter inside backdrop-filter, so every floating glass control gets its own
// <filter>: a displacement map that bends the backdrop the way a slab of glass with a rounded
// (convex squircle) bezel would. The bend is computed once with Snell's law, strongest right at the rim and
// fading to nothing where the glass turns flat, so the centre stays clear and the edges lens.
//
// The map is assembled from nine pieces: four corner tiles, four edge strips that stretch, and a neutral
// centre. The same tiles fit any width and height, so a capsule that morphs (the dock) only moves eight
// feImage rectangles per frame and never redraws a bitmap.
//
// Safari and Firefox don't render SVG filters in backdrop-filter. They keep the blur, saturation, tint and
// specular rims from glass.css, and this module does nothing there.

const NS = 'http://www.w3.org/2000/svg';
const defs = document.getElementById('lg-defs');
const PIECES = ['tl', 't', 'tr', 'l', 'r', 'bl', 'b', 'br'];

// ?glass=flat previews the Safari and Firefox material in Chromium.
export const canRefract = (() => {
  if (new URLSearchParams(location.search).get('glass') === 'flat') return false;
  const brands = navigator.userAgentData?.brands ?? [];
  const chromium = brands.some(({ brand }) => /chrom|edge|opera|brave/i.test(brand));
  return chromium && CSS.supports('backdrop-filter', 'url(#lg)');
})();
document.documentElement.classList.toggle('refract', canRefract);

// Bezel cross-sections: height of the glass surface from the rim (0) to where it turns flat (1).
const shapes = {
  squircle: x => Math.pow(1 - Math.pow(1 - x, 4), .25),
  circle: x => Math.sqrt(1 - (1 - x) * (1 - x)),
  cubic: x => 1 - Math.pow(1 - x, 3),
};

// Sideways shift of a ray that enters the flat top of the glass and leaves through the curved bezel,
// sampled from the outer rim (0) to where the bezel meets the flat top (1), then normalised to 1.
function refractionProfile(shape, depth, ior, samples = 128) {
  const surface = shapes[shape] ?? shapes.squircle;
  const eta = 1 / ior;
  const out = new Float32Array(samples);
  let max = 0;
  for (let i = 0; i < samples; i++) {
    const x = i / samples;
    const y = surface(x);
    const slope = (surface(Math.min(1, x + 1e-4)) - y) / 1e-4;
    const length = Math.hypot(slope, 1);
    const nx = -slope / length;
    const ny = -1 / length;
    const k = 1 - eta * eta * (1 - ny * ny);
    if (k < 0) continue;
    const root = Math.sqrt(k);
    const rx = -(eta * ny + root) * nx;
    const ry = eta - (eta * ny + root) * ny;
    out[i] = rx * ((y + depth) / ry);
    if (out[i] > max) max = out[i];
  }
  for (let i = 0; i < samples; i++) out[i] /= max || 1;
  return out;
}

const tileCache = new Map();

// Nine-slice displacement tiles for a corner radius r with a bezel b (both CSS px), drawn at 2x.
// R and G hold the x and y shift around a neutral 128; the shift points inward, like a lens.
function tiles(r, b, shape, depth, ior) {
  const key = [r, b, shape, depth, ior].join('|');
  if (tileCache.has(key)) return tileCache.get(key);
  const profile = refractionProfile(shape, depth, ior);
  const n = profile.length;
  const bend = t => {
    if (t < 0 || t >= 1) return 0;
    const f = t * (n - 1);
    const i = Math.floor(f);
    return profile[i] + (profile[Math.min(n - 1, i + 1)] - profile[i]) * (f - i);
  };
  const scale = 2;
  const vec = [0, 0, 0];
  // Where the edge stays optically clear: full at the rim, gone by the middle of the bezel.
  const clear = t => {
    if (t >= .5) return 0;
    if (t <= .08) return 1;
    const k = (t - .08) / .42;
    return 1 - k * k * (3 - 2 * k);
  };
  function paint(w, h, field) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const g = canvas.getContext('2d');
    const image = g.createImageData(canvas.width, canvas.height);
    const data = image.data;
    for (let py = 0; py < canvas.height; py++) {
      for (let px = 0; px < canvas.width; px++) {
        field((px + .5) / scale, (py + .5) / scale);
        const i = (py * canvas.width + px) * 4;
        data[i] = 128 + Math.round(vec[0] * 127);
        data[i + 1] = 128 + Math.round(vec[1] * 127);
        data[i + 2] = Math.round(vec[2] * 255);
        data[i + 3] = 255;
      }
    }
    g.putImageData(image, 0, 0);
    return canvas.toDataURL();
  }
  const corner = (cx, cy) => (x, y) => {
    const dx = x - cx, dy = y - cy, d = Math.hypot(dx, dy);
    vec[0] = vec[1] = vec[2] = 0;
    if (!d || d > r + 1) return;
    const t = Math.max(0, r - d) / b;
    const v = bend(t);
    vec[0] = -dx / d * v;
    vec[1] = -dy / d * v;
    vec[2] = clear(t);
  };
  const edge = (t, sx, sy) => {
    const v = bend(t);
    vec[0] = sx * v;
    vec[1] = sy * v;
    vec[2] = clear(t);
  };
  const set = {
    tl: paint(r, r, corner(r, r)),
    tr: paint(r, r, corner(0, r)),
    bl: paint(r, r, corner(r, 0)),
    br: paint(r, r, corner(0, 0)),
    t: paint(1, r, (x, y) => edge(y / b, 0, 1)),
    b: paint(1, r, (x, y) => edge((r - y) / b, 0, -1)),
    l: paint(r, 1, x => edge(x / b, 1, 0)),
    r: paint(r, 1, x => edge((r - x) / b, -1, 0)),
  };
  tileCache.set(key, set);
  return set;
}

function node(name, attributes) {
  const item = document.createElementNS(NS, name);
  for (const key in attributes) item.setAttribute(key, attributes[key]);
  return item;
}

let serial = 0;
const lenses = new Set();
export const lensCount = () => lenses.size;

/**
 * Give a .glass element real refraction (Chromium only).
 * options.shape     bezel cross-section: 'squircle' (bend hugs the rim), 'circle' or 'cubic' (wider lens)
 * options.bezel     bezel width as a share of the corner radius (0–1)
 * options.strength  sideways shift at the very rim, as a share of the corner radius
 * options.depth     glass thickness relative to the bezel (more = stronger, wider lensing)
 * options.ior       index of refraction
 * options.dispersion how much more red bends than blue (0 = none), a faint prismatic rim
 * options.frost     blur (px) for the middle of the glass only; the rim stays clear. Replaces the CSS blur.
 * options.manual    true when the caller drives update(w, h, r) itself (morphing controls)
 */
export function lens(element, options = {}) {
  const o = { shape: 'squircle', bezel: .9, strength: .7, depth: 1.6, ior: 1.8, dispersion: 0, frost: 0, manual: false, ...options };
  const api = { update() {}, element };
  if (!canRefract) return api;

  const id = 'lg-' + (++serial);
  const filter = node('filter', {
    id, x: 0, y: 0, width: 1, height: 1,
    filterUnits: 'objectBoundingBox', primitiveUnits: 'userSpaceOnUse',
    'color-interpolation-filters': 'sRGB',
  });
  filter.append(node('feFlood', { 'flood-color': 'rgb(128,128,0)', result: 'flat' }));
  const pieces = {};
  for (const name of PIECES) {
    pieces[name] = node('feImage', { result: name, preserveAspectRatio: 'none', x: 0, y: 0, width: 0, height: 0 });
    filter.append(pieces[name]);
  }
  const merge = node('feMerge', { result: 'map' });
  for (const name of ['flat', ...PIECES]) merge.append(node('feMergeNode', { in: name }));
  filter.append(merge);
  // One displacement, or three when the glass disperses: red bends a little more than green, blue a
  // little less, so bright edges passing under the rim pick up a faint prismatic fringe.
  const channels = o.dispersion ? [['R', 1 + o.dispersion], ['G', 1], ['B', 1 - o.dispersion]] : [['all', 1]];
  const displacers = channels.map(([channel, factor]) => {
    const item = node('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: 0, xChannelSelector: 'R', yChannelSelector: 'G', result: o.dispersion ? 'd' + channel : 'sharp' });
    item.factor = factor;
    filter.append(item);
    return item;
  });
  if (o.dispersion) {
    const keep = { R: '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0', G: '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0', B: '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0' };
    for (const channel of ['R', 'G', 'B']) filter.append(node('feColorMatrix', { in: 'd' + channel, type: 'matrix', values: keep[channel], result: 'c' + channel }));
    filter.append(node('feComposite', { in: 'cR', in2: 'cG', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: 0, result: 'cRG' }));
    filter.append(node('feComposite', { in: 'cRG', in2: 'cB', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: 0, result: 'sharp' }));
  }
  // Frost: the middle of the glass is softened for legibility while the rim stays crisp and bent.
  // The blue channel of the map says how clear each point of the rim is.
  if (o.frost) {
    filter.append(node('feGaussianBlur', { in: 'SourceGraphic', stdDeviation: o.frost, edgeMode: 'duplicate', result: 'frost' }));
    filter.append(node('feColorMatrix', { in: 'map', type: 'matrix', values: '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0', result: 'clear' }));
    filter.append(node('feComposite', { in: 'sharp', in2: 'clear', operator: 'in', result: 'rim' }));
    filter.append(node('feComposite', { in: 'rim', in2: 'frost', operator: 'over' }));
  }
  defs.append(filter);

  let nominal = 0;
  let last = '';
  const place = (piece, x, y, w, h) => {
    const item = pieces[piece];
    item.setAttribute('x', x);
    item.setAttribute('y', y);
    item.setAttribute('width', Math.max(.01, w));
    item.setAttribute('height', Math.max(.01, h));
  };

  api.update = (w = element.offsetWidth, h = element.offsetHeight, radius) => {
    if (w < 4 || h < 4) return;
    let r = radius ?? parseFloat(getComputedStyle(element).borderTopLeftRadius);
    r = Math.max(2, Math.min(r || 0, w / 2, h / 2));
    // Tiles are drawn for a nominal radius and stretched while the shape morphs near it.
    if (!nominal || Math.abs(r - nominal) / nominal > .22) {
      nominal = Math.round(r);
      const set = tiles(nominal, Math.max(2, Math.round(nominal * o.bezel)), o.shape, o.depth, o.ior);
      for (const name of PIECES) pieces[name].setAttribute('href', set[name]);
    }
    const key = w.toFixed(1) + ',' + h.toFixed(1) + ',' + r.toFixed(1);
    if (key === last) return;
    last = key;
    const x2 = w - r, y2 = h - r, mw = w - 2 * r, mh = h - 2 * r;
    place('tl', 0, 0, r, r);
    place('tr', x2, 0, r, r);
    place('bl', 0, y2, r, r);
    place('br', x2, y2, r, r);
    place('t', r, 0, mw, r);
    place('b', r, y2, mw, r);
    place('l', 0, r, r, mh);
    place('r', x2, r, r, mh);
    // feDisplacementMap shifts by scale × (value − 0.5); a full-strength texel is ±127/255.
    for (const item of displacers) item.setAttribute('scale', (o.strength * r * 2 * item.factor).toFixed(2));
  };

  element.style.setProperty('--lg-url', 'url(#' + id + ')');
  element.classList.add('lens');
  if (o.frost) element.classList.add('lens-frost');
  lenses.add(api);
  if (!o.manual) {
    new ResizeObserver(() => api.update()).observe(element);
  }
  api.update();
  return api;
}
