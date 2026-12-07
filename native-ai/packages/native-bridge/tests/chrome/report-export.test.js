// Native chat fixture provenance: tests/fixtures/chatgpt-research-pair.json. The report UI/Blob handler below is
// declared local scaffolding to test browser-owned native activation, not provider PDF generation or native mounting.
import {test} from 'node:test';import assert from 'node:assert/strict';import {readFile,writeFile,mkdir,cp,readdir} from 'node:fs/promises';
import {scratch,launchChrome,until,sleep,PROVIDER_HOSTS,EXTENSION_ID,isContentScriptWorld,EXTENSION_DIRECTORY,NOT_RUN} from './harness/chrome.js';
import {serveFixtures} from './harness/fixtures.js';
import {PROVIDER_CONTRACTS} from '../../extension/provider-contracts.js';
import {resolveSurfaceProfile} from '../../extension/surface-contract.js';
const PROFILE=resolveSurfaceProfile(PROVIDER_CONTRACTS.find(p=>p.providerId==='openai').contract,{browserProfileId:'local-fixture',nativeModeId:'deep_research'});
const HOST='pointer-fixture.web-sandbox.oaiusercontent.com';
let top=await readFile(new URL('../fixtures/chatgpt-research-expanded.html',import.meta.url),'utf8');top=top.replace(/<iframe[^>]*title="Deep research"[^>]*>/,'<iframe title="Deep research" src="https://'+HOST+'/host" style="width:650px;height:420px;border:7px solid gray">');top=top.replace('</body>','<button data-testid="workspace-switcher-trigger"><span>Owner Name</span><span>Plus</span></button></body>');
const report=`<style>body{margin:17px}button{padding:10px}</style><main>Research completed in 1m<div role="button">Local declared report body. Not a native provider renderer.</div><button aria-label="Export">Export</button></main><script>window.trustedPresses=[];document.addEventListener('pointerdown',e=>{if(e.isTrusted)trustedPresses.push(String(e.target.textContent??'').trim().slice(0,24))},true);let n=0;document.querySelector('[aria-label=Export]').onpointerdown=()=>{const old=document.querySelector('[role=menu]');if(old){old.remove();return}const m=document.createElement('div');m.setAttribute('role','menu');m.style.position='absolute';m.style.top='90px';m.style.left='30px';const i=document.createElement('button');i.textContent='Export to PDF';i.onclick=e=>{n++;const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['%PDF-1.4\\n%%EOF'],{type:'application/pdf'}));a.download='candidate-'+n+'.pdf';a.click();m.remove()};m.append(i);document.body.append(m)};</script>`;
const host='<style>body{margin:11px}</style><iframe id="root" style="width:590px;height:350px;border:5px solid blue" srcdoc="'+report.replaceAll('&','&amp;').replaceAll('"','&quot;')+'"></iframe>';
async function reportExportCase(t, scenario = 'normal') {
 const s=await scratch(t);const ext=s.base+'/extension';await cp(process.env.PDF_POINTER_EXTENSION??EXTENSION_DIRECTORY,ext,{recursive:true});await writeFile(ext+'/background.js',"import {dispatchBrowserOperation} from './dispatcher.js';import {createOwnedTabStore} from './owned-tabs.js';globalThis.candidateDispatch=dispatchBrowserOperation;globalThis.candidateOwned=createOwnedTabStore(chrome.storage.local,chrome.storage.session);globalThis.nativeExportCalls=[];const originalCommand=chrome.debugger.sendCommand.bind(chrome.debugger);chrome.debugger.sendCommand=async(...args)=>{if(args[1]==='Input.dispatchMouseEvent')nativeExportCalls.push(args[2]);return originalCommand(...args)};chrome.tabs.onRemoved.addListener(()=>{});");await mkdir(s.profile+'/Default',{recursive:true});const downloads=s.base+'/downloads';await mkdir(downloads);await writeFile(s.profile+'/Default/Preferences',JSON.stringify({download:{default_directory:downloads,prompt_for_download:false}}));
 let page = top, hostPage = host;
 if (scenario === 'inner rotation') hostPage = hostPage.replace('border:5px solid blue', 'border:5px solid blue;transform:rotate(180deg)');
 if (scenario === 'inner ancestor rotation') hostPage = hostPage.replace('<iframe id="root"', '<div style="transform:rotate(180deg)"><iframe id="root"').replace('</iframe>', '</iframe></div>');
 if (scenario === 'outer opacity') page = page.replace('border:7px solid gray', 'border:7px solid gray;opacity:0');
 if (scenario === 'outer ancestor opacity') page = page.replace('<iframe title="Deep research"', '<div style="opacity:0"><iframe title="Deep research"').replace('</iframe>', '</iframe></div>');
 const server=await serveFixtures(t,({host:h})=>h?.startsWith(HOST)?hostPage:page);const b=await launchChrome(s,server.port,['--host-resolver-rules='+[...PROVIDER_HOSTS,HOST].map(h=>`MAP ${h} 127.0.0.1:${server.port}`).join(', ')]);await b.loadExtension(ext);const url='https://chatgpt.com/c/candidate-export';const {targetId}=await b.cdp.send('Target.createTarget',{url,background:true});
 const content=async expression=>{const result=await until(async()=>{const values=await b.inContentScriptWorlds(url,`(async()=>{if(location.href!==${JSON.stringify(url)}||typeof nativeAiPageEnvironment!=='object')return{ready:false};return{ready:true,value:await (${expression})}})()`);return values.find(v=>v?.ready)||false},10000,'main content environment');return result.value;};
 const setup=await content(`(async()=>{const {readOperationAccount}=await import(chrome.runtime.getURL('page-open.js'));const profile=${JSON.stringify(PROFILE)};return{profile,accountId:readOperationAccount(profile.identity.account,nativeAiPageEnvironment),textStart:document.querySelector('[data-user-message-bubble]').textContent}})()`);
 const tab=await b.inWorker(EXTENSION_ID,`(async()=> (await chrome.tabs.query({})).find(t=>t.url===${JSON.stringify(url)}))()`);const request={requestId:'candidate-collect',operation:'collect',binding:{providerOrigin:'https://chatgpt.com',browserProfileId:'local-fixture',accountId:setup.accountId,sessionClaim:'local-candidate',conversationLocator:url,surfaceKey:{nativeModeId:'deep_research',modelId:'provider_default',effortId:'provider_default'}},payload:{attemptId:'local-report',nativeAttemptAnchor:'turn-anchor:none',textStart:setup.textStart,startedAtMs:1000}};
 const evaluateWorker=async expression=>{const worker=(await b.targets()).find(t=>t.type==='service_worker'&&t.url.split('?')[0]===`chrome-extension://${EXTENSION_ID}/background.js`);const {sessionId}=await b.cdp.send('Target.attachToTarget',{targetId:worker.targetId,flatten:true});try{const answer=await b.cdp.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true},sessionId,45000);if(answer.exceptionDetails)throw new Error(answer.exceptionDetails.exception?.description??answer.exceptionDetails.text);return answer.result.value}finally{await b.cdp.send('Target.detachFromTarget',{sessionId})}};
 const run=async req=>evaluateWorker(`(async()=>{const dispatchBrowserOperation=candidateDispatch;const owned=candidateOwned;await owned.record(${tab.id});return dispatchBrowserOperation(chrome,${JSON.stringify(req)},${JSON.stringify(setup.profile)},owned)})()`);
 const observing={...request,operation:'observe'};await until(()=>run(observing).then(r=>r.value?.state==='completed'),15000,'real report frame answer');
 const before=await b.inWorker(EXTENSION_ID,'(async()=>({tabs:(await chrome.tabs.query({})).map(({id,url,active})=>({id,url,active})),windows:(await chrome.windows.getAll()).map(({id,focused})=>({id,focused}))}))()');
 const first=await run(request);
 if (scenario !== 'normal' && scenario !== 'scrolled away') {
   assert.notEqual(first.status,'ok','unsupported or invisible geometry refuses before input');
   assert.deepEqual(await b.inWorker(EXTENSION_ID,'nativeExportCalls'),[],'no trusted pointer on invisible/incorrectly projected controls');
   assert.deepEqual(await readdir(downloads),[],'no file from a refused target');
   return;
 }
 // The account-holder may scroll the chat away between exports; the next export then has its report scrolled back.
 if (scenario === 'scrolled away') assert.equal(await content('(scrollTo(0, 0), scrollY)'),0);
 const second=await run({...request,requestId:'candidate-collect-2'}).catch(error=>({status:'threw',detail:error.message}));
 // Every trusted press must reach the control the page verified, never what lies beside it after a scroll.
 const frame=(await b.targets()).find(t=>t.type==='iframe'&&t.url.startsWith('https://'+HOST));const {sessionId}=await b.cdp.send('Target.attachToTarget',{targetId:frame.targetId,flatten:true});
 const pressed=(await b.cdp.send('Runtime.evaluate',{expression:"document.getElementById('root').contentWindow.trustedPresses",returnByValue:true},sessionId)).result.value;await b.cdp.send('Target.detachFromTarget',{sessionId});
 assert.deepEqual(pressed,['Export','Export to PDF','Export','Export to PDF'],'each native press lands on the verified Export or PDF control');
 assert.equal(first.status,'ok',first.detail);assert.equal(second.status,'ok',second.detail);const files=await readdir(downloads);assert.equal(files.filter(f=>f.endsWith('.pdf')).length,2,'both requested exports must land, including the second without new permission or navigation');
 const denied=await run({...request,requestId:'wrong-account',binding:{...request.binding,accountId:'another-account'}});assert.notEqual(denied.status,'ok');assert.equal((await readdir(downloads)).filter(f=>f.endsWith('.pdf')).length,2,'wrong identity pressed nothing');
 const after=await b.inWorker(EXTENSION_ID,'(async()=>({tabs:(await chrome.tabs.query({})).map(({id,url,active})=>({id,url,active})),windows:(await chrome.windows.getAll()).map(({id,focused})=>({id,focused}))}))()');
 assert.equal(after.tabs.find(t=>t.id===tab.id).active,false,'native export never activates its tab');assert.deepEqual(before,after,'native export leaves tab/window focus unchanged');
 const result={scope:'Full checked collect path. Captured chat exchange plus declared local account/report/Blob handler, borders/margins and long-page geometry. No native provider renderer or permission override.',version:await b.cdp.send('Browser.getVersion'),first,second,wrongAccount:denied,files,before,after};console.log(JSON.stringify(result));
 }

test('a completed report exports twice through its checked nested-frame controls with default Chrome downloads',
  {skip:NOT_RUN,timeout:90000}, t => reportExportCase(t));
test('a report the chat was scrolled away from exports again only through its verified controls',
  {skip:NOT_RUN,timeout:90000}, t => reportExportCase(t, 'scrolled away'));
for (const scenario of ['inner rotation', 'inner ancestor rotation', 'outer opacity', 'outer ancestor opacity'])
  test(`report export refuses ${scenario} before any trusted input`, {skip:NOT_RUN,timeout:30000},
    t => reportExportCase(t, scenario));
