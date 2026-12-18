// WebGL2 drawing for the Core engine, through three.js 0.187.0 (r187, MIT), vendored unmodified in
// ./vendor/three with its LICENSE. engine.js keeps the physics, the projection maths, the DOM labels
// and the hit testing; this module only draws, and falls back to engine.js's Canvas 2D path when
// WebGL2 is missing.
//
// Every vertex shader repeats Engine.project() from uniforms filled by Engine._basis() (not three's
// camera), so what is drawn stays pixel-aligned with the labels, callouts and CPU hit-testing.
//
//   world lines   static instanced segments, built once per scene; draw-in, fade, dashes, glow and
//                 hover highlight come from per-segment attributes and a time uniform
//   particles     instanced capsules; Engine._projectParticles() gives each streak on screen and
//                 its style bucket, and the streaks go up in one buffer per frame, bucket by bucket
//   the rest      flows, pulses, the bright heads of lines still drawing in, callout and rail
//                 leaders: small batches built on the CPU each frame
//
// Canvas 2D stroked each style group of lines as one path, so lines of one group never doubled up
// where they overlap (converging strands, shared route legs, a polyline's own joints). To match,
// every group (and every particle bucket) is drawn at its own depth with the depth test LESS: a
// fragment of a group is rejected where the group already covers the pixel as much or more, while the
// next group (nearer) still blends over it. A group's solid cores are drawn before its anti-aliased
// fringes, and a fringe's depth falls with its coverage, so a pixel keeps at least the best coverage
// any stroke of the group gives it.

import {
  WebGLRenderer, Scene, OrthographicCamera, Mesh, InstancedBufferGeometry, BufferAttribute, InstancedBufferAttribute,
  InstancedInterleavedBuffer, InterleavedBufferAttribute, RawShaderMaterial, Vector4, GLSL3, DoubleSide, BackSide, CustomBlending,
  AddEquation, OneFactor, OneMinusSrcAlphaFactor, LessDepth, StaticDrawUsage, DynamicDrawUsage, BufferGeometry,
} from './vendor/three/three.module.js';

// Per-segment flags (also read by the shaders).
const DASH = 1, SEGS = 2, CORE = 4, SCREEN = 8, SQUARE = 16, RING = 32, STATIC = 64, GLOW = 128, FADE = 256, EXACT = 512;
const STRIDE = 20; // floats per instance: p0 3, p1 3, seg 4, style 4, misc 2, extra 4
const PSTRIDE = 5; // floats per particle instance: tail x, y, head x, y (CSS px), bucket * 2 + core
const AQ = 12; // Canvas 2D's alpha steps (Engine's AQ)
// Depth layers, far to near: lines from 0, particle buckets from PBASE, per-frame strokes from DYN.
const LAYERS = 4096;
const PBASE = 1024;
const DYN = 2048;
const zOf = (layer) => 1 - (2 * (Math.min(layer, LAYERS - 1) + 1)) / (LAYERS + 1);
const PASSES = [CORE, 0]; // a stroke's solid cores, then its anti-aliased fringes
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
// Whole segments of a line: point pairs for `segs` lines, else polyline legs. A stray point left
// over (Canvas 2D skips it) must not shift the instance layout.
const segCount = (L) => Math.max(0, L.segs ? Math.floor(L.pts.length / 6) : Math.floor(L.pts.length / 3) - 1);

const PROJECT = /* glsl */ `
uniform vec4 uRot;  // cos yaw, sin yaw, cos tilt, sin tilt
uniform vec4 uLook; // look-at x, y, z, camera distance
uniform vec4 uView; // centre x, centre y, scale
uniform vec4 uPx;   // device px per CSS px (x, y), drawing buffer width, height
uniform vec4 uTime; // seconds since the line buffers were built, reduced motion
// Engine.project(): world point to CSS px, and depth.
vec3 project(vec3 p) {
  vec3 X = p - uLook.xyz;
  float x1 = X.x * uRot.x - X.z * uRot.y, z1 = X.x * uRot.y + X.z * uRot.x;
  float y2 = X.y * uRot.z + z1 * uRot.w, z2 = -X.y * uRot.w + z1 * uRot.z;
  float d = uLook.w + z2;
  float s = d > 0.05 ? (uLook.w / d) * uView.z : 0.0;
  return vec3(uView.x + x1 * s, uView.y - y2 * s, d);
}
vec4 clipOf(vec2 devicePx, float z) {
  return vec4(devicePx.x / uPx.z * 2.0 - 1.0, 1.0 - devicePx.y / uPx.w * 2.0, z, 1.0);
}
`;

// Coverage of a pixel (1 px box filter) by a band of half-width h, at distance d from its middle.
// Window depth of a fragment of a group at layer depth z: nearer as it covers more, within the layer.
const COVER = /* glsl */ `
float cover(float d, float h) { return clamp(min(d + 0.5, h) - max(d - 0.5, -h), 0.0, 1.0); }
float depthOf(float z, float cov) { return (z - ${(1.6 / (LAYERS + 1)).toFixed(10)} * cov) * 0.5 + 0.5; }
`;

