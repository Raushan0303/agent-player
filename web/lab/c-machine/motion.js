import { gsap } from 'gsap';
import { DEG, TAU } from './geometry.js';

export function choreography(armour, beads, ui, still, reduced) {
  const { sectors, home } = armour;
  const rig = {
    yaw: home, focus: 0, ignition: 1, gyros: 1, lock: 1,
    active: null, selected: null, hovered: null, intro: false
  };
  const labels = [ui.projects, ui.summary];
  let intro, detail, queued = null;
  gsap.set(labels, { opacity: 1 });
  gsap.set(ui.panel, { x: 40, opacity: 0 });

  function hover(sector) {
    if (rig.intro || rig.selected || sector === rig.hovered) return;
    const previous = rig.hovered;
    rig.hovered = sector;
    if (previous) change(previous, false);
    if (sector) change(sector, true);
  }

  function change(sector, on) {
    const duration = reduced.matches ? 0.08 : 0.25;
    sector.label.root.classList.toggle('hot', on);
    gsap.to(sector, { hover: on ? 1 : 0, duration, ease: 'power2.out', overwrite: true });
  }

  function finishClose() {
    ui.panel.inert = true;
    ui.projects.inert = false;
    for (const bead of rig.active) {
      bead.node.visible = false;
      bead.show = 0;
      bead.label.root.style.opacity = 0;
      bead.label.opacity = 0;
    }
    rig.active = null;
    rig.selected = null;
    detail = null;
    if (queued) {
      const id = queued;
      queued = null;
      open(id);
    }
  }

  function open(id, instant = false) {
    const s = sectors.find(sector => sector.project.id === id);
    if (!s) return;
    if (rig.intro) {
      queued = id;
      return;
    }
    if (rig.selected) {
      if (rig.selected === s) {
        queued = null;
        detail.timeScale(reduced.matches ? 3 : 1).play();
      } else {
        queued = id;
        detail.timeScale(reduced.matches ? 4 : 1.4).reverse();
      }
      return;
    }

    hover(null);
    gsap.killTweensOf(rig);
    ui.populate(s.project);
    ui.projects.inert = true;
    ui.panel.inert = false;
    rig.selected = s;
    rig.active = beads.all.get(id);
    const yaw = -s.angle + TAU * Math.round((rig.yaw + s.angle) / TAU);
    detail = gsap.timeline({ paused: true, onReverseComplete: finishClose });
    detail.to(ui.projects, { opacity: 0, duration: 0.22, ease: 'power2.in' }, 0)
      .to(s, { flash: 1.2, click: -0.01, duration: 0.11, ease: 'power3.in' }, 0)
      .to(s, { flash: 0, click: 0, duration: 0.19, ease: 'power2.out' }, 0.11)
      .to(rig, { yaw, focus: 1, duration: 1.1, ease: 'power3.inOut' }, 0);
    for (const other of sectors) {
      if (other !== s) detail.to(other, { contract: 1, duration: 0.66, ease: 'power2.inOut' }, 0.17);
    }
    for (let i = 0; i < s.petals.length; i++) {
      detail.to(s.petals[i], { swing: 1, duration: 0.63, ease: 'power3.inOut' }, 0.2 + i * 0.05);
    }
    detail.to(rig.active, { show: 1, duration: 0.52, stagger: 0.06, ease: 'power3.out' }, 0.64)
      .to(ui.panel, { x: 0, opacity: 1, duration: 0.45, ease: 'power3.out' }, 0.85);
    if (instant) detail.progress(1).pause();
    else detail.timeScale(reduced.matches ? 3.5 : 1).play();
  }

  function close() {
    queued = null;
    if (!detail) return;
    if (detail.time() === 0) {
      detail.kill();
      finishClose();
    } else detail.timeScale(reduced.matches ? 4 : 1.4).reverse();
  }

  function replayIntro(startId = null) {
    queued = startId;
    if (intro) intro.kill();
    if (detail) {
      queued = null;
      detail.pause().progress(0, true).kill();
      finishClose();
      queued = startId;
    }
    hover(null);
    gsap.killTweensOf(rig);
    rig.intro = true;
    ui.projects.inert = true;
    gsap.set(labels, { opacity: 0 });
    gsap.set(rig, { ignition: 0, gyros: 0.6, lock: 0, yaw: home - (reduced.matches ? 0 : 18 * DEG) });
    gsap.set(sectors, { lock: 0, lit: 0, flash: 0, hover: 0, click: 0, contract: 0 });
    intro = gsap.timeline({
      onComplete() {
        rig.intro = false;
        ui.projects.inert = false;
        if (queued) {
          const id = queued;
          queued = null;
          open(id);
        }
      }
    });
    intro.to(rig, { ignition: 1, duration: 0.6, ease: 'power2.inOut' }, 0)
      .to(rig, { gyros: 1.055, duration: 0.55, ease: 'power3.out' }, 0.32)
      .to(rig, { gyros: 1, duration: 0.28, ease: 'power2.inOut' }, 0.87)
      .to(rig, { lock: 1, duration: 0.58, ease: 'power3.out' }, 0.79)
      .to(rig, { yaw: home, duration: 2.18, ease: 'power3.inOut' }, 0);
    for (let i = 0; i < sectors.length; i++) {
      const sector = sectors[i], start = 0.81 + 0.04 * i;
      intro.to(sector, { lock: 1, duration: 0.74, ease: 'power3.inOut' }, start)
        .to(sector, { lit: 1, duration: 0.32, ease: 'power2.out' }, start + 0.6)
        .to(sector, { flash: 0.66, duration: 0.07, ease: 'power2.in' }, start + 0.65)
        .to(sector, { flash: 0, duration: 0.21, ease: 'power2.out' }, start + 0.72);
    }
    intro.to(labels, { opacity: 1, duration: 0.49, stagger: 0.08, ease: 'power2.out' }, 1.83);
    if (reduced.matches) intro.timeScale(3.8);
  }

  function start(id) {
    if (!still) replayIntro(id);
    else if (id) open(id, true);
  }
  return { rig, open, close, hover, replayIntro, start };
}
