import { gsap } from 'gsap'
import { createStudio } from './studio.js'
import { createLabScene } from './scene.js'
import { createUI } from './ui.js'
import { createMeter } from './performance.js'

window.__lab = { ready: false }
const params = new URLSearchParams(location.search)
const still = params.get('still') === '1'
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
const canvas = document.querySelector('#stage')
const fleet = await fetch('/static/lab/data/fleet.json').then(response => {
  if (!response.ok) throw new Error('Unable to load project sessions')
  return response.json()
})
const studio = createStudio(canvas)
const world = createLabScene(studio, fleet, still)
const { projects, motion, focus, pointer } = world
const meter = createMeter(studio.renderer, (w, h, ratio) => {
  studio.resize(w, h, ratio)
  world.resize(w, h, ratio)
})
const ui = createUI(fleet, projects, { hover, switchTo, inspect, close }, reduced)
const requested = projects.get(params.get('open'))
let afterIntro = still ? null : requested
let current = (still && requested) || projects.get(params.get('project')) || projects.values().next().value
let destination = current
let animation = null
let hovered = null
let selected = null
let lastFrame = 0
let time = still ? 4 : 0

function hover(actor) {
  if (selected || animation) actor = null
  if (hovered === actor) return
  const duration = reduced.matches ? .09 : .4
  if (hovered) {
    gsap.to(hovered, { look: 0, duration, ease: 'power2.out', overwrite: 'auto' })
    gsap.to(hovered.button, { filter: 'brightness(1)', duration: .21, ease: 'power2.out', overwrite: true })
  }
  hovered = actor
  canvas.style.cursor = actor ? 'pointer' : 'default'
  if (actor) {
    gsap.to(actor, { look: 1, duration, ease: 'power2.out', overwrite: 'auto' })
    gsap.to(actor.button, { filter: 'brightness(1.35)', duration: .25, ease: 'power2.out', overwrite: true })
  }
}

function inspect(actor) {
  if (!actor || selected || animation) return
  hover(null)
  selected = actor
  gsap.killTweensOf(focus)
  focus.x = actor.x
  focus.y = (actor.state === 'needs' ? .58 : .49) * actor.scale
  focus.z = actor.z
  focus.scale = actor.scale
  gsap.to(focus, { amount: 1, duration: reduced.matches ? .24 : 1, ease: 'power3.inOut' })
  gsap.to(actor, { look: 1, duration: .4, ease: 'power2.out', overwrite: 'auto' })
  for (const other of current.actors) {
    if (other !== actor) {
      gsap.to(other, { emphasis: .055, duration: reduced.matches ? .15 : .48,
        ease: 'power2.out', overwrite: 'auto' })
    }
  }
  ui.openDetails(current, actor)
}

function close() {
  if (!selected) return
  ui.hideDetails()
  gsap.to(focus, { amount: 0, duration: reduced.matches ? .2 : .86, ease: 'power3.inOut', overwrite: true })
  gsap.to(current.actors, { look: 0, emphasis: 1, duration: reduced.matches ? .17 : .53,
    ease: 'power2.inOut', overwrite: 'auto' })
  selected = null
}

function mount(project) {
  current.cast.hidden = true
  current = project
  current.cast.hidden = false
  world.show(project)
}

function unlock() {
  animation = null
  current.cast.inert = false
  if (afterIntro) switchTo(afterIntro.data.id)
}

function switchTo(id) {
  const next = projects.get(id)
  if (!next) return
  afterIntro = null
  close()
  if (next === destination) return
  hover(null)
  destination = next
  ui.select(next)
  animation?.kill()
  current.cast.inert = true
  const tl = gsap.timeline({ onComplete: unlock })
  animation = tl
  const outgoing = current
  tl.to(outgoing.cast, { opacity: 0, duration: .18, ease: 'power2.out' }, 0)
    .to(outgoing.actors, { lift: 0, duration: .46, ease: 'power2.in' }, 0)
    .to(motion, { rotation: motion.rotation + Math.PI / 6, height: 0, power: 1, arc: 1,
      duration: .86, ease: 'power3.inOut' }, .09)
    .call(() => mount(next), null, .47)
    .set(next.cast, { opacity: 0 }, .47)
    .set(next.actors, { lift: 0 }, .47)
    .to(next.actors, { lift: 1, duration: .63, stagger: .05, ease: 'power2.out' }, .48)
    .to(next.cast, { opacity: 1, duration: .29, ease: 'power2.out' }, .99)
  if (reduced.matches) tl.timeScale(3.4)
}

function replayIntro() {
  close()
  hover(null)
  animation?.kill()
  mount(destination)
  current.cast.inert = true
  const tl = gsap.timeline({ onComplete: unlock })
  animation = tl
  gsap.set(current.cast, { opacity: 0 })
  gsap.set(current.actors, { lift: 0, look: 0 })
  gsap.set(motion, { height: reduced.matches ? -.16 : -2.55, arc: 0, power: 0 })
  tl.to(motion, { height: 0, duration: .8, ease: 'power3.out' }, 0)
    .to(motion, { arc: 1, duration: .8, ease: 'power2.inOut' }, .08)
    .to(motion, { power: 1, duration: .44, ease: 'power2.out' }, .67)
    .to(current.actors, { lift: 1, duration: .78, stagger: .08, ease: 'power2.out' }, .95)
    .to(current.cast, { opacity: 1, duration: .42, ease: 'power2.out' }, 1.78)
  if (reduced.matches) tl.timeScale(3.5)
}

canvas.addEventListener('pointermove', event => {
  pointer.targetX = event.clientX / window.innerWidth * 2 - 1
  pointer.targetY = event.clientY / window.innerHeight * 2 - 1
  hover(world.hit(event.clientX, event.clientY))
})
canvas.addEventListener('pointerleave', () => {
  pointer.targetX = pointer.targetY = 0
  hover(null)
})
canvas.addEventListener('click', event => inspect(world.hit(event.clientX, event.clientY)))
window.addEventListener('keydown', event => {
  if (event.altKey || event.metaKey || event.ctrlKey || event.repeat) return
  if (event.key === 'Escape') close()
  if (event.key.toLowerCase() === 'l') replayIntro()
  if (event.key.toLowerCase() === 'f') document.querySelector('.lab-fps').classList.toggle('off')
})

function frame(now) {
  const dt = lastFrame ? Math.min(.05, (now - lastFrame) * .001) : 0
  lastFrame = now
  if (!still) time += dt
  meter.start()
  world.update(time, dt, reduced.matches)
  studio.draw(dt)
  meter.finish(now)
  if (!window.__lab.ready) {
    window.__lab.ready = true
    animation?.resume()
  }
}

function visibility() {
  lastFrame = 0
  meter.reset()
  if (document.hidden) {
    studio.renderer.setAnimationLoop(null)
    animation?.pause()
  } else {
    if (window.__lab.ready) animation?.resume()
    studio.renderer.setAnimationLoop(frame)
  }
}

Object.assign(window.__lab, { open: switchTo, close, replayIntro, stats: meter.stats })
mount(current)
ui.select(current)
if (!still) {
  // Keep the full intro on screen even on a cold shader cache.
  replayIntro()
  animation.pause()
}
document.addEventListener('visibilitychange', visibility)
visibility()