const CAPSULE_VS = /* glsl */ `
precision highp float;
precision highp int;
${PROJECT}
in vec2 position; // quad corner: x 0 at the start, 1 at the end; y -1 or 1 across
in vec3 aP0;
in vec3 aP1;
in vec4 aSeg;   // along fraction at p0, at p1, line start (s), line duration (s)
in vec4 aStyle; // rgb, alpha
in vec2 aMisc;  // width (CSS px), flags
in vec4 aExtra; // depth layer, fade start (s), alpha added on hover, ring radius (CSS px)
in float aDash; // dash pattern position at p0 (CSS px along the line on screen, set per frame)
out vec2 vPos;
flat out vec4 vAB;    // ends in device px
flat out vec4 vCol;   // rgb, alpha
flat out vec4 vShape; // half width (device px), flags, dash pattern position at A (device px), unused
flat out vec2 vRZ;    // ring radius (device px), layer depth

void main() {
  int f = int(aMisc.y + 0.5);
  float t = uTime.x;
  bool hide = false;
  // Draw-in, as Engine._drawLines: the visible stretch of a line grows from 0 to r of its length.
  float u = 1.0;
  if ((f & ${STATIC}) == 0) {
    float r = uTime.y > 0.5 ? (t >= aSeg.z ? 1.0 : 0.0) : clamp((t - aSeg.z) / aSeg.w, 0.0, 1.0);
    if (r <= 0.0) hide = true;
    else if ((f & ${SEGS}) != 0) { if (aSeg.x >= r - 1e-6 * (aSeg.y - aSeg.x)) hide = true; }
    else if (r <= aSeg.x) hide = true;
    else if (aSeg.y - aSeg.x > 1e-9) u = clamp((r - aSeg.x) / (aSeg.y - aSeg.x), 0.0, 1.0);
  }
  // Alpha: fade-out, hover highlight, and Canvas 2D's twelve alpha steps.
  float alpha = aStyle.w;
  if ((f & ${EXACT}) == 0) {
    float fade = (f & ${FADE}) != 0 ? 1.0 - (t - aExtra.y) / 0.35 : 1.0;
    float a = clamp(aStyle.w * fade + aExtra.z, 0.0, 1.0);
    if (fade <= 0.0 || a < 0.01) hide = true;
    float aq = floor(a * 12.0 + 0.5);
    alpha = (f & ${GLOW}) != 0 ? max(1.0, floor(aq * 0.3 + 0.5)) / 12.0 : aq / 12.0;
  }
  if (alpha <= 0.0) hide = true;
  vec2 A, B;
  if ((f & ${SCREEN}) != 0) {
    A = aP0.xy;
    B = aP1.xy;
  } else {
    vec3 pa = project(aP0), pb = project(mix(aP0, aP1, u));
    if (pa.z <= 0.05 || pb.z <= 0.05) hide = true;
    A = pa.xy;
    B = pb.xy;
  }
  if (hide) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  A *= uPx.xy;
  B *= uPx.xy;
  float h = aMisc.x * 0.5 * uPx.x;
  vec2 corner;
  if ((f & (${SQUARE} | ${RING})) != 0) {
    float e = ((f & ${RING}) != 0 ? aExtra.w * uPx.x + h : h) + 1.5;
    corner = A + vec2(position.x * 2.0 - 1.0, position.y) * e;
  } else {
    vec2 d = B - A;
    float len = length(d);
    vec2 dir = len > 1e-4 ? d / len : vec2(1.0, 0.0);
    float e = h + 1.5;
    corner = (position.x < 0.5 ? A - dir * e : B + dir * e) + vec2(-dir.y, dir.x) * (position.y * e);
  }
  vPos = corner;
  vAB = vec4(A, B);
  vCol = vec4(aStyle.rgb, alpha);
  vShape = vec4(h, aMisc.y, aDash * uPx.x, 0.0);
  vRZ = vec2(aExtra.w * uPx.x, aExtra.x);
  gl_Position = clipOf(corner, aExtra.x);
}
`;

const CAPSULE_FS = /* glsl */ `
precision highp float;
precision highp int;
uniform vec4 uPx;
in vec2 vPos;
flat in vec4 vAB;
flat in vec4 vCol;
flat in vec4 vShape;
flat in vec2 vRZ;
out vec4 outColor;
${COVER}
void main() {
  int f = int(vShape.y + 0.5);
  float h = vShape.x;
  vec2 A = vAB.xy;
  float cov;
  if ((f & ${SQUARE}) != 0) {
    vec2 q = abs(vPos - A);
    cov = cover(q.x, h) * cover(q.y, h);
  } else if ((f & ${RING}) != 0) {
    cov = cover(abs(length(vPos - A) - vRZ.x), h);
  } else {
    vec2 ab = vAB.zw - A;
    float len = length(ab);
    vec2 dir = len > 1e-4 ? ab / len : vec2(1.0, 0.0);
    vec2 rel = vPos - A;
    float along = dot(rel, dir);
    float across = abs(rel.x * dir.y - rel.y * dir.x);
    float out_ = along < 0.0 ? -along : (along > len ? along - len : 0.0);
    if ((f & ${DASH}) != 0) {
      // Canvas 2D's [2, 5] CSS px dashes with round caps, counted along the line on screen from its
      // start, and clipped to this segment.
      float period = 7.0 * uPx.x, on = 2.0 * uPx.x;
      float k = floor((vShape.z + along) / period);
      out_ = 1e9;
      for (int c = -1; c <= 1; c++) {
        float s0 = (k + float(c)) * period - vShape.z;
        float s1 = min(s0 + on, len);
        s0 = max(s0, 0.0);
        if (s1 >= s0) out_ = min(out_, along < s0 ? s0 - along : (along > s1 ? along - s1 : 0.0));
      }
    }
    cov = out_ > 1e8 ? 0.0 : cover(length(vec2(out_, across)), h);
  }
  if ((f & ${CORE}) != 0) { if (cov < 0.999) discard; }
  else if (cov < 0.002) discard;
  gl_FragDepth = depthOf(vRZ.y, cov);
  float a = vCol.a * cov;
  outColor = vec4(vCol.rgb * a, a);
}
`;

