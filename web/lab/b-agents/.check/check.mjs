import fs from 'node:fs'
import { registerHooks,createRequire } from 'node:module'
import { deflateSync, crc32 } from 'node:zlib'
registerHooks({load(url,c,next){
  const r=next(url,c)
  if(process.env.FAST && url.includes('three.module.js'))r.source=r.source.toString().replace('GGX_SAMPLES = 256','GGX_SAMPLES = 24')
  return r
},resolve(s,c,next){
  if(s==='three')s='../vendor/three/three.module.js'
  else if(s.startsWith('three/'))s='../vendor/'+s
  else return next(s,c)
  return {shortCircuit:true,url:new URL('../'+s,import.meta.url).href}
}})
const req=createRequire(import.meta.url)
const call=(k,...a)=>{
if(process.env.TRACE && /draw|compile|linkProgram/.test(k))console.log(new Date().toTimeString().slice(0,8),k,a.slice(0,4))
return req('./gl.node')(k,...a.map(v=>v instanceof Number?+v:v))}, E=req('./enums.json')
call('init')
const [w,h]=[+(process.env.W||1512),+(process.env.H||982)]
const canvas={width:w,height:h,style:{},addEventListener(){},removeEventListener(){},getContext(){return gl}}
const id=new Uint32Array(1), int=new Int32Array(4)
function gen(s){call('gen'+s+'s',1,id);return id[0]}
const fbo=gen('Framebuffer')
call('bindFramebuffer',E.FRAMEBUFFER,fbo)
const color=gen('Renderbuffer')
call('bindRenderbuffer',E.RENDERBUFFER,color)
call('renderbufferStorage',E.RENDERBUFFER,E.RGBA8,w,h)
call('framebufferRenderbuffer',E.FRAMEBUFFER,E.COLOR_ATTACHMENT0,E.RENDERBUFFER,color)
const gl=new Proxy({...E,canvas,UNPACK_FLIP_Y_WEBGL:37440,UNPACK_PREMULTIPLY_ALPHA_WEBGL:37441,UNPACK_COLORSPACE_CONVERSION_WEBGL:37443,
  getParameter(k){
    if(k===E.VERSION)return 'WebGL 2.0'
    if(!k)return 32
    call('getIntegerv',k,int)
    return k===E.VIEWPORT||k===E.SCISSOR_BOX?int:int[0]
  },
  getShaderPrecisionFormat(){return {precision:23}},
  getContextAttributes(){return {alpha:false}},
  getExtension(k){return ['EXT_color_buffer_float','OES_texture_float_linear'].includes(k)?{}:null},
  bindFramebuffer(t,fb){call('bindFramebuffer',t,fb||fbo)},
  pixelStorei(p,v){if(p<37440)call('pixelStorei',p,v)},
  bufferData(t,d,u){call('bufferData',t,d.byteLength||d,d.byteLength?d:null,u)},
  bufferSubData(t,o,d){call('bufferSubData',t,o,d.byteLength,d)},
  drawBuffers(v){call('drawBuffers',v.length,Uint32Array.from(v,v=>v===E.BACK?E.COLOR_ATTACHMENT0:v))},
  invalidateFramebuffer(){},
  shaderSource(id,s){
    let frag=s.includes('gl_FragColor')||s.includes('gl_FragCoord')
    s=s.replace(/#version 300 es/,'').replace(/precision \w+ \w+;/g,'').replace(/\b(highp|mediump|lowp)\b/g,'')
    if(!s.includes('pc_fragColor')&&frag)s='out vec4 myOut;\n#define gl_FragColor myOut\n'+s
    s='#version 410 core\n#define texture2D texture\n#define attribute in\n#define varying '+(frag?'in':'out')+'\n'+s
    call('shaderSource',id,s)
  },
  getShaderSource(){return ''},
  texStorage2D(t,l,format,width,height) {
    for(let level=0;level<l;level++){
      for(let f=0;f<(t===E.TEXTURE_CUBE_MAP?6:1);f++)call('texImage2D',t===E.TEXTURE_CUBE_MAP?E.TEXTURE_CUBE_MAP_POSITIVE_X+f:t,level,format,Math.max(1,width>>level),Math.max(1,height>>level),0,E.RGBA,E.FLOAT,null)
    }
  },
}, {get(obj,k){
  if(k in obj)return obj[k]
  if(typeof k!=='string'||/^[A-Z]/.test(k))return
  if(/^create(?!Shader|Program)/.test(k))return ()=>new Number(gen(k.slice(6)))
  if(/^delete(?!Shader|Program)/.test(k))return ()=>{}
  if(/^get(Program|Shader)Parameter/.test(k))return (id,p)=>{call(k.slice(0,-9)+'iv',id,p,int);return int[0]||false}
  if(/^get(Program|Shader)InfoLog/.test(k))return (id)=>{const out=Buffer.alloc(5000);call(k,id,out.length,int,out);return out.toString('utf8',0,int[0])}
  if(k.startsWith('getActive'))return (id,i)=>{
    let size=new Int32Array(1),type=new Uint32Array(1),buf=Buffer.alloc(500)
    call(k,id,i,500,int,size,type,buf)
    return {name:buf.toString('utf8',0,int[0]),size:size[0],type:type[0]}
  }
  if(k.startsWith('uniformMatrix'))return (l,t,v)=>call(k,l,v.length/(+k.at(-3))**2,t,v)
  if(k.startsWith('uniform')&&k.endsWith('v'))return (l,v)=>call(k,l,v.length / +k[7],Array.isArray(v)?(k.endsWith('iv')?new Int32Array(v):new Float32Array(v)):v)
  return (...args)=>call(k,...args)
}})
const {createStudio}=await import('../studio.js')
const {createLabScene}=await import('../scene.js')
const fleet=req('../../data/fleet.json')
const studio=createStudio(canvas)
const world=createLabScene(studio,fleet,true)
studio.resize(w,h,1)
world.resize(w,h,1)
function num(n){let b=Buffer.alloc(4);b.writeUInt32BE(n);return b}
function chunk(tag,...data){let b=Buffer.concat([Buffer.from(tag),...data]);return Buffer.concat([num(b.length-4),b,num(crc32(b))])}
for(const project of world.projects.values()){
 if(process.argv[2]&&project.data.id!==process.argv[2])continue
 world.show(project)
 for(const actor of project.actors)actor.label={style:{}}
 if(process.env.FOCUS){
   const a=project.actors[+process.env.FOCUS]
   for(const b of project.actors)b.emphasis=(a===b)?1:.055
   a.look=1
   Object.assign(world.focus,{x:a.x,y:a.scale*(a.state==='needs'?.58:.49),z:a.z,amount:1,scale:a.scale})
 }
 world.update(4,.01,false)
 for(const a of project.actors)console.log(a.title,a.label.style.transform,Math.round(a.centerX),Math.round(a.centerY),Math.round(a.span))
 if(process.env.MATH)continue
 studio.draw(.01)
 console.log(studio.renderer.info.render)
 call('bindFramebuffer',E.FRAMEBUFFER,fbo)
 const raw=Buffer.alloc(w*h*4)
 call('readPixels',0,0,w,h,E.RGBA,E.UNSIGNED_BYTE,raw)
 const rows=[]
 for(let i=h-1;i>=0;i--){
  for(let j=0;j<w;j++)raw[(i*w+j)*4+3]=255
  rows.push(Buffer.from([0]),raw.subarray(i*w*4,(i+1)*w*4))
 }
 fs.writeFileSync('.check/'+(process.env.FOCUS?'focus':project.data.id)+'.png',Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',num(w),num(h),Buffer.from([8,6,0,0,0])),chunk('IDAT',deflateSync(Buffer.concat(rows))),chunk('IEND')]))
}
