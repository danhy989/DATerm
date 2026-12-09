import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const source = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
const core = await readFile(new URL('../src/core.js', import.meta.url), 'utf8');
const progressSource = await readFile(new URL('../src/transfer-progress.js', import.meta.url), 'utf8');
// Exercise production queue functions with an in-memory native channel, without a WebView.
const names = ['trackBrowserTransfers', 'trimTransferHistory', 'cancelTransferJob', 'retryTransferJob', 'queueBrowserUploads', 'queueBrowserDownloads', 'downloadFromBrowser', 'cancelBrowserUploads', 'uploadOwnerAlive', 'uploadBrowserFile', 'processBrowserUploads', 'uploadSummary'];
const queueSource = names.map(name => {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  assert.notEqual(start, -1); return source.slice(start, source.indexOf('\n}', start) + 2);
}).join('\n');
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  let nextID = 0;
  const requests = [], closes = [], messages = [], authentications = [];
  const owner = { id: 'ssh', hostID: 'host', running: true, browser: { path: '/first', uploads: [], status: 'ready', pane: { classList: { toggle() {} }, getBoundingClientRect: () => ({ left: 260, right: 520, top: 180, bottom: 700, width: 260, height: 520 }) } } };
  const state = { sessions: new Map([['ssh', owner]]), uploads: new Map(), uploadErrors: [], active: 'ssh', platform: 'macos' };
  const context = vm.createContext({ state, TextDecoder, Uint8Array, atob, crypto: { randomUUID: () => `upload-${++nextID}` },
    updateTransferProgressView() {}, renderTransferManager() {}, renderFileBrowser() {}, refreshFileBrowser() {}, updateStatus() {}, toast: (...args) => messages.push(args),
    utilityDialog: () => { throw new Error('Uploads must not open a dialog'); }, $: () => ({ close() {} }), authenticationSession: null,
    queueAuthentication: event => authentications.push(event), send: (action, payload) => closes.push([action, payload.id]),
    t: (key, values = {}) => key.replace(/\{(\w+)\}/g, (_, name) => String(values[name])),
    request: async (action, payload, onEvent) => { assert(['upload','download'].includes(action)); requests.push({ action, payload, onEvent }); return true; },
    window: { devicePixelRatio: 2 }, document: { querySelector: () => null },
  });
  vm.runInContext(progressSource,context); vm.runInContext(core, context); vm.runInContext('const core = DATermCore;\n' + queueSource, context);
  vm.runInContext(source.slice(source.indexOf('window.nativeFileDrop = '), source.indexOf('window.appAction = ')), context);
  return { context, owner, state, requests, closes, messages, authentications };
}
test('multiple uploads keep the current tab and fixed destinations, continue after a failure, and report details', async () => {
  const f = fixture(); f.context.queueBrowserUploads(f.owner, ['/tmp/Tiếng Việt.txt', '/tmp/second.txt']); await tick();
  assert.equal(f.requests.length, 1); f.owner.browser.path = '/later';
  f.context.queueBrowserUploads(f.owner, ['/tmp/third.txt']); f.state.active = 'another-tab';
  f.requests[0].onEvent({ type: 'exit', code: 0 }); await tick();
  assert.equal(f.requests.length, 2);
  f.requests[1].onEvent({ type: 'data', data: Buffer.from('\x1b[31mPermission denied\x1b[0m').toString('base64') });
  f.requests[1].onEvent({ type: 'exit', code: 1 }); await tick();
  assert.equal(f.requests.length, 3); f.requests[2].onEvent({ type: 'exit', code: 0 }); await tick();
  assert.deepEqual(f.requests.map(r => r.payload.remotePath), ['/first/Tiếng Việt.txt', '/first/second.txt', '/later/third.txt']);
  assert.ok(f.requests.every(r => r.payload.sourceSession === 'ssh'));
  assert.equal(f.state.active, 'another-tab'); assert.deepEqual([...f.state.sessions.keys()], ['ssh']);
  assert.equal(f.state.uploads.size, 0); assert.equal(f.owner.browser.uploading, false);
  assert.equal(f.owner.browser.transferSummary.succeeded, 2); assert.equal(f.owner.browser.transferSummary.failed, 1);
  assert.match(f.owner.browser.failures[0], /second.txt\nPermission denied/);
  assert.ok(!f.owner.browser.failures[0].includes('\x1b'));
});
test('closing SSH cancels the active transfer and discards queued files', async () => {
  const f = fixture(); f.context.queueBrowserUploads(f.owner, ['/tmp/one', '/tmp/two']); await tick();
  f.context.cancelBrowserUploads(f.owner); f.owner.running = false; f.state.sessions.delete(f.owner.id); await tick();
  assert.deepEqual(f.closes, [['close', 'upload-1']]); assert.equal(f.requests.length, 1);
  assert.equal(f.state.uploads.size, 0); assert.equal(f.owner.browser.uploads.length, 0);
});
test('background transfers forward sign-in prompts and nonfatal vault warnings without ending the upload', async () => {
  const f = fixture(); f.context.queueBrowserUploads(f.owner, ['/tmp/file']); await tick();
  f.requests[0].onEvent({ type: 'authentication', id: 'upload-1' });
  f.requests[0].onEvent({ type: 'error', message: 'Could not save password' }); await tick();
  assert.equal(f.authentications.length, 1); assert.equal(f.owner.browser.uploading, true);
  f.requests[0].onEvent({ type: 'exit', code: 0 }); await tick();
  assert.equal(f.owner.browser.transferSummary.succeeded, 1);
});
test('only a drop inside the visible, connected SFTP pane starts an automatic upload', async () => {
  const f = fixture(); const drop = position => f.context.window.nativeFileDrop({ type: 'drop', paths: ['/tmp/file.txt'], position });
  drop({ x: 600, y: 250 }); drop({ x: 100, y: 250 }); assert.equal(f.requests.length, 0);
  f.owner.browser.hidden = true; drop({ x: 300, y: 250 }); assert.equal(f.requests.length, 0);
  f.owner.browser.hidden = false; f.owner.running = false; drop({ x: 300, y: 250 }); assert.equal(f.requests.length, 0);
  f.owner.running = true; f.context.document.querySelector = selector => selector === 'dialog[open]' ? {} : null; drop({ x: 300, y: 250 }); assert.equal(f.requests.length, 0);
  f.context.document.querySelector = () => null; f.owner.browser.busy = true; drop({ x: 300, y: 250 }); assert.equal(f.requests.length, 0);
  f.owner.browser.busy = false; drop({ x: 300, y: 250 }); await tick();
  assert.equal(f.requests.length, 1); assert.equal(f.requests[0].payload.remotePath, '/first/file.txt');
  f.requests[0].onEvent({ type: 'exit', code: 0 }); await tick();
  assert.equal(f.state.active, 'ssh'); assert.equal(f.state.sessions.size, 1);
});

