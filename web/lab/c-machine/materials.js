import * as THREE from 'three';

export const light = {
  needs: new THREE.Color(5.2, 1.22, 0.017),
  working: new THREE.Color(0.015, 1.32, 1.1),
  review: new THREE.Color(0.5, 0.47, 0.405),
  idle: new THREE.Color(0.043, 0.05, 0.064)
};

export function studio(renderer, scene) {
  const room = new THREE.Scene();
  const walls = new THREE.Mesh(new THREE.SphereGeometry(24, 32, 24),
    new THREE.MeshBasicMaterial({ side: THREE.BackSide, color: 0x07090c }));
  room.add(walls);
  function panel(x, y, z, width, height, r, g, b, roll = 0) {
    const box = new THREE.Mesh(new THREE.PlaneGeometry(width, height),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(r, g, b) }));
    box.position.set(x, y, z);
    box.lookAt(0, 0, 0);
    box.rotateZ(roll);
    room.add(box);
  }
  panel(-4.4, 6, 1.4, 7.5, 3.25, 18, 18.6, 19, -0.34);
  panel(-5.3, 1.5, -7, 0.6, 10, 8.4, 8.9, 9.3, -0.12);
  panel(6.5, 1, -5.4, 0.68, 10, 7.5, 8.05, 8.5, 0.1);
  panel(1, -6, -2.7, 8, 1.1, 0.1, 0.96, 0.94);
  panel(2, 1.4, 7, 6.5, 6, 1.18, 1.23, 1.3, -0.22);
  panel(-1, 2.2, -7.5, 9, 0.7, 2.8, 3, 3.4);
  const generator = new THREE.PMREMGenerator(renderer);
  scene.environment = generator.fromScene(room).texture;
  generator.dispose();
  for (const mesh of room.children) {
    mesh.material.dispose();
    mesh.geometry.dispose();
  }
}

