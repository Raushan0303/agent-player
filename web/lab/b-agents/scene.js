import * as T from 'three'
import { createPlatform } from './platform.js'
import { createParts, rigCast } from './figures.js'
import { createLights, signals } from './signals.js'

const { lerp, clamp } = T.MathUtils
const lens = Math.tan(13 * Math.PI / 180)

function randomSource(seed) {
  return () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed / 4294967296
  }
}

// Place a main session and its assistants as a family. The vacant back
// position in two-session projects leaves the core visible between them.
function post(index, count, sub, state) {
  if (sub) return [-1.61, -.5, .6]
  if (count === 1) return [.86, .77, -.3]
  if (state === 'idle' && count === 3) return [.27, -1.34, -.22]
  if (index === 0) return [-.89, .97, state === 'working' ? .75 : .3]
  return [1.04, .89, -.28]
}

export function createLabScene(studio, fleet, still) {
  const { scene, camera } = studio
  const ratio = { value: 1 }
  const pulse = { value: 1 }
  const random = randomSource(still ? 7829 : Math.random() * 0xffffffff)
  const platform = createPlatform(scene)
  const parts = createParts(pulse)
  const lights = createLights(scene)
  const projects = new Map()
  const focus = { x: 0, y: 0, z: 0, scale: 1, amount: 0 }
  const pointer = { x: 0, y: 0, targetX: 0, targetY: 0 }
  const screen = new T.Vector3()
  const target = new T.Vector3()
  let width, height, distance, current

  for (const data of fleet.projects) {
    const group = new T.Group()
    const actors = []
    let nextLight = 0
    function add(entry, session, index, sub = false) {
      const state = entry.state
      const [x, z, yaw] = post(index, data.sessions.length, sub, state)
      const actor = {
        entry, session, state, title: entry.title || entry.name, sub, x, z, yaw,
        random, ratio, phase: random() * Math.PI * 2, scale: sub ? .7 : 1,
        lift: 1, lastLift: -1, emphasis: 1, lastEmphasis: -1, look: 0,
        labelX: Infinity, labelY: Infinity,
        centerX: 0, centerY: 0, span: 0
      }
      const illuminated = state === 'working' || state === 'needs'
      actor.signal = signals(group, actor, pulse, illuminated ? lights[nextLight++] : null)
      actors.push(actor)
    }
    data.sessions.forEach((session, index) => {
      add(session, session, index)
      session.agents?.forEach(entry => add(entry, session, index, true))
    })
    group.visible = false
    scene.add(group)
    projects.set(data.id, { data, group, actors, animate: rigCast(group, actors, parts) })
  }

  function show(project) {
    if (current) current.group.visible = false
    current = project
    current.group.visible = true
    for (const light of lights) light.intensity = 0
  }

  function resize(w, h, dpr) {
    width = w
    height = h
    ratio.value = dpr
    distance = Math.max(8.39, Math.hypot(2.08, 2.2 * h / (lens * w * .84)), 7.22 + 735 / h)
  }

  function frameCamera(time, dt, calm) {
    const easing = 1 - Math.exp(-dt * 4.5)
    pointer.x += (pointer.targetX - pointer.x) * easing
    pointer.y += (pointer.targetY - pointer.y) * easing
    const movement = still ? 0 : calm ? .18 : 1
    const az = (.043 * Math.sin(time * .23) + pointer.x * .061) * movement
    const elevation = lerp(.396, .266, focus.amount)
      + (.01 * Math.sin(time * .41) - pointer.y * .023) * movement
    const range = lerp(distance, 4.15 * focus.scale, focus.amount)
    const offset = Math.min(208, width * .24) * 2 * range * lens / height * focus.amount
    target.set(focus.x * focus.amount + Math.cos(az) * offset,
      focus.y * focus.amount, focus.z * focus.amount - Math.sin(az) * offset)
    const radius = range * Math.cos(elevation)
    camera.position.set(target.x + radius * Math.sin(az),
      target.y + range * Math.sin(elevation), target.z + radius * Math.cos(az))
    camera.lookAt(target)
    camera.updateMatrixWorld()
    scene.fog.near = range - .06
    scene.fog.far = range + 4.75
  }

  function project(actor) {
    screen.set(actor.x, .476 * actor.scale, actor.z).project(camera)
    actor.centerX = (screen.x + 1) * width / 2
    actor.centerY = (1 - screen.y) * height / 2
    screen.set(actor.x, .992 * actor.scale, actor.z).project(camera)
    actor.span = Math.max(24, actor.centerY - (1 - screen.y) * height / 2)
    if (actor.state === 'needs') screen.set(actor.x, 1.32, actor.z).project(camera)
    const compact = width < 600 && height > 600
    const need = actor.state === 'needs'
    const margin = need ? Math.min(168, width * .17 + 10) : actor.sub ? 57 : 99
    let x = (screen.x + 1) * width / 2
    let y = (1 - screen.y) * height / 2 - 12
    // A smaller viewport shrinks the space between posts but leaves type
    // at 13px. Keep the long session name clear of its assistant's helmet.
    if (actor.sub && !compact) y -= clamp((72 - actor.span) * 1.5, 0, 25)
    if (compact && actor.state === 'idle') x += 20
    if (!actor.sub && actor.state === 'working') {
      x += clamp(131 - actor.span, 0, 37)
      if (compact) {
        x = width * .255
        y -= 58
      }
    }
    if (need) {
      x += clamp(113 - actor.span, 0, width < 700 ? 44 : 23)
      if (compact) {
        x = width * .5
        y -= 82
      }
    }
    x = clamp(x, margin, width - margin)
    if (Math.abs(actor.labelX - x) > .25 || Math.abs(actor.labelY - y) > .25) {
      actor.labelX = x
      actor.labelY = y
      actor.label.style.transform = 'translate3d(' + x.toFixed(2) + 'px,' + y.toFixed(2) + 'px,0)'
    }
  }

  function update(time, dt, calm) {
    pulse.value = 1 - (calm ? .085 : .29) * Math.cos(time * Math.PI * 1.25)
    if (calm && !still) time *= .32
    frameCamera(time, dt, calm)
    platform.update(time)
    current.animate(time, camera)
    for (let i = 0; i < current.actors.length; i++) {
      const actor = current.actors[i]
      actor.signal(time)
      project(actor)
    }
  }

  function hit(x, y) {
    for (const actor of current.actors) {
      if (actor.lift < .82) continue
      const u = (x - actor.centerX) / actor.span
      const v = (y - actor.centerY) / actor.span
      if (Math.abs(u) < .46 && Math.abs(v) < 1.08) return actor
      if (actor.state === 'needs' && ((u > -.87 && u < 0 && v > -.88 && v < .03)
        || (Math.abs(u) < .27 && v > -1.69 && v < -.9))) return actor
      if (actor.state === 'working' && u > .15 && u < 1 && Math.abs(v) < .39) return actor
    }
    return null
  }
  return { projects, show, motion: platform.motion, focus, update, resize, pointer, hit }
}
