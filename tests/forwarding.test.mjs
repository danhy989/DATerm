import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
const coreSource=await fs.readFile(new URL('../src/core.js',import.meta.url),'utf8');
const source=await fs.readFile(new URL('../src/forwarding.js',import.meta.url),'utf8');
const workspace=await fs.readFile(new URL('../src/workspace.js',import.meta.url),'utf8');
const context=vm.createContext({URL,TextEncoder});vm.runInContext(coreSource+workspace,context);const core=context.DATermCore;
const plain=value=>JSON.parse(JSON.stringify(value));
const local={kind:'local',bindAddress:'127.0.0.1',listenPort:15432,destinationHost:'database.internal',destinationPort:5432};
test('forward validation accepts all three modes and rejects collisions, shell syntax, malformed IP and ports',()=>{
 const remote={...local,kind:'remote'},socks={kind:'socks',bindAddress:'::1',listenPort:1080};
 assert.equal(core.validateForwards([local,remote,socks]),'');
 assert.equal(core.forwardSummary({...remote,destinationHost:'2001:db8::2'}),'Remote 127.0.0.1:15432 → [2001:db8::2]:5432');
 const invalid=[null,{}, {...local,kind:'exec'}, {...local,listenPort:0}, {...local,listenPort:65536}, {...local,listenPort:1.5}, {...local,bindAddress:'999.0.0.1'}, {...local,bindAddress:'127.1'}, {...local,bindAddress:'[::1]'}, {...local,bindAddress:'bad'}, {...local,destinationHost:'-oProxyCommand=evil'}, {...local,destinationHost:'%h'}, {...local,destinationHost:'::broken'}, {...local,destinationPort:0}, {...socks,destinationHost:'should-not-exist'}];
 for(const rule of invalid)assert.notEqual(core.validateForwards([rule]),'',JSON.stringify(rule));
 assert.notEqual(core.validateForwards([...Array(21)].map((_,i)=>({...local,listenPort:2000+i}))), '');
 for(const bindAddress of ['127.0.0.1','localhost','0.0.0.0','::','*'])assert.notEqual(core.validateForwards([local,{kind:'socks',bindAddress,listenPort:15432}]),'');
 assert.notEqual(core.validateForwards([socks,{...socks,bindAddress:'0:0:0:0:0:0:0:1'}]),'');
});
class Element {
 constructor(tag){this.tag=tag;this.children=[];this.listeners={};this.classList={toggle:(cls,on)=>{this.hidden=on;}};}
 append(...children){for(const child of children)child.parent=this;this.children.push(...children);}
 replaceChildren(){this.children=[];}
 addEventListener(event,handler){this.listeners[event]=handler;}
 remove(){this.parent.children=this.parent.children.filter(child=>child!==this);}
}
test('actual tunnel editor adds defaults, edits modes, omits SOCKS targets, deletes and enforces twenty rules',()=>{
 const c=vm.createContext({document:{createElement:tag=>new Element(tag)}});vm.runInContext(source,c);
 const container=new Element('div'),add=new Element('button'),editor=new c.DATermForwarding.Editor(container,add,k=>k);
 editor.set([local]);assert.deepEqual(plain(editor.read()),[local]);
 add.listeners.click();const row=editor.rows[1];assert.equal(row.bindAddress.value,'127.0.0.1');assert.equal(row.kind.value,'local');
 row.listenPort.value='1080';row.kind.value='socks';row.kind.listeners.change();
 assert.equal(row.destinationHost.disabled,true);assert.equal(row.destinationPort.required,false);
 assert.deepEqual(plain(editor.read()[1]),{kind:'socks',bindAddress:'127.0.0.1',listenPort:1080});
 row.kind.value='remote';row.kind.listeners.change();assert.equal(row.destinationHost.disabled,false);row.destinationHost.value=' 127.0.0.1 ';row.destinationPort.value='8000';
 assert.equal(editor.read()[1].destinationHost,'127.0.0.1');
 container.children[1].children.at(-1).listeners.click();assert.deepEqual(plain(editor.read()),[local]);
 editor.set([]);for(let i=0;i<21;i++)add.listeners.click();assert.equal(editor.rows.length,20);assert.equal(add.disabled,true);
 container.children[0].children.at(-1).listeners.click();assert.equal(add.disabled,false);assert.equal(editor.rows.length,19);
});
test('standalone tunnel workspace entries restore their kind and exclude temporary tunnel profiles',()=>{
 const sessions=new Map([['tunnel',{kind:'tunnel',hostID:'saved',customName:'Database proxy'}],['temp',{kind:'tunnel',hostID:'ephemeral',temporary:true}]]);
 const saved=context.DATermWorkspace.snapshot(sessions,{size:1,slots:['tunnel']},'tunnel');
 assert.equal(saved.sessions.length,1);assert.equal(saved.sessions[0].kind,'tunnel');
 const restored=context.DATermWorkspace.readSnapshot(JSON.stringify(saved));assert.equal(restored.sessions[0].name,'Database proxy');
});
