import * as THREE from 'three';
import { DEG, TAU, irisGeometry } from './geometry.js';
import { light, plasma } from './materials.js';

function torus(parent, radius, tube, material, y) {
  const object = new THREE.Mesh(new THREE.TorusGeometry(radius, tube, 12, 160), material);
  if (y !== undefined) {
    object.rotation.x = Math.PI / 2;
    object.position.y = y;
  }
  parent.add(object);
  return object;
}

function collars(parent, steel) {
  const dark = new THREE.MeshStandardMaterial({
    color: 0x343941, metalness: 1, roughness: 0.34
  });
  const emitter = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.018, 1.6, 1.38) });
  function collar(points, mat) {
    const path = points.map(([x, y]) => new THREE.Vector2(x, y));
    const mesh = new THREE.Mesh(new THREE.LatheGeometry(path, 128), mat);
    parent.add(mesh);
  }
  collar([[0.36, 0.831], [0.44, 0.853], [0.469, 0.878], [0.469, 0.887],
    [0.457, 0.897], [0.42, 0.911], [0.409, 0.911], [0.404, 0.905], [0.404, 0.872]], dark);
  torus(parent, 0.455, 0.005, steel, 0.899);
  torus(parent, 0.41, 0.006, steel, 0.909);
  torus(parent, 0.09, 0.007, emitter, 0.918);
  collar([[0.12, -0.91], [0.15, -0.942], [0.214, -0.942], [0.229, -0.938],
    [0.357, -0.944], [0.464, -0.886], [0.464, -0.874], [0.38, -0.853]], dark);
  torus(parent, 0.404, 0.006, steel, -0.91);
  torus(parent, 0.358, 0.007, emitter, -0.946);
  torus(parent, 0.201, 0.005, steel, -0.941);
  const blades = steel.clone();
  blades.envMapIntensity = 0.07;
  const vanes = new THREE.InstancedMesh(irisGeometry(), blades, 24);
  const rotation = new THREE.Matrix4();
  for (let i = 0; i < 24; i++) vanes.setMatrixAt(i, rotation.makeRotationY(i * TAU / 24));
  parent.add(vanes);
  return vanes;
}

function gyro(parent, steel, radius, tilt, roll, speed) {
  const mount = new THREE.Group();
  parent.add(mount);
  const wheel = torus(mount, radius, 0.008, steel);
  const ticks = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), steel, 96);
  const stamp = new THREE.Object3D();
  for (let i = 0; i < 96; i++) {
    const angle = TAU * i / 96;
    const major = i % 8 === 0;
    const size = major ? 0.023 : 0.012;
    const r = radius - 0.005 - size / 2;
    stamp.position.set(Math.cos(angle) * r, Math.sin(angle) * r, 0);
    stamp.rotation.z = angle;
    stamp.scale.set(size, major ? 0.005 : 0.003, 0.004);
    stamp.updateMatrix();
    ticks.setMatrixAt(i, stamp.matrix);
  }
  wheel.add(ticks);
  return { mount, wheel, radius, tilt, roll, speed };
}

export function interior(root, shell) {
  const cage = new THREE.Group();
  const poles = new THREE.Group();
  shell.add(poles);
  const steel = new THREE.MeshStandardMaterial({
    color: 0x9aa3ad, metalness: 1, roughness: 0.18, envMapIntensity: 0.33,
    side: THREE.DoubleSide
  });
  steel.onBeforeCompile = shader => {
    shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>',
      'outgoingLight = min(outgoingLight, vec3(.94));\n#include <opaque_fragment>');
  };
  const vanes = collars(poles, steel);
  const heart = plasma();
  const glow = new THREE.PointLight(0x2dd4bf, 0.65, 1.55, 2);
  root.add(heart, cage, glow);
  const rings = [
    gyro(cage, steel, 0.56, 36, 19, 0.081),
    gyro(cage, steel, 0.64, 55, -33, -0.117),
    gyro(cage, steel, 0.72, 61, 65, 0.045)
  ];

  function update(time, motion, elevation, breath) {
    const focus = motion.focus;
    const power = motion.ignition * breath * (1 - 0.73 * focus);
    heart.material.uniforms.time.value = time;
    heart.material.uniforms.power.value = power;
    heart.scale.setScalar(Math.max(0.001, motion.ignition));
    glow.intensity = power * 0.33;
    cage.rotation.x = -elevation;
    cage.scale.setScalar(motion.gyros);
    cage.visible = motion.gyros > 0.602;
    poles.visible = motion.lock > 0.001;
    poles.scale.setScalar(Math.max(0.001, motion.lock));
    vanes.rotation.y = time * 0.08;
    for (let i = 0; i < 3; i++) {
      const ring = rings[i];
      const a = time * ring.speed;
      ring.mount.rotation.set(ring.tilt * DEG + Math.sin(a) * 0.075, 0,
        ring.roll * DEG + 0.15 * Math.sin(a * 0.8) + (1 - motion.gyros) * 2.6, 'ZXY');
      ring.wheel.rotation.z = a;
    }
  }
  return { rings, update };
}

