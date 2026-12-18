import * as T from 'three'
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js'
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js'
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js'

export function lathe(profile, segments = 48) {
  return new T.LatheGeometry(profile.map(([r, y]) => new T.Vector2(r, y)), segments)
}

export function mesh(parent, geometry, material, y = 0) {
  const part = new T.Mesh(geometry, material)
  part.position.y = y
  parent.add(part)
  return part
}

function studioMap(renderer) {
  const room = new T.Scene()
  mesh(room, new T.SphereGeometry(18, 32, 16),
    new T.MeshBasicMaterial({ color: 0x07090c, side: T.BackSide }))

  function softbox(x, y, z, width, height, color, power) {
    const panel = mesh(room, new T.PlaneGeometry(width, height),
      new T.MeshBasicMaterial({ color: new T.Color(color).multiplyScalar(power) }))
    panel.position.set(x, y, z)
    panel.lookAt(0, 0, 0)
  }

  softbox(-2, 6, 1, 7, 5, 0xfffaf3, 2.6)
  softbox(-5, 1, 2, 1.05, 7, 0xe7f1ff, 8.4)
  softbox(5, 2, -1, 1.5, 7.6, 0xe3eeff, 6.6)
  softbox(1, 4, -6, 7, 1.15, 0xdeeaff, 5.6)
  softbox(0, -2, -4, 7, 0.48, 0x2dd4bf, 1.6)
  softbox(2.4, 0.3, 5, 1.7, 4.4, 0xf4f1ea, 1.35)

  const pmrem = new T.PMREMGenerator(renderer)
  const result = pmrem.fromScene(room, 0.025)
  pmrem.dispose()
  for (const panel of room.children) {
    panel.geometry.dispose()
    panel.material.dispose()
  }
  return result.texture
}

function atmosphere(scene) {
  const backdrop = mesh(scene, new T.PlaneGeometry(2, 2), new T.ShaderMaterial({
    depthTest: false, depthWrite: false,
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 1., 1.);
      }`,
    fragmentShader: `
      varying vec2 vUv;
      void main() {
        vec2 p = (vUv - vec2(.48, .52)) * vec2(1.28, 1.);
        float halo = exp(-7.5 * dot(p, p));
        float wash = smoothstep(.15, .95, vUv.y);
        vec3 base = vec3(.0075, .009, .012);
        vec3 tint = vec3(.006, .009, .012) * halo + vec3(.002, .003, .005) * wash;
        gl_FragColor = vec4(base + tint, 1.);
      }`
  }))
  backdrop.frustumCulled = false
  backdrop.renderOrder = -10
  scene.fog = new T.Fog(0x0a0f14, 8.3, 13.1)

  const main = new T.DirectionalLight(0xfffaf3, 1.05)
  main.position.set(-4, 6, 4)
  const rim = new T.DirectionalLight(0xdceaff, 1.55)
  rim.position.set(3, 4, -4)
  scene.add(main, rim, new T.HemisphereLight(0xc9d7ed, 0x87939c, 0.27))
}

export function createStudio(canvas) {
  const renderer = new T.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' })
  renderer.toneMapping = T.ACESFilmicToneMapping
  renderer.toneMappingExposure = 0.88
  renderer.outputColorSpace = T.SRGBColorSpace
  const scene = new T.Scene()
  scene.environment = studioMap(renderer)
  scene.environmentIntensity = 0.72
  atmosphere(scene)
  const camera = new T.PerspectiveCamera(26, 1, 0.1, 60)
  const target = new T.WebGLRenderTarget(1, 1, { type: T.HalfFloatType, samples: 4 })
  const composer = new EffectComposer(renderer, target)
  composer.addPass(new RenderPass(scene, camera))
  // r187 downsamples the bright pass and the first blur mip to half size internally.
  composer.addPass(new UnrealBloomPass(new T.Vector2(2, 2), 0.178, 0.32, 1.11))
  const output = new OutputPass()
  // Dither the dark gradient after sRGB conversion, at less than one display level.
  output.material.fragmentShader = output.material.fragmentShader.replace(/}\s*$/, `
    float n = fract(52.982 * fract(dot(gl_FragCoord.xy, vec2(.06711056, .00583715))));
    gl_FragColor.rgb += (n - .5) / 255.;
  }`)
  composer.addPass(output)
  renderer.info.autoReset = false

  function resize(width, height, ratio) {
    camera.aspect = width / height
    camera.updateProjectionMatrix()
    renderer.setPixelRatio(ratio)
    renderer.setSize(width, height, false)
    composer.setPixelRatio(ratio)
    composer.setSize(width, height)
  }

  function draw(dt) {
    renderer.info.reset()
    composer.render(dt)
  }

  return { scene, renderer, camera, resize, draw }
}
