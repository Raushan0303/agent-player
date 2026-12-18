// Vesper's emblem: a ring of segments, one per project, tinted by that project's state, around a
// small warm-white core. It is painted once per state change and never animates or glows.
const tint = {
  needs: '#f59e0b',
  working: '#2dd4bf',
  review: 'rgba(244, 241, 234, .8)',
  idle: '#3b4453',
};
const TAU = Math.PI * 2;

export function drawEmblem(canvas, projects) {
  const size = 26;
  const ratio = Math.min(3, Math.max(2, devicePixelRatio || 1));
  const pixels = Math.round(size * ratio);
  if (canvas.width !== pixels) canvas.width = canvas.height = pixels;
  const g = canvas.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, pixels, pixels);
  g.setTransform(ratio, 0, 0, ratio, size / 2 * ratio, size / 2 * ratio);

  // Core.
  g.fillStyle = '#f4f1ea';
  g.beginPath();
  g.arc(0, 0, 3.3, 0, TAU);
  g.fill();

  // One segment per project.
  const count = Math.max(1, projects.length);
  const gap = count > 1 ? .44 : 0;
  g.lineCap = 'round';
  g.lineWidth = 2.4;
  projects.forEach(({ state }, index) => {
    const start = -Math.PI / 2 + index * TAU / count + gap / 2;
    g.strokeStyle = tint[state] ?? tint.idle;
    g.beginPath();
    g.arc(0, 0, 10.6, start, start + TAU / count - gap);
    g.stroke();
  });
}
