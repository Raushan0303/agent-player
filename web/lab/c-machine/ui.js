import * as THREE from 'three';

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function glyph(state) {
  const icon = element('i', 'glyph glyph-' + state);
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

function shorten(text) {
  if (text.length <= 46) return text;
  const space = text.lastIndexOf(' ', 45);
  return text.slice(0, space > 30 ? space : 45).trimEnd().replace(/ (and|can|the|to|so)$/i, '') + '…';
}

function attach(container, state, content) {
  const root = element('div', 'label ' + state);
  root.append(element('i', 'leader'), content);
  container.append(root);
  return { root, content, x: Infinity, y: Infinity, opacity: -1, left: false };
}

function place(label, x, y, opacity, left) {
  const root = label.root;
  if (opacity !== label.opacity) {
    root.style.opacity = opacity;
    label.opacity = opacity;
  }
  if (opacity === 0) return;
  if (left !== label.left) {
    root.classList.toggle('left', left);
    label.left = left;
  }
  if (Math.abs(x - label.x) > 0.25 || Math.abs(y - label.y) > 0.25) {
    root.style.transform = `translate3d(${x.toFixed(2)}px,${y.toFixed(2)}px,0)`;
    label.x = x;
    label.y = y;
  }
}

export function interfaceFor(fleet, sectors) {
  const summary = document.querySelector('#summary'), legend = document.querySelector('#legend');
  const projects = document.querySelector('#projects'), beads = document.querySelector('#beads');
  const panel = document.querySelector('#detail'), back = document.querySelector('#back');
  const projectTitle = document.querySelector('#project-title'), sessions = document.querySelector('#sessions');
  const counts = fleet.summary;
  for (const state of ['needs', 'working', 'review']) {
    const count = counts[state];
    const words = state === 'needs' ? (count === 1 ? 'needs you' : 'need you')
      : state === 'review' ? 'to review' : fleet.legend[state];
    summary.append(element('span', state, count + ' ' + words));
  }
  for (const state of ['working', 'needs', 'review', 'idle']) {
    const key = element('span');
    key.append(glyph(state), fleet.legend[state]);
    legend.append(key);
  }
  for (const s of sectors) {
    const p = s.project, button = element('button', 'project');
    const name = element('span', 'name');
    name.append(glyph(p.state), p.name);
    button.append(name);
    button.setAttribute('aria-label', p.name + ', ' + fleet.legend[p.state]);
    if (p.state === 'needs') {
      const ask = p.sessions.find(item => item.state === 'needs')?.ask;
      if (ask) button.append(element('small', '', shorten(ask.text)));
    }
    s.label = attach(projects, p.state, button);
  }
  function beadLabel(item) {
    const text = element('div', 'agent-copy');
    text.append(element('span', 'name', item.title || item.name));
    text.append(element('small', '', item.ask?.text || item.doing || fleet.legend[item.state]));
    return attach(beads, item.state, text);
  }

  function populate(project) {
    projectTitle.textContent = project.name;
    sessions.replaceChildren();
    for (const state of ['needs', 'working', 'review', 'idle']) {
      const group = project.sessions.filter(s => s.state === state);
      if (!group.length) continue;
      const section = element('section', state), heading = element('h2');
      heading.append(glyph(state), fleet.legend[state]);
      section.append(heading);
      for (const item of group) {
        const article = element('article');
        article.append(element('h3', '', item.title));
        const info = item.ask?.text || item.doing;
        if (info) article.append(element('p', '', info));
        for (const agent of item.agents || []) {
          const agentLine = element('p', 'child');
          agentLine.append(glyph(agent.state), agent.name + ' · ' + (agent.doing || fleet.legend[agent.state]));
          article.append(agentLine);
        }
        if (state === 'needs') {
          const actions = element('div', 'actions');
          for (const action of ['Reply', 'Approve', 'Open']) {
            actions.append(element('button', item.ask?.kind === action.toLowerCase() ? 'primary' : '', action));
          }
          article.append(actions);
        }
        section.append(article);
      }
      sessions.append(section);
    }
    panel.scrollTop = 0;
  }

  const projected = new THREE.Vector3(), direction = new THREE.Vector3(), view = new THREE.Vector3();
  const forward = new THREE.Vector3(0, 0, 1);
  function update(camera, width, height, focus, active) {
    view.copy(camera.position).normalize();
    projected.set(0, 0, 0).project(camera);
    const cx = (1 + projected.x) * width / 2, cy = (1 - projected.y) * height / 2;
    const r = height * 0.5 * camera.projectionMatrix.elements[5] / Math.sqrt(camera.position.lengthSq() - 1);
    const narrow = width <= 700;

    if (focus < 0.5) {
      for (let i = 0; i < sectors.length; i++) {
        const s = sectors[i], label = s.label;
        direction.copy(forward).transformDirection(s.mount.matrixWorld);
        const opacity = THREE.MathUtils.smoothstep(direction.dot(view), -0.2, 0.1);
        if (label.root.inert !== (opacity < 0.1)) label.root.inert = opacity < 0.1;
        projected.copy(direction).project(camera);
        const side = projected.x < 0 ? -1 : 1;
        const rise = ((1 - projected.y) * height / 2 - cy) / r;
        const v = 0.52 - 0.735 * Math.abs(direction.x) + 0.38 * rise;
        let y = cy + v * r, x = cx + side * ((Math.sqrt(1 - v * v) + 0.024) * r + 4);
        if (narrow) {
          x = side > 0 ? cx + 9 : 22;
          y = cy + (s.project.state === 'working' ? -1 : 1) * (r + 9);
        }
        place(label, x, y, opacity, side < 0);
      }
    }
    if (!active) return;
    for (let i = 0; i < active.length; i++) {
      const b = active[i];
      projected.setFromMatrixPosition(b.node.matrixWorld).project(camera);
      const x = (1 + projected.x) * width / 2, y = (1 - projected.y) * height / 2;
      const side = x < cx ? -1 : 1;
      place(b.label, x + side * (b.state === 'needs' ? 0.09 : 0.061) * r, y, b.show, side < 0);
    }
  }
  return { summary, projects, beads, panel, back, populate, update, beadLabel };
}