// Engine._drawParticles strokes each bucket (colour, alpha step, size) as one path of round-capped
// streaks, added with 'lighter'. The streaks come in screen space from Engine._projectParticles().
const particleShaders = (tints) => [/* glsl */ `
precision highp float;
precision highp int;
uniform vec4 uPx;
uniform vec3 uTint[${tints}];
in vec2 position;
in vec4 aSeg;  // tail x, y, head x, y (CSS px)
in float aKey; // bucket * 2 + core
out vec2 vPos;
flat out vec4 vAB;
flat out vec4 vCol;
flat out vec3 vShape; // half width (device px), core, layer depth
void main() {
  int key = int(aKey + 0.5), b = key >> 1, qt = b >> 1;
  float h = ((b & 1) == 1 ? 2.1 : 1.25) * 0.5 * uPx.x;
  vec2 A = aSeg.xy * uPx.xy, B = aSeg.zw * uPx.xy, d = B - A;
  float len = length(d);
  vec2 dir = len > 1e-4 ? d / len : vec2(1.0, 0.0);
  float e = h + 1.5;
  vec2 corner = (position.x < 0.5 ? A - dir * e : B + dir * e) + vec2(-dir.y, dir.x) * (position.y * e);
  float z = 1.0 - 2.0 * float(min(${PBASE} + b, ${LAYERS - 1}) + 1) / ${LAYERS + 1}.0;
  vPos = corner;
  vAB = vec4(A, B);
  vCol = vec4(uTint[qt / ${AQ + 1}], float(qt % ${AQ + 1}) / ${AQ}.0);
  vShape = vec3(h, float(key & 1), z);
  gl_Position = vec4(corner.x / uPx.z * 2.0 - 1.0, 1.0 - corner.y / uPx.w * 2.0, z, 1.0);
}
`, /* glsl */ `
precision highp float;
in vec2 vPos;
flat in vec4 vAB;
flat in vec4 vCol;
flat in vec3 vShape;
out vec4 outColor;
${COVER}
void main() {
  vec2 A = vAB.xy, ab = vAB.zw - A;
  float l2 = dot(ab, ab);
  float u = l2 > 1e-8 ? clamp(dot(vPos - A, ab) / l2, 0.0, 1.0) : 0.0;
  float cov = cover(length(vPos - A - ab * u), vShape.x);
  if (vShape.y > 0.5) { if (cov < 0.999) discard; }
  else if (cov < 0.002) discard;
  gl_FragDepth = depthOf(vShape.z, cov);
  float a = vCol.a * cov;
  outColor = vec4(vCol.rgb * a, a);
}
`];

// Solid faces (Builder.fill): convex polygons in world space, opaque, each at the depth layer just
// under its object's lines. They are drawn first; every line farther back (a lower layer) is then
// hidden where a face covers it, and the faces turned away from the camera are culled. (The screen
// projection mirrors the world, so a face wound counter-clockwise from outside is culled as 'back'.)
const FILL_VS = /* glsl */ `
precision highp float;
${PROJECT}
in vec3 position; // world point
in vec4 aColor;   // rgb, alpha
in vec2 aFill;    // layer depth, start (s)
out vec4 vCol;
void main() {
  vec3 p = project(position);
  float a = aColor.a * (uTime.y > 0.5 ? 1.0 : clamp((uTime.x - aFill.y) / 0.35, 0.0, 1.0));
  if (p.z <= 0.05 || a <= 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vCol = vec4(0.0); return; }
  vCol = vec4(aColor.rgb * a, a);
  gl_Position = clipOf(p.xy * uPx.xy, aFill.x);
}
`;
const FILL_FS = /* glsl */ `
precision highp float;
in vec4 vCol;
out vec4 outColor;
void main() { outColor = vCol; }
`;

function material(uniforms, vertexShader, fragmentShader, { add = false, depth = true } = {}) {
  const dst = add ? OneFactor : OneMinusSrcAlphaFactor; // 'lighter' or source-over, premultiplied
  return new RawShaderMaterial({
    glslVersion: GLSL3, vertexShader, fragmentShader, uniforms,
    transparent: true, side: DoubleSide, forceSinglePass: true,
    depthTest: depth, depthWrite: depth, depthFunc: LessDepth,
    blending: CustomBlending, blendEquation: AddEquation, blendEquationAlpha: AddEquation,
    blendSrc: OneFactor, blendDst: dst, blendSrcAlpha: OneFactor, blendDstAlpha: dst,
  });
}

function quadGeometry() {
  // Each geometry gets its own quad: three frees attributes shared between geometries on dispose.
  const g = new InstancedBufferGeometry();
  g.setIndex(new BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1));
  g.setAttribute('position', new BufferAttribute(new Float32Array([0, -1, 0, 1, 1, 1, 1, -1]), 2));
  g.instanceCount = 0;
  return g;
}

/** A growable run of capsule instances drawn with one instanced draw call. Room for a typical
 *  scene is made up front, so a view switch only rewrites the instances it uses. */
class Batch {
  constructor(mat, usage, cap = 256) {
    this.usage = usage;
    this.n = 0;
    this.cap = 0;
    this.dashed = []; // dashed polylines: [line, first instance, segments], for the per-frame dash positions
    this.mesh = new Mesh(this._geometry(cap), mat);
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.visible = false;
  }

