import * as THREE from 'three';
import { gsap } from 'gsap';
import { output } from './render.js';
import { studio } from './materials.js';
import { atmosphere } from './atmosphere.js';
import { armour } from './shell.js';
import { interior, makeBeads } from './interior.js';
import { interfaceFor } from './ui.js';
import { choreography } from './motion.js';
import { DEG, TAU } from './geometry.js';

const params = new URLSearchParams(location.search);
const still = params.get('still') === '1';
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
let seed = 0x32d4bf;
function random() {
  seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
  return seed / 4294967296;
}
const lab = window.__lab = { ready: false };
const fleet = await (await fetch('/static/lab/data/fleet.json')).json();
const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(30, 1, 0.05, 40);
const screen = output(scene, camera);
const canvas = screen.renderer.domElement;
const root = new THREE.Group(), axis = new THREE.Group(), shell = new THREE.Group();
scene.add(root);
root.add(axis);
axis.add(shell);
scene.fog = new THREE.Fog(0x11171e, 7, 11);
studio(screen.renderer, scene);

const rng = still ? random : Math.random;
const air = atmosphere(scene, rng);
const machine = armour(shell, fleet.projects, rng);
const engine = interior(root, shell);
const ui = interfaceFor(fleet, machine.sectors);
const beads = makeBeads(engine.rings, fleet.projects, ui.beadLabel);
const controls = choreography(machine, beads, ui, still, reduced);
const { rig } = controls;
lab.open = id => controls.open(id);
lab.close = controls.close;
lab.replayIntro = () => controls.replayIntro();
lab.stats = screen.stats;

const pointer = new THREE.Vector2(), aim = new THREE.Vector2(), parallax = new THREE.Vector2();
const ray = new THREE.Raycaster(), hits = [];
const surface = new THREE.Sphere(new THREE.Vector3(), 1), local = new THREE.Vector3();
let pressing = false, dragged = false, downX, downY, downAngle, savedSector;
function hit(event) {
  pointer.set(2 * event.clientX / screen.width - 1, 1 - 2 * event.clientY / screen.height);
  ray.setFromCamera(pointer, camera);
  hits.length = 0;
  ray.intersectObjects(machine.plates, true, hits);
  if (hits.length && hits[0].distance <= camera.position.length()) {
    return hits[0].object.userData.sector;
  }
  // A lifted edge can reveal a sliver of the far side. A click in that
  // sliver belongs to the front sector, just like a click on its guide.
  if (rig.selected || !ray.ray.intersectSphere(surface, local)) return null;
  shell.worldToLocal(local);
  if (Math.abs(local.y) > 0.9) return null;
  const count = machine.sectors.length;
  const index = Math.round(-Math.atan2(local.x, local.z) * count / TAU);
  return machine.sectors[(index + count) % count];
}
function hover(sector) {
  controls.hover(sector);
  canvas.style.cursor = rig.hovered ? 'pointer' : '';
}
function orbit(angle) {
  hover(null);
  gsap.to(rig, {
    yaw: THREE.MathUtils.clamp(angle, machine.home - 2.47, machine.home + 2.47),
    duration: reduced.matches ? 0.08 : 0.33, ease: 'power3.out', overwrite: 'auto'
  });
}
canvas.addEventListener('pointermove', event => {
  if (rig.intro || rig.selected) return;
  if (pressing && Math.hypot(event.clientX - downX, event.clientY - downY) > 5) dragged = true;
  if (dragged) {
    orbit(downAngle + (event.clientX - downX) * 4 / screen.height);
    canvas.style.cursor = 'grabbing';
    return;
  }
  if (event.pointerType === 'touch') return;
  hover(hit(event));
  if (!still) aim.copy(pointer);
});
canvas.addEventListener('pointerdown', event => {
  if (event.button !== 0 || rig.intro || !event.isPrimary) return;
  downX = event.clientX;
  downY = event.clientY;
  downAngle = rig.yaw;
  savedSector = hit(event);
  pressing = true;
  canvas.setPointerCapture(event.pointerId);
});
function release() {
  pressing = dragged = false;
  hover(null);
}
canvas.addEventListener('pointerup', event => {
  if (!pressing || !event.isPrimary) return;
  if (!dragged && !rig.intro) {
    if (!rig.selected && savedSector) controls.open(savedSector.project.id);
    else if (rig.selected && !savedSector) controls.close();
  }
  release();
});
canvas.addEventListener('pointercancel', release);
canvas.addEventListener('pointerleave', () => {
  aim.set(0, 0);
  if (!pressing) hover(null);
});
for (const sector of machine.sectors) {
  const button = sector.label.content;
  button.addEventListener('pointerenter', () => hover(sector));
  button.addEventListener('pointerleave', () => hover(null));
  button.addEventListener('focus', () => hover(sector));
  button.addEventListener('blur', () => hover(null));
  button.addEventListener('click', () => controls.open(sector.project.id));
}
ui.back.addEventListener('click', controls.close);
window.addEventListener('keydown', event => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  switch (event.key.toLowerCase()) {
    case 'escape': controls.close(); break;
    case 'f': screen.badge.classList.toggle('off'); break;
    case 'l': controls.replayIntro(); break;
    case 'arrowright':
    case 'arrowleft':
      if (!rig.intro && !rig.selected) {
        orbit(rig.yaw + (event.key === 'ArrowRight' ? 1 : -1) * TAU / machine.sectors.length);
      }
  }
});

