import * as THREE from 'three';
import { DEG, TAU, bands, clearance, patch, radial } from './geometry.js';
import { light, brushedMap, plateMaterial, railMaterial } from './materials.js';

function petal(shape, parent, side, band, width, metal, rail, random) {
  const span = width / 4;
  const [bottom, top] = bands[band];
  const bearing = side * span;
  const mount = new THREE.Group();
  mount.rotation.y = bearing;
  parent.add(mount);
  const joint = new THREE.Group();
  const sign = band === 1 ? 1 : band === 2 ? -1 : 0;
  const pivot = radial(side * (span - clearance), sign * 41 * DEG);
  const normal = radial(0, (top + bottom) * DEG / 2);
  const hinge = band ? new THREE.Vector3(-0.65 * sign, 0.7 * side, -0.32 * side * sign).normalize()
    : new THREE.Vector3(0, side, 0);
  const slide = new THREE.Vector3(side * (band ? 0.11 : 0.14), 0.046 * sign, band ? 0.135 : 0.113)
    .setLength(0.18);
  const plate = new THREE.Mesh(shape.shell, metal);
  const guide = new THREE.Mesh(shape.rail, rail);
  plate.renderOrder = -1;
  plate.add(guide);
  plate.position.copy(pivot).negate();
  joint.add(plate);
  mount.add(joint);
  return {
    plate, guide, joint, normal, pivot, hinge, slide, band, swing: 0,
    rx: (random() - 0.5) * 0.62, ry: (random() - 0.5) * 0.76, rz: (random() - 0.5) * 0.42
  };
}

export function armour(parent, projects, random) {
  const width = TAU / projects.length;
  const shapes = bands.map((_, i) => patch(i, width));
  const map = brushedMap(random);
  const plates = [];
  const sectors = projects.map((project, index) => {
    const mount = new THREE.Group();
    mount.rotation.y = -index * width;
    parent.add(mount);
    const sector = {
      mount, project, angle: mount.rotation.y, petals: [], travel: { value: -1 }, reveal: { value: 0 },
      hover: 0, flash: 0, lock: 1, lit: 1, click: 0, contract: 0
    };
    const rail = sector.rail = railMaterial(sector);
    sector.alloys = [0.32, 0.35, 0.39].map(roughness => plateMaterial(map, roughness, sector));
    for (let i = 0; i < 6; i++) {
      const band = Math.floor(i / 2);
      const alloy = sector.alloys[(i + index) % 3];
      const p = petal(shapes[band], mount, i % 2 ? 1 : -1, band, width, alloy, rail, random);
      sector.petals.push(p);
      p.plate.userData.sector = sector;
      p.guide.userData.sector = sector;
      plates.push(p.plate);
    }
    return sector;
  });
  const attention = Math.max(0, projects.findIndex(p => p.state === 'needs'));
  const home = 56 * DEG - sectors[attention].angle;

  function update(time, pulse, motion) {
    let sealed = !motion.intro && motion.focus === 0;
    for (let i = 0; i < sectors.length; i++) {
      if (sectors[i].hover > 0 || sectors[i].click) sealed = false;
    }
    for (let i = 0; i < shapes.length; i++) {
      const shape = shapes[i];
      shape.shell.drawRange.count = sealed ? shape.exterior : Infinity;
    }
    for (let i = 0; i < sectors.length; i++) {
      const s = sectors[i], state = s.project.state;
      s.reveal.value = (1 - s.contract) * motion.focus;
      const intensity = s.lit * (1 - s.contract * 0.91) * (1 + 0.6 * s.hover + s.flash) * (state === 'needs' ? pulse : 1);
      if (state === 'working') s.travel.value = (time % 2.5) * 0.67 - 0.27;
      s.rail.color.copy(light[state]).multiplyScalar(intensity);
      for (let j = 0; j < s.alloys.length; j++) {
        s.alloys[j].emissiveIntensity = intensity;
      }
      s.mount.visible = s.lock > 0.001;
      const loose = 1 - s.lock;
      const distance = loose * 0.6 + 0.035 * s.hover + s.click - s.contract * 0.01;
      for (let j = 0; j < s.petals.length; j++) {
        const p = s.petals[j], u = p.swing;
        if (loose > 0) p.joint.rotation.set(loose * p.rx, loose * p.ry, loose * p.rz);
        else p.joint.quaternion.setFromAxisAngle(p.hinge, u * DEG * (p.band ? 61 : 75));
        p.guide.visible = u < 0.9;
        p.joint.position.copy(p.pivot).addScaledVector(p.normal, distance).addScaledVector(p.slide, u);
      }
    }
  }
  return { sectors, plates, home, update };
}
