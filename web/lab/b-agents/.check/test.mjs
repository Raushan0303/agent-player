import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
const url=s=>pathToFileURL(process.cwd()+'/'+s).href
registerHooks({resolve(s,c,next){
  if(s==='three')s='../vendor/three/three.module.js'
  else if(s.startsWith('three/'))s='../vendor/'+s
  else if(s==='gsap')s='../vendor/gsap/esm/index.js'
  else return next(s,c)
  return {shortCircuit:true,url:url(s)}
},load(id,c,next){
 let r=next(id,c)
 if(id.endsWith('/studio.js'))r.source=r.source.toString().replace(/export function createStudio\(canvas\)[\s\S]*/, `
 export function createStudio(){
 const renderer={setAnimationLoop(cb){window.frame=cb}, getContext(){return {getExtension(){return null}}},info:{render:{calls:4,triangles:1}}}
 const scene=new T.Scene(); scene.fog=new T.Fog();
 const camera=new T.PerspectiveCamera(26,1,.1,60);
 return {draw(){},resize(w,h){camera.aspect=w/h;camera.updateProjectionMatrix()},scene,renderer,camera}
 }`)
 if(id.endsWith('/scene.js'))r.source=r.source.toString().replace('return { projects','return window.world = { projects')
 return r
}})
let nodes=new Map()
class Element{
 constructor(tag){
 this.tagName=tag
 this.attrs={}
 this.classList={toggle(){}}
 this.style={transform:'none',opacity:1,filter:'none',perspective:'',removeProperty(){},getPropertyValue(s){return this[s]||''}}
 this.nodeType=1
 this.offsetParent=true
 this.handlers={}
 this.children=[]
 }
 append(...c){this.children.push(...c)}
 replaceChildren(...c){this.children=c}
 addEventListener(k,cb){this.handlers[k]=cb}
 removeAttribute(k){delete this.attrs[k]}
 setAttribute(k,v){this.attrs[k]=v}
 getAttribute(k){return this.attrs[k]}
 focus(){}
}
const document=Object.assign(new Element(),{createElement:s=>new Element(s),createTextNode:s=>s,documentElement:new Element('html'),
 querySelector(s){if(!nodes.has(s))nodes.set(s,new Element(s));return nodes.get(s)}
})
const window=Object.assign(new Element(),{document,matchMedia:()=>({matches:false}),innerWidth:1512,innerHeight:982,devicePixelRatio:2})
const data=JSON.parse(readFileSync('../data/fleet.json','utf8'))
Object.assign(globalThis,{window,document,getComputedStyle:n=>n.style,location:{search:process.argv[2]||''},fetch:async()=>({ok:true,json:async()=>data})})
await import('../main.js')
const {gsap}=await import('gsap')
gsap.ticker.sleep()
const {world,__lab:lab}=window
let then=0
function tick(seconds){
  then+=seconds
  gsap.updateRoot(then)
  window.frame(then*1000)
}
function visible(){
 const shown=[...world.projects.values()].filter(p=>p.group.visible)
 assert.equal(shown.length,1)
 const p=shown[0]
 assert.ok(!p.cast.hidden&&!p.cast.inert)
 assert.equal(+p.cast.style.opacity,1)
 for(const a of p.actors)assert.equal(a.lift,1)
 return p
}
tick(.02)
assert.ok(lab.ready)
tick(3)
tick(1.5)
console.log('initial',visible().data.name)
for(const item of data.projects){
 lab.open(item.id);tick(.1);tick(.4);tick(1.45)
 const project=visible()
 assert.equal(project.data.id,item.id)
 console.log(item.name,project.actors.length)
 for(const actor of project.actors){
  const hit=world.hit(actor.centerX,actor.centerY)
  assert.equal(hit.title,actor.title)
  actor.button.handlers.pointerenter();tick(.5)
  assert.ok(actor.look===1)
  actor.button.handlers.click()
  tick(1.1)
  assert.equal(world.focus.amount,1)
  assert.equal(document.querySelector('#session-title').textContent,actor.title)
  window.handlers.keydown({key:'Escape'})
  tick(1.1)
  assert.ok(document.querySelector('#details').hidden)
  assert.equal(world.focus.amount,0)
 }
}
lab.open(data.projects[1].id)
tick(.21)
lab.open(data.projects[4].id)
tick(1.7)
console.log('interrupted',visible().data.id)
lab.replayIntro()
tick(2.4)
visible()
document.hidden=true;document.handlers.visibilitychange();assert.ok(!window.frame)
document.hidden=false;document.handlers.visibilitychange();assert.ok(window.frame)
console.log('ok',lab.stats())
process.exit()
