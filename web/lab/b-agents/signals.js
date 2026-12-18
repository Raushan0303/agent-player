import * as T from 'three'
import { mesh } from './studio.js'

const quad = new T.PlaneGeometry()
const vertexShader = `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
  }`

// Analytic contact shadows, softened shoe reflections and local light pools.
// Grounding a cast this small doesn't need a second render of the scene.
function footprint(group, actor, presence, pulse) {
  const floor = mesh(group, quad, new T.ShaderMaterial({
    vertexShader,
    uniforms: {
      presence, pulse, yaw: { value: actor.yaw },
      bounce: { value: actor.state === 'working' ? 1 : actor.state === 'needs' ? 2 : 0 }
    },
    premultipliedAlpha: true, transparent: true, depthWrite: false,
    fragmentShader: `
      varying vec2 vUv;
      uniform float presence, pulse, yaw, bounce;
      float spot(vec2 p, vec2 dims) {
        vec2 d = p / dims;
        return exp(-dot(d,d));
      }
      void main() {
        vec2 p = (vUv - .5) * 1.65;
        vec2 local = mat2(cos(yaw), sin(yaw), -sin(yaw), cos(yaw)) * p;
        vec2 feet = vec2(abs(local.x) - .078, local.y - .024);
        float base = spot(local, vec2(.23, .195));
        float occlusion = .59 * base + .58 * spot(feet, vec2(.064, .098));
        occlusion += .28 * spot(p - vec2(.095,-.12), vec2(.17, .28));
        vec2 reflected = p - vec2(.0, .175);
        vec3 color = vec3(.021, .022, .024) *
          spot(vec2(abs(reflected.x) - .072, reflected.y), vec2(.053, .20));
        if (bounce > 1.5) {
          color += vec3(.072,.023,.0015) * spot(p - vec2(-.2,.02), vec2(.255,.26)) * pulse;
        } else if (bounce > .5) {
          vec2 d = local - vec2(0., .35);
          color += vec3(.001,.133,.101) * spot(d, vec2(.196,.158));
        }
        float fade = 1. - smoothstep(.55,.8,length(p));
        gl_FragColor = vec4(color, min(.96, occlusion)) * presence * fade;
      }`
  }), .002)
  floor.rotation.x = -Math.PI / 2
  floor.scale.setScalar(actor.scale * 1.65)
  floor.position.x = actor.x
  floor.position.z = actor.z
  floor.renderOrder = 1
}

// Fixed point light slots keep the physical materials' shader configuration
// stable through project changes.
export function createLights(scene) {
  const lights = []
  for (let i = 0; i < 3; i++) {
    const light = new T.PointLight(0x2dd4bf, 0, .76)
    scene.add(light)
    lights.push(light)
  }
  return lights
}

