'use strict';
const assert=require('node:assert/strict'),{PassThrough}=require('node:stream'),{EventEmitter}=require('node:events');
const factory=require('./web-renderer'),url='https://example.test/project#paper',html='<div id="root"></div><script src="/app.js"></script>';
const {permitted,allowAsset}=factory(()=>{throw Error('No modules during initialization');});
assert(permitted(url));
for(const link of ['file:///etc/hosts','http://example.test/','https://localhost/','https://test.local/','https://127.0.0.1/','https://[::1]/','https://user:pass@example.test/','https://example.test:8443/'])assert(!permitted(link));
const allowed=(resourceType,link,method='GET')=>allowAsset(new URL(url),{resourceType,request:{url:link,method}});
for(const type of ['Script','Fetch','Stylesheet','XHR'])assert(allowed(type,'https://example.test/app'));
for(const type of ['Document','Image','Media','EventSource','WebSocket','Other'])assert(!allowed(type,url));
assert(!allowed('Script','https://other.test/app.js'));assert(!allowed('Fetch',url,'POST'));assert(!allowed('Fetch','https://id@example.test/'));
function fixture(mode){
 const commands=[],cleanup=[],launches=[];
 function spawn(binary,args,opts){
  launches.push({binary,args,opts});
  const child=new EventEmitter(),input=new PassThrough(),output=new PassThrough();child.stdio=[null,null,null,input,output];
  child.kill=()=>child.emit('close');
  function emit(message){
   const packet=Buffer.from(JSON.stringify(message)+'\0');
   output.write(packet.subarray(0,8));output.write(packet.subarray(8));
  }
  function request(requestId,resourceType,link){
   emit({method:'Fetch.requestPaused',sessionId:'tab',params:{requestId,request:{url:link,method:'GET'},resourceType}});
  }
  input.on('data',chunk=>setImmediate(()=>{
   const msg=JSON.parse(chunk.toString().slice(0,-1));commands.push(msg);
   const result={'Target.createBrowserContext':{browserContextId:'private'},'Target.createTarget':{targetId:'about-blank'},'Target.attachToTarget':{sessionId:'tab'},'Page.navigate':{frameId:'top',loaderId:'document'},'Page.createIsolatedWorld':{executionContextId:70}}[msg.method]||{};
   if(msg.method==='Page.navigate'){
    request('main','Document',url.split('#')[0]);request('script','Script','https://example.test/app.js');
    request('other','Script','https://analytics.test/track.js');request('nav','Document','https://example.test/elsewhere');
   }
   if(msg.method==='Page.navigate'&&mode!=='busy')emit({method:'Page.lifecycleEvent',params:{name:'networkIdle',loaderId:'document'}});
   if(msg.method==='Runtime.evaluate')result.result={value:{url:mode==='redirect'?url+'/other':url,html:'<main>Public evidence</main>'}};
   if(msg.method==='Browser.close')return child.emit('close');
   emit({id:msg.id,result});
  }));
  return child;
 }
 const modules={'node:process':{platform:'darwin',env:{}},'node:path':require('node:path'),'node:fs':{existsSync:()=>true,promises:{mkdtemp:async()=>'/synthetic/tmp-profile',rm:async dir=>cleanup.push(dir)}},'node:os':{tmpdir:()=>'/synthetic'},'node:child_process':{spawn},'node:buffer':require('node:buffer')};
 const {render}=factory(n=>modules[n]);
 return {commands,cleanup,launches,render};
}
(async()=>{
 const success=fixture(),options={signal:new AbortController().signal,extract:text=>({text,title:'Document'})};
 const page=await success.render(url,html,options);
 assert.equal(page.text,'<main>Public evidence</main>');
 const {args,opts}=success.launches[0];assert(args.includes('--remote-debugging-pipe'));assert(!args.some(a=>a.includes('debugging-port')||a.includes('no-sandbox')||a.includes('example.test')));assert(!opts.shell);
 const commands=success.commands,main=commands.find(c=>c.method==='Fetch.fulfillRequest').params;
 assert.equal(Buffer.from(main.body,'base64').toString(),html);
 assert(main.responseHeaders.some(h=>h.name==='Content-Security-Policy'&&h.value.includes('sandbox allow-scripts')));
 assert.deepEqual(commands.filter(c=>c.method==='Fetch.continueRequest').map(c=>c.params.requestId),['script']);
 assert.deepEqual(commands.filter(c=>c.method==='Fetch.failRequest').map(c=>c.params.requestId),['other','nav']);
 assert(commands.filter(c=>c.method==='Runtime.evaluate').length>=2);
 assert.deepEqual(success.cleanup,['/synthetic/tmp-profile']);
 // A demo request can stay open forever even after the article has settled.
 const busy=fixture('busy');assert.equal((await busy.render(url,html,options)).text,page.text);assert.equal(busy.cleanup.length,1);
 const redirect=fixture('redirect');await assert.rejects(redirect.render(url,html,options),/Invalid rendered/);assert.equal(redirect.cleanup.length,1);
 const cancelled=fixture(),controller=new AbortController();
 const pending=cancelled.render(url,html,{...options,signal:controller.signal});setTimeout(()=>controller.abort(),40);
 await assert.rejects(pending,/stopped|closed/);assert.equal(cancelled.cleanup.length,1);
 const pre=fixture();await assert.rejects(pre.render(url,html,{...options,signal:controller.signal}));assert(!pre.launches.length);
 console.log('PASS: isolated browser pipe, origin, navigation, stable DOM, cancellation and profile cleanup.');
})().catch(e=>{console.error(e);process.exitCode=1;});