function pickerFixture() {
  const f = fixture();
  for (const name of ['uploadToBrowser', 'upload']) {
    const start = source.indexOf(`async function ${name}(`);
    vm.runInContext(source.slice(start, source.indexOf('\n}', start) + 2), f.context);
  }
  let resolvePicker;
  const picker = new Promise(resolve => { resolvePicker = resolve; });
  const nativeRequest = f.context.request;
  f.context.request = async (action, ...args) => action === 'chooseUploads' ? picker : nativeRequest(action, ...args);
  return { ...f, resolvePicker };
}
test('Upload button queues every selected file and keeps the tab selected while the picker is open', async () => {
  const f = pickerFixture();
  const choosing = f.context.upload({ id: 'host' });
  f.state.active = 'another-tab';
  f.resolvePicker([{ path: '/tmp/one.txt' }, { path: '/tmp/日本語.txt' }]);
  await choosing; await tick();
  assert.equal(f.requests.length, 1);
  f.requests[0].onEvent({ type: 'exit', code: 0 }); await tick();
  assert.equal(f.requests.length, 2);
  f.requests[1].onEvent({ type: 'exit', code: 0 }); await tick();
  assert.deepEqual(f.requests.map(r => r.payload.remotePath), ['/first/one.txt', '/first/日本語.txt']);
  assert.equal(f.owner.browser.transferSummary.succeeded, 2);
  assert.equal(f.state.active, 'another-tab');
  assert.deepEqual([...f.state.sessions.keys()], ['ssh']);
});
test('cancelling the file picker or closing or replacing its owner starts no transfers', async () => {
  for (const action of ['cancel', 'close', 'replace']) {
    const f = pickerFixture();
    const choosing = f.context.uploadToBrowser(f.owner);
    if (action === 'close') f.state.sessions.delete(f.owner.id);
    if (action === 'replace') f.state.sessions.set(f.owner.id, { ...f.owner });
    f.resolvePicker(action === 'cancel' ? [] : [{ path: '/tmp/one.txt' }]);
    await choosing; await tick();
    assert.equal(f.requests.length, 0, action);
    assert.equal(f.state.uploads.size, 0, action);
  }
});

