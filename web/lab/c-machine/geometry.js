import * as THREE from 'three';

export const DEG = Math.PI / 180;
export const TAU = 2 * Math.PI;
export const bands = [[-16, 16], [20, 62], [-62, -20]];
export const clearance = 1.1 * DEG;

export function radial(lon, lat, radius = 1) {
  const r = radius * Math.cos(lat);
  return new THREE.Vector3(r * Math.sin(lon), radius * Math.sin(lat), r * Math.cos(lon));
}

// The grid has more samples in the four rounded corners. Each perimeter
// is also the template for the next radial cross-section of the edge.
const nx = 20, ny = 18, arc = 3;
function coordinate(i, count, half, corner) {
  const side = i < count / 2 ? -1 : 1;
  const j = Math.min(i, count - i);
  if (j < arc) return side * (half - corner * j / arc);
  return (half - corner) * (2 * i - count) / (count - 2 * arc);
}

const outline = [];
for (let i = 0; i < nx; i++) outline.push([i, 0]);
for (let j = 0; j < ny; j++) outline.push([nx, j]);
for (let i = nx; i > 0; i--) outline.push([i, ny]);
for (let j = ny; j > 0; j--) outline.push([0, j]);

export function patch(band, sectorWidth) {
  const [low, high] = bands[band];
  const h = (high - low) * DEG / 2, mid = (low + high) * DEG / 2;
  const w = sectorWidth / 4 - clearance;
  const stretch = 1 / Math.cos(mid);
  const positions = [], normals = [], uv = [], colors = [], leakage = [], indices = [];
  const p = new THREE.Vector3(), n = new THREE.Vector3();
  const across = new THREE.Vector3(), up = new THREE.Vector3();

  // A section records the face inset, radius, normal tilt, alloy and light spill.
  function vertex(i, j, inset, radius, tilt, albedo, spill, lip = 0) {
    const corner = Math.max(0.021, 0.054 - inset) * (1 - lip * 0.945);
    const xMax = w - inset * stretch + clearance * lip;
    const yMax = h - inset + 2 * DEG * lip;
    const cx = corner * stretch, cy = corner;
    let x = coordinate(i, nx, xMax, cx);
    let y = coordinate(j, ny, yMax, cy);
    const edgeX = Math.abs(x) - xMax + cx;
    const edgeY = Math.abs(y) - yMax + cy;
    let dx = i === 0 ? -1 : i === nx ? 1 : 0;
    let dy = j === 0 ? -1 : j === ny ? 1 : 0;
    if (edgeX > 0 && edgeY > 0) {
      const u = edgeX / cx, v = edgeY / cy;
      dx = Math.sign(x) * u * Math.sqrt(1 - v * v / 2);
      dy = Math.sign(y) * v * Math.sqrt(1 - u * u / 2);
      x = Math.sign(x) * (xMax - cx) + dx * cx;
      y = Math.sign(y) * (yMax - cy) + dy * cy;
    }
    const lat = mid + y;
    const sl = Math.sin(x), cl = Math.cos(x), sv = Math.sin(lat), cv = Math.cos(lat);
    p.set(sl * cv, sv, cl * cv);
    across.set(cl, 0, -sl);
    up.set(-sv * sl, cv, -sv * cl);
    n.copy(p).multiplyScalar(Math.cos(tilt))
      .addScaledVector(across, dx * Math.sin(tilt))
      .addScaledVector(up, dy * Math.sin(tilt)).normalize();
    positions.push(radius * p.x, radius * p.y, radius * p.z);
    normals.push(n.x, n.y, n.z);
    uv.push(x / (2 * w) + 0.5, y / (2 * h) + 0.5);
    // The meridian gap is narrower than the latitude gap.
    const strength = lip ? albedo * (1 - 0.42 * dy * dy) : albedo;
    colors.push(strength, strength, strength);
    leakage.push(spill);
  }

  function face(inset, radius, inside) {
    const start = positions.length / 3;
    for (let j = 0; j <= ny; j++) {
      for (let i = 0; i <= nx; i++) {
        vertex(i, j, inset, radius, inside ? Math.PI : 0, inside ? 0.64 : 1, 0);
        if (i && j) {
          const k = start + j * (nx + 1) + i;
          if (inside) indices.push(k, k - nx - 1, k - nx - 2, k, k - nx - 2, k - 1);
          else indices.push(k, k - 1, k - nx - 2, k, k - nx - 2, k - nx - 1);
        }
      }
    }
  }

  function strips(sections, flip = false) {
    for (let row = 0; row < sections.length; row++) {
      const start = positions.length / 3;
      for (const [i, j] of outline) vertex(i, j, ...sections[row]);
      if (!row) continue;
      for (let k = 0; k < outline.length; k++) {
        const u = start + k, v = start + (k + 1) % outline.length;
        const s = u - outline.length, t = v - outline.length;
        if (flip) indices.push(s, t, u, u, t, v);
        else indices.push(s, u, t, u, v, t);
      }
    }
  }

  function finish() {
    const g = new THREE.BufferGeometry();
    g.setIndex(indices);
    g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    g.setAttribute('spill', new THREE.Float32BufferAttribute(leakage, 1));
    g.computeBoundingSphere();
    indices.length = positions.length = normals.length = colors.length = uv.length = leakage.length = 0;
    return g;
  }

  face(0.045, 0.999, false);
  strips([
    [0.045, 0.999, 0, 1, 0],
    [0.041, 0.999, 0.1, 1, 0.0003],
    [0.039, 0.996, 0.52, 0.45, 0.0004],
    [0.036, 0.996, -0.48, 0.28, 0.0006],
    [0.034, 1, -0.12, 1.7, 0.001],
    [0.027, 1, 0, 1.32, 0.002],
    [0.015, 1, 0.06, 1.5, 0.003],
    [0.012, 0.999, 0.45, 5.6, 0.01],
    [0.002, 0.989, Math.PI / 4, 4, 0.019],
    [0, 0.986, 1.35, 2.5, 0.039],
    [0, 0.984, Math.PI / 2, 0.7, 0.035],
    [0, 0.953, Math.PI / 2, 0.55, 0.015],
    [0.001, 0.95, 2.06, 4, 0.019],
    [0.006, 0.945, Math.PI, 1.2, 0.005]
  ]);
  // Store the hidden lining last, so a sealed machine can skip its indices.
  const exterior = indices.length;
  face(0.061, 0.948, true);
  strips([
    [0.061, 0.948, Math.PI, 1, 0.002],
    [0.052, 0.948, 3.02, 1.4, 0.006],
    [0.046, 0.944, 2.45, 5, 0.012],
    [0.043, 0.944, Math.PI, 2, 0.008],
    [0.038, 0.945, 3.28, 0.6, 0.003],
    [0.031, 0.945, Math.PI, 0.5, 0.008],
    [0.028, 0.945, Math.PI, 1.5, 0.31],
    [0.025, 0.945, Math.PI, 1.5, 0.31],
    [0.022, 0.945, Math.PI, 1.5, 0.021],
    [0.006, 0.945, Math.PI, 1.2, 0.005]
  ], true);
  const shell = finish();

  // A recessed light guide on each plate meets its neighbour halfway
  // across the slot. It travels with the plate when the sector opens.
  strips([
    [0.001, 0.981, 0, 0.008, 0, 0],
    [0, 0.981, 0, 0.02, 0, 0.44],
    [0, 0.981, 0, 0.1, 0, 0.74],
    [0, 0.982, 0, 0.85, 0, 0.88],
    [0, 0.982, 0, 1, 0, 1.005]
  ]);
  return { shell, exterior, rail: finish() };
}

// Curved, overlapping turbine blades with a rolled bright leading edge.
export function irisGeometry() {
  const points = [], indices = [];
  for (let i = 0; i <= 22; i++) {
    const t = i / 22, r = 0.088 + 0.341 * t;
    for (let j = 0; j <= 6; j++) {
      const v = j / 6, phi = 1.24 * Math.sqrt(t + 0.06) + 0.28 * v;
      const y = 0.923 - 0.024 * t - 0.016 * v + 0.004 * Math.sin(v * Math.PI);
      points.push(r * Math.sin(phi), y, r * Math.cos(phi));
      const k = i * 7 + j;
      if (i && j) indices.push(k - 8, k - 1, k, k - 8, k, k - 7);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
  g.setIndex(indices);
  g.computeVertexNormals();
  return g;
}
