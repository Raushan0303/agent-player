// The entire rotor is painted only when a project changes state. The browser
// can turn the cached 56 px layer without redrawing the gradients every frame.
const tint = {
  working: '#2dd4bf',
  needs: '#f59e0b',
  review: '#f4f1ea',
  idle: '#5b6779',
};
const tau = Math.PI * 2;

export function drawCore(canvas, projects, ratio) {
  const g = canvas.getContext('2d');
  const pixels = Math.round(56 * ratio);
  canvas.width = canvas.height = pixels;
  const scale = pixels / 56;
  g.setTransform(scale, 0, 0, scale, pixels / 2, pixels / 2);

  function disk(radius, stops) {
    const light = g.createRadialGradient(0, 0, 0, 0, 0, radius);
    for (const [stop, value] of stops) light.addColorStop(stop, value);
    g.fillStyle = light;
    g.beginPath();
    g.arc(0, 0, radius, 0, tau);
    g.fill();
  }

  disk(28, [[0, '#0e7978'], [.6, '#102b32'], [.85, '#080e14'], [1, '#2dd4bf00']]);
  disk(17.2, [[0, '#f4fffa'], [.13, '#c6fff6'], [.3, '#50efd8'], [.4, '#25bda9'],
    [.43, '#127b72'], [.56, '#12484b'], [.83, '#08181f'], [.95, '#112e36'], [1, '#0a1117']]);

  const angle = tau / projects.length;
  const metal = g.createLinearGradient(-23, -21, 19, 25);
  metal.addColorStop(0, '#576a7b');
  metal.addColorStop(.15, '#96abb9');
  metal.addColorStop(.24, '#46515f');
  metal.addColorStop(.55, '#1b232f');
  metal.addColorStop(.78, '#2e3743');
  metal.addColorStop(.96, '#637b87');
  metal.addColorStop(1, '#2a333a');

  // The leading edge of each plate is swept back toward the light.
  function plate(start, outer, inner, fill) {
    g.beginPath();
    g.arc(0, 0, outer, start + .046, start + angle - .044);
    g.arc(0, 0, inner, start + angle - .21, start - .097, true);
    g.closePath();
    g.fillStyle = fill;
    g.fill();
  }
  function edge(radius, start, length, color, width) {
    g.beginPath();
    g.arc(0, 0, radius, start, start + length);
    g.lineWidth = width;
    g.strokeStyle = color;
    g.stroke();
  }

  projects.forEach(({ state }, index) => {
    const start = -Math.PI * .71 + index * angle;
    const color = tint[state] || tint.idle;
    plate(start, 26, 17.3, metal);
    plate(start, 25.8, 17.3, color + '12');
    edge(25.53, start + .055, angle - .115, '#dce8f590', .85);
    edge(24.3, start + .09, angle - .22, '#07111676', .65);
    edge(18.9, start, angle - .22, '#061219', 3);
    edge(19, start + .045, angle - .34, color + '55', 2.9);
    edge(19, start + .045, angle - .34, color, 1.45);
    edge(15.6, start - .1, angle - .15, '#2dd4bf7a', .75);
  });
}

export function drawVoice(target) {
  const heights = [3, 5, 8, 5, 11, 18, 10, 6, 12, 23, 32, 19, 28, 16, 8, 12, 19, 10, 6, 9, 5, 3, 3];
  heights.forEach((height, index) => {
    const bar = document.createElement('i');
    bar.style.setProperty('--wave', height + 'px');
    bar.style.setProperty('--intensity', Math.min(.91, .26 + height / 35));
    bar.style.setProperty('--delay', (-index * .18) + 's');
    target.append(bar);
  });
}
