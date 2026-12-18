import * as THREE from 'three'

// Shared by the cut lines, the points, the volume fill and the light inlays.
// Using the same pivot and falloff keeps even the very fine strokes registered.
const transform = /* glsl */ `
  uniform float uTime, uMotion, uBreath, uWave, uVoice, uEyes;
  uniform mat3 uHead;
  float square(float v) { return v*v; }
  float pulse(vec3 p) {
    return uVoice * exp(-square((p.y - uWave - .065*abs(p.x))/.062));
  }
  float headWeight(vec3 p) {
    return smoothstep(.245, .451, p.y + .58*max(0.,p.z-.085));
  }
  vec3 pose(vec3 p, vec3 n) {
    float weight = headWeight(p);
    vec3 hinge = vec3(0.,.423,0.);
    p += n*(.011*pulse(p)*uMotion);
    p = mix(p, hinge + uHead*(p-hinge), weight);
    p.xz *= mix(uBreath, 1., weight);
    p.y += (1.-weight)*(.12+p.y)*(uBreath-1.);
    return p;
  }
`

const vertexShader = /* glsl */ `
  ${transform}
  uniform highp samplerCube uStudio;
  uniform float uDraw, uGather, uPixels, uDpr;
  attribute float aSeed, aAO;
  varying vec3 vColor;
  varying float vHeight, vAlpha;
  // Curl of a periodic vector potential, projected onto the local tangent plane.
  vec3 flow(vec3 p, vec3 n) {
    vec3 q = p*31. + vec3(0.,-uTime*.84,uTime*.36);
    vec3 curl = vec3(-cos(q.y), -cos(q.z), -cos(q.x));
    curl.y += 1.7*sin(uTime*.59 + aSeed*6.283);
    return (curl - n*dot(n,curl))*.00155;
  }
  void main() {
    vec3 q = position;
    float fade = smoothstep(-.156, .081, q.y - .14*q.x*q.x);
    float wave = pulse(q);
    float seed = aSeed;
    float reveal = smoothstep(-.018,.048, uDraw - q.y);
    float spark = 1.;
    #ifdef MOTES
      q += flow(q, normal)*uMotion;
      float dispersion = square(1.-uGather)*(.57+.53*seed);
      vec3 scatter = vec3(sin(357.2*seed),cos(943.4*seed),sin(548.6*seed));
      q += (normal*.76 + scatter) * dispersion;
      float loose = pow(seed,31.) * (.006+.049*(1.-fade));
      q += (scatter*.54 + normal)*loose;
      spark = (.45 + .95*seed*seed) * (1. + .135*uMotion*sin(seed*185.+uTime*1.9));
    #endif
    vec3 n = normalize(mix(normal, uHead*normal, headWeight(position)));
    vec3 p = pose(q,normal);
    vec3 view = normalize(cameraPosition - p);
    float d = dot(n,view);
    float rim = pow(1.-clamp(abs(d),0.,1.), 3.);
    float key = pow(max(0.,dot(n,normalize(vec3(-.96,.48,.09)))),8.);
    float crown = pow(max(0., n.y),6.);
    float clavicle = smoothstep(.067,.17,position.y) * (1.-smoothstep(.23,.33,position.y));
    vec3 studio = textureLod(uStudio, reflect(-view,n), 2.15).rgb;
    vec3 sea = vec3(.026,.82,.705);
    vec3 ice = vec3(1.,.96,.848);
    float temple = smoothstep(.015,.145,-position.x);
    vec3 hue = mix(sea, ice, clamp(.99*key + rim*temple*.84,0.,1.));
    float orbit = square((abs(position.x)-.087)/.074) + square((position.y-.614)/.047);
    float eyeShadow = 1. - .86*exp(-orbit);
    float depth = smoothstep(-.27,.04,d) * mix(.64,1.,smoothstep(-.18,.15,p.z));
    float lighting = aAO*depth*eyeShadow;
    float back = smoothstep(-.115,.135,position.z);
    float chinY = .324 + .59*abs(position.x) + 1.4*position.x*position.x;
    float chin = exp(-square((position.y-chinY)/.012))*back*(1.-smoothstep(.10,.15,abs(position.x)));
    float x = abs(position.x);
    float arch = .111 + .048*smoothstep(0.,.28,x) - .036*smoothstep(.29,.49,x);
    float collar = exp(-square((position.y-arch-.009)/.008))
      * smoothstep(.008,.085,x) * (1.-smoothstep(.36,.49,x)) * back;
    float tendon = exp(-square((x-.023-.31*(position.y-.135))/.013))
      * smoothstep(.128,.214,position.y) * (1.-smoothstep(.32,.39,position.y)) * back;
    float detail = collar*.78 + tendon*.29;
    hue = mix(hue,ice,clamp(detail*temple*.94,0.,1.));
    float sculpt = .16*crown + .56*key + .88*chin + .27*clavicle*max(n.y,0.) + detail;
    float under = smoothstep(.32,.44,position.y) * (1.-smoothstep(.47,.6,position.y));
    lighting *= 1. - .68*under*(1.-back);
    vec3 tint = hue*(.078 + rim*1.08 + sculpt) + .086*studio;
    vHeight = position.y;
    vAlpha = fade*depth;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.);
    #ifdef MOTES
      float size = (.00226 + .00143*seed + rim*.00035);
      gl_PointSize = max(1.45, size * uPixels * 2.724 / gl_Position.w);
      float gather = mix(.049,1.,uGather*uGather);
      vColor = (tint*1.4 + vec3(.39,1.,.87)*wave) * spark*lighting*fade*gather;
      vColor *= smoothstep(0.,.12,uGather) * mix(.36,1.,reveal);
    #endif
    #ifdef FILL
      vColor = ((.047+.065*rim+.15*detail)*tint + sea*.002 + vec3(.019,.094,.08)*wave)*lighting*fade;
    #endif
    #ifdef SECTIONS
      vColor = (.042*hue + .064*tint)*lighting*fade*uDpr;
    #endif
  }
`