function panel(group, actor, presence, clock, light) {
  const glass = mesh(group, quad, new T.ShaderMaterial({
    uniforms: { presence, clock },
    transparent: true, side: T.DoubleSide, depthWrite: false, forceSinglePass: true,
    vertexShader,
    fragmentShader: `
      varying vec2 vUv;
      uniform float presence, clock;
      void main() {
        vec2 p = abs(vUv - .5) * vec2(1.6,1.);
        vec2 d = p - vec2(.723, .423);
        float sdf = length(max(d, 0.)) + min(max(d.x, d.y), 0.) - .055;
        float aa = max(.004, fwidth(sdf) * .55);
        float band = 1. - smoothstep(.009 - aa, .009 + aa, abs(sdf));
        float glow = exp(-abs(sdf) * 11.);
        float flow = .5 + .5 * cos(vUv.x * 4. - clock * 2.);
        vec3 glass = vec3(.012,.245,.202) * (.68 + .36 * flow + vUv.y * .34);
        vec3 ink = glass + vec3(.09, 1.94, 1.53) * band + vec3(.01,.25,.19) * glow;
        float coverage = 1. - smoothstep(.006 - aa, .006 + aa, sdf);
        gl_FragColor = vec4(ink, (.38 + .60 * band) * coverage * presence);
      }`
  }))
  glass.renderOrder = 3
  const scale = actor.scale
  const dx = Math.sin(actor.yaw) * scale
  const dz = Math.cos(actor.yaw) * scale
  glass.position.set(actor.x + dx * .377, .514 * scale, actor.z + dz * .377)
  glass.rotation.set(.24, actor.yaw, 0, 'YXZ')
  glass.scale.set(.34 * scale, .213 * scale, 1)

  const count = 26
  const particles = new T.BufferGeometry()
  const pos = new T.BufferAttribute(new Float32Array(count * 3), 3).setUsage(T.DynamicDrawUsage)
  const brightness = new T.BufferAttribute(new Float32Array(count), 1).setUsage(T.DynamicDrawUsage)
  particles.setAttribute('position', pos)
  particles.setAttribute('brightness', brightness)
  const dots = new T.Points(particles, new T.ShaderMaterial({
    uniforms: { presence, ratio: actor.ratio },
    transparent: true, blending: T.AdditiveBlending, depthWrite: false,
    vertexShader: `
      attribute float brightness;
      uniform float ratio;
      varying float vLight;
      void main() {
        vLight = brightness;
        vec4 view = modelViewMatrix * vec4(position,1.);
        gl_PointSize = (1.2 + 2.6 * brightness) * ratio * 7.5 / -view.z;
        gl_Position = projectionMatrix * view;
      }`,
    fragmentShader: `
      uniform float presence;
      varying float vLight;
      void main() {
        float r = length(gl_PointCoord - .5);
        gl_FragColor = vec4(.026, 2.05, 1.65, (1. - smoothstep(.04, .5, r)) * vLight * presence);
      }`
  }))
  dots.frustumCulled = false
  dots.renderOrder = 2
  group.add(dots)
  const seeds = new Float32Array(count)
  for (let i = 0; i < count; i++) seeds[i] = actor.random()
  return function run(time) {
    const start = glass.position
    light.color.setHex(0x2dd4bf)
    light.position.set(start.x - .05 * dx, .53 * scale, start.z - .05 * dz)
    light.intensity = .069 * scale * scale * presence.value
    for (let i = 0; i < count; i++) {
      const f = seeds[i]
      const t = (f + time * (.3 + .045 * (i % 3))) % 1
      const a = t * (1 - t)
      const offset = a * .168
      pos.setXYZ(i, (1 - t) * start.x + Math.cos(157 * f) * offset,
        start.y * (1 - t) + t * .13 + a * ((actor.sub ? .18 : .85) + .26 * Math.sin(f * 67)),
        (1 - t) * start.z + Math.cos(46 * f) * offset)
      brightness.setX(i, a * (1.5 + (i % 5) * .58))
    }
    pos.needsUpdate = true
    brightness.needsUpdate = true
  }
}

const jewel = new T.OctahedronGeometry(1)
const wire = new T.EdgesGeometry(jewel)
const ring = new T.RingGeometry(.247, .256, 100)

function beacon(group, actor, presence, pulse, light) {
  const gem = mesh(group, jewel, new T.ShaderMaterial({
    uniforms: { pulse, presence }, transparent: true, depthWrite: false,
    vertexShader: `
      varying vec3 vNormal;
      void main() {
        vNormal = normalMatrix * normal;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.);
      }`,
    fragmentShader: `
      varying vec3 vNormal;
      uniform float pulse, presence;
      void main() {
        vec3 n = normalize(vNormal);
        float amount = .78 + .43 * n.x + .58 * n.y;
        gl_FragColor = vec4(vec3(4.45,1.05,.01) * amount * pulse, presence);
      }`
  }))
  gem.position.set(actor.x, 1.198, actor.z)
  const facets = new T.LineSegments(wire, new T.LineBasicMaterial({
    color: new T.Color(5, 2.25, .32), transparent: true, depthWrite: false
  }))
  gem.add(facets)
  gem.renderOrder = 3
  facets.renderOrder = 4
  return function signal(time) {
    gem.rotation.y = .31 + .18 * Math.sin(time * 1.2)
    gem.position.y = 1.198 + .019 * Math.sin(time * 2.3)
    const extent = presence.value * (.94 + pulse.value * .06)
    gem.scale.set(.055 * extent, .081 * extent, .055 * extent)
    facets.material.opacity = presence.value
    light.position.set(actor.x, gem.position.y - .12, actor.z + .09)
    light.color.setHex(0xf59e0b)
    light.intensity = .058 * pulse.value * presence.value
  }
}

export function signals(group, actor, pulse, light) {
  const clock = { value: 0 }
  const presence = { value: 1 }
  footprint(group, actor, presence, pulse)
  let animate
  if (actor.state === 'working') animate = panel(group, actor, presence, clock, light)
  if (actor.state === 'needs') animate = beacon(group, actor, presence, pulse, light)
  if (actor.state === 'review') {
    const halo = mesh(group, ring, new T.MeshBasicMaterial({
      color: new T.Color(.92, .85, .72), transparent: true, depthWrite: false
    }))
    halo.position.set(actor.x, .005, actor.z)
    halo.rotation.x = -Math.PI / 2
    halo.renderOrder = 2
    animate = () => { halo.material.opacity = .93 * presence.value }
  }
  return function update(time) {
    clock.value = time
    presence.value = T.MathUtils.smoothstep(actor.lift, .54, 1) * actor.emphasis
    if (animate) animate(time)
  }
}