test('folder picker uses the existing queue without adding or selecting a tab', async () => {
  const f = fixture();
  const start = source.indexOf('async function uploadFolderToBrowser(');
  vm.runInContext(source.slice(start, source.indexOf('\n}', start) + 2), f.context);
  const nativeRequest = f.context.request;
  f.context.request = async (action, ...args) => action === 'chooseUploadFolder' ? { path:'/tmp/日本語 folder' } : nativeRequest(action,...args);
  await f.context.uploadFolderToBrowser(f.owner); await tick();
  assert.equal(f.requests.length,1);
  assert.equal(f.requests[0].payload.localPath,'/tmp/日本語 folder');
  assert.equal(f.requests[0].payload.remotePath,'/first/日本語 folder');
  f.requests[0].onEvent({type:'transfer-info',entries:8,skipped:2});
  f.requests[0].onEvent({type:'exit',code:0}); await tick();
  assert.equal(f.owner.browser.transferSummary.succeeded,1);
  assert.equal(f.owner.browser.transferSummary.skipped,2);
  assert.match(f.owner.browser.transferMessage,/2 liên kết/);
  assert.equal(f.state.active,'ssh'); assert.equal(f.state.sessions.size,1);
});
test('folder picker cancellation and a replaced owner cannot start an upload', async () => {
  for (const cancel of [true,false]) {
    const f = fixture(); const start=source.indexOf('async function uploadFolderToBrowser(');
    vm.runInContext(source.slice(start, source.indexOf('\n}', start)+2),f.context);
    f.context.request = async () => { if(!cancel) f.state.sessions.set(f.owner.id,{...f.owner}); return cancel ? null : {path:'/tmp/folder'}; };
    await f.context.uploadFolderToBrowser(f.owner); await tick(); assert.equal(f.requests.length,0);
  }
});
test('folder download reviews merge/overwrite and uses one parent picker without opening a terminal tab',async()=>{
 for(const approve of [true,false]) {
  const f=fixture(),native=f.context.request;let picked=0;
  f.context.utilityDialog=async(title,content)=>{assert.match(content,/Gộp thư mục/);return approve;};
  f.context.request=(action,...args)=>action==='chooseDownloadDirectory'?(picked++,Promise.resolve({path:'/chosen'})):native(action,...args);
  await f.context.downloadFromBrowser(f.owner,'/first/folder',true);await tick();assert.equal(picked,approve?1:0);assert.equal(f.requests.length,approve?1:0);
  if(approve){assert.equal(f.requests[0].payload.recursive,true);assert.equal(f.requests[0].payload.sourceSession,'ssh');assert.equal(f.requests[0].payload.downloadDirectory,'/chosen');f.requests[0].onEvent({type:'exit',code:0});await tick();}
  assert.equal(f.state.active,'ssh');assert.deepEqual([...f.state.sessions.keys()],['ssh']);
 }
});

