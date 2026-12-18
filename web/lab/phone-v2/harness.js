// Demo harness: ?still=1, motion preferences, the desktop preview scale, the frame meter and window.__lab.
import { gsap } from 'gsap';

export const params = new URLSearchParams(location.search);
export const still = params.get('still') === '1';
const reduce = matchMedia('(prefers-reduced-motion: reduce)');
const root = document.documentElement;

/** Seconds for a UI motion: zero when still, short when the user asked for less motion. */
export const dur = seconds => (still ? 0 : reduce.matches ? Math.min(seconds, .12) : seconds);
/** True when ambient and decorative motion may run. */
export const lively = () => !still && !reduce.matches;

root.classList.toggle('still', still);

// The phone layout fills the viewport up to 600 px. Wider windows get the framed preview,
// scaled down uniformly when the window is too short to show all of it.
const desktop = matchMedia('(min-width: 601px)');
export const isDesktop = () => desktop.matches;
export let previewScale = 1;
function fit() {
  previewScale = desktop.matches ? Math.min(1, (innerHeight - 40) / 871, (innerWidth - 40) / 417) : 1;
  root.style.setProperty('--preview-scale', previewScale);
}
fit();
addEventListener('resize', fit);

// On phones, lift the dock above the software keyboard and note when one is open.
const view = window.visualViewport;
function keyboard() {
  if (!view || desktop.matches) return;
  const inset = Math.max(0, innerHeight - view.height - view.offsetTop);
  root.style.setProperty('--kb', (inset > 80 ? inset : 0) + 'px');
  root.classList.toggle('keyboard', inset > 80);
}
view?.addEventListener('resize', keyboard);
view?.addEventListener('scroll', keyboard);

// Frame meter: counts real animation frames; reads no layout and allocates nothing per frame.
const display = document.querySelector('.lab-fps');
let fps = 0, ms = 0, frames = 0, epoch = 0, handle = 0;
function sample(now) {
  if (!epoch) epoch = now;
  else frames++;
  const elapsed = now - epoch;
  if (elapsed >= 500) {
    fps = Math.round(frames * 1000 / elapsed);
    ms = Math.round(elapsed * 10 / Math.max(1, frames)) / 10;
    epoch = now;
    frames = 0;
    if (!display.classList.contains('off')) display.textContent = fps + ' fps · ' + ms.toFixed(1) + ' ms';
  }
  handle = requestAnimationFrame(sample);
}
function visibility() {
  root.classList.toggle('paused', document.hidden);
  gsap.globalTimeline.paused(document.hidden);
  cancelAnimationFrame(handle);
  frames = epoch = 0;
  if (!document.hidden) handle = requestAnimationFrame(sample);
}

export function installLab(api) {
  window.__lab = {
    ready: false,
    stats: () => ({ fps, ms, pixelRatio: devicePixelRatio, previewScale, ...api.stats?.() }),
    ...api,
  };
  document.addEventListener('visibilitychange', visibility);
  visibility();
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') api.close?.();
    if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
    if (event.target.closest?.('input, textarea, [contenteditable]')) return;
    const key = event.key.toLowerCase();
    if (key === 'f') display.classList.toggle('off');
    if (key === 'l') api.replayIntro?.();
  });
}
