import {registerHooks} from 'node:module'
import {readFileSync} from 'node:fs'
registerHooks({resolve(s,c,next){
 if(s==='three')s='../vendor/three/three.module.js'
 else if(s.startsWith('three/'))s='../vendor/'+s
 else return next(s,c)
 return {shortCircuit:true,url:new URL('../'+s,import.meta.url).href}
}})
const {createLabScene}=await import('../scene.js')
const T=await import('three')
const studio={scene:new T.Scene(),camera:new T.PerspectiveCamera(26,1,.1,60)}
studio.scene.fog=new T.Fog()
const world=createLabScene(studio,JSON.parse(readFileSync('../data/fleet.json','utf8')),true)
const project=world.projects.values().next().value
world.show(project)
for(const a of project.actors)a.label={style:{}}
for(const [w,h] of [[1512,982],[1440,900],[1280,800],[1366,768],[1280,720],[980,640],[820,740],[768,1024],[640,500],[390,844]]){
 studio.camera.aspect=w/h;studio.camera.updateProjectionMatrix();world.resize(w,h,2)
 world.update(4,.01,false)
 const rim=new T.Vector3(0,-.145,2.2).project(studio.camera)
 console.log(w,h,'rim gap',((1+rim.y)*h/2-(h<=680?38+38:Math.max(.054*h,44)+48)).toFixed(1),'positions',project.actors.map(a=>[Math.round(a.labelX),Math.round(a.labelY),'head',Math.round(a.centerY-a.span*.92)]))
}
for(const [w,h] of [[1512,982],[1280,720],[820,740]]){
 studio.camera.aspect=w/h;studio.camera.updateProjectionMatrix();world.resize(w,h,2)
 for(const a of project.actors){
  Object.assign(world.focus,{x:a.x,y:(a.state==='needs'?.58:.49)*a.scale,z:a.z,scale:a.scale,amount:1})
  world.update(4,.01,false)
  console.log(w,a.title,project.actors.map(b=>[b.title.slice(0,4),Math.round(b.centerX),Math.round(b.centerY),Math.round(b.span)]))
 }
}
