import * as T from 'three'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
import { lathe } from './studio.js'

const states = { idle: 0, review: 1, working: 2, needs: 3 }

// The visor follows the helmet curvature. Its gasket, glass, light guide and
// reflected spill are shaded right on the helmet to avoid coplanar surfaces.
const visor = `
  vec2 coord = vec2(atan(vShell.x, vShell.z), asin(clamp(vShell.y, -1., 1.)) + .065);
  vec2 p = abs(coord);
  float cut = length(vec2(max(p.x - .895, 0.), p.y));
  float aa = max(.004, fwidth(cut) * .56);
  float trim = 1. - smoothstep(.305 - aa, .305 + aa, cut);
  float inset = 1. - smoothstep(.276 - aa, .276 + aa, cut);
  float glass = 1. - smoothstep(.243 - aa, .243 + aa, cut);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.021,.026,.032), trim);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.12,.13,.15), inset);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.002,.004,.006), glass);
  float guide = length(vec2(max(p.x - .806, 0.), p.y));
  float lightAA = max(fwidth(guide) * .55, .004);
  float edge = 1. - smoothstep(.034 - lightAA, .034 + lightAA, guide);
  vec3 light = vBuild.y > 2.5 ? vec3(5.85, 1.37, .016) * pulse :
    vBuild.y > 1.5 ? vec3(.014, 2.25, 1.73) :
    vBuild.y > .5 ? vec3(.87, .80, .69) : vec3(.16,.19,.23);
  totalEmissiveRadiance += light * (edge + exp(-18. * guide) * .128);
`

function surface(kind, pulse) {
  const isHead = kind === 'head'
  const mat = kind === 'metal' || kind === 'silver'
    ? new T.MeshStandardMaterial({ color: kind === 'metal' ? 0x22262c : 0x666c72,
      metalness: .85, roughness: kind === 'metal' ? .31 : .25 })
    : new T.MeshPhysicalMaterial({ color: 0xe9e4da, roughness: .45,
      clearcoat: .6, clearcoatRoughness: .136 })

  mat.customProgramCacheKey = () => kind
  mat.onBeforeCompile = shader => {
    shader.uniforms.pulse = pulse
    const varyings = 'varying vec4 vBuild;\n' + (isHead ? 'varying vec3 vShell;\n' : '')
    shader.vertexShader = varyings + shader.vertexShader
      .replace('#include <color_pars_vertex>', '')
      .replace('#include <color_vertex>', '')
      .replace('#include <begin_vertex>', `
      #include <begin_vertex>
      vBuild = vec4((instanceMatrix * vec4(position, 1.)).y, instanceColor);
      ${isHead ? 'vShell = position;' : ''}`)
    shader.fragmentShader = varyings + 'uniform float pulse;\n' + shader.fragmentShader
      .replace('#include <color_fragment>', isHead ? visor : '')
      .replace('#include <roughnessmap_fragment>', `
        #include <roughnessmap_fragment>
        ${isHead ? 'roughnessFactor = mix(roughnessFactor, .20, trim);' : ''}`)
      .replace('#include <opaque_fragment>', `
        ${isHead ? 'outgoingLight = mix(outgoingLight, outgoingLight * .23 + totalEmissiveRadiance * .77, glass);' : ''}
        float line = vBuild.z - vBuild.x;
        if (line < 0. || vBuild.x < -.001) discard;
        outgoingLight += vec3(.08, 3.15, 2.57) * (1. - smoothstep(.0, .036, line));
        outgoingLight *= smoothstep(0., .18, vBuild.z);
        outgoingLight *= vBuild.w * (vBuild.y < .5 ? .34 : .84);
        #include <opaque_fragment>`)
  }
  return mat
}

export function createParts(pulse) {
  const ceramic = surface('ceramic', pulse)
  const metal = surface('metal', pulse)
  const silver = surface('silver', pulse)
  const head = surface('head', pulse)
  const ball = new T.SphereGeometry(1, 20, 14)
  const pin = new T.CylinderGeometry(1, 1, 1, 24)
  const link = new T.CapsuleGeometry(.5, 1, 5, 20)
  const boot = new RoundedBoxGeometry(.102, .06, .158, 5, .029)
  const pos = boot.getAttribute('position')
  for (let i = 0; i < pos.count; i++) {
    const t = (pos.getZ(i) + .079) / .158
    pos.setY(i, (pos.getY(i) + .03) * (1.25 - .56 * t - .15 * t * t) - .03)
    pos.setX(i, pos.getX(i) * (.94 + .15 * t - .19 * Math.pow(t, 6)))
  }
  boot.computeVertexNormals()
  return {
    head: [new T.SphereGeometry(1, 64, 40), head],
    joint: [ball, metal], trim: [pin, silver], socket: [pin, metal],
    shell: [ball, ceramic], link: [link, ceramic], strut: [link, metal],
    sole: [new RoundedBoxGeometry(.104, .02, .163, 2, .01), metal],
    boot: [boot, ceramic],
    chest: [lathe([[0, 0], [.059, .003], [.074, .013], [.087, .035],
      [.103, .095], [.107, .134], [.105, .156], [.096, .174], [.076, .187],
      [.048, .193], [.044, .193], [.043, .183], [0, .181]]), ceramic],
    shin: [lathe([[0, 0], [.04, 0], [.046, .006], [.045, .022], [.04, .083],
      [.035, .113], [.029, .122], [0, .122]], 24), ceramic]
  }
}

