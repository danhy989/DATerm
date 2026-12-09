import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
const source=await readFile(new URL('../src/sftp-selection.js',import.meta.url),'utf8'),app=await readFile(new URL('../src/app.js',import.meta.url),'utf8');
const ctx=vm.createContext({});vm.runInContext(source,ctx);const {Selection,eligible}=ctx.DATermSftpSelection;
const plain=value=>JSON.parse(JSON.stringify(value)),tick=()=>new Promise(resolve=>setImmediate(resolve));
const entries=[{name:'日本語 dir',kind:'directory'},{name:'file2',kind:'file'},{name:'file10',kind:'file'},{name:'<link>',kind:'symlink'}];
function extract(name){const start=app.search(new RegExp(`^(?:async )?function ${name}\\(`,'m'));assert(start>=0);return app.slice(start,app.indexOf('\n}',start)+2);}
test('checkbox/range selection follows visible order, prunes hidden/missing/type-changed entries and resets across directories',()=>{
 const selection=new Selection();selection.reconcile('/a',entries);selection.set('file2',true);selection.set('<link>',true,true);assert.deepEqual(plain(selection.snapshot().map(e=>e.name)),['file2','file10','<link>']);
 selection.set('file2',false,true);assert.equal(selection.snapshot().length,0);selection.all(true);selection.reconcile('/a',[entries[0],{name:'file2',kind:'directory'}]);assert.deepEqual(plain(selection.snapshot()),[entries[0]]);
 selection.reconcile('/b',entries);assert.equal(selection.snapshot().length,0);assert.equal(selection.anchor,null);
});
test('selection limits are atomic; special/control/path entries cannot enter a selection',()=>{
 const selection=new Selection(),many=Array.from({length:1001},(_,n)=>({name:String(n),kind:'file'}));selection.reconcile('/a',many);selection.set('0',true);assert.throws(()=>selection.all(true),/1000/);assert.equal(selection.snapshot().length,1);assert.throws(()=>selection.set('1000',true,true));assert.equal(selection.snapshot().length,1);
 for(const name of ['','.','..','a/b','bad\nname','bad\u0085name'])assert.equal(eligible({name,kind:'file'}),false);assert.equal(eligible({name:'socket',kind:'other'}),false);selection.clear();assert.equal(selection.snapshot().length,0);
});
function fixture(){
 const selection=new Selection();selection.reconcile('/original',entries);selection.all(true);
 const browser={selection,path:'/original',uploads:[],status:'ready'},owner={id:'ssh',running:true,browser};const state={sessions:new Map([['ssh',owner]])},calls=[],reviews=[],toasts=[];let reviewResolve,queued=0,resumed=0;
 const context=vm.createContext({state,document:{querySelector:()=>null},core:{remotePath:(path,name)=>`${path}/${name}`},t:(key,values={})=>key.replace(/\{(\w+)\}/g,(_,name)=>values[name]),toast:message=>toasts.push(message),node:(tag,cls,text)=>({tag,text,children:[],append(...children){this.children.push(...children);}}),
  utilityDialog:(title,description,options)=>{reviews.push({title,description,options});return new Promise(resolve=>reviewResolve=resolve);},
  request:(action,payload)=>new Promise((resolve,reject)=>calls.push({action,payload,resolve,reject})),trackBrowserTransfers(){},processBrowserUploads(){queued++;},renderFileBrowser(){},resumeFileBrowser(){resumed++;}});
 vm.runInContext(extract('uploadOwnerAlive')+'\n'+extract('queueBrowserDownloads')+'\n'+extract('actOnSftpSelection'),context);
 return {context,browser,owner,state,calls,reviews,toasts,approve:value=>reviewResolve(value),get queued(){return queued;},get resumed(){return resumed;}};
}
test('delete review snapshots literal paths; processing continues after an error and keeps failed entries selected',async()=>{
 const f=fixture(),running=f.context.actOnSftpSelection(f.owner,'remove');assert.equal(f.calls.length,0);assert.match(f.reviews[0].options.content.children.at(-1).text,/<link>$/);f.approve(true);await tick();assert.equal(f.calls[0].payload.path,'/original');
 f.browser.path='/elsewhere';f.calls[0].resolve(true);await tick();f.calls[1].reject(Error('permission denied'));await tick();f.calls[2].resolve(true);await tick();f.calls[3].resolve(true);await running;
 assert(f.calls.every(call=>call.payload.path==='/original'));assert.deepEqual(plain(f.browser.batchSummary),{succeeded:3,failed:1,pending:0});assert.deepEqual(plain(f.browser.selection.snapshot().map(e=>e.name)),['file2']);assert.match(f.browser.batchFailures[0],/permission denied/);assert.equal(f.browser.busy,false);assert.equal(f.resumed,1);
});
test('stop waits for the in-flight deletion and leaves remaining entries unprocessed',async()=>{
 const f=fixture(),running=f.context.actOnSftpSelection(f.owner,'remove');f.approve(true);await tick();f.browser.batchOperation.cancelled=true;assert.equal(f.browser.busy,true);f.calls[0].resolve(true);await running;assert.equal(f.calls.length,1);assert.deepEqual(plain(f.browser.batchSummary),{succeeded:1,failed:0,pending:3});assert.equal(f.browser.selection.snapshot().length,3);
});
test('cancelled review and replaced/disconnected owners do not start subsequent deletions',async()=>{
 for(const change of ['cancel','replace','disconnect']){const f=fixture(),running=f.context.actOnSftpSelection(f.owner,'remove');if(change==='replace')f.state.sessions.set('ssh',{...f.owner});if(change==='disconnect')f.owner.running=false;f.approve(change!=='cancel');await running;assert.equal(f.calls.length,0);assert.equal(f.browser.selectionReview,false);}
 const f=fixture(),running=f.context.actOnSftpSelection(f.owner,'remove');f.approve(true);await tick();f.owner.running=false;f.calls[0].resolve(true);await running;assert.equal(f.calls.length,1);assert.equal(f.browser.batchSummary.pending,3);
});
test('group downloads choose one destination and enqueue fixed file/folder paths without transfer tabs',async()=>{
 const f=fixture();f.browser.selection.set('<link>',false);const running=f.context.actOnSftpSelection(f.owner,'download');f.approve(true);await tick();assert.equal(f.calls[0].action,'chooseDownloadDirectory');f.browser.path='/later';f.calls[0].resolve({path:'/local/日本語'});await running;
 assert.equal(f.queued,1);assert.equal(f.browser.uploads.length,3);assert(f.browser.uploads.every(file=>file.remotePath.startsWith('/original/')&&file.downloadDirectory==='/local/日本語'&&file.action==='download'));assert.equal(f.browser.uploads[0].recursive,true);assert.equal(f.browser.uploads[1].recursive,false);assert.deepEqual([...f.state.sessions.keys()],['ssh']);
});
test('symlink selections, cancelled picker, replacement during picker and full queues enqueue nothing',async()=>{
 const link=fixture();await link.context.actOnSftpSelection(link.owner,'download');assert.equal(link.reviews.length,0);
 for(const mode of ['cancel','replace','full']){const f=fixture();f.browser.selection.set('<link>',false);const running=f.context.actOnSftpSelection(f.owner,'download');f.approve(true);await tick();if(mode==='replace')f.state.sessions.set('ssh',{...f.owner});if(mode==='full')f.browser.uploads=Array(999).fill({});f.calls[0].resolve(mode==='cancel'?null:{path:'/local'});await running;assert.equal(f.queued,0);assert.equal(f.browser.uploads.length,mode==='full'?999:0);}
});
