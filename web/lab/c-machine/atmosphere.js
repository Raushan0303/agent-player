import * as THREE from 'three';

const quadVertex = `
  varying vec2 coord;
  void main(){
    coord = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
  }`;

export function atmosphere(scene, random) {
  const sky = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
    depthTest: false, depthWrite: false,
    uniforms: { origin: { value: new THREE.Vector2() }, aspect: { value: 1 }, power: { value: 1 } },
    vertexShader: `
      varying vec2 coord;
      void main(){ coord = uv; gl_Position = vec4(position.xy, 1., 1.); }`,
    fragmentShader: `
      uniform vec2 origin;
      uniform float aspect, power;
      varying vec2 coord;
      void main(){
        vec2 p = (coord - origin) * vec2(aspect, 1.);
        vec2 q = p + vec2(.09, -.10);
        float haze = exp(-7.8 * dot(q,q));
        float vignette = 1. - smoothstep(.25, 1., length(p));
        vec3 bg = vec3(.0081, .0101, .0142);
        bg += vec3(.003, .005, .006) * vignette * coord.y;
        bg += vec3(.008, .015, .02) * haze * power;
        float grain = fract(52.982 * fract(dot(gl_FragCoord.xy, vec2(.06711, .005837))));
        gl_FragColor = vec4(bg + (grain - .5) * .00115, 1.);
      }`
  }));
  sky.frustumCulled = false;
  sky.renderOrder = -10;
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(5.6, 5.6), new THREE.ShaderMaterial({
    uniforms: { power: { value: 1 } },
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
    vertexShader: quadVertex,
    fragmentShader: `
      varying vec2 coord;
      uniform float power;
      void main(){
        vec2 p = 5.6 * (coord - 0.5);
        p.y *= 1.45;
        float r = length(p);
        float aa = fwidth(r);
        float line = min(abs(r - .65), abs(r - .9));
        float ring = (1. - smoothstep(0., aa + .002, line)) * min(1., .005 / aa);
        float halo = .155 * exp(-11. * r) + .057 * exp(-3.9 * r*r) + .013 * exp(-r*r);
        gl_FragColor = vec4(vec3(.074, 1., .88) * (halo + ring * .029) * power, 1.);
      }`
  }));
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -1.265;

  const spill = new THREE.Mesh(new THREE.PlaneGeometry(1.9, 0.72), new THREE.ShaderMaterial({
    uniforms: { power: { value: 1 } },
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
    vertexShader: quadVertex,
    fragmentShader: `
      varying vec2 coord;
      uniform float power;
      void main(){
        vec2 p = coord - .5;
        float glow = exp(-12. * length(p)) + 0.16 * exp(-19. * dot(p,p));
        gl_FragColor = vec4(vec3(.003, .19, .154) * glow * power, 1.);
      }`
  }));
  spill.position.set(0, -0.977, 0.19);

  const dustGeometry = new THREE.BufferGeometry();
  const positions = new Float32Array(3600);
  for (let i = 0; i < positions.length; i += 3) {
    positions[i] = 6 * random() - 3;
    positions[i + 1] = 4 * random() - 2;
    positions[i + 2] = 6 * random() - 3;
  }
  dustGeometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const motes = new THREE.Points(dustGeometry, new THREE.ShaderMaterial({
    uniforms: { time: { value: 0 }, pixelRatio: { value: 1 }, power: { value: 1 } },
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: `
      varying float intensity;
      uniform float time, pixelRatio, power;
      void main(){
        vec3 p = position;
        float seed = fract(dot(p, vec3(17.8, 43.9, 5.2)));
        p.x += .056 * sin(time * .13 + 33. * seed);
        p.y += .089 * cos(time * .21 + 17. * seed);
        vec4 mv = modelViewMatrix * vec4(p, 1.);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = pixelRatio * (1. + 1.9 * seed) * clamp(7.0 / -mv.z, .7, 1.75);
        intensity = power * (.004 + .024 * seed * seed)
          * smoothstep(0., .6, 3. - abs(p.x)) * smoothstep(0., .5, 2. - abs(p.y))
          * smoothstep(0., 2., 3. - abs(p.z));
      }`,
    fragmentShader: `
      varying float intensity;
      void main(){
        float v = 1. - smoothstep(.03, .5, length(gl_PointCoord - .5));
        gl_FragColor = vec4(vec3(.53,.85,.94) * v * intensity, 1.);
      }`
  }));
  scene.add(sky, floor, motes, spill);

  return function update(time, camera, motion, ratio, breath) {
    const skyUniforms = sky.material.uniforms;
    skyUniforms.aspect.value = camera.aspect;
    skyUniforms.origin.value.set(0.5 - 0.5 * camera.projectionMatrix.elements[8],
      0.5 - 0.5 * camera.projectionMatrix.elements[9]);
    skyUniforms.power.value = motion.ignition;
    const power = motion.lock * (1 - 0.86 * motion.focus);
    spill.material.uniforms.power.value = power * breath;
    floor.material.uniforms.power.value = power;
    motes.material.uniforms.time.value = time;
    motes.material.uniforms.pixelRatio.value = ratio;
    motes.material.uniforms.power.value = motion.ignition;
  };
}