  _geometry(cap) {
    const data = new Float32Array(cap * STRIDE), dash = new Float32Array(cap);
    if (this.data) {
      data.set(this.data.subarray(0, this.n * STRIDE));
      dash.set(this.dash.subarray(0, this.n));
    }
    this.cap = cap;
    this.data = data;
    this.dash = dash;
    const buf = (this.buf = new InstancedInterleavedBuffer(data, STRIDE, 1));
    buf.setUsage(this.usage);
    const g = quadGeometry();
    g.setAttribute('aP0', new InterleavedBufferAttribute(buf, 3, 0));
    g.setAttribute('aP1', new InterleavedBufferAttribute(buf, 3, 3));
    g.setAttribute('aSeg', new InterleavedBufferAttribute(buf, 4, 6));
    g.setAttribute('aStyle', new InterleavedBufferAttribute(buf, 4, 10));
    g.setAttribute('aMisc', new InterleavedBufferAttribute(buf, 2, 14));
    g.setAttribute('aExtra', new InterleavedBufferAttribute(buf, 4, 16));
    // dash pattern positions: a separate buffer, as only they change per frame
    const da = (this.dashAttr = new InstancedBufferAttribute(dash, 1));
    da.setUsage(DynamicDrawUsage);
    g.setAttribute('aDash', da);
    return g;
  }

  /** Room for `more` instances after the current ones; returns the float offset to write at. */
  reserve(more) {
    const need = this.n + more;
    if (need > this.cap) {
      let cap = this.cap;
      while (cap < need) cap *= 2;
      const old = this.mesh.geometry;
      this.mesh.geometry = this._geometry(cap);
      old.dispose();
    }
    return this.n * STRIDE;
  }

  commit() {
    const n = this.n;
    this.mesh.geometry.instanceCount = n;
    this.mesh.visible = n > 0;
    if (!n) return;
    const range = this._range || (this._range = { start: 0, count: 0 });
    range.start = 0;
    range.count = n * STRIDE;
    this.buf.updateRanges.length = 0;
    this.buf.updateRanges.push(range);
    this.buf.needsUpdate = true;
  }
}

/** Probe for WebGL2 on the canvas. Null leaves the canvas free for Canvas 2D. */
export function webgl2(canvas) {
  try {
    return canvas.getContext('webgl2', {
      alpha: true, premultipliedAlpha: true, antialias: false, depth: true, stencil: false, preserveDrawingBuffer: false,
    });
  } catch {
    return null;
  }
}

export class GLView {
  /** Throws if the renderer or a shader fails; the caller then draws with Canvas 2D. */
  constructor(canvas, gl, { count, rgb }) {
    this.gl = gl;
    const r = (this.renderer = new WebGLRenderer({ canvas, context: gl, alpha: true, premultipliedAlpha: true, antialias: false, depth: true, stencil: false }));
    let broken = false;
    r.debug.onShaderError = () => { broken = true; };
    r.autoClear = true;
    r.sortObjects = false;
    r.setClearColor(0x000000, 0);
    this.rgb = rgb.map((c) => c.map((v) => v / 255));
    this.white = this.rgb[1];
    const scene = (this.scene = new Scene());
    scene.matrixAutoUpdate = false;
    scene.matrixWorldAutoUpdate = false;
    const camera = (this.camera = new OrthographicCamera());
    camera.matrixAutoUpdate = false;
    camera.matrixWorldAutoUpdate = false;
    const U = (this.U = {
      uRot: { value: new Vector4() }, uLook: { value: new Vector4() }, uView: { value: new Vector4() },
      uPx: { value: new Vector4(1, 1, 1, 1) }, uTime: { value: new Vector4() },
    });
    const over = material(U, CAPSULE_VS, CAPSULE_FS);
    const add = material(U, CAPSULE_VS, CAPSULE_FS, { add: true });
    const flat = material(U, CAPSULE_VS, CAPSULE_FS, { depth: false });
    // Draw order is Canvas 2D's: lines (the last scene's fading first), heads of lines still drawing,
    // particles, flows and pulses, then leaders.
    this._fillMesh(U);
    this.fadeLines = new Batch(over, StaticDrawUsage, 8192);
    this.lines = new Batch(over, StaticDrawUsage, 8192);
    this.heads = new Batch(flat, DynamicDrawUsage, 512);
    this.flows = new Batch(add, DynamicDrawUsage, 2048);
    this.leaders = new Batch(over, DynamicDrawUsage, 256);
    this._particles(count, U, rgb);
    scene.add(this.fMesh);
    for (const b of [this.fadeLines, this.lines, this.heads]) scene.add(b.mesh);
    scene.add(this.pMesh);
    for (const b of [this.flows, this.leaders]) scene.add(b.mesh);
    this.base = 0;
    this._dirty = false;
    this.fadeEnd = -Infinity;
    this.drawEnd = -Infinity;
    this.layer = DYN;
    this.ordSig = '';
    this._pt = new Float64Array(3);
    this._flow = this._flow.bind(this);
    this._poly = this._poly.bind(this);
    this._ring = this._ring.bind(this);
    // Compile now, so a driver that rejects the shaders falls back before anything is shown.
    this.pMesh.visible = true;
    r.render(scene, camera);
    this.pMesh.visible = false;
    this.fMesh.visible = true;
    r.render(scene, camera);
    this.fMesh.visible = false;
    for (const b of [this.fadeLines, this.lines, this.heads, this.flows, this.leaders]) {
      b.mesh.visible = true;
      r.render(scene, camera);
      b.mesh.visible = false;
    }
    if (broken || gl.isContextLost()) {
      r.dispose();
      throw new Error('WebGL shaders did not compile');
    }
  }

