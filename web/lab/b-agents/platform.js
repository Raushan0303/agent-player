import * as T from 'three'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
import { lathe, mesh } from './studio.js'

const TAU = Math.PI * 2
const metal = (color, roughness, metalness = 0.83) =>
  new T.MeshStandardMaterial({ color, roughness, metalness })

// Give the two machined surfaces a fine grain that stays fixed to the part.
function finish(material, horizontal) {
  material.customProgramCacheKey = () => horizontal ? 'deck' : 'rim'
  material.onBeforeCompile = shader => {
    shader.vertexShader = 'varying vec3 vPart;\n' + shader.vertexShader.replace(
      '#include <begin_vertex>', '#include <begin_vertex>\n vPart = position;')
    shader.fragmentShader = 'varying vec3 vPart;\n' + shader.fragmentShader.replace(
      '#include <opaque_fragment>', `
        vec2 st = ${horizontal ? 'vPart.xz * vec2(480., 950.)' : 'vec2(vPart.x * 70., vPart.y * 1250.)'};
        float grain = fract(52.982 * fract(dot(floor(st), vec2(.06711056, .00583715))));
        outgoingLight *= .948 + .104 * grain;
        ${horizontal ? `
          float r = length(vPart.xz);
          outgoingLight *= .46 + .44 * smoothstep(.41, .64, r);
          outgoingLight += vec3(.003, .004, .005) * (1. - smoothstep(1.8, 2.14, r));` : ''}
        #include <opaque_fragment>`)
  }
  return material
}

function turbine(parent) {
  const rotor = new T.Group()
  parent.add(rotor)
  const bezel = metal(0x64676c, .235)
  const liner = metal(0x151a20, .31)
  mesh(rotor, lathe([[.16, 0], [.45, 0], [.447, .006], [.44, .009], [.425, .009],
    [.42, .005], [.385, .005], [.26, .064], [.17, .065]], 112), liner)
  mesh(rotor, lathe([[.369, 0], [.371, .005], [.367, .012], [.295, .087], [.27, .099],
    [.206, .094], [.196, .085], [.195, .035]], 112), metal(0x242932, .38))
  const n = 32
  const fins = new T.InstancedMesh(new RoundedBoxGeometry(.023, .162, .156, 2, .006), bezel, n)
  const fin = new T.Object3D()
  for (let i = 0; i < n; i++) {
    const a = i * TAU / n
    fin.position.set(.316 * Math.sin(a), .073, .316 * Math.cos(a))
    fin.rotation.set(.38, a + .12, -.08, 'YXZ')
    fin.updateMatrix()
    fins.setMatrixAt(i, fin.matrix)
  }
  rotor.add(fins)
  const lamp = new T.MeshBasicMaterial()
  mesh(rotor, lathe([[.162, 0], [.19, .032], [.188, .045], [.166, .052], [0, .052]], 80), lamp)
  mesh(rotor, lathe([[.239, .088], [.238, .095], [.232, .097], [.23, .095]], 96), bezel)
  const lens = mesh(rotor, new T.SphereGeometry(.124, 48, 24), new T.MeshPhysicalMaterial({
    color: 0x0f766e, roughness: .18, metalness: .26, clearcoat: .85, emissive: 0x2dd4bf
  }), .068)
  lens.scale.y = .74
  const spill = new T.PointLight(0x2dd4bf, 1, 1.65, 2)
  spill.position.y = .235
  rotor.add(spill)

  return function ignite(intensity, time) {
    rotor.rotation.y = time * .058
    lamp.color.setRGB(.018, 2.55, 2.03).multiplyScalar(intensity)
    lens.material.emissiveIntensity = intensity * 2.28
    spill.intensity = intensity * .25
  }
}

export function createPlatform(scene) {
  const base = new T.Group()
  scene.add(base)
  const motion = { height: 0, arc: 1, power: 1, rotation: 0 }
  const dark = metal(0x13171d, .35)
  const bright = metal(0x515862, .24)
  const graphite = finish(metal(0x444950, .264), false)
  const n = 256
  // On the lathe, the profiles run from the underside up to the face.
  // The deck occludes the middle of the chassis for the full camera range.
  // Keep just the annulus underneath it to avoid shading a second full disk.
  mesh(base, lathe([[2.05, -.145], [2.105, -.145], [2.13, -.143], [2.17, -.13],
    [2.19, -.119], [2.197, -.112], [2.197, -.085], [2.193, -.08], [2.17, -.076],
    [2.17, -.008], [2.05, -.008]], n), dark)
  mesh(base, lathe([[2.167, -.071], [2.193, -.071], [2.2, -.066], [2.2, -.055],
    [2.198, -.05], [2.16, -.011], [2.154, -.006], [2.143, -.002], [2.119, -.002],
    [2.113, -.005], [2.11, -.011]], n), graphite)
  mesh(base, lathe([[2.162, -.013], [2.158, -.008], [2.152, -.004], [2.145, -.002]], n), bright)
  mesh(base, lathe([[2.104, -.01], [2.104, -.005], [2.098, -.001], [2.087, 0], [0, 0]], n),
    finish(metal(0x1c2026, .415, .74), true))
  const seam = mesh(base, lathe([[2.171, -.083], [2.192, -.081], [2.195, -.079],
    [2.195, -.073], [2.192, -.071], [2.17, -.069]], n),
    new T.MeshBasicMaterial({ color: new T.Color(.025, 2.2, 1.72) }))
  seam.rotation.y = -Math.PI
  const ignite = turbine(base)

  function update(time) {
    base.position.y = motion.height
    base.rotation.y = motion.rotation
    seam.geometry.setDrawRange(0, Math.round(motion.arc * n) * 30)
    ignite(motion.power * (1 + .056 * Math.sin(time * 1.72)), time)
  }
  return { motion, update }
}