test('download queue shares the SSH owner, keeps destinations and tab, reports failures and supports cancellation',async()=>{
 const f=fixture();f.owner.browser.uploads=[{action:'download',name:'file',remotePath:'/source/file',downloadDirectory:'/chosen',recursive:false},{action:'download',name:'folder',remotePath:'/source/folder',downloadDirectory:'/chosen',recursive:true}];const running=f.context.processBrowserUploads(f.owner);await tick();assert.equal(f.requests[0].action,'download');assert.equal(f.requests[0].payload.downloadDirectory,'/chosen');assert.equal(f.requests[0].payload.sourceSession,'ssh');assert.equal(f.requests[0].payload.recursive,false);f.owner.browser.path='/later';f.requests[0].onEvent({type:'exit',code:0});await tick();assert.equal(f.requests[1].payload.remotePath,'/source/folder');assert.equal(f.requests[1].payload.recursive,true);f.context.cancelBrowserUploads(f.owner);await running;assert.equal(f.owner.browser.transferSummary.downloaded,1);assert.equal(f.owner.browser.transferSummary.cancelled,1);assert.match(f.owner.browser.transferMessage,/Đã tải về 1/);assert.equal(f.state.active,'ssh');assert.equal(f.state.sessions.size,1);
});
test('cancelling during native preflight closes the process again after it finally starts and skips the queue',async()=>{
 const f=fixture();let start;f.context.request=(action,payload,onEvent)=>new Promise(resolve=>{start=resolve;f.requests.push({action,payload,onEvent});});f.context.queueBrowserUploads(f.owner,['/tmp/first','/tmp/second']);await tick();f.context.cancelBrowserUploads(f.owner);start(true);await tick();assert.equal(f.requests.length,1);assert.deepEqual(f.closes,[['close','upload-1'],['close','upload-1']]);assert.equal(f.owner.browser.transferSummary.cancelled,2);assert.equal(f.state.uploads.size,0);
});

test('transfer history keeps pending, running, failed and completed attempts with frozen paths across tab changes', async () => {
  const f = fixture(); f.context.queueBrowserUploads(f.owner, ['/tmp/one', '/tmp/two']); await tick();
  assert.deepEqual([...f.state.transferHistory].map(j => j.status), ['running','queued']);
  f.owner.browser.path = '/new'; f.context.queueBrowserUploads(f.owner, ['/tmp/three']);
  assert.equal(f.state.transferHistory[2].status, 'queued');
  f.requests[0].onEvent({type:'data',data:Buffer.from('\x1b[31mfailed\x1b[0m').toString('base64')});
  f.requests[0].onEvent({type:'exit',code:1}); await tick();
  const failed = f.state.transferHistory[0]; assert.equal(failed.status,'failed'); assert.equal(failed.log,'failed'); assert.equal(failed.file.remotePath,'/first/one');
  f.requests[1].onEvent({type:'exit',code:0}); await tick(); f.requests[2].onEvent({type:'exit',code:0}); await tick();
  assert.deepEqual([...f.state.transferHistory].map(j => j.status), ['failed','succeeded','succeeded']);
  assert.equal(f.state.transferHistory[1].log,''); assert.equal(f.state.active,'ssh');
});

test('individual cancellation removes only the chosen pending item and continues after cancelling a running item', async () => {
  const f = fixture(); f.context.queueBrowserUploads(f.owner, ['/tmp/one','/tmp/two','/tmp/three']); await tick();
  f.context.cancelTransferJob(f.state.transferHistory[1]);
  assert.equal(f.state.transferHistory[1].status,'cancelled'); assert.equal(f.owner.browser.uploads.length,1);
  f.context.cancelTransferJob(f.state.transferHistory[0]); f.context.cancelTransferJob(f.state.transferHistory[0]); await tick();
  assert.equal(f.requests.length,2); assert.equal(f.requests[1].payload.remotePath,'/first/three');
  f.requests[1].onEvent({type:'exit',code:0}); await tick();
  assert.equal(f.owner.browser.transferSummary.cancelled,2); assert.equal(f.owner.browser.transferSummary.succeeded,1);
  assert.deepEqual([...f.state.transferHistory].map(j=>j.status),['cancelled','cancelled','succeeded']);
});