export function brushedMap(random) {
  const canvas = document.createElement('canvas');
  const size = canvas.width = canvas.height = 512;
  const ctx = canvas.getContext('2d');
  const pixels = ctx.createImageData(size, size);
  const data = pixels.data;
  const streaks = new Float32Array(size);
  for (let x = 0; x < size; x++) streaks[x] = (random() - 0.5) * 21;
  for (let y = 0; y < size; y++) {
    const row = (random() - 0.5) * 3;
    for (let x = 0; x < size; x++) {
      const offset = 4 * (x + size * y);
      const u = (x + 0.5) / size - 0.5, v = (y + 0.5) / size - 0.5;
      const du = Math.abs(u) - 0.391, dv = Math.abs(v) - 0.391;
      const ax = Math.max(du, 0), ay = Math.max(dv, 0);
      const l = Math.sqrt(ax * ax + ay * ay);
      const d = Math.min(0, Math.max(du, dv)) + l - 0.041;
      const groove = 27 * Math.sin(d * 410) * Math.exp(-d * d * 34000);
      data[offset] = 128 + streaks[x] + (random() - 0.5) * 6 + groove * Math.sign(u) * (l ? ax / l : 0);
      data[offset + 1] = 128 + row + (random() - 0.5) * 6 - groove * Math.sign(v) * (l ? ay / l : 0);
      data[offset + 2] = 255;
      data[offset + 3] = 255;
    }
  }
  ctx.putImageData(pixels, 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.anisotropy = 4;
  return texture;
}

// Vertex lighting keeps the moving pulse continuous between the plate,
// chamfer and light guide without a point light for every edge.
function illuminate(material, sector, metal) {
  material.customProgramCacheKey = () => metal ? 'machined' : 'guide';
  material.onBeforeCompile = shader => {
    shader.uniforms.travel = sector.travel;
    shader.uniforms.reveal = sector.reveal;
    // Centroid interpolation prevents extrapolation of the HDR colour
    // beyond the fine bevels when a pixel is only partly covered by MSAA.
    shader.vertexShader = shader.vertexShader.replace('#include <color_pars_vertex>',
      THREE.ShaderChunk.color_pars_vertex.replace('varying ', 'centroid varying '));
    shader.fragmentShader = shader.fragmentShader.replace('#include <color_pars_fragment>',
      THREE.ShaderChunk.color_pars_fragment.replace('varying ', 'centroid varying '));
    shader.vertexShader = `
      attribute float spill;
      uniform float travel;
      centroid varying float edgeLight, occlusion; uniform float reveal;
    ` + shader.vertexShader.replace('#include <begin_vertex>', `
      #include <begin_vertex>
      occlusion = smoothstep(-1., -0.56, dot(normalize(position), normal));
      float delta = abs(position.y) - travel;
      float pulse = 1.0 + 2.4 * exp(-delta * delta * 110.0);
      float attenuation = 0.54 + 0.46 * (1.0 - abs(position.y));
      edgeLight = pulse * attenuation * ${metal ? 'spill' : '1.0'};
    `);
    shader.fragmentShader = 'centroid varying float edgeLight, occlusion; uniform float reveal;\n' + shader.fragmentShader;
    if (metal) {
      shader.fragmentShader = shader.fragmentShader.replace('#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\n totalEmissiveRadiance *= edgeLight;')
        .replace('#include <opaque_fragment>', `
          // Indirect studio fill and the teal reflection inside the raised shell.
          float cavity = 1. - occlusion;
          float reflected = cavity * reveal;
          outgoingLight *= mix(.07 + reveal * .74, 1., occlusion);
          outgoingLight += min(vec3(.039), diffuseColor.rgb * .59)
            + vec3(.002, .003, .0036)
            + reflected * (vec3(.003,.021,.021) + diffuseColor.rgb * .56);
          outgoingLight = clamp(outgoingLight, vec3(0.), vec3(.92) + totalEmissiveRadiance);
          #include <opaque_fragment>
        `);
    } else {
      shader.fragmentShader = shader.fragmentShader.replace('#include <color_fragment>',
        '#include <color_fragment>\n diffuseColor.rgb *= (gl_FrontFacing ? edgeLight : 0.03) * (1. - smoothstep(.05,.72,reveal));');
    }
  };
  return material;
}

export function plateMaterial(map, roughness, sector) {
  return illuminate(new THREE.MeshPhysicalMaterial({
    color: 0x1d2127, metalness: 1, roughness, clearcoat: 0.35, clearcoatRoughness: 0.25,
    envMapIntensity: 1.1, normalMap: map, normalScale: new THREE.Vector2(0.95, 0.82),
    emissive: light[sector.project.state], vertexColors: true
  }), sector, true);
}

export function railMaterial(sector) {
  return illuminate(new THREE.MeshBasicMaterial({
    color: light[sector.project.state], vertexColors: true, side: THREE.DoubleSide
  }), sector, false);
}

export function plasma() {
  return new THREE.Mesh(new THREE.SphereGeometry(0.36, 64, 48), new THREE.ShaderMaterial({
    uniforms: { time: { value: 0 }, power: { value: 1 } },
    vertexShader: `
      varying vec3 local, eye, norm;
      void main(){
        local = position / 0.36;
        vec4 mv = modelViewMatrix * vec4(position, 1.);
        norm = normalMatrix * normal;
        eye = -mv.xyz;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      varying vec3 local, eye, norm;
      uniform float time, power;
      float hash(vec3 p) {
        p = fract(p * vec3(0.1031, 0.103, 0.0973));
        p += dot(p, p.yxz + 33.33);
        return fract((p.x + p.y) * p.z);
      }
      float noise(vec3 p){
        vec3 i = floor(p), f = fract(p);
        f = f * f * (3. - 2. * f);
        vec3 a = vec3(1.,0.,0.);
        return mix(mix(mix(hash(i), hash(i+a), f.x),
                       mix(hash(i+a.yxz), hash(i+a+a.yxz), f.x), f.y),
                   mix(mix(hash(i+a.yzx), hash(i+a+a.yzx), f.x),
                       mix(hash(i+a.yzx+a.yxz), hash(i+1.), f.x), f.y), f.z);
      }
      float fbm(vec3 p){
        const mat3 rot = mat3(0.,.8,.6, -.8,.36,-.48, -.6,-.48,.64);
        float sum = 0., weight = .55;
        for(int i=0; i<4; i++){
          sum += weight * noise(p);
          weight *= .5;
          p = rot * p * 2.13 + 1.7;
        }
        return sum;
      }
      void main(){
        float view = max(0., dot(normalize(eye), normalize(norm)));
        vec3 p = local * 2.4 + vec3(.06, -.14, .12) * time;
        float warp = fbm(p + time * .055);
        float cloud = fbm(p * 1.8 + 3.2 * warp);
        float filaments = exp(-34. * abs(cloud - .51));
        vec3 plasma = mix(vec3(.001,.05,.066),vec3(.008,2.36,1.87), cloud * cloud);
        plasma += vec3(.016,.82,.72) * filaments;
        plasma += vec3(3.2,5.8,5.15) * pow(view, 9.) * (.55 + warp);
        plasma += vec3(.01,1.87,1.6) * pow(1.-view, 3.1);
        gl_FragColor = vec4(plasma * power, 1.);
      }`
  }));
}
