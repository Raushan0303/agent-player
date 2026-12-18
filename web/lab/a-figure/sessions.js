import * as THREE from 'three'

// Each row is a local constellation on the near side of a flattened sphere.
// Only the layout depends on the demo size. Project identity comes from the data.
const sites = [
  [[-.254,.062],[-.156,.106],[-.114,.051]],
  [[.273,.117],[.377,.066]],
  [[.121,.087]],
  [[-.37,.112],[-.442,.057],[-.338,.05]],
  [[.006,.053]]
]
const kinds = { idle: 0, review: 1, working: 2, needs: 3 }

function lightMaterial(uniforms) {
  return new THREE.ShaderMaterial({
    uniforms, transparent: true, premultipliedAlpha: true,
    depthTest: false, depthWrite: false,
    vertexShader: /* glsl */ `
      attribute vec3 aCenter;
      attribute vec4 aState;
      uniform float uTime, uMotion;
      varying vec2 vLocal;
      varying vec4 vState;
      void main() {
        float attention = step(2.5,aState.x);
        float beat = .5 - .5*cos(uTime*3.926990817);
        float radius = 1. + .28*aState.z + .43*aState.w;
        radius += attention * (.13*beat*uMotion);
        vec4 v = modelViewMatrix * vec4(aCenter,1.);
        vLocal = position.xy * 58.;
        float scale = radius * (.098 + .92*aState.y);
        v.xy += vLocal * .00136 * scale;
        vState = vec4(aState.x, aState.y, beat*uMotion, aState.z+aState.w);
        gl_Position = projectionMatrix*v;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime, uMotion;
      varying vec2 vLocal;
      varying vec4 vState;
      float sq(float x) { return x*x; }
      float disc(float r, float radius, float aa) {
        return 1. - smoothstep(radius-aa,radius+aa,r);
      }
      void main() {
        vec2 p = vLocal;
        float r = length(p);
        float aa = clamp(fwidth(r)*.61,.22,1.5);
        float feather = 1.-smoothstep(42.,57.,r);
        vec3 c;
        float a;
        if (vState.x > 2.5) {
          float beat = vState.z;
          vec3 amber = vec3(1.,.31,.003);
          float hot = exp(-sq(r/3.1));
          float shell = disc(r,5.55,aa);
          float scatter = .62*exp(-r*.126) + .055*exp(-sq(r/29.));
          c = vec3(5.8,2.0,.26)*hot + vec3(1.45,.44,.005)*shell;
          c += amber * scatter * (1.12+.87*beat);
          a = max(shell,.38*exp(-sq(r/17.)));
        } else if (vState.x > 1.5) {
          float angle = uTime*2.54*uMotion;
          vec2 runner = vec2(cos(angle),sin(angle));
          float bead = length(p-7.2*runner);
          float trail = smoothstep(-.6,1.,dot(p,runner)/max(r,.01));
          float track = disc(abs(r-7.2),.46,aa)*trail;
          a = disc(r,3.8,aa);
          c = vec3(.015,.78,.565)*(a + .21*exp(-sq(r/9.)) + .37*track);
          c += vec3(.31,1.5,1.23)*disc(bead,1.55,aa) + vec3(.23,.52,.41)*exp(-sq(r/2.2));
        } else if (vState.x > .5) {
          float circle = disc(abs(r-4.52),.86,aa);
          c = vec3(.86,.817,.766)*circle + vec3(.01,.013,.016)*disc(r,4.,aa);
          a = disc(r,5.28,aa);
        } else {
          a = disc(r,3.62,aa);
          c = vec3(.093,.114,.151)*a;
        }
        float focus = min(1.,vState.w);
        c += vec3(.036,.048,.055)*focus*exp(-sq(r/16.));
        gl_FragColor = vec4(c*feather,a)*vState.y;
      }`
  })
}

export function addSessions({scene, camera, uniforms}, data) {
  const nodes = []
  const edges = []
  for (const [p, project] of data.projects.entries()) {
    const start = nodes.length
    for (const [j, session] of project.sessions.entries()) {
      const [x,y] = sites[p][j]
      const z = .165*Math.sqrt(1 - (x/.51)**2 - ((y-.092)/.093)**2) - .026
      const index = nodes.length
      nodes.push({
        project, session, x, y, z, sx: 0, sy: 0,
        focus: 0, hover: 0, lit: 1, point: new THREE.Vector3()
      })
      for (let i = start; i < index; i++) edges.push(i,index)
    }
  }

  const plane = new THREE.PlaneGeometry(2,2)
  const geo = new THREE.InstancedBufferGeometry().copy(plane)
  geo.instanceCount = nodes.length
  const centers = new THREE.InstancedBufferAttribute(new Float32Array(nodes.length*3), 3)
  const states = new THREE.InstancedBufferAttribute(new Float32Array(nodes.length*4), 4)
  centers.setUsage(THREE.DynamicDrawUsage)
  states.setUsage(THREE.DynamicDrawUsage)
  geo.setAttribute('aCenter',centers)
  geo.setAttribute('aState',states)
  const lights = new THREE.Mesh(geo,lightMaterial(uniforms))
  lights.frustumCulled = false
  lights.renderOrder = 4

  const threads = new THREE.BufferGeometry()
  const coords = new THREE.BufferAttribute(centers.array,3).setUsage(THREE.DynamicDrawUsage)
  const intensity = new THREE.BufferAttribute(new Float32Array(nodes.length),1).setUsage(THREE.DynamicDrawUsage)
  threads.setIndex(edges)
  threads.setAttribute('position', coords)
  threads.setAttribute('aGain', intensity)
  const connections = new THREE.LineSegments(threads, new THREE.ShaderMaterial({
    uniforms, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false,
    vertexShader: `
      attribute float aGain;
      uniform float uDpr;
      varying float vGain;
      void main() {
        vGain = aGain*uDpr;
        gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.);
      }`,
    fragmentShader: `
      varying float vGain;
      void main() { gl_FragColor = vec4(vec3(.051,.082,.085)*vGain,1.); }`
  }))
  connections.frustumCulled = false
  connections.renderOrder = 3
  scene.add(lights,connections)

  const projected = new THREE.Vector3()
  function update(width, height) {
    const scale = uniforms.uBreath.value
    const bob = Math.sin(uniforms.uTime.value*2.1)*.005*uniforms.uMotion.value
    for (let i = 0; i < nodes.length; ++i) {
      const n = nodes[i]
      const a = n.focus
      n.point.set(n.x*scale, n.y*scale + a*(.115 + bob), n.z + a*(.427-n.z))
      centers.setXYZ(i,n.point.x,n.point.y,n.point.z)
      intensity.setX(i,n.lit*(1 + n.hover + .55*a))
      states.setXYZW(i,kinds[n.session.state], n.lit, n.hover, a)
      projected.copy(n.point).project(camera)
      n.sx = (.5 + .5*projected.x)*width
      n.sy = (.5 - .5*projected.y)*height
    }
    centers.needsUpdate = states.needsUpdate = coords.needsUpdate = intensity.needsUpdate = true
  }
  function pick(x,y) {
    let closest = null
    let radius = 19*19
    for (let i = 0; i < nodes.length; ++i) {
      const n = nodes[i]
      const d = (x-n.sx)**2 + (y-n.sy)**2
      if (n.lit > .5 && d < radius) {
        closest = n
        radius = d
      }
    }
    return closest
  }
  return {nodes, update, pick}
}