test('retry reviews frozen paths, adds a distinct attempt, reuses the owner and never changes tabs',async()=>{
  const f=fixture(); f.owner.browser.uploads=[{action:'download',name:'日本語',remotePath:'/remote/日本語',downloadDirectory:'/chosen',recursive:true}];
  const running=f.context.processBrowserUploads(f.owner); await tick(); f.requests[0].onEvent({type:'exit',code:1}); await running;
  const job=f.state.transferHistory[0]; f.owner.browser.path='/different'; f.state.active='other';
  f.context.utilityDialog=async(title,description)=>{assert.match(description,/\/chosen\n\/remote\/日本語/);return true;};
  await f.context.retryTransferJob(job); await tick();
  assert.equal(f.requests.length,2); assert.equal(f.requests[1].payload.downloadDirectory,'/chosen'); assert.equal(f.requests[1].payload.remotePath,'/remote/日本語');
  assert.equal(f.requests[1].payload.recursive,true); assert.equal(f.requests[1].payload.sourceSession,'ssh');
  assert.equal(f.state.transferHistory.length,2); assert.notEqual(job.id,f.state.transferHistory[1].id); assert.equal(job.status,'failed');
  assert.equal(f.state.active,'other'); assert.equal(f.state.sessions.size,1);
  f.requests[1].onEvent({type:'exit',code:0}); await tick(); assert.equal(f.state.transferHistory[1].status,'succeeded');
});

test('retry cancellation, duplicate click, a busy or replaced owner and a full queue cannot enqueue a transfer',async()=>{
  for(const mode of ['cancel','replace','busy','full','duplicate']) {
    const f=fixture();f.context.queueBrowserUploads(f.owner,['/tmp/file']);await tick();f.requests[0].onEvent({type:'exit',code:1});await tick();
    const job=f.state.transferHistory[0];let approve;
    f.context.utilityDialog=()=>new Promise(resolve=>approve=resolve);
    const retry=f.context.retryTransferJob(job);await tick();
    if(mode==='replace') f.state.sessions.set('ssh',{...f.owner});
    if(mode==='busy') f.owner.browser.busy=true;
    if(mode==='full') f.owner.browser.uploads=Array.from({length:1000},()=>({}));
    if(mode==='duplicate') await f.context.retryTransferJob(job);
    approve(mode!=='cancel');await retry;await tick();
    assert.equal(f.requests.length,mode==='duplicate'?2:1,mode);
    if(mode==='duplicate'){f.requests[1].onEvent({type:'exit',code:0});await tick();}
    assert.equal(job.retrying,false);
  }
});

test('history pruning retains every live transfer while bounding finished attempts',()=>{
 const f=fixture(); const pending={status:'queued'},running={status:'running'};
 f.state.transferHistory=[pending,...Array.from({length:700},(_,i)=>({id:i,status:'failed'})),running];
 f.context.trimTransferHistory(); assert.equal(f.state.transferHistory.length,502);assert.equal(f.state.transferHistory[0],pending);assert.equal(f.state.transferHistory.at(-1),running);assert.equal(f.state.transferHistory[1].id,200);
});

test('an open transfer panel blocks drops on its surface but permits the uncovered SFTP pane',async()=>{
 const f=fixture();f.context.document.querySelector=selector=>selector==='#transfer-manager:not(.hidden)' ? {getBoundingClientRect:()=>({left:400,right:800,top:180,bottom:700,width:400,height:520})} : null;
 f.context.window.nativeFileDrop({type:'drop',paths:['/tmp/covered'],position:{x:450,y:250}});assert.equal(f.requests.length,0);
 f.context.window.nativeFileDrop({type:'drop',paths:['/tmp/visible'],position:{x:300,y:250}});await tick();assert.equal(f.requests.length,1);f.requests[0].onEvent({type:'exit',code:0});await tick();
});

