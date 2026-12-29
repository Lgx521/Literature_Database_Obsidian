'use strict';
// Desktop-only. A private pipe talks to a new sandboxed browser, never to
// the user's running browser. No listening port, existing cookies or vault API.
module.exports=function(nodeRequire){
 function executable(fs,platform,env){
  const candidates=platform==='darwin'?['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/Applications/Chromium.app/Contents/MacOS/Chromium','/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']:
   platform==='win32'?[env.ProgramFiles,env['ProgramFiles(x86)']].filter(Boolean).flatMap(p=>[p+'\\Google\\Chrome\\Application\\chrome.exe',p+'\\Microsoft\\Edge\\Application\\msedge.exe']):
   ['/usr/bin/google-chrome','/usr/bin/chromium','/usr/bin/chromium-browser','/usr/bin/microsoft-edge'];
  return candidates.find(path=>fs.existsSync(path));
 }
 // Only the original document is fulfilled locally. Its own scripts, styles
 // and data can load, but no third-party embeds, subframes or new navigations.
 const policy="sandbox allow-scripts allow-same-origin; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; worker-src 'none'; base-uri 'self'; form-action 'none'";
 function permitted(url){
  const {protocol,username,password,hostname,port}=new URL(url);
  return protocol==='https:'&&!username&&!password&&!port&&hostname.includes('.')&&!/(?:^|\.)(localhost|local|internal|lan|home|\d+)\.?$/i.test(hostname);
 }
 function allowAsset(source,{resourceType,request}){
  const u=new URL(request.url);
  return ['Script','Stylesheet','XHR','Fetch'].includes(resourceType)&&request.method==='GET'&&!u.username&&!u.password&&u.origin===source.origin;
 }
 // Chromium's pipe protocol is a stream of NUL-delimited JSON messages.
 function channel(child,onRequest,onIdle,stop){
  const input=child.stdio[3],output=child.stdio[4],pending=new Map();
  let id=0,buffer='',closed=false;
  function send(method,params={},sessionId){
   return new Promise((resolve,reject)=>{
    if(closed||pending.size>=128)return reject(Error('Browser unavailable'));
    pending.set(++id,{resolve,reject});
    input.write(JSON.stringify({id,method,params,sessionId})+'\0');
   });
  }
  function close(){
   closed=true;
   for(const p of pending.values())p.reject(Error('Browser closed'));
   pending.clear();buffer='';
  }
  input.on('error',stop);output.on('error',stop);output.on('end',stop);
  output.setEncoding('utf8').on('data',chunk=>{
   if(closed)return;
   buffer+=chunk;
   if(buffer.length>6*1024*1024)return stop();
   try{
    let end;
    while((end=buffer.indexOf('\0'))!==-1){
     const msg=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);
     if(msg.method==='Fetch.requestPaused')onRequest(msg.params,msg.sessionId,send).catch(stop);
     else if(msg.method==='Page.lifecycleEvent'&&msg.params.name==='networkIdle')onIdle(msg.params.loaderId);
     else if(pending.has(msg.id)){
      const p=pending.get(msg.id);pending.delete(msg.id);
      if(msg.error)p.reject(Error('Browser command failed'));else p.resolve(msg.result);
     }
    }
   }catch(_){stop();}
  });
  return {send,close};
 }
 async function render(url,html,{signal,extract}){
  if(!permitted(url)||signal.aborted)throw Error('Unsupported page');
  const fs=nodeRequire('node:fs'),os=nodeRequire('node:os'),path=nodeRequire('node:path');
  const {platform,env}=nodeRequire('node:process'),{spawn}=nodeRequire('node:child_process'),{Buffer}=nodeRequire('node:buffer');
  const chrome=executable(fs,platform,env);if(!chrome)throw Error('No local browser');
  const dir=await fs.promises.mkdtemp(path.join(os.tmpdir(),'ldb-render-'));
  let child,pipe,timer,exit,stopped=false,wake;
  const stop=()=>{stopped=true;pipe?.close();wake?.();};
  try{
   if(signal.aborted)throw Error('Cancelled');
   child=spawn(chrome,['--headless','--remote-debugging-pipe','--user-data-dir='+dir,'--no-first-run','--no-default-browser-check','--disable-extensions','--disable-background-networking','--disable-component-update','--disable-sync','--disable-default-apps','--disable-crash-reporter','--mute-audio','--use-mock-keychain','--password-store=basic','about:blank'],
    {cwd:dir,windowsHide:true,stdio:['ignore','ignore','ignore','pipe','pipe']});
   exit=new Promise(resolve=>{child.once('error',stop);child.once('close',()=>{stop();resolve();});});
   signal.addEventListener('abort',stop,{once:true});timer=setTimeout(stop,18000);
   const source=new URL(url);source.hash='';
   let served=false,requests=0,lastActivity=Date.now(),idleLoader;
   pipe=channel(child,async({requestId,resourceType,request},session,send)=>{
    if(++requests>160)return stop();
    if(!served&&resourceType==='Document'&&request.url===source.href&&request.method==='GET'){
     served=true;
     return send('Fetch.fulfillRequest',{requestId,responseCode:200,responseHeaders:[
      {name:'Content-Type',value:'text/html; charset=utf-8'},{name:'Content-Security-Policy',value:policy},
      {name:'Referrer-Policy',value:'no-referrer'},{name:'Cache-Control',value:'no-store'}
     ],body:Buffer.from(html).toString('base64')},session);
    }
    if(served&&allowAsset(source,{resourceType,request})){
     idleLoader=null;lastActivity=Date.now();
     return send('Fetch.continueRequest',{requestId},session);
    }
    return send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'},session);
   },loader=>{idleLoader=loader;},stop);
   const {send}=pipe,{browserContextId}=await send('Target.createBrowserContext',{disposeOnDetach:true});
   await send('Browser.setDownloadBehavior',{behavior:'deny',browserContextId});
   const {targetId}=await send('Target.createTarget',{url:'about:blank',browserContextId});
   const {sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});
   const tab=(method,params)=>send(method,params,sessionId);
   await tab('Page.enable');
   await tab('Page.setLifecycleEventsEnabled',{enabled:true});
   await tab('Fetch.enable',{patterns:[{urlPattern:'*'}]});
   const {frameId,loaderId,errorText}=await tab('Page.navigate',{url});
   if(errorText||!served)throw Error('Navigation failed');
   // Page code cannot replace location or DOM accessors in this isolated world.
   const {executionContextId}=await tab('Page.createIsolatedWorld',{frameId,worldName:'reader'});
   let previous;
   while(!stopped){
    await new Promise(resolve=>{const tick=setTimeout(resolve,450);wake=()=>{clearTimeout(tick);resolve();};});
    if(stopped)break;
    // Interactive demos may keep a connection open after the article is ready.
    // Prefer network idle, but let a stable article through after a quiet window.
    if(idleLoader!==loaderId&&Date.now()-lastActivity<3500)continue;
    const {result}=await tab('Runtime.evaluate',{contextId:executionContextId,returnByValue:true,
     expression:"(() => { if(document.readyState==='loading')return null;const html=document.documentElement.outerHTML;return {url:location.href,html:html.length<=2097152?html:null}; })()"});
    const snapshot=result.value;
    if(snapshot===null)continue;
    if(snapshot?.url!==url||!snapshot.html)throw Error('Invalid rendered document');
    let page;
    try{page=extract(snapshot.html);}catch(e){if(!['short','dynamic'].includes(e.code))throw e;previous=null;continue;}
    if(page.text===previous?.text&&page.title===previous.title&&Date.now()-lastActivity>=1000)return page;
    previous=page;
   }
   throw Error('Browser stopped');
  }finally{
   clearTimeout(timer);signal.removeEventListener('abort',stop);
   if(child&&exit){
    if(!stopped)pipe?.send('Browser.close').catch(()=>{});
    stop();
    const kill=setTimeout(()=>child.kill('SIGKILL'),500);
    try{await exit;}finally{clearTimeout(kill);}
   }
   await fs.promises.rm(dir,{recursive:true,force:true,maxRetries:3});
  }
 }
 return {render,permitted,allowAsset};
};
