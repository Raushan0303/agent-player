// Vesper's emblem: a teal core inside a ring of segments, one per project, each tinted by that
// project's state. Painted once per state change; CSS turns the cached layer slowly.
const tint = {
  needs: '#f59e0b',
  working: '#2dd4bf',
  review: '#ece6da',
  idle: '#4b5563',
};
const TAU = Math.PI * 2;

export function drawEmblem(canvas, projects) {
  const size = 40;
  const ratio = Math.min(3, Math.max(2, devicePixelRatio || 1));
  const pixels = Math.round(size * ratio);
  if (canvas.width !== pixels) canvas.width = canvas.height = pixels;
  const g = canvas.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, pixels, pixels);
  g.setTransform(ratio, 0, 0, ratio, size / 2 * ratio, size / 2 * ratio);

  // Ring bed: a dark channel the segments sit in.
  g.lineWidth = 6;
  g.strokeStyle = 'rgba(6, 10, 15, .92)';
  g.beginPath();
  g.arc(0, 0, 16, 0, TAU);
  g.stroke();

  // Core: white-hot centre falling off through Vesper teal.
  const core = g.createRadialGradient(0, 0, 0, 0, 0, 12.5);
  core.addColorStop(0, '#ffffff');
  core.addColorStop(.16, '#c9fff6');
  core.addColorStop(.38, '#2dd4bf');
  core.addColorStop(.7, 'rgba(15, 118, 110, .55)');
  core.addColorStop(1, 'rgba(15, 118, 110, 0)');
  g.fillStyle = core;
  g.beginPath();
  g.arc(0, 0, 12.5, 0, TAU);
  g.fill();

  // Segments.
  const count = Math.max(1, projects.length);
  const gap = count > 1 ? .34 : 0;
  g.lineCap = 'round';
  projects.forEach(({ state }, index) => {
    const start = -Math.PI / 2 + index * TAU / count + gap / 2;
    const end = start + TAU / count - gap;
    const color = tint[state] ?? tint.idle;
    g.shadowColor = color;
    g.shadowBlur = state === 'needs' ? 7 : state === 'working' ? 5 : 0;
    g.lineWidth = 3.2;
    g.strokeStyle = color;
    g.beginPath();
    g.arc(0, 0, 16, start, end);
    g.stroke();
  });
  g.shadowBlur = 0;

  // A glint along the upper left, as if the ring were polished glass.
  g.lineWidth = .9;
  g.strokeStyle = 'rgba(255, 255, 255, .55)';
  g.beginPath();
  g.arc(0, 0, 19.1, Math.PI * 1.08, Math.PI * 1.42);
  g.stroke();
}