test('individual stop during pending native preflight closes a late process without cancelling the next item',async()=>{
 const f=fixture();let start;f.context.request=(action,payload,onEvent)=>new Promise(resolve=>{start=resolve;f.requests.push({action,payload,onEvent});});
 f.context.queueBrowserUploads(f.owner,['/tmp/first','/tmp/second']);await tick();f.context.cancelTransferJob(f.state.transferHistory[0]);start(true);await tick();assert.equal(f.requests.length,2);assert.deepEqual(f.closes,[['close','upload-1'],['close','upload-1']]);assert.equal(f.state.transferHistory[0].status,'cancelled');start(true);f.requests[1].onEvent({type:'exit',code:0});await tick();assert.equal(f.state.transferHistory[1].status,'succeeded');
});

test('native exact progress updates only its attempt, survives errors and ignores late events after cancellation',async()=>{
 const f=fixture();f.context.queueBrowserUploads(f.owner,['/tmp/first','/tmp/second']);await tick();const first=f.state.transferHistory[0];
 assert.equal(f.requests[0].payload.background,true);
 f.requests[0].onEvent({type:'transfer-progress',completed:'32768',total:'9999999999999999999',bytesPerSecond:5000,phase:'transferring'});
 assert.equal(first.progress.completed,'32768');assert.equal(first.progress.total,'9999999999999999999');
 f.context.cancelTransferJob(first);f.requests[0].onEvent({type:'transfer-progress',completed:'9999999999999999999',total:'9999999999999999999',bytesPerSecond:5000,phase:'complete'});await tick();assert.equal(first.progress.completed,'32768');assert.equal(first.status,'cancelled');
 const second=f.state.transferHistory[1];f.requests[1].onEvent({type:'transfer-progress',completed:'5',total:'10',bytesPerSecond:5,phase:'transferring'});f.requests[1].onEvent({type:'exit',code:1});await tick();assert.equal(second.status,'failed');assert.equal(second.progress.completed,'5');assert.equal(first.progress.completed,'32768');
 f.requests[1].onEvent({type:'transfer-progress',completed:'10',total:'10',bytesPerSecond:5,phase:'complete'});assert.equal(second.progress.completed,'5');assert.equal(f.state.active,'ssh');
});

test('single-file Save As preserves a renamed target across queue waits, navigation and tab changes',async()=>{
 const f=fixture(),native=f.context.request;let resolvePicker,pickers=0;
 f.context.request=(action,...args)=>action==='chooseDownloadFile'?(pickers++,new Promise(resolve=>resolvePicker=resolve)):native(action,...args);
 f.context.queueBrowserUploads(f.owner,['/tmp/upload']);await tick();
 const selecting=f.context.downloadFromBrowser(f.owner,'/first/日本語.txt');await tick();assert.equal(f.requests.length,1);
 f.owner.browser.path='/later';f.state.active='other';resolvePicker({path:'/local/renamed Việt.bin'});await selecting;
 assert.equal(pickers,1);assert.equal(f.owner.browser.uploads[0].downloadPath,'/local/renamed Việt.bin');
 f.requests[0].onEvent({type:'exit',code:0});await tick();
 assert.equal(f.requests[1].action,'download');assert.equal(f.requests[1].payload.remotePath,'/first/日本語.txt');assert.equal(f.requests[1].payload.downloadPath,'/local/renamed Việt.bin');assert.equal(f.requests[1].payload.downloadDirectory,undefined);assert.equal(f.requests[1].payload.sourceSession,'ssh');
 f.requests[1].onEvent({type:'exit',code:1});await tick();
 f.context.utilityDialog=async(title,description)=>{assert.match(description,/\/local\/renamed Việt.bin/);return true;};await f.context.retryTransferJob(f.state.transferHistory[1]);await tick();assert.equal(pickers,1);assert.equal(f.requests[2].payload.downloadPath,'/local/renamed Việt.bin');f.requests[2].onEvent({type:'exit',code:0});await tick();assert.equal(f.state.active,'other');assert.deepEqual([...f.state.sessions.keys()],['ssh']);
});

