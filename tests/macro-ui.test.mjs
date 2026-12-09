import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/macros.js';
const source = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
const names=['macroSessionAlive','startMacroRecording','captureMacroInput','interruptMacros','replayMacro'];
const production=names.map(name=>{const start=source.search(new RegExp(`^(?:async )?function ${name}\\(`,'m'));return source.slice(start,source.indexOf('\n}',start)+2);}).join('\n');
function fixture(approve=true) {
 const owner={id:'a',label:'selected',running:true,kind:'local',term:{focus(){}}},other={id:'b',label:'other',running:true,kind:'connect',host:{username:'u',hostname:'localhost',port:22}};
 const state={sessions:new Map([['a',owner],['b',other]]),active:'a'}, sent=[],elements=[],messages=[];
 const context=vm.createContext({state,macroRecording:null,macroPlayback:null,authenticationSession:null,DATermMacros:globalThis.DATermMacros,AbortController,localStorage:{getItem:()=>null},setTimeout:()=>1,clearTimeout(){},t:k=>k,refreshMacroControls(){},renderMacroStatus(){},macroPreview:()=>({}),
  node:tag=>{const e={tag,append(){}};elements.push(e);return e;},document:{createTextNode:v=>v},toast:m=>messages.push(m),utilityDialog:async()=>approve,
  stopMacroRecording:()=>{context.macroRecording=null;},send:async(action,payload)=>sent.push([action,payload.id,payload.data]),
 });vm.runInContext(production,context);
 return {context,state,owner,other,sent,elements,messages};
}
test('recording requires explicit approval and only captures the armed terminal input',async()=>{
 const f=fixture();await f.context.startMacroRecording(f.owner);assert.ok(f.context.macroRecording);
 f.context.captureMacroInput(f.other,'unselected-secret');f.context.captureMacroInput(f.owner,'日本語\r');
 assert.deepEqual(f.context.macroRecording.recorder.steps.map(s=>s.data),['日本語\r']);
 const cancelled=fixture(false);await cancelled.context.startMacroRecording(cancelled.owner);assert.equal(cancelled.context.macroRecording,null);
});
test('authentication or closing the recording owner discards capture and aborts affected playback',async()=>{
 const f=fixture();await f.context.startMacroRecording(f.owner);f.context.interruptMacros(f.other);assert.ok(f.context.macroRecording);
 const controller=new AbortController();f.context.macroPlayback={targets:[f.owner],controller};f.context.interruptMacros(f.owner);
 assert.equal(f.context.macroRecording,null);assert.equal(controller.signal.aborted,true);
});
test('playback approval selects only the active terminal by default and cancellation sends nothing',async()=>{
 const entry={name:'fixture',steps:[{data:'printf test\r',delay:0}]};const f=fixture();await f.context.replayMacro(entry);
 assert.deepEqual(f.sent,[['input','a','printf test\r']]);assert.equal(f.elements.filter(e=>e.tag==='input').length,2);assert.equal(f.context.macroPlayback,null);
 const cancelled=fixture(false);await cancelled.context.replayMacro(entry);assert.deepEqual(cancelled.sent,[]);
});
