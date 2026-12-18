import { gsap } from 'gsap'
import { makeStage } from './stage.js'
import { addFigure } from './figure.js'
import { addSessions } from './sessions.js'
import { direct } from './motion.js'
import { meter } from './performance.js'

const params = new URLSearchParams(location.search)
const still = params.get('still') === '1'
let project = params.get('open')
let director, monitor
const lab = window.__lab = {
  ready: false,
  open(id) {
    if (director) director.openProject(id,still)
    else project = id
  },
  close() {
    project = null
    director?.close(still)
  },
  replayIntro() { director?.replayIntro() },
  stats() {
    return monitor?.stats() || { fps: 0, ms: 0, drawCalls: 0, triangles: 0, pixelRatio: 0 }
  }
}

function modelData() {
  return new Promise((resolve,reject) => {
    const worker = new Worker(new URL('./worker.js',import.meta.url), { type: 'module' })
    worker.onmessage = e => {
      worker.terminate()
      resolve(e.data)
    }
    worker.onerror = reject
    worker.postMessage(still ? 1187 : Math.floor(Math.random()*4294967296))
  })
}

const inputs = Promise.all([
  modelData(),
  fetch('/static/lab/data/fleet.json').then(response => response.json())
])
const stage = makeStage()
const { renderer } = stage
document.querySelector('#stage').append(renderer.domElement)
const [model, fleet] = await inputs
addFigure(stage,model)
const sessions = addSessions(stage,fleet)
director = direct(stage,sessions,fleet,still)

let width, height, last = 0
function resize(ratio) {
  width = innerWidth
  height = innerHeight
  stage.resize(width,height,ratio)
}
function resizeWindow() {
  resize(Math.min(devicePixelRatio,2))
  monitor.reset()
}

function frame(now) {
  const delta = last ? now-last : 0
  last = now
  const dt = Math.min(.05,delta*.001)
  monitor.begin()
  director.update(dt,width,height)
  stage.draw(dt)
  monitor.end(delta)
  lab.ready = true
}

function visibility() {
  last = 0
  monitor.reset()
  gsap.globalTimeline.paused(document.hidden)
  renderer.setAnimationLoop(document.hidden ? null : frame)
}

monitor = meter(renderer,still,resize)
resizeWindow()
director.start(project)
window.addEventListener('resize',resizeWindow)
document.addEventListener('visibilitychange',visibility)
visibility()