// Mask textures stay crisp at all render scales and only the emissive
// pixels take part in bloom. The review centre is fully transparent.
function marker(diamond) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const pen = canvas.getContext('2d');
  pen.strokeStyle = '#fff';
  pen.lineWidth = diamond ? 3.1 : 9;
  pen.translate(64, 64);
  if (diamond) {
    pen.rotate(Math.PI / 4);
    pen.strokeRect(-41, -41, 82, 82);
  } else {
    pen.beginPath();
    pen.arc(0, 0, 50, 0, TAU);
    pen.stroke();
  }
  return new THREE.CanvasTexture(canvas);
}

// Angles are relative to the rotating plane of each gyroscope. Keeping
// the revolution small lets labels stay legible even during a long read.
const seats = [[0, 17], [1, 146], [2, 147], [1, 337]];
export function makeBeads(rings, projects, makeLabel) {
  const diamond = new THREE.SpriteMaterial({ map: marker(true), color: light.needs, depthWrite: false });
  const hollow = new THREE.SpriteMaterial({
    map: marker(false), color: new THREE.Color(1.08, 1, 0.89), depthWrite: false
  });
  const ball = new THREE.SphereGeometry(1, 24, 16);
  const sparkMaterial = new THREE.MeshBasicMaterial({ color: new THREE.Color(2, 6, 5) });
  const colors = {};
  for (const state in light) colors[state] = new THREE.MeshBasicMaterial({ color: light[state] });
  colors.working.color.multiplyScalar(1.1);
  colors.idle.color.set(0x626f80);
  const all = new Map();

  for (const project of projects) {
    const entries = project.sessions.flatMap(s => [s, ...(s.agents || [])]);
    entries.sort((a, b) => Number(b.state === 'needs') - Number(a.state === 'needs'));
    const beads = [];
    all.set(project.id, beads);
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const [index, angle] = seats[i % seats.length];
      const ring = rings[index], node = new THREE.Group();
      ring.mount.add(node);
      node.visible = false;
      const state = entry.state;
      if (state !== 'review') {
        const bead = new THREE.Mesh(ball, colors[state]);
        bead.scale.setScalar(state === 'needs' ? 0.045 : 0.035);
        node.add(bead);
      }
      let spark;
      if (state === 'needs' || state === 'review') {
        const sprite = new THREE.Sprite(state === 'needs' ? diamond : hollow);
        sprite.scale.setScalar(state === 'needs' ? 0.171 : 0.11);
        node.add(sprite);
      } else if (state === 'working') {
        spark = new THREE.Mesh(ball, sparkMaterial);
        spark.scale.setScalar(0.009);
        node.add(spark);
      }
      const label = makeLabel(entry);
      beads.push({ node, label, spark, angle: angle * DEG, ring, state, show: 0 });
    }
  }
  function update(beads, time, pulse) {
    if (!beads) return;
    colors.needs.color.copy(light.needs).multiplyScalar(pulse);
    diamond.color.copy(colors.needs.color).multiplyScalar(0.4);
    colors.needs.color.multiplyScalar(0.68);
    for (let i = 0; i < beads.length; i++) {
      const b = beads[i], node = b.node;
      const theta = b.angle + Math.sin(b.ring.speed * time) * 0.07;
      const r = b.ring.radius;
      node.position.set(r * Math.cos(theta), r * Math.sin(theta), 0);
      node.visible = b.show > 0.001;
      node.scale.setScalar(b.show * (b.state === 'needs' ? (0.85 + 0.15 * pulse) : 1));
      if (b.spark) b.spark.position.set(0.056 * Math.cos(time * 4), 0.056 * Math.sin(time * 4), 0.012);
    }
  }
  return { all, update };
}
