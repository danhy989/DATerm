import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import '../src/workspace.js';
const app=await readFile(new URL('../src/app.js',import.meta.url),'utf8');
const {Workspace,moveTab,snapshot}=globalThis.DATermWorkspace;
function extract(name){const start=app.search(new RegExp(`^(?:async )?function ${name}\\(`,'m'));assert(start>=0,name);return app.slice(start,app.indexOf('\n}',start)+2);}
const plain=value=>JSON.parse(JSON.stringify(value));
test('moving tabs inserts on either edge without swapping or dropping intervening sessions',()=>{
 const ids=['a','b','c','d'];
 assert.deepEqual(moveTab(ids,'a','c',false),['b','a','c','d']);
 assert.deepEqual(moveTab(ids,'a','c',true),['b','c','a','d']);
 assert.deepEqual(moveTab(ids,'d','a',false),['d','a','b','c']);
 assert.deepEqual(moveTab(ids,'c','a',true),['a','c','b','d']);
 for(const [source,target] of [['a','a'],['missing','a'],['a','missing']])assert.deepEqual(moveTab(ids,source,target),ids);
 assert.deepEqual(ids,['a','b','c','d']);
});
test('reordering real session objects preserves active terminal, live queue, split layout and saved restore order',()=>{
 const sessions=['a','b','c','d'].map(id=>({id,kind:'connect',hostID:id,running:true,browser:{uploads:[id]},term:{id}}));
 const state={sessions:new Map(sessions.map(s=>[s.id,s])),active:'b'},workspace=new Workspace();workspace.resize(4,[...state.sessions.keys()],'b');
 const before=[...workspace.slots];let saved,focused,rendered=0;
 const context=vm.createContext({state,DATermWorkspace:globalThis.DATermWorkspace,renderWorkspace(){rendered++;},renderTabs(){},saveWorkspace(){saved=snapshot(state.sessions,workspace,state.active);},$:()=>({querySelector:selector=>({focus(){focused=selector;}})})});
 vm.runInContext(extract('moveSessionTab'),context);context.moveSessionTab('d','a',false);
 assert.deepEqual([...state.sessions.keys()],['d','a','b','c']);assert.deepEqual(workspace.slots,before);assert.equal(state.active,'b');
 for(const s of sessions)assert.equal(state.sessions.get(s.id),s);
 assert.deepEqual(saved.sessions.map(s=>s.hostID),['d','a','b','c']);assert.equal(saved.sessions[saved.active].hostID,'b');assert.match(focused,/d/);
 context.moveSessionTab('missing','a',false);context.moveSessionTab('a','a',true);assert.equal(rendered,1);
});
test('duplicate/reopen keeps temporary connection and Unicode custom name without replaying commands or file transfers',async()=>{
 const host={id:'temp',hostname:'127.0.0.1',username:'fixture',authMethod:'agent',sshOptions:{compression:true}},session={id:'a',kind:'connect',hostID:'temp',host,temporary:true,customName:'日本語 Việt',command:'typed-secret',sourceSession:'old-master'};
 const state={sessions:new Map([['a',session]])},calls=[];let resolve;
 const context=vm.createContext({state,openSession:(...args)=>{calls.push(args);return new Promise(r=>{resolve=r;});}});vm.runInContext(extract('reopenSession'),context);
 const pending=context.reopenSession(session);await context.reopenSession(session);assert.equal(calls.length,1);
 assert.deepEqual(plain(calls[0]),['connect','temp',{customName:'日本語 Việt',temporaryHost:host}]);resolve('new-session');assert.equal(await pending,'new-session');assert.equal(session.reopening,false);
 session.temporary=false;session.kind='local';const local=context.reopenSession(session);assert.deepEqual(plain(calls[1]),['local','temp',{customName:'日本語 Việt'}]);resolve();await local;
 for(const kind of ['upload','download']){session.kind=kind;await context.reopenSession(session);}assert.equal(calls.length,2);
 session.kind='connect';state.sessions.set('a',{...session});await context.reopenSession(session);assert.equal(calls.length,2);
});
test('a failed reopen clears the in-flight guard so the user can retry',async()=>{
 const session={id:'a',kind:'sftp',hostID:'host'},state={sessions:new Map([['a',session]])};let count=0;
 const context=vm.createContext({state,openSession:async()=>{count++;throw Error('offline');}});vm.runInContext(extract('reopenSession'),context);
 await assert.rejects(context.reopenSession(session),/offline/);assert.equal(session.reopening,false);await assert.rejects(context.reopenSession(session),/offline/);assert.equal(count,2);
});