function pivot(parent, x, y, z = 0) {
  const obj = new T.Object3D()
  obj.position.set(x, y, z)
  parent.add(obj)
  return obj
}

// The hierarchy only computes joint matrices. Each type of part is drawn once
// per project, across the entire cast, by the instance batches below.
function makeRig(actor, bins) {
  const root = new T.Object3D()
  const trunk = pivot(root, 0, .408)
  const head = pivot(trunk, 0, .383, .006)
  function part(parent, kind, x, y, z, sx = 1, sy = sx, sz = sx) {
    const node = pivot(parent, x, y, z)
    node.scale.set(sx, sy, sz)
    bins[kind].push({ node, actor })
    return node
  }
  part(head, 'head', 0, 0, 0, .143, .16, .143)
  for (const s of [-1, 1]) {
    part(head, 'socket', .139 * s, -.005, -.002, .047, .011, .047).rotation.z = Math.PI / 2
    part(head, 'shell', .143 * s, -.005, -.002, .008, .042, .042)
  }
  part(trunk, 'socket', 0, .212, 0, .043, .067, .043)
  part(trunk, 'trim', 0, .218, 0, .045, .008, .045)
  part(trunk, 'chest', 0, .018, 0, 1, 1, .842)
  part(trunk, 'trim', 0, .211, 0, .052, .005, .048)
  part(trunk, 'socket', 0, .023, 0, .066, .013, .058)
  part(trunk, 'joint', 0, .003, 0, .077, .046, .065)
  part(root, 'joint', 0, .374, 0, .096, .058, .07)
  part(root, 'shell', 0, .378, .022, .086, .045, .057)

  function leg(side) {
    const hip = pivot(root, side * .062, .361)
    hip.rotation.z = side * .079
    part(hip, 'joint', 0, -.004, 0, .047)
    part(hip, 'link', 0, -.068, 0, .085, .074, .086)
    const knee = pivot(hip, 0, -.139)
    knee.rotation.z = -side * .053
    part(knee, 'joint', 0, 0, 0, .042)
    part(knee, 'trim', 0, 0, 0, .03, .079, .03).rotation.z = Math.PI / 2
    part(knee, 'socket', 0, 0, 0, .022, .083, .022).rotation.z = Math.PI / 2
    part(knee, 'shin', 0, -.144, 0, 1, 1, .96)
    part(knee, 'joint', 0, -.151, 0, .041)
    part(knee, 'trim', 0, -.144, 0, .043, .006, .043)
    part(knee, 'socket', 0, -.026, 0, .034, .014, .034)
    const foot = pivot(root, side * .078, 0, .014)
    foot.rotation.y = side * .19
    part(foot, 'sole', 0, .011, .012)
    part(foot, 'boot', 0, .045, .012)
  }

  function arm(side) {
    const wave = actor.state === 'needs' && side === -1
    const shoulder = pivot(trunk, side * .131, .157)
    part(shoulder, 'joint', 0, 0, 0, .049)
    part(shoulder, 'shell', side * .011, .008, 0, .054, .056, .057)
    part(shoulder, 'strut', 0, -.079, 0, .059, .077, .059)
    part(shoulder, 'link', 0, -.067, 0, .067, .039, .067)
    part(shoulder, 'trim', 0, -.097, 0, .033, .008, .033)
    const elbow = pivot(shoulder, 0, -.149)
    part(elbow, 'joint', 0, 0, 0, .036)
    part(elbow, 'trim', 0, 0, 0, .019, .067, .019).rotation.z = Math.PI / 2
    part(elbow, 'link', 0, -.078, 0, .077, .075, .077)
    part(elbow, 'socket', 0, -.135, 0, .033, .019, .033)
    part(elbow, 'trim', 0, -.128, 0, .034, .006, .034)
    const hand = pivot(elbow, 0, -.153)
    part(hand, 'joint', 0, 0, 0, .026)
    part(hand, 'shell', 0, -.038, 0, wave ? .043 : .032, .046, wave ? .021 : .029)
    part(hand, 'shell', side * .029, -.029, .016, .016, .027, .016).rotation.z = side * .63
    if (wave) {
      for (let finger = -1; finger <= 1; finger++) {
        part(hand, 'link', finger * .024, -.079, 0, .021, finger ? .022 : .028, .024)
          .rotation.z = finger * .17
      }
    }
    return { shoulder, elbow, hand }
  }

  leg(-1)
  leg(1)
  const right = arm(-1)
  const left = arm(1)
  const working = actor.state === 'working'
  const needs = actor.state === 'needs'
  const idle = actor.state === 'idle'
  const arms = [right, left]
  function pose(time, camera) {
    const phase = time * 1.8 + actor.phase
    const lift = actor.lift
    const size = actor.scale * (.73 + .27 * lift)
    const dx = camera.position.x - actor.x
    const dz = camera.position.z - actor.z
    const look = Math.atan2(dx, dz)
    const yaw = needs ? look : actor.yaw
    root.position.set(actor.x, -.56 * (1 - lift), actor.z)
    root.rotation.y = yaw
    root.scale.setScalar(size)
    const breath = idle ? 0 : Math.sin(phase) * .003
    trunk.position.y = .408 + breath
    trunk.rotation.x = working ? .145 + breath : idle ? .09 : -.02
    trunk.rotation.z = needs ? -.035 : 0
    const pitch = working ? .065 : idle ? .34 : needs ? -.29 : -.105
    const up = Math.atan2(camera.position.y - .79 * size, Math.sqrt(dx * dx + dz * dz))
    head.rotation.x = T.MathUtils.lerp(pitch, -up - trunk.rotation.x, actor.look)
    head.rotation.y = (look - yaw) * actor.look
    head.rotation.z = needs ? .042 + .018 * Math.sin(phase) : 0
    for (let i = 0; i < 2; i++) {
      const { shoulder, elbow, hand } = arms[i]
      const sign = i === 0 ? -1 : 1
      if (needs && i === 0) {
        shoulder.rotation.z = -2.19 + .047 * Math.sin(phase)
        shoulder.rotation.x = -.22
        elbow.rotation.z = -.79 + .105 * Math.sin(phase + .45)
        hand.rotation.z = -.12 + .095 * Math.cos(phase)
      } else if (working) {
        const tap = Math.sin(phase * 3.55 + i * 3.14)
        shoulder.rotation.set(-.72 - .07 * tap, 0, .11 * sign)
        elbow.rotation.set(-1.35 + .19 * tap, 0, -.53 * sign)
        hand.rotation.x = .18 - .16 * tap
      } else {
        shoulder.rotation.z = sign * (idle ? .15 : .205)
        shoulder.rotation.x = idle ? -.15 : .06
        elbow.rotation.z = sign * (idle ? -.79 : -.18)
        elbow.rotation.x = idle ? -.65 : -.23 + breath * 4
        hand.rotation.y = sign * .65
      }
    }
    root.updateMatrixWorld(true)
  }
  actor.pose = pose
  actor.code = states[actor.state]
}