  _particles(N, U, rgb) {
    const g = quadGeometry();
    // every visible particle twice: its solid core, then its fringe (see the note at the top)
    const data = (this.pData = new Float32Array(2 * N * PSTRIDE));
    const buf = (this.pBuf = new InstancedInterleavedBuffer(data, PSTRIDE, 1));
    buf.setUsage(DynamicDrawUsage);
    g.setAttribute('aSeg', new InterleavedBufferAttribute(buf, 4, 0));
    g.setAttribute('aKey', new InterleavedBufferAttribute(buf, 1, 4));
    g.instanceCount = 0;
    this._pRange = { start: 0, count: 0 };
    const [vs, fs] = particleShaders(rgb.length);
    const uniforms = { ...U, uTint: { value: new Float32Array(rgb.flat().map((v) => v / 255)) } };
    const m = (this.pMesh = new Mesh(g, material(uniforms, vs, fs, { add: true })));
    m.frustumCulled = false;
    m.matrixAutoUpdate = false;
    m.visible = false;
  }

  _fillMesh(U) {
    const m = (this.fMesh = new Mesh(this._fillGeometry(1536), new RawShaderMaterial({
      glslVersion: GLSL3, vertexShader: FILL_VS, fragmentShader: FILL_FS, uniforms: U,
      transparent: true, side: BackSide, forceSinglePass: true, depthTest: true, depthWrite: true, depthFunc: LessDepth,
      blending: CustomBlending, blendEquation: AddEquation, blendEquationAlpha: AddEquation,
      blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor, blendSrcAlpha: OneFactor, blendDstAlpha: OneMinusSrcAlphaFactor,
    })));
    m.frustumCulled = false;
    m.matrixAutoUpdate = false;
    m.visible = false;
  }

