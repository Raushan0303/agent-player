import assert from 'node:assert/strict'
import {createMeter} from '../performance.js'
let now=8.34, cpu=0, gpu=9.9, dpr, readout={}
globalThis.performance={now:()=>cpu}
globalThis.document={querySelector(){return readout}}
globalThis.window={devicePixelRatio:2,innerWidth:1512,innerHeight:982,addEventListener(){}}
const timer={TIME_ELAPSED_EXT:1,GPU_DISJOINT_EXT:2}
const gl={
 QUERY_RESULT_AVAILABLE:3,QUERY_RESULT:4,
 getExtension(){return timer},getParameter(){return false},
 createQuery(){return {active:false}},
 beginQuery(t,q){assert.equal(q.active,false);q.active=true},endQuery(){},
 getQueryParameter(q,k){if(k===3)return true;assert.equal(q.active,true);q.active=false;return gpu*1e6}
}
const renderer={getContext(){return gl},info:{render:{calls:47,triangles:145772}}}
const meter=createMeter(renderer,(w,h,p)=>{dpr=p})
function run(n){for(let i=0;i<n;i++){
 meter.start();cpu+=2.5;meter.finish(now);now+=8.34
}}
assert.equal(dpr,2)
run(121);assert.equal(dpr,1.75)
run(120);assert.equal(dpr,1.5)
run(120);assert.equal(dpr,1.25)
run(120);assert.equal(dpr,1.25)
gpu=3.1
run(359);assert.equal(dpr,1.25)
run(1);assert.equal(dpr,1.5)
run(720);assert.equal(dpr,2)
assert.equal(readout.textContent,'120 fps · 3.1 ms')
console.log('meter passed',readout)