export function rigCast(group, actors, parts) {
  const bins = {}
  for (const key in parts) bins[key] = []
  for (const actor of actors) makeRig(actor, bins)
  const batches = []
  for (const key in bins) {
    const entries = bins[key]
    const [geometry, material] = parts[key]
    const batch = new T.InstancedMesh(geometry, material, entries.length)
    batch.frustumCulled = false
    batch.instanceMatrix.setUsage(T.DynamicDrawUsage)
    // Instance color carries the visor state, assembly height and focus falloff.
    batch.instanceColor = new T.InstancedBufferAttribute(new Float32Array(entries.length * 3), 3)
    batch.instanceColor.setUsage(T.DynamicDrawUsage)
    group.add(batch)
    batches.push({ entries, batch })
  }

  return function animate(time, camera) {
    let changed = false
    for (let i = 0; i < actors.length; i++) {
      const actor = actors[i]
      actor.pose(time, camera)
      if (actor.lastLift !== actor.lift || actor.lastEmphasis !== actor.emphasis) {
        changed = true
        actor.lastLift = actor.lift
        actor.lastEmphasis = actor.emphasis
      }
    }
    for (let i = 0; i < batches.length; i++) {
      const { entries, batch } = batches[i]
      for (let j = 0; j < entries.length; j++) {
        const { node, actor } = entries[j]
        batch.setMatrixAt(j, node.matrixWorld)
        if (changed) batch.instanceColor.setXYZ(j, actor.code, actor.lift * 1.015 * actor.scale, actor.emphasis)
      }
      batch.instanceMatrix.needsUpdate = true
      if (changed) batch.instanceColor.needsUpdate = true
    }
  }
}