test('single download cancellation, a replaced/closed owner, a full queue or repeated click cannot start unintended work',async()=>{
 for(const mode of ['cancel','replace','close','full','double']) {
  const f=fixture(),native=f.context.request;let resolvePicker,pickers=0;
  f.context.request=(action,...args)=>action==='chooseDownloadFile'?(pickers++,new Promise(resolve=>resolvePicker=resolve)):native(action,...args);
  const selecting=f.context.downloadFromBrowser(f.owner,'/remote/file');await tick();
  if(mode==='replace')f.state.sessions.set('ssh',{...f.owner});if(mode==='close')f.owner.running=false;if(mode==='full')f.owner.browser.uploads=Array.from({length:1000},()=>({}));if(mode==='double')await f.context.downloadFromBrowser(f.owner,'/remote/another');
  resolvePicker(mode==='cancel'?null:{path:'/local/file'});await selecting;await tick();assert.equal(pickers,1);assert.equal(f.requests.length,mode==='double'?1:0,mode);assert.equal(f.owner.browser.downloadChoosing,false);
  if(mode==='double'){assert.equal(f.requests[0].payload.remotePath,'/remote/file');f.requests[0].onEvent({type:'exit',code:0});await tick();}
 }
});

function downloadFixture() {
 const f=fixture();const start=source.indexOf('async function download(host)');vm.runInContext(source.slice(start,source.indexOf('\n}',start)+2),f.context);return f;
}
test('toolbar download freezes its SSH owner and relative base directory before prompting',async()=>{
 const f=downloadFixture(),native=f.context.request;let resolvePath;
 f.context.utilityDialog=()=>new Promise(resolve=>resolvePath=resolve);
 f.context.request=(action,...args)=>action==='chooseDownloadFile'?Promise.resolve({path:'/local/chosen'}):native(action,...args);
 const selecting=f.context.download({id:'host',name:'Host'});f.owner.browser.path='/later';f.state.active='other';resolvePath('nested/file');await selecting;await tick();
 assert.equal(f.requests[0].payload.remotePath,'/first/nested/file');assert.equal(f.requests[0].payload.sourceSession,'ssh');assert.equal(f.requests[0].payload.downloadPath,'/local/chosen');f.requests[0].onEvent({type:'exit',code:0});await tick();assert.equal(f.state.active,'other');assert.equal(f.state.sessions.size,1);
});

test('standalone download is tracked without a terminal tab, forwards authentication and retries the same Save As target',async()=>{
 const f=downloadFixture(),native=f.context.request;f.state.active='home';let pickers=0;
 f.context.utilityDialog=async()=>'/remote/source';
 f.context.request=(action,...args)=>action==='chooseDownloadFile'?(pickers++,Promise.resolve({path:'/local/renamed'})):native(action,...args);
 await f.context.download({id:'other-host',name:'Other host'});await tick();assert.equal(f.requests.length,1);assert.equal(f.state.uploads.size,1);assert.equal(f.requests[0].payload.sourceSession,undefined);assert.equal(f.requests[0].payload.hostID,'other-host');assert.equal(f.requests[0].payload.downloadPath,'/local/renamed');
 f.requests[0].onEvent({type:'authentication',id:f.requests[0].payload.id});assert.equal(f.authentications.length,1);f.requests[0].onEvent({type:'exit',code:1});await tick();assert.equal(f.state.uploads.size,0);assert.equal(f.state.transferHistory[0].status,'failed');
 await f.context.retryTransferJob(f.state.transferHistory[0]);await tick();assert.equal(pickers,1);assert.equal(f.requests[1].payload.downloadPath,'/local/renamed');f.requests[1].onEvent({type:'exit',code:0});await tick();assert.equal(f.state.active,'home');assert.deepEqual([...f.state.sessions.keys()],['ssh']);
});

test('a cancelled standalone source or Save As picker creates no transfer history',async()=>{
 for(const cancelSource of [true,false]){const f=downloadFixture();f.state.active='home';f.context.utilityDialog=async()=>cancelSource?null:'/remote/file';f.context.request=async action=>{assert.equal(action,'chooseDownloadFile');return null;};await f.context.download({id:'other',name:'Other'});assert.equal(f.requests.length,0);assert.equal(f.state.uploads.size,0);assert.equal(f.state.transferHistory?.length||0,0);}
});