const fragmentShader = /* glsl */ `
  uniform float uDraw, uTime, uMotion;
  varying vec3 vColor;
  varying float vHeight, vAlpha;
  void main() {
    vec3 color = vColor;
    #ifdef MOTES
      vec2 v = gl_PointCoord*2.-1.;
      float r = dot(v,v);
      color *= max(0.,exp(-3.85*r)-.022);
    #else
      float height = vHeight;
      color *= smoothstep(-.001, .015, uDraw-height);
      #ifdef FILL
        float sweep = mix(uDraw, -.21+1.18*fract((uTime+.65)/6.), step(1.1,uDraw));
        float dist = abs(height - sweep);
        float width = max(.00053,fwidth(height)*.55);
        float band = 1. - smoothstep(0.,width*1.5,dist);
        float glow = exp(-dist*110.);
        float level = (uDraw < 1.1) ? 1. : .65*uMotion;
        color += vec3(.37,1.,.87)*(band*.97 + glow*.135)*level*vAlpha;
      #endif
    #endif
    gl_FragColor = vec4(color,1.);
  }
`

function additive(uniforms, vertex, fragment, defines = {}) {
  return new THREE.ShaderMaterial({
    uniforms, defines, vertexShader: vertex, fragmentShader: fragment,
    transparent: true, blending: THREE.AdditiveBlending,
    depthWrite: false, depthTest: false
  })
}

function surfaceGeometry(buffer, indices) {
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.InterleavedBufferAttribute(buffer, 3, 0))
  g.setAttribute('normal', new THREE.InterleavedBufferAttribute(buffer, 3, 3))
  g.setAttribute('aAO', new THREE.InterleavedBufferAttribute(buffer, 1, 6))
  g.setAttribute('aSeed', new THREE.InterleavedBufferAttribute(buffer, 1, 7))
  if (indices) g.setIndex(new THREE.BufferAttribute(indices, 1))
  return g
}

function ribbon(curve, uniforms, eyes) {
  const coords = [], uv = [], indices = []
  for (const sign of eyes ? [-1,1] : [1]) {
    for (let i = 0; i < curve.length; i += 3) {
      const j = coords.length/3
      if (i) indices.push(j-2,j-1,j, j,j-1,j+1)
      for (const dir of [-1,1]) {
        coords.push(sign*curve[i], curve[i+1], curve[i+2])
        uv.push(i/(curve.length-3), dir)
      }
    }
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(coords,3))
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv,2))
  geometry.setIndex(indices)
  const mat = additive(uniforms, /* glsl */ `
    ${transform}
    varying vec2 vUv;
    void main(){
      vUv = uv;
      vec3 p = position;
      #ifdef EYE
        p.y += .025 * uv.y;
      #else
        p.x += .012 * uv.y;
      #endif
      p = pose(p, vec3(0.,0.,1.));
      gl_Position = projectionMatrix * modelViewMatrix * vec4(p,1.);
    }`, /* glsl */ `
    uniform float uEyes, uVoice, uDraw;
    varying vec2 vUv;
    void main(){
      float u = vUv.x, v = abs(vUv.y);
      float taper = max(0.,sin(3.14159*u));
      vec3 c;
      #ifdef EYE
        float open = smoothstep(0.,.09,uEyes - .91*abs(2.*u-1.));
        float w = (0.010+.073*taper)*open + .002;
        float aa = max(.385*w,.5*fwidth(vUv.y));
        float core = 1. - smoothstep(.615*w-aa,.615*w+aa,v);
        float halo = exp(-v*5.6)*taper;
        c = (vec3(.83,5.65,4.35)*core + vec3(.008,.68,.52)*halo)
          * (1.+1.3*uVoice) * open * smoothstep(0.,.25,taper);
      #else
        float intensity = smoothstep(0.,.67,u) * (1. - smoothstep(.82,.91,u));
        float drawn = smoothstep(.86,.92,uDraw);
        c = (vec3(.18,1.,.83)*exp(-v*21.) + vec3(.02,.125,.103)*exp(-v*5.))*intensity*drawn;
      #endif
      gl_FragColor = vec4(c,1.);
    }`, eyes ? { EYE: 1 } : {})
  mat.side = THREE.DoubleSide
  mat.forceSinglePass = true
  return new THREE.Mesh(geometry, mat)
}

export function addFigure({scene, uniforms}, model) {
  const skin = new THREE.InterleavedBuffer(model.skin, 8)
  const particles = new THREE.InterleavedBuffer(model.points, 8)
  const surface = flag => additive(uniforms, vertexShader, fragmentShader, { [flag]: 1 })
  const veil = new THREE.Mesh(surfaceGeometry(skin, model.faces), surface('FILL'))
  const cuts = new THREE.LineSegments(surfaceGeometry(skin, model.lines), surface('SECTIONS'))
  const cloud = new THREE.Points(surfaceGeometry(particles), surface('MOTES'))
  scene.add(veil, cuts, cloud, ribbon(model.eyes, uniforms, true), ribbon(model.crest, uniforms, false))
}
