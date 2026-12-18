import { gsap } from 'gsap'
import { makeUI } from './ui.js'

const limit = (x, bound) => Math.max(-bound, Math.min(bound, x))
const RAD = Math.PI / 180

export function direct(stage, sessions, data, still) {
  const { uniforms: u, renderer, pose } = stage
  const { nodes, pick } = sessions
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const canvas = renderer.domElement
  const amber = nodes.filter(n => n.session.state === 'needs' && n.session.ask)
  const look = { weight: 0, x: 0, panel: 0 }
  const ui = makeUI(data, nodes, { open, close, hover }, reduced)
  let selected = null, hovered = null, attending = null, pending = null
  let intro, voice, timer, callout, index = 0, assembling = false
  let time = still ? 4 : 0
  let x = 0, y = 0, targetX = 0, targetY = 0

  function hover(n) {
    if (assembling || n === hovered) return
    if (hovered) gsap.to(hovered, { hover: 0, duration: .25, ease: 'power2.out', overwrite: 'auto' })
    hovered = n
    if (n) gsap.to(n, { hover: 1, duration: .25, ease: 'power2.out', overwrite: 'auto' })
    canvas.style.cursor = n ? 'pointer' : ''
    ui.name(n === attending ? selected : n || selected)
  }

  function focus(n, instant) {
    const duration = instant ? 0 : reduced.matches ? .28 : 1.12
    const ease = 'power3.inOut'
    gsap.to(look, {
      x: n ? Math.tanh(7*n.x)*8*RAD : 0, weight: n ? 1 : 0,
      panel: selected ? 1 : 0, duration, ease, overwrite: true
    })
    for (const light of nodes) {
      gsap.to(light, { focus: light === n ? 1 : 0, duration, ease, overwrite: 'auto' })
    }
  }

  function cancelAttention() {
    timer?.kill()
    callout?.kill()
    if (attending) ui.attention(null)
    attending = null
  }
  function schedule(delay) {
    if (still || !amber.length || selected) return
    timer?.kill()
    timer = gsap.delayedCall(delay, spotlight)
  }
  function spotlight() {
    if (hovered || selected || assembling) {
      schedule(1.5)
      return
    }
    // Equal peak brightness. Give both requests a turn.
    attending = amber[index++ % amber.length]
    focus(attending, false)
    const duration = reduced.matches ? .28 : 1.12
    callout = gsap.timeline()
      .call(() => ui.attention(attending), [], duration*.55)
      .call(() => {
        ui.attention(null)
        attending = null
        focus(null, false)
        ui.name(hovered)
      }, [], duration+3)
    schedule(10)
  }

  function open(n, instant = false) {
    if (!n) return
    if (assembling) {
      pending = n
      return
    }
    cancelAttention()
    hover(null)
    selected = n
    focus(n,instant)
    ui.name(n,instant)
    ui.show(n,instant)
  }
  function openProject(id, instant = false) {
    open(nodes.find(n => n.project.id === id),instant)
  }
  function close(instant = false) {
    pending = null
    if (assembling) return
    cancelAttention()
    selected = null
    hover(null)
    ui.name(null,instant)
    ui.hide(instant)
    focus(null,instant)
    schedule(7)
  }

  function speak() {
    if (assembling) return
    voice?.kill()
    voice = gsap.timeline()
      .set(u.uWave, { value: .95 })
      .to(u.uVoice, { value: 1, duration: .17, ease: 'power2.out' }, 0)
      .to(u.uWave, { value: -.23, duration: 1.31, ease: 'power2.inOut' }, 0)
      .to(u.uVoice, { value: 0, duration: .4, ease: 'power2.out' }, .99)
    if (reduced.matches) voice.timeScale(1.7)
  }

  function finish() {
    assembling = false
    if (pending) {
      const n = pending
      pending = null
      open(n)
    } else schedule(.05)
  }

  function replayIntro(id) {
    intro?.kill()
    voice?.kill()
    cancelAttention()
    hover(null)
    selected = null
    pending = nodes.find(n => n.project.id === id)
    focus(null,true)
    ui.name(null,true)
    ui.hide(true)
    index = 0
    assembling = true
    if (!still) time = 0
    gsap.set(u.uVoice, { value: 0 })
    gsap.set(ui.chrome, { opacity: 0 })
    gsap.set(nodes, { lit: 0, hover: 0, focus: 0 })
    gsap.set(u.uDraw, { value: -.19 })
    gsap.set([u.uEyes, u.uLight], { value: 0 })
    gsap.set(u.uGather, { value: reduced.matches ? .92 : 0 })
    intro = gsap.timeline({ onComplete: finish })
      .to(u.uLight, { value: 1, duration: 1.24, ease: 'power2.out' }, .04)
      .to(u.uDraw, { value: .95, duration: 1.36, ease: 'power2.inOut' }, .03)
      .to(u.uGather, { value: 1, duration: 1.49, ease: 'power3.inOut' }, .18)
      .set(u.uDraw, { value: 1.2 }, 1.52)
      .to(u.uEyes, { value: 1, duration: .5, ease: 'power3.out' }, 1.39)
      .to(nodes, { lit: 1, stagger: .047, duration: .36, ease: 'power2.out' }, 1.61)
      .to(ui.chrome, { opacity: 1, duration: .48, ease: 'power2.out' }, 1.96)
    if (reduced.matches) intro.timeScale(4)
  }

  function start(id) {
    if (still) {
      gsap.set(ui.chrome, { opacity: 1 })
      if (id) openProject(id,true)
    } else replayIntro(id)
  }

  function update(dt,width,height) {
    if (!still) time += dt
    const damping = 1 - Math.exp(-dt*5.2)
    x += (targetX-x)*damping
    y += (targetY-y)*damping
    const motion = reduced.matches ? .2 : 1
    const drift = Math.sin((time-4)*.59)
    const yaw = limit((x*7.2 + drift*1.15)*RAD, 8*RAD)
    const pitch = limit((y*4.5 + Math.sin((time-4)*.78)*.7)*RAD, 5*RAD)
    pose(time, (yaw*(1-look.weight)+look.x)*motion,
      (pitch*(1-look.weight) + look.weight*5*RAD)*motion, x, y, look.panel, motion)
    sessions.update(width,height)
    ui.update(width,height)
  }

  canvas.addEventListener('pointermove', e => {
    if (!still) {
      targetX = e.clientX*2/innerWidth-1
      targetY = e.clientY*2/innerHeight-1
    }
    hover(pick(e.clientX,e.clientY))
  })
  canvas.addEventListener('pointerleave', () => {
    targetX = targetY = 0
    hover(null)
  })
  canvas.addEventListener('click', e => {
    if (assembling) return
    const n = pick(e.clientX,e.clientY)
    if (n) open(n)
    else if (selected) close()
  })
  window.addEventListener('keydown', e => {
    if (e.repeat || e.altKey || e.metaKey || e.ctrlKey) return
    if (e.code === 'Space' && e.target.tagName !== 'BUTTON') {
      e.preventDefault()
      speak()
    } else if (e.code === 'KeyL') replayIntro()
    else if (e.code === 'Escape') close()
    else if (e.code === 'KeyF') document.querySelector('.lab-fps').classList.toggle('off')
  })
  return { update, start, openProject, close, replayIntro }
}
