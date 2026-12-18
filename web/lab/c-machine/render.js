import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

export function output(scene, camera) {
  const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.info.autoReset = false;
  document.querySelector('#stage').prepend(renderer.domElement);
  const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
  const composer = new EffectComposer(renderer, target);
  composer.addPass(new RenderPass(scene, camera));
  // This pass halves its input size internally before extracting highlights.
  composer.addPass(new UnrealBloomPass(new THREE.Vector2(2, 2), 0.265, 0.3, 0.99));
  composer.addPass(new OutputPass());

  let maximum, ratio, width, height;
  let frames = 0, elapsed = 0, cost = 0, fps = 0, ms = 0;
  let duration = 0, total = 0, samples = 0, headroom = 0;
  const badge = document.querySelector('.lab-fps');
  const gl = renderer.getContext();
  const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const query = timer && gl.createQuery();
  let pending = false, measuring = false, gpu = 0;

  function setScale(next) {
    ratio = next;
    renderer.setDrawingBufferSize(width, height, ratio);
    composer.setSize(Math.floor(width * ratio), Math.floor(height * ratio));
  }
  function reset() {
    frames = elapsed = cost = duration = total = samples = headroom = gpu = 0;
  }
  function resize() {
    width = innerWidth;
    height = innerHeight;
    maximum = Math.min(devicePixelRatio, 2);
    setScale(maximum);
    camera.aspect = width / height;
    reset();
  }
  function begin() {
    renderer.info.reset();
    if (!timer) return;
    if (pending && gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) {
      if (!gl.getParameter(timer.GPU_DISJOINT_EXT)) gpu = gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6;
      pending = false;
    }
    measuring = !pending && frames % 6 === 0;
    if (measuring) gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
  }
  function draw(delta, started) {
    composer.render(delta / 1000);
    if (measuring) {
      gl.endQuery(timer.TIME_ELAPSED_EXT);
      pending = true;
    }
    if (delta <= 0) return;
    // Exclude display sync wait. Without a GPU timer, missed refreshes
    // contribute to the work estimate, including on Safari.
    const work = Math.max(performance.now() - started, gpu, delta > 11 ? delta : 0);
    frames++;
    elapsed += delta;
    cost += work;
    duration += delta;
    total += work;
    samples++;
    if (elapsed >= 500) {
      fps = Math.round(1000 * frames / elapsed);
      ms = Math.round(cost * 10 / frames) / 10;
      if (!badge.hidden) badge.textContent = fps + ' fps · ' + ms.toFixed(1) + ' ms';
      frames = elapsed = cost = 0;
    }
    if (duration >= 1000) {
      const avg = total / samples;
      headroom = avg < 5.8 ? headroom + duration : 0;
      if (avg > 7.5 && ratio > 1.25) setScale(Math.max(1.25, ratio - 0.25));
      else if (headroom >= 3000 && ratio < maximum) {
        setScale(Math.min(maximum, ratio + 0.25));
        headroom = 0;
      }
      duration = total = samples = 0;
    }
  }
  function stats() {
    return { fps, ms, drawCalls: renderer.info.render.calls, triangles: renderer.info.render.triangles, pixelRatio: ratio };
  }
  resize();
  return { renderer, draw, begin, reset, resize, stats, badge,
    get width() { return width; }, get height() { return height; }, get ratio() { return ratio; } };
}
