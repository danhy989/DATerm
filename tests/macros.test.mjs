import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/macros.js';
const { Library, Recorder, validate, describe, play } = globalThis.DATermMacros;
const macro = () => ({ id: 'a', name: '日本語 · Việt', steps: [{ data: 'printf ', delay: 0 }, { data: "'日本語'", delay: 50 }, { data: '\r', delay: 100 }] });
function storage(initial = null) { let value = initial; return { getItem: () => value, setItem(_, next) { value = next; } }; }
test('recording preserves Unicode, Enter, edits and bracketed paste with bounded relative timing', () => {
  let time = 0; const recorder = new Recorder(() => time);
  time = 1000; recorder.append('日本語'); time += 24; recorder.append('\x7f'); time += 100000; recorder.append('\x1b[200~Tiếng Việt\n\x1b[201~');
  assert.deepEqual(recorder.steps, [{data:'日本語',delay:0},{data:'\x7f',delay:24},{data:'\x1b[200~Tiếng Việt\n\x1b[201~',delay:10000}]);
  assert.equal(validate('recorded', recorder.steps), ''); assert.equal(describe('\r\x1b[?'), '\\r\\u001b[?');
});
test('recording rejects overlong duration and character or step limits without appending partial input', () => {
  let time = 0; const timed = new Recorder(() => time); time = 300001; assert.throws(() => timed.append('x')); assert.equal(timed.steps.length, 0);
  const chars = new Recorder(() => 0); chars.append('x'.repeat(65536)); assert.throws(() => chars.append('x')); assert.equal(chars.steps.length, 1);
  const steps = new Recorder(() => 0); for (let i=0;i<2000;i++) steps.append('x'); assert.throws(() => steps.append('x')); assert.equal(steps.steps.length, 2000);
});
test('macro library persists edits and removal while projecting known fields and preserving failed writes', () => {
  const s = storage(), library = new Library(s); const entry = macro(); library.save({...entry, password:'secret', steps:entry.steps.map(step=>({...step, token:'secret'}))});
  assert.deepEqual(new Library(s).entries, [entry]); assert.ok(!s.getItem().includes('secret'));
  entry.steps[0].data = 'changed'; assert.equal(library.entries[0].steps[0].data, 'printf ');
  library.save(entry); assert.equal(new Library(s).entries[0].steps[0].data, 'changed');
  s.setItem=()=>{throw Error('quota');}; assert.throws(()=>library.remove('a'),/quota/); assert.equal(library.entries.length,1);
  const restored = storage(JSON.stringify([entry])); const reopened = new Library(restored); reopened.remove('a'); assert.deepEqual(new Library(restored).entries, []);
});
test('macro validation rejects malformed data, duplicates and excessive playback without overwriting storage', () => {
  for (const source of ['{bad', '{}', JSON.stringify([macro(),macro()]), JSON.stringify([{...macro(),steps:[{data:'',delay:0}]}])]) { const s=storage(source);assert.throws(()=>new Library(s));assert.equal(s.getItem(),source); }
  for (const steps of [[],[{data:'a',delay:-1}],[{data:'a',delay:0.1}],[{data:'a',delay:10001}],[{data:1,delay:0}],[{data:'x'.repeat(65537),delay:0}],Array.from({length:31},()=>({data:'a',delay:10000}))]) assert.ok(validate('name',steps));
  assert.ok(validate('\x1b',macro().steps));
});
test('playback sends exact input to selected live identities in order and awaits each write', async () => {
  const a={id:'a'},b={id:'b'},c={id:'unselected'},live=new Set([a,b,c]),written=[],delays=[];
  const result=await play(macro(),{targets:[a,b,a],isAlive:s=>live.has(s),write:async(s,data)=>{written.push([s.id,data]);await Promise.resolve();},sleep:async delay=>{delays.push(delay);},signal:new AbortController().signal});
  assert.deepEqual(written,macro().steps.flatMap(step=>[['a',step.data],['b',step.data]]));assert.deepEqual(delays,[0,50,100]);assert.equal(result.completed,3);
});
test('closed targets receive no later steps and replacement sessions cannot inherit playback', async () => {
  const a={id:'a'},b={id:'b'},live=new Map([['a',a],['b',b]]),written=[];
  await play(macro(),{targets:[a,b],isAlive:s=>live.get(s.id)===s,write:async(s,data)=>{written.push([s.id,data]);if(s===a)live.set('a',{id:'a'});},sleep:async()=>{},signal:new AbortController().signal});
  assert.deepEqual(written.map(([id])=>id),['a','b','b','b']);
});
test('cancellation during a delay sends no further input and native write failure stops playback', async () => {
  const controller=new AbortController(),written=[];
  const result=await play(macro(),{targets:['a'],isAlive:()=>true,write:async(_,data)=>written.push(data),sleep:async delay=>{if(delay)controller.abort();},signal:controller.signal});
  assert.deepEqual(written,['printf ']);assert.equal(result.cancelled,true);assert.equal(result.completed,1);
  let writes=0;await assert.rejects(play(macro(),{targets:['a'],isAlive:()=>true,write:async()=>{writes++;throw Error('disconnected');},sleep:async()=>{},signal:new AbortController().signal}),/disconnected/);assert.equal(writes,1);
});
test('real playback timer is interruptible without waiting for the recorded delay', async () => {
  const controller=new AbortController();let writes=0;
  const playing=play({name:'waiting',steps:[{data:'never',delay:10000}]},{targets:['a'],isAlive:()=>true,write:async()=>{writes++;},signal:controller.signal});
  controller.abort();assert.equal((await playing).cancelled,true);assert.equal(writes,0);
});
test('stop returns promptly during a blocked native write and never schedules subsequent steps', async () => {
 const controller=new AbortController();let writes=0,fail;
 const playback=play(macro(),{targets:['a'],isAlive:()=>true,sleep:async()=>{},write:()=>{writes++;return new Promise((_,reject)=>{fail=reject;});},signal:controller.signal});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(writes,1);controller.abort();
 assert.equal((await playback).cancelled,true);fail(Error('late native failure'));
 await new Promise(resolve=>setImmediate(resolve));assert.equal(writes,1);
});
