// Demo harness: ?still=1, motion preferences, the desktop preview scale, the frame meter and window.__lab.

export const params = new URLSearchParams(location.search);
export const still = params.get('still') === '1';
const reduce = matchMedia('(prefers-reduced-motion: reduce)');
const root = document.documentElement;

/** True when UI motion may run: not in the still harness, and not when the user asked for less motion. */
export const lively = () => !still && !reduce.matches;

root.classList.toggle('still', still);

// The phone layout fills the viewport up to 600 px. Wider windows get the framed preview,
// scaled down uniformly when the window is too short to show all of it.
const desktop = matchMedia('(min-width: 601px)');
export const isDesktop = () => desktop.matches;
export let previewScale = 1;
function fit() {
  previewScale = desktop.matches ? Math.min(1, (innerHeight - 40) / 864, (innerWidth - 40) / 410) : 1;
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

// Frame meter. It only runs while it is shown (F, or ?fps=1), so an idle page asks for no frames.
const display = document.querySelector('.lab-fps');
let fps = 0, ms = 0, frames = 0, epoch = 0, handle = 0;
const metering = () => !display.classList.contains('off') && !document.hidden;
function sample(now) {
  if (!epoch) epoch = now;
  else frames++;
  const elapsed = now - epoch;
  if (elapsed >= 500) {
    fps = Math.round(frames * 1000 / elapsed);
    ms = Math.round(elapsed * 10 / Math.max(1, frames)) / 10;
    epoch = now;
    frames = 0;
    display.textContent = fps + ' fps · ' + ms.toFixed(1) + ' ms';
  }
  handle = requestAnimationFrame(sample);
}
function meter() {
  cancelAnimationFrame(handle);
  handle = 0;
  frames = epoch = 0;
  if (metering()) handle = requestAnimationFrame(sample);
}
function visibility() {
  root.classList.toggle('paused', document.hidden);
  meter();
}

export function installLab(api) {
  if (params.get('fps') === '1') display.classList.remove('off');
  window.__lab = {
    ready: false,
    ...api,
    stats: () => ({ fps: handle ? fps : null, ms: handle ? ms : null, pixelRatio: devicePixelRatio, previewScale, ...api.stats?.() }),
  };
  document.addEventListener('visibilitychange', visibility);
  visibility();
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') api.close?.();
    if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
    if (event.target.closest?.('input, textarea, [contenteditable]')) return;
    const key = event.key.toLowerCase();
    if (key === 'f') {
      display.classList.toggle('off');
      meter();
    }
    if (key === 'l') api.replayIntro?.();
  });
}