function frameCamera(time, dt) {
  const w = screen.width, h = screen.height, f = rig.focus;
  const mobile = w <= 700, short = h < 560;
  const amount = (reduced.matches ? 0.14 : 1) * (1 - 0.85 * f);
  parallax.lerp(aim, 1 - Math.exp(-dt * 4.3));
  const yaw = amount * (Math.sin(time * 0.23) * 0.034 + parallax.x * 0.067);
  const elevation = DEG * 12 + amount * (Math.cos(time * 0.19) * 0.019 + parallax.y * 0.035);
  const panelWidth = w <= 1000 ? w * 0.37 + 32 : 360 + Math.min(128, w * 0.068);
  const size = mobile ? Math.min(0.40, 0.75 * w / h) : Math.min(short ? 0.49 : 0.52, 0.48 * w / h);
  const fit = mobile ? Math.min(0.28, 0.52 * w / h) : Math.min(size, (w - panelWidth) * 0.66 / h);
  const diameter = size + (fit - size) * f;
  const unit = 1 / (diameter * Math.tan(15 * DEG));
  const distance = Math.sqrt(unit * unit + 1) * (1 - 0.22 * f);
  camera.position.set(0, Math.sin(elevation) * distance, Math.cos(elevation) * distance);
  camera.rotation.x = -elevation;
  camera.fov = 30 - f * 0.7;
  camera.updateProjectionMatrix();
  camera.projectionMatrix.elements[8] = mobile ? 0 : f * panelWidth / w;
  camera.projectionMatrix.elements[9] = mobile ? -0.13 - 0.26 * f : -0.08 + 0.08 * f;
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
  scene.fog.near = distance - 0.2;
  scene.fog.far = distance + 3.5;
  axis.rotation.x = -elevation * f;
  shell.rotation.y = rig.yaw + yaw;
  return elevation;
}

let previous = 0, time = still ? 4 : 0;
function frame(now) {
  const started = performance.now();
  const delta = previous ? now - previous : 0;
  const dt = Math.min(0.06, delta * 0.001);
  previous = now;
  if (!still) time += dt * (reduced.matches ? 0.22 : 1);
  const pulse = 1 - 0.23 * Math.cos(time * TAU / 1.6);
  const breath = 1 + 0.06 * Math.sin(time * TAU * 0.22);
  const elevation = frameCamera(time, dt);
  machine.update(time, pulse, rig);
  engine.update(time, rig, elevation, breath);
  beads.update(rig.active, time, pulse);
  air(time, camera, rig, screen.ratio, breath);
  screen.begin();
  screen.draw(delta, started);
  ui.update(camera, screen.width, screen.height, rig.focus, rig.active);
  lab.ready = true;
}

function visibility() {
  previous = 0;
  screen.reset();
  gsap.globalTimeline.paused(document.hidden);
  screen.renderer.setAnimationLoop(document.hidden ? null : frame);
}
window.addEventListener('resize', screen.resize);
document.addEventListener('visibilitychange', visibility);
controls.start(params.get('open'));
visibility();