  _fillGeometry(cap) {
    this.fCap = cap;
    this.fPos = new Float32Array(cap * 3);
    this.fCol = new Float32Array(cap * 4);
    this.fAt = new Float32Array(cap * 2);
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(this.fPos, 3));
    g.setAttribute('aColor', new BufferAttribute(this.fCol, 4));
    g.setAttribute('aFill', new BufferAttribute(this.fAt, 2));
    g.setDrawRange(0, 0);
    return g;
  }

  /** The scene's solid faces, each fan-triangulated, at the depth layer of its object. */
  _buildFills(e, layerOf) {
    const list = e.fills || [];
    let n = 0;
    for (const F of list) n += 3 * Math.max(0, F.pts.length / 3 - 2);
    if (n > this.fCap) {
      let cap = this.fCap;
      while (cap < n) cap *= 2;
      const old = this.fMesh.geometry;
      this.fMesh.geometry = this._fillGeometry(cap);
      old.dispose();
    }
    const P = this.fPos, C = this.fCol, A = this.fAt;
    let v = 0;
    for (const F of list) {
      const pts = F.pts, k = pts.length / 3, z = zOf(layerOf(F.obj)), start = (F.start ?? 0) - this.base;
      const c = F.rgb || [12, 16, 22], a = F.alpha ?? 1;
      for (let j = 1; j < k - 1; j++) {
        for (const i of [0, j, j + 1]) {
          P[3 * v] = pts[3 * i]; P[3 * v + 1] = pts[3 * i + 1]; P[3 * v + 2] = pts[3 * i + 2];
          C[4 * v] = c[0] / 255; C[4 * v + 1] = c[1] / 255; C[4 * v + 2] = c[2] / 255; C[4 * v + 3] = a;
          A[2 * v] = z; A[2 * v + 1] = start;
          v++;
        }
      }
    }
    const g = this.fMesh.geometry;
    g.setDrawRange(0, v);
    for (const name of ['position', 'aColor', 'aFill']) {
      const at = g.getAttribute(name);
      at.clearUpdateRanges();
      at.addUpdateRange(0, v * at.itemSize);
      at.needsUpdate = true;
    }
    this.fMesh.visible = v > 0;
  }

  /** Objects (a block and everything on it) are drawn back to front from where the camera is now. */
  _orders(e) {
    const objs = e.objects, ids = objs ? Object.keys(objs) : [];
    const map = new Map(), vis = new Map();
    const p = this._op || (this._op = new Float32Array(4));
    // Which side faces look at the camera, at a point: +x 1, -x 2, +z 4, -z 8. An edge drawn with
    // `faces` shows only while one of the faces it bounds does, so a solid box hides its back edges.
    const sides = (x, y, z) => {
      const d0 = e.project(x, y, z, p)[2], dx = e.project(x + 0.01, y, z, p)[2] - d0, dz = e.project(x, y, z + 0.01, p)[2] - d0;
      return (dx < 0 ? 1 : 2) | (dz < 0 ? 4 : 8);
    };
    vis.set(null, sides(0, 0, 0));
    if (!ids.length) return { map, vis, sig: String(vis.get(null)) };
    const depth = ids.map((id) => { const o = objs[id]; vis.set(id, sides(o[0], o[1], o[2])); e.project(o[0], o[1], o[2], p); return [id, p[2]]; });
    depth.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    depth.forEach(([id], i) => map.set(id, i + 1));
    return { map, vis, sig: depth.map((d) => d[0] + vis.get(d[0])).join('|') + vis.get(null) };
  }

  /** Engine._drawParticles' streaks, bucket by bucket: a bucket's cores, then its fringes. */
  _drawParticles(e) {
    const starts = e._projectParticles();
    const { order, counts, sx0, sy0, sx1, sy1 } = e, d = this.pData;
    let o = 0;
    for (let b = 0, nb = counts.length - 1; b < nb; b++) {
      const c = counts[b];
      if (!c) continue;
      const s = starts[b], end = s + c;
      for (let key = 2 * b + 1; key >= 2 * b; key--) {
        for (let j = s; j < end; j++, o += PSTRIDE) {
          const i = order[j];
          d[o] = sx0[i]; d[o + 1] = sy0[i]; d[o + 2] = sx1[i]; d[o + 3] = sy1[i]; d[o + 4] = key;
        }
      }
    }
    const g = this.pMesh.geometry, n = o / PSTRIDE;
    g.instanceCount = n;
    this.pMesh.visible = n > 0;
    if (!n) return;
    const range = this._pRange, buf = this.pBuf;
    range.count = o;
    buf.updateRanges.length = 0;
    buf.updateRanges.push(range);
    buf.needsUpdate = true;
  }

  resize(W, H, dpr) {
    const r = this.renderer;
    r.setPixelRatio(dpr);
    r.setSize(W, H, false);
    const c = r.domElement;
    this.U.uPx.value.set(c.width / W, c.height / H, c.width, c.height);
  }

  // ---- per scene ----------------------------------------------------------------------
  /** A new scene: its line buffers are built on the next frame. */
  setScene(e) {
    this._dirty = true;
  }

  /** Static segment buffers for the scene's lines and the last scene's lines still fading out.
   *  Rebuilt on a new scene and when the hovered or selected lines change, never per frame. */
  buildLines(e) {
    const t = e.t;
    this.base = t;
    e.fading = e.fading.filter((L) => t - L.fadeFrom < 0.35);
    const hover = e.hover?.id, selected = e.selected;
    const { map, vis, sig } = this._orders(e);
    this.ordSig = sig;
    const ordOf = (obj) => (obj != null && map.has(obj) ? map.get(obj) : 0);
    this._vis = vis;
    let layer = this._fill(this.fadeLines, e.fading, true, 0, hover, selected, null);
    const fillLayer = new Map();
    // Every order that has faces gets a layer for them, just under its own lines.
    const orders = new Set([0, ...(e.fills || []).map((F) => ordOf(F.obj))]);
    layer = this._fill(this.lines, e.lines, false, layer, hover, selected, ordOf, orders, fillLayer);
    this._buildFills(e, (obj) => fillLayer.get(ordOf(obj)) ?? 0);
    let fadeEnd = -Infinity, drawEnd = -Infinity;
    for (const L of e.fading) {
      fadeEnd = Math.max(fadeEnd, L.fadeFrom + 0.35);
      if (!L.segs) drawEnd = Math.max(drawEnd, L.start + L.dur);
    }
    for (const L of e.lines) if (!L.segs) drawEnd = Math.max(drawEnd, L.start + L.dur);
    this.fadeEnd = fadeEnd;
    this.drawEnd = drawEnd;
  }

  _fill(batch, list, fading, layer, hover, selected, ordOf, orders, fillLayer) {
    // Group as Engine._drawLines does: tint, alpha step, width, glow and dash, in first-seen order;
    // and by object, drawn back to front, each object's faces on the layer before its lines.
    const groups = new Map();
    let total = 0;
    const vis = this._vis;
    for (const L of list) {
      // an edge of a face turned away from the camera is behind its own solid
      if (L.faces && !fading && vis && !(L.faces & (vis.get(L.obj ?? null) ?? vis.get(null)))) continue;
      const on = L.hit && (L.hit === hover || selected.has(L.hit));
      const mul = L.alpha * (on ? 1.9 : 1), add = on ? 0.12 : 0;
      const a = clamp(mul + add, 0, 1);
      if (a < 0.01) continue;
      const ord = ordOf ? ordOf(L.obj) : 0;
      const key = `${ord}|${L.tint}|${Math.round(a * 12)}|${L.width}|${L.glow ? 1 : 0}|${L.dash ? 1 : 0}|${fading ? L.fadeFrom : ''}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { ord, glow: !!L.glow, list: [] }));
      g.list.push({ L, mul, add });
      total += segCount(L) * 2 * (L.glow ? 2 : 1);
    }
    batch.n = 0;
    batch.dashed.length = 0;
    batch.reserve(total);
    const sorted = [...groups.values()];
    if (ordOf) {
      sorted.sort((p, q) => p.ord - q.ord);
      for (const g of sorted) orders?.add(g.ord);
    }
    const ords = orders ? [...orders].sort((p, q) => p - q) : [];
    let gi = 0;
    if (fillLayer) this.underLayer = null;
    for (let oi = 0; oi <= ords.length; oi++) {
      const ord = oi < ords.length ? ords[oi] : Infinity;
      // the groups of lower orders first, then this order's faces
      while (gi < sorted.length && (!ordOf || sorted[gi].ord < ord)) {
        const g = sorted[gi++];
        for (let pass = g.glow ? 0 : 1; pass < 2; pass++) {
          const glow = pass === 0, z = zOf(Math.min(layer++, PBASE - 1));
          for (const core of PASSES) for (const item of g.list) this._putLine(batch, item, glow, core, z, fading);
        }
      }
      // Light on the floor runs just above the floor's own lines and under every solid: a box in
      // front of a trace hides the light on it too.
      if (fillLayer && ord > 0 && ord !== Infinity && this.underLayer == null) { this.underLayer = Math.min(layer, PBASE - 2); layer += 2; }
      if (oi < ords.length && fillLayer) fillLayer.set(ord, Math.min(layer++, PBASE - 1));
    }
    batch.commit();
    return layer;
  }

  _putLine(batch, { L, mul, add }, glow, core, z, fading) {
    const c = this.rgb[L.tint] || this.rgb[0], pts = L.pts, base = this.base;
    const flags = (L.dash ? DASH : 0) | (L.segs ? SEGS : 0) | (glow ? GLOW : 0) | (fading ? FADE : 0) | core;
    const width = L.width * (glow ? 4.5 : 1), start = L.start - base, dur = L.dur, fadeFrom = fading ? L.fadeFrom - base : 0;
    const d = batch.data;
    const count = segCount(L);
    let o = batch.n * STRIDE;
    for (let j = 0; j < count; j++, o += STRIDE) {
      let i0, a0, a1;
      if (L.segs) {
        // Draw-in shows pair j once j < r * total, as Engine._trace does (total may be fractional).
        i0 = 6 * j;
        a0 = j / L.total; a1 = (j + 1) / L.total;
      } else {
        i0 = 3 * j;
        a0 = L.cum[j] / L.total; a1 = L.cum[j + 1] / L.total;
      }
      const i1 = i0 + 3;
      d[o] = pts[i0]; d[o + 1] = pts[i0 + 1]; d[o + 2] = pts[i0 + 2];
      d[o + 3] = pts[i1]; d[o + 4] = pts[i1 + 1]; d[o + 5] = pts[i1 + 2];
      d[o + 6] = a0; d[o + 7] = a1; d[o + 8] = start; d[o + 9] = dur;
      d[o + 10] = c[0]; d[o + 11] = c[1]; d[o + 12] = c[2]; d[o + 13] = mul;
      d[o + 14] = width; d[o + 15] = flags;
      d[o + 16] = z; d[o + 17] = fadeFrom; d[o + 18] = add; d[o + 19] = 0;
    }
    // a pair of `segs` starts its own dash pattern; a polyline's is counted per frame (_dashes)
    if (L.dash) {
      batch.dash.fill(0, batch.n, batch.n + count);
      batch.dashAttr.needsUpdate = true;
      if (!L.segs) batch.dashed.push([L, batch.n, count]);
    }
    batch.n += count;
  }

  // ---- per frame ------------------------------------------------------------------------
  frame(e) {
    const B = e.B, U = this.U, t = e.t;
    U.uRot.value.set(B.cy, B.sy, B.ct, B.st);
    U.uLook.value.set(B.lx, B.ly, B.lz, B.dist);
    U.uView.value.set(B.cx, B.cyS, B.scale, 0);
    if (!this._dirty && e.objects && (this._ordAt = (this._ordAt || 0) + 1) % 4 === 0 && this._orders(e).sig !== this.ordSig) this._dirty = true;
    if (this._dirty || e._hlDirty) {
      this._dirty = e._hlDirty = false;
      this.buildLines(e);
    }
    U.uTime.value.set(t - this.base, e.reduced ? 1 : 0, 0, 0);
    if (this.fadeLines.n && t >= this.fadeEnd) {
      e.fading.length = 0;
      this.fadeLines.n = 0;
      this.fadeLines.commit();
    }
    this._dashes(e, this.fadeLines);
    this._dashes(e, this.lines);
    this._heads(e);
    this._drawParticles(e);
    // flows and pulses, then leaders: one depth layer per stroke, so a stroke never doubles up
    this.layer = DYN;
    this.flows.n = 0;
    e._flows(this._flow);
    this.flows.commit();
    this.leaders.n = 0;
    e._leaders(this._poly, this._ring);
    this.leaders.commit();
    this.renderer.render(this.scene, this.camera);
    // Hand the frame to the GPU now: WebKit blocks before showing it until the GPU has taken it,
    // and the physics, labels and layout that follow can overlap that.
    this.gl.flush();
  }

  /** Where each dashed polyline's segments start along it on screen this frame: Canvas 2D lays the
   *  dash pattern along the stroked path from its start, so it follows the projection. */
  _dashes(e, b) {
    const list = b.dashed;
    if (!list.length || !b.n) return;
    const arr = b.dash, p = this._pp || (this._pp = new Float32Array(4));
    for (let k = 0; k < list.length; k++) {
      const item = list[k], pts = item[0].pts, at = item[1], count = item[2];
      e.project(pts[0], pts[1], pts[2], p);
      let x = p[0], y = p[1], acc = 0;
      arr[at] = 0;
      for (let j = 1; j < count; j++) {
        e.project(pts[3 * j], pts[3 * j + 1], pts[3 * j + 2], p);
        acc += Math.hypot(p[0] - x, p[1] - y);
        x = p[0]; y = p[1];
        arr[at + j] = acc;
      }
    }
    b.dashAttr.needsUpdate = true; // the whole (small) array
  }

  /** One instance that ignores draw-in and fade: world or screen segment, square or ring. */
  _put(b, x0, y0, z0, x1, y1, z1, c, alpha, width, flags, z, radius) {
    const o = b.reserve(1), d = b.data;
    d[o] = x0; d[o + 1] = y0; d[o + 2] = z0; d[o + 3] = x1; d[o + 4] = y1; d[o + 5] = z1;
    d[o + 6] = 0; d[o + 7] = 1; d[o + 8] = 0; d[o + 9] = 1;
    d[o + 10] = c[0]; d[o + 11] = c[1]; d[o + 12] = c[2]; d[o + 13] = alpha;
    d[o + 14] = width; d[o + 15] = flags | STATIC | EXACT;
    d[o + 16] = z; d[o + 17] = 0; d[o + 18] = 0; d[o + 19] = radius;
    b.n++;
  }

  /** The bright tip of every line still drawing itself in (Engine._drawLines' heads). */
  _heads(e) {
    const b = this.heads, t = e.t;
    b.n = 0;
    if (!e.reduced && t < this.drawEnd) {
      for (const L of e.fading) {
        const fade = 1 - (t - L.fadeFrom) / 0.35;
        if (fade > 0) this._head(e, L, fade);
      }
      for (const L of e.lines) this._head(e, L, 1);
    }
    b.commit();
  }

  _head(e, L, fade) {
    if (L.segs) return;
    const r = clamp((e.t - L.start) / L.dur, 0, 1);
    if (r <= 0 || r >= 1) return;
    const on = L.hit && (L.hit === e.hover?.id || e.selected.has(L.hit));
    if (clamp(L.alpha * fade * (on ? 1.9 : 1) + (on ? 0.12 : 0), 0, 1) < 0.01) return;
    const p = this._at(L, r);
    this._put(this.heads, p[0], p[1], p[2], p[0], p[1], p[2], this.white, 0.9, 2.4, SQUARE, 0, 0);
  }

  /** World point at fraction r along a prepared path (Engine._pointAt without the projection). */
  _at(L, r) {
    const pts = L.pts, cum = L.cum, s = r * L.total, n = pts.length / 3, p = this._pt;
    for (let i = 0; i < n - 1; i++) {
      if (cum[i + 1] >= s || i === n - 2) {
        const u = clamp((s - cum[i]) / (cum[i + 1] - cum[i] || 1e-6), 0, 1), k = 3 * i;
        p[0] = pts[k] + (pts[k + 3] - pts[k]) * u;
        p[1] = pts[k + 1] + (pts[k + 4] - pts[k + 1]) * u;
        p[2] = pts[k + 2] + (pts[k + 5] - pts[k + 2]) * u;
        return p;
      }
    }
    p[0] = pts[0]; p[1] = pts[1]; p[2] = pts[2];
    return p;
  }

  /** A flow or pulse at phase u (Engine._flows): the stretch [u - len, u] of its path, and a
   *  white point at its front. */
  _flow(F, u, len) {
    const a = clamp(u - len, 0, 1), b = clamp(u, 0, 1);
    if (b <= a) return;
    const c = this.rgb[F.tint] || this.rgb[0], alpha = Math.round(12 * (F.alpha ?? 0.85)) / 12, width = F.width ?? 1.6;
    // a flow on the floor (no object of its own) goes under the solids; the rest stay on top
    const under = F.obj == null && this.underLayer != null;
    const z = zOf(under ? this.underLayer : this.layer++);
    this._trace(F, a, b, c, alpha, width, z, CORE);
    this._trace(F, a, b, c, alpha, width, z, 0);
    if (u <= 1) {
      const p = this._at(F, b);
      this._put(this.flows, p[0], p[1], p[2], p[0], p[1], p[2], this.white, 1, 2.6, SQUARE, zOf(under ? this.underLayer + 1 : this.layer++), 0);
    }
  }

  /** Segments of the stretch of a path between fractions a and b (Engine._trace, in world space). */
  _trace(F, a, b, c, alpha, width, z, core) {
    const pts = F.pts, cum = F.cum, n = pts.length / 3, s0 = a * F.total, s1 = b * F.total;
    let x = 0, y = 0, w = 0, started = false;
    for (let i = 0; i < n - 1; i++) {
      const c0 = cum[i], c1 = cum[i + 1];
      if (c1 < s0) continue;
      if (c0 > s1) break;
      const seg = c1 - c0 || 1e-6, k = 3 * i;
      if (!started) {
        const u = clamp((s0 - c0) / seg, 0, 1);
        x = pts[k] + (pts[k + 3] - pts[k]) * u; y = pts[k + 1] + (pts[k + 4] - pts[k + 1]) * u; w = pts[k + 2] + (pts[k + 5] - pts[k + 2]) * u;
        started = true;
      }
      const u = clamp((s1 - c0) / seg, 0, 1);
      const x1 = pts[k] + (pts[k + 3] - pts[k]) * u, y1 = pts[k + 1] + (pts[k + 4] - pts[k + 1]) * u, w1 = pts[k + 2] + (pts[k + 5] - pts[k + 2]) * u;
      this._put(this.flows, x, y, w, x1, y1, w1, c, alpha, width, core, z, 0);
      x = x1; y = y1; w = w1;
      if (u < 1) break;
    }
  }

  /** A leader polyline in CSS px (Engine._leaders). */
  _poly(pts, n, tint, alpha) {
    const c = this.rgb[tint] || this.rgb[1], z = zOf(this.layer++);
    for (const core of PASSES) {
      for (let k = 0; k < n - 1; k++) {
        this._put(this.leaders, pts[2 * k], pts[2 * k + 1], 0, pts[2 * k + 2], pts[2 * k + 3], 0, c, alpha, 0.9, SCREEN | core, z, 0);
      }
    }
  }

  /** The ring at a callout's anchor. */
  _ring(x, y, tint, alpha) {
    const c = this.rgb[tint] || this.rgb[1];
    this._put(this.leaders, x, y, 0, x, y, 0, c, alpha, 0.9, SCREEN | RING, zOf(this.layer++), 3.6);
  }

  dispose() {
    this.renderer.dispose();
  }
}
