import { gsap } from 'gsap';

const query = new URLSearchParams(location.search);
const still = query.get('still') === '1';
const reduce = matchMedia('(prefers-reduced-motion: reduce)');
const root = document.documentElement;
const display = document.querySelector('.lab-fps');
export const pixelRatio = Math.min(2, devicePixelRatio || 1);
export const duration = seconds => still ? 0 : reduce.matches ? .1 : seconds;
export const ambient = () => !still && !reduce.matches;
export const startProject = query.get('open');

function motionPreference() {
  root.classList.toggle('live', ambient());
}
reduce.addEventListener('change', motionPreference);
motionPreference();

// Keep the logical 390 x 844 layout even in a short desktop preview.
const desktop = matchMedia('(min-width: 601px)');
export let previewScale = 1;
function fitScreen() {
  const view = window.visualViewport;
  previewScale = desktop.matches ? Math.min(1, (innerHeight - 36) / 844) : 1;
  root.style.setProperty('--preview-scale', previewScale);
  if (desktop.matches || !view || view.scale !== 1) return;
  root.style.setProperty('--viewport-height', view.height + 'px');
  root.style.setProperty('--viewport-top', view.offsetTop + 'px');
  const focused = document.activeElement;
  if (focused?.matches('.editor textarea')) {
    focused.scrollIntoView({ block: 'nearest' });
  }
}
window.addEventListener('resize', fitScreen);
window.visualViewport?.addEventListener('resize', fitScreen);
window.visualViewport?.addEventListener('scroll', fitScreen);
fitScreen();

let fps = 0, ms = 0, frames = 0, epoch = 0, frame;
function measure(now) {
  if (!epoch) epoch = now;
  else frames++;
  const elapsed = now - epoch;
  if (elapsed >= 500) {
    fps = Math.round(frames * 1000 / elapsed);
    ms = Math.round(elapsed * 10 / frames) / 10;
    epoch = now;
    frames = 0;
    if (!display.classList.contains('off')) display.textContent = fps + ' fps · ' + ms.toFixed(1) + ' ms';
  }
  frame = requestAnimationFrame(measure);
}

function visibility() {
  root.classList.toggle('paused', document.hidden);
  gsap.globalTimeline.paused(document.hidden);
  cancelAnimationFrame(frame);
  frames = epoch = 0;
  if (!document.hidden) frame = requestAnimationFrame(measure);
}

export function installLab(controls) {
  window.__lab = {
    ready: false,
    stats: () => ({ fps, ms, drawCalls: 0, triangles: 0, pixelRatio }),
    ...controls,
  };
  document.addEventListener('visibilitychange', visibility);
  visibility();
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') controls.close();
    if (event.metaKey || event.ctrlKey || event.altKey || event.repeat ||
        event.target.closest?.('input, textarea, [contenteditable]')) return;
    if (event.key.toLowerCase() === 'f') display.classList.toggle('off');
    if (event.key.toLowerCase() === 'l') controls.replayIntro();
  });
}
