const {readFileSync}=require('node:fs');
const vm=require('node:vm');
const assert=require('node:assert/strict');
const {parse,HTMLElement}=require('../../../../uiagent/node_modules/next/dist/compiled/node-html-parser');
const page=readFileSync('web/vesper/index.html','utf8');
const source=readFileSync('web/vesper/vesper.js','utf8');
const proto=HTMLElement.prototype;
const listen=function(name,fn){(this.callbacks??={})[name]=fn};
Object.defineProperties(proto,{
  children:{get(){return this.childNodes.filter(c=>c.nodeType===1)}},
  firstElementChild:{get(){return this.children[0]}},lastElementChild:{get(){return this.children.at(-1)}},
  dataset:{get(){return this.data??=Object.fromEntries(Object.entries(this.attributes).filter(([k,v])=>k.startsWith('data-')).map(([k,v])=>[k.slice(5),v]))}},
  style:{get(){return this.sty??={}}},
  hidden:{get(){return this.hasAttribute('hidden')},set(v){if(v)this.setAttribute('hidden','');else this.removeAttribute('hidden')}},
  open:{get(){return this.hasAttribute('open')},set(v){if(v)this.setAttribute('open','');else this.removeAttribute('open')}},
});
Object.assign(proto,{addEventListener:listen,scrollIntoView(){}, focus(){}, showModal(){this.open=true}, close(){this.open=false}, prepend(node){this.appendChild(node)},getBoundingClientRect(){return {top:20}},scrollHeight:100,clientHeight:80,scrollTop:0,offsetHeight:24});
const wait=()=>new Promise(resolve=>setTimeout(resolve,16));
const sessions=[
 {id:'a-1',projectName:'Pine & River',cwd:'/projects/pine',updatedAt: Date.now()-30e3, steps:12, status:'waiting',ctx:24,ctxWindow:100,
 brief:{task:'Launch the preview',goal:'Invite the first five guests',headline:'The preview is ready.',status:'needs_you',needs_you:{ask:'Who should be invited?',why:'I need their names.',options:['Leah & Max','Jo']},after_goal:'Ask for feedback',after_agreed:false,next:'Send the invites',dependencies:[{what:'Contact list',state:'waiting',on:'you',detail:'Two names missing'}],t:Date.now()}},
 {id:'b',cwd:'/projects/stone',projectName:'Stone',status:'running',steps:2,updatedAt:Date.now()-1e4,brief:{status:'working',headline:'Still going',task:'First draft'}},
 {id:'c',cwd:'/projects/tea',projectName:'Tea',status:'idle',updatedAt: Date.now()-4000000,steps:50,brief:{status:'done',task:'Track the packages',review:'Check delivery time'}},
];
function start(hash='#/',phone=false,local=new Map(),options={}) {
 const calls=[];
 const document=parse(page);
 document.body=document.querySelector('body');
 document.createElement=tag=>new HTMLElement(tag,{});
 const location={hash};
 const media={matches:phone,addEventListener:listen};
 const window={addEventListener:listen};
 const cfg={document,location,window,matchMedia:()=>media,navigator:{language:'en-US'},
    requestAnimationFrame:fn=>setImmediate(fn),setTimeout:(fn,n)=>setTimeout(fn,n).unref(),clearTimeout,setInterval:()=>{},console,
    EventSource:class{constructor(){cfg.es=this}},
    localStorage:{getItem:k=>local.get(k),setItem:(k,v)=>local.set(k,v)},
    fetch:async(url,opts)=>{
      const body=opts.body&&JSON.parse(opts.body);
      calls.push([url,body,opts.method]);
      if(opts.method==='POST')assert.equal(opts.headers['X-Agent-Player'],'1');
      let res;
      if(url==='/api/sessions')res={items:options.list||sessions};
      else if(url==='/api/vesper/ask') {
        if(options.failBrief)throw new Error('failure');
        res={answer:'**Tea** finished.\n- Pine needs a name.\nI’d send the invite.',session_ids:['a-1'],action:options.action||'none'};
      } else if(url==='/api/sessions/a-1')res={...sessions[0],stepsFrom:0,
        moves:[{kind:'prompt',intent:'user text'},{kind:'move',intent:'Bash: npm run start',start:1},{kind:'move',intent:'Checked addresses',t0:Date.now(),start:2}],
        stepList:[{kind:'prompt'},{kind:'run'},{kind:'say',label:'Checked addresses'}],narration:'Checked addresses'};
      else if(url==='/api/sessions/a-1/brief')res={brief:{...sessions[0].brief,asks:[]},t:Date.now()};
      else if(url.endsWith('/context'))res={window:100,used:45};
      else if(url.endsWith('/command') && options.failSend)throw new Error('no');
      else if(url.endsWith('/brief'))res={};
      else if(url==='/api/back')res={name:'Editor'};
      else if(url==='/api/sessions/missing')throw new Error('missing');
      else if(url.startsWith('/api/sessions/') && !url.endsWith('/command'))res=sessions.find(s=>s.id===url.split('/').pop());
      else res={ok:true};
      return {ok:true,json:async()=>JSON.parse(JSON.stringify(res))};
    }};
 vm.createContext(cfg);
 vm.runInContext(source+'\nObject.assign(globalThis,{state,route,askVesper,dailyBrief,messages,replyTo,refresh,fillInput,loadSession,renderSession,makeDaily,recent})',cfg);
 const $=sel=>document.querySelector(sel);
 const click=sel=>{
  const target=$(sel);assert.ok(target,sel);
  target.callbacks?.click?.({target});
  document.callbacks.click({target});
 };
 return Object.assign(cfg,{$,click,calls,local,media,go(hash){location.hash=hash;cfg.route()},submit(){return $('#composer').callbacks.submit({preventDefault(){}})}});
}
(async()=>{
 const options={}; const c=start('#/',false,new Map(),options);await wait();
 assert.equal(c.calls.length,2);assert.deepEqual(c.calls[1].slice(0,2),['/api/vesper/ask',{q:"Give me my brief: what's done, what needs me, what's next.",history:[]}]);
 assert.match(c.$('#daily').text,/1 agent is working/);assert.equal(c.$('#daily b').text,'Tea');
 assert.equal(c.$('#projects').children.length,3);assert.equal(c.$('#pills').children.length,3);
 console.log('Desktop home',c.$('#daily').structuredText);
 const fresh=start('#/',false,c.local);await wait();assert.equal(fresh.calls.length,1);
 fresh.go('#/agents');assert.equal(fresh.$('.agents').children.length,3);fresh.go('#/agents?working');assert.equal(fresh.$('.agents').children.length,1);
 const old=JSON.parse(c.local.get('vesper.brief'));old.at-=600001;c.local.set('vesper.brief',JSON.stringify(old));
 const expired=start('#/',false,c.local);await wait();assert.equal(expired.calls.length,2);
 console.log('Cache hit & 10 minute expiry OK');
 options.action='open';c.fillInput('Show <this>');c.submit();await wait();
 assert.equal(c.calls.at(-1)[1].history[0].role,'vesper');
 assert.equal(c.location.hash,'#/s/a-1');assert.ok(!c.$('.msg--me this'));
 c.route();await wait();
 const story=c.$('#view-session');
 assert.equal(story.hidden,false);
 assert.ok(!story.text.includes('Bash'));
 assert.match(story.text,/Checked addresses/);assert.match(story.text,/Who should be invited/);
 assert.match(story.text,/Ask for feedback/);assert.equal(c.$('details').open,false);assert.equal(c.$('progress').getAttribute('value'),'24');
 console.log('Story',story.structuredText);
 c.click('[data-opt]');assert.equal(c.$('#askInput').value,'Leah & Max');
 c.$('details').open=true;
 c.es.onmessage({data:JSON.stringify({type:'sessions',items:[{...sessions[0],ctx:29}]})});await wait();
 assert.equal(c.$('progress').getAttribute('value'),'29');assert.equal(c.$('details').open,true);
 assert.equal(c.$('#askInput').value,'Leah & Max');
 options.failSend=true;c.submit();await wait();assert.equal(c.$('#askInput').value,'Leah & Max');
 c.go('#/s/c');await wait();assert.equal(c.$('#askInput').value,'');assert.equal(c.$('progress').getAttribute('value'),'45');
 c.fillInput('Looks good');c.go('#/s/a-1');await wait();assert.equal(c.$('#askInput').value,'Leah & Max');
 options.failSend=false;c.submit();await wait();assert.equal(c.$('#askInput').value,'');
 assert.deepEqual(c.calls.at(-1),['/api/sessions/a-1/command',{prompt:'Leah & Max',mode:'build',fork:true},'POST']);
 c.go('#/s/c');await wait();c.submit();await wait();assert.deepEqual(c.calls.at(-1),['/api/sessions/c/command',{prompt:'Looks good',mode:'build',fork:false},'POST']);
 console.log('SSE updates, disclosure, reply options, draft isolation, send/failed send and fork OK');
 c.go('#/');options.action='focus';await c.askVesper('Go');await wait();assert.equal(c.calls.at(-1)[0],'/api/focus');
 options.action='back';await c.askVesper('Back');await wait();assert.equal(c.calls.at(-1)[0],'/api/back');
 c.click('#newTask');assert.equal(c.$('#newDlg').open,true);
 c.$('#newPrompt').value='My task';c.$('#newCwd').value='/projects/pine';
 await c.$('#newForm').callbacks.submit({submitter:{value:'go'},preventDefault(){}});
 assert.equal(c.calls.at(-1)[0],'/api/projects/command');
 console.log('Open, focus, back, new task OK');
 const mac=start('#/s/a-1',false,new Map(),{list:[]});await wait();assert.match(mac.$('#view-session').text,/Checked addresses/);assert.equal(mac.calls.filter(c=>c[0].includes('vesper')).length,0);
 mac.go('#/s/missing');await wait();assert.match(mac.$('#view-session').text,/find this session/);
 const fail=start('#/',false,new Map(),{failBrief:true});await wait();assert.match(fail.$('#daily').text,/Who should be invited/);
 const phone=start('#/',true);await wait();assert.equal(phone.calls.length,1);assert.equal(phone.$('#view-home').hidden,false);assert.ok(phone.$('.gauge'));
 phone.go('#/needs');assert.ok(phone.$('.qrow'));phone.go('#/ask');assert.ok(phone.$('.chat__empty'));phone.go('#/agents');assert.equal(phone.$('.agents').children.length,3);
 phone.media.matches=false;phone.go('#/');await wait();assert.ok(phone.$('#daily'));
 console.log('Mac deep link, missing session, failed daily brief, mobile tab routes and desktop switch OK');
})().catch(e=>{console.error(e);process.exitCode=1});
