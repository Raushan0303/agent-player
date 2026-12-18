import * as THREE from 'three'
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js'
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js'
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js'

function studio(renderer) {
  const room = new THREE.Scene()
  const wall = new THREE.Mesh(new THREE.BoxGeometry(16, 16, 16),
    new THREE.MeshBasicMaterial({ color: 0x07090c, side: THREE.BackSide }))
  room.add(wall)
  function panel(x, y, z, width, height, r, g, b) {
    const light = new THREE.Mesh(new THREE.PlaneGeometry(width, height),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(r, g, b) }))
    light.position.set(x, y, z)
    light.lookAt(0, 0, 0)
    room.add(light)
  }
  panel(-1, 4, -1, 5, 2.4, 2.4, 2.9, 3.4)
  panel(-3, 1, -2.5, 1.55, 6, 5.3, 5.05, 4.6)
  panel(3, 0, -2.6, 0.85, 6, 0.18, 3.8, 3.4)
  panel(0, -3, 0.2, 6, 0.42, 0.05, 0.76, 0.59)
  const generator = new THREE.PMREMGenerator(renderer)
  const result = generator.fromScene(room, 0, 0.1, 24, { size: 128 })
  generator.dispose()
  for (const mesh of room.children) {
    mesh.geometry.dispose()
    mesh.material.dispose()
  }
  return result.texture
}

function backdrop(uniforms) {
  const material = new THREE.ShaderMaterial({
    uniforms,
    depthTest: false, depthWrite: false,
    vertexShader: `
      uniform vec2 uFrame;
      varying vec2 vP;
      void main() {
        vP = (position.xy + projectionMatrix[2].xy) * uFrame * 0.5;
        gl_Position = vec4(position.xy, 0., 1.);
      }`,
    fragmentShader: `
      uniform float uLight;
      varying vec2 vP;
      float sq(float x) { return x*x; }
      void main() {
        vec2 p = vP;
        vec3 night = vec3(.0076,.00915,.01225);
        night += vec3(.0011,.0021,.0026) * clamp(.45-p.y,0.,1.);
        float air = exp(-sq(p.x/.49)-sq((p.y-.08)/.59));
        float field = exp(-sq(p.x/.72)-sq((p.y+.325)/.23));
        float basin = exp(-sq(p.x/.5)-sq((p.y+.523)/.063));
        float pool = exp(-sq(p.x/.42)-sq((p.y+.534)/.013));
        float heart = exp(-sq(p.x/.195)-sq((p.y+.534)/.006));
        vec3 light = vec3(.0005,.007,.008) * air + vec3(.001,.007,.008)*field;
        light += vec3(.001,.017,.015)*basin + vec3(.001,.021,.017)*pool + vec3(.008,.047,.038)*heart;
        gl_FragColor = vec4(night + light*uLight,1.);
      }`
  })
  const sky = new THREE.Mesh(new THREE.PlaneGeometry(2,2), material)
  sky.frustumCulled = false
  sky.renderOrder = -1
  return sky
}

export function makeStage() {
  const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' })
  renderer.toneMapping = THREE.ACESFilmicToneMapping
  renderer.toneMappingExposure = 1
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.info.autoReset = false
  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 10)
  const environment = studio(renderer)
  scene.environment = environment
  const uniforms = {
    uStudio: { value: environment },
    uFrame: { value: new THREE.Vector2() },
    uPixels: { value: 1 },
    uDpr: { value: 1 },
    uTime: { value: 4 },
    uMotion: { value: 1 },
    uLight: { value: 1 },
    uBreath: { value: 1 },
    uHead: { value: new THREE.Matrix3() },
    uDraw: { value: 1.25 },
    uGather: { value: 1 },
    uEyes: { value: 1 },
    uVoice: { value: 0 },
    uWave: { value: 1.2 }
  }
  scene.add(backdrop(uniforms))
  // All layers use optical falloff or explicit compositing. No depth resolve needed.
  const target = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType, samples: 4, depthBuffer: false
  })
  const composer = new EffectComposer(renderer, target)
  composer.addPass(new RenderPass(scene, camera))
  // r187 starts the bright pass and first blur mip at half the input size.
  composer.addPass(new UnrealBloomPass(new THREE.Vector2(2,2), 0.102, 0.21, 0.94))
  composer.addPass(new OutputPass())

  const pivot = new THREE.Vector3(0, .39, 0)
  const turn = new THREE.Euler(0, 0, 0, 'YXZ')
  const rotation = new THREE.Matrix4()
  let distance, aspect, shift, height
  function resize(w, h, ratio) {
    renderer.setDrawingBufferSize(w, h, ratio)
    composer.setSize(Math.floor(w*ratio), Math.floor(h*ratio))
    aspect = w/h
    height = Math.max(1.46, 1.42/aspect)
    distance = height/(2*Math.tan(Math.PI/12))
    camera.aspect = aspect
    camera.updateProjectionMatrix()
    uniforms.uFrame.value.set(height*aspect, height)
    uniforms.uPixels.value = ratio*h/height
    uniforms.uDpr.value = ratio
    shift = w < 800 ? 0 : Math.min(358/w, 0.34)
  }

  function pose(time, yaw, pitch, x, y, open, motion) {
    const az = (0.031*Math.sin((time-4)*0.29) + x*0.056)*motion
    const el = (0.013*Math.sin((time-4)*0.42) - y*0.023)*motion
    camera.position.set(Math.sin(az)*distance, pivot.y + el*distance, Math.cos(az)*distance)
    camera.lookAt(pivot)
    camera.projectionMatrix.elements[8] = shift * open
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
    camera.updateMatrixWorld()
    turn.set(pitch, yaw, 0)
    uniforms.uHead.value.setFromMatrix4(rotation.makeRotationFromEuler(turn))
    uniforms.uTime.value = time
    uniforms.uMotion.value = motion
    uniforms.uBreath.value = 1 + 0.006*motion*(1 - Math.cos(time*Math.PI*0.4))
  }

  function draw(dt) {
    renderer.info.reset()
    composer.render(dt)
  }

  return { renderer, scene, camera, uniforms, resize, pose, draw }
}
