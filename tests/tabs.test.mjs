import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const app = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
import '../src/workspace.js';
const production = ['moveSessionTab','bindTabDrag','renderTabs'].map(name=>{const start=app.indexOf(`function ${name}(`);return app.slice(start,app.indexOf('\n}',start)+2);}).join('\n');
function fixture() {
  let focused, saved = 0, pointed = null, modal = false;
  const activated = [], sessions = new Map(['a','b','c'].map(id => [id, { id, label: id, running: true }]));
  const state = { sessions, active: 'b' };
  const element = () => ({ children: [], dataset: {}, listeners: {}, setAttribute() {}, append(...children) { this.children.push(...children); }, replaceChildren() { this.children = []; }, addEventListener(name, fn) { this.listeners[name] = fn; }, focus() { focused = this.dataset.sessionId; } });
  const rawElement=element;
  const makeElement=()=>{const el=rawElement(),classes=new Set();el.classList={add:(...names)=>names.forEach(n=>classes.add(n)),remove:(...names)=>names.forEach(n=>classes.delete(n)),contains:n=>classes.has(n)};el.closest=selector=>selector==='[data-session-id]'&&el.dataset.sessionId?el:null;el.getBoundingClientRect=()=>({left:100,width:100});el.setPointerCapture=id=>{el.capture=id;};el.hasPointerCapture=id=>el.capture===id;el.releasePointerCapture=()=>{el.capture=null;el.listeners.lostpointercapture?.();};return el;};
  const tabs = makeElement();tabs.querySelectorAll=()=>tabs.children;
  tabs.querySelector = selector => tabs.children.find(child => selector === `[data-session-id="${child.dataset.sessionId}"]`);
  const context = vm.createContext({ state, $: () => tabs, t: key => key, node: makeElement, button: makeElement, DATermWorkspace:globalThis.DATermWorkspace, renderWorkspace(){}, document:{querySelector:()=>modal?{}:null,elementFromPoint:()=>pointed}, showHome() {}, closeSession() {},
    activateSession(id, focus) { activated.push([id, focus]); state.active = id; context.renderTabs(); }, saveWorkspace() { saved++; },
  });
  vm.runInContext(production, context); context.renderTabs();
  return { state, tabs, activated, context, set modal(value){modal=value;}, set pointed(value){pointed=value;}, get focused() { return focused; }, get saved() { return saved; },
    key(id, key, altKey = false, child = false) {
      const tab = tabs.children.find(child => child.dataset.sessionId === id); let prevented = false;
      tab.listeners.keydown({ key, altKey, target: child ? tab.children.at(-1) : tab, preventDefault() { prevented = true; } });
      return prevented;
    },
  };
}
test('tab arrow navigation wraps and leaves keyboard focus on the selected tab', () => {
  const f = fixture(); assert.equal(f.key('c', 'ArrowRight'), true);
  assert.deepEqual(f.activated, [['a',false]]); assert.equal(f.focused, 'a');
  f.key('a', 'ArrowLeft'); assert.equal(f.focused, 'c'); assert.equal(f.saved, 0);
});
test('Alt-arrow reorders existing sessions without reconnecting or changing the active session', () => {
  const f = fixture(), before = new Map(f.state.sessions);
  f.key('b', 'ArrowLeft', true);
  assert.deepEqual([...f.state.sessions.keys()], ['b','a','c']);
  assert.equal(f.state.active, 'b'); assert.equal(f.focused, 'b'); assert.equal(f.saved, 1);
  for (const [id, session] of before) assert.equal(f.state.sessions.get(id), session);
  assert.equal(f.activated.length, 0);
});
test('tab shortcuts do not capture Space or Enter from the nested close button', () => {
  const f = fixture();
  for (const key of [' ', 'Enter', 'ArrowRight']) assert.equal(f.key('b', key, false, true), false);
  assert.equal(f.activated.length, 0); assert.equal(f.saved, 0);
});
test('Home/End navigate and Alt-Home/End insert at the edges while preserving the active session',()=>{
 const f=fixture();f.key('b','Home');assert.equal(f.state.active,'a');assert.equal(f.focused,'a');f.key('a','End');assert.equal(f.state.active,'c');
 f.key('b','Home',true);assert.deepEqual([...f.state.sessions.keys()],['b','a','c']);assert.equal(f.state.active,'c');
 f.key('a','End',true);assert.deepEqual([...f.state.sessions.keys()],['b','c','a']);assert.equal(f.state.active,'c');assert.equal(f.focused,'a');
});
test('pointer dragging inserts at the indicated edge without activating a tab; cancel/outside drop clears feedback',()=>{
 const f=fixture(),tab=id=>f.tabs.children.find(el=>el.dataset.sessionId===id);
 const drag=tab('c'),target=tab('a'),event=(x=110)=>({button:0,isPrimary:true,pointerId:1,clientX:x,clientY:0,target:drag,preventDefault(){}});
 drag.listeners.pointerdown(event(10));f.pointed=target;drag.listeners.pointermove(event(110));assert(target.classList.contains('tab-drop-before'));
 drag.listeners.pointerup(event(110));drag.listeners.click(event());assert.deepEqual([...f.state.sessions.keys()],['c','a','b']);assert.equal(f.state.active,'b');assert.equal(f.activated.length,0);assert(!target.classList.contains('tab-drop-before'));
 for(const action of ['pointercancel','outside','lostpointercapture']){
  const source=tab('b'),e={...event(10),target:source};source.listeners.pointerdown(e);f.pointed=tab('c');source.listeners.pointermove({...e,clientX:190});
  if(action==='outside'){f.pointed=null;source.listeners.pointermove({...e,clientX:600});source.listeners.pointerup({...e,clientX:600});}
  else source.listeners[action]();
  assert.deepEqual([...f.state.sessions.keys()],['c','a','b']);assert(!tab('c').classList.contains('tab-drop-after'));
 }
});
test('clicks below drag threshold activate normally, and dialogs/close buttons cannot initiate a reorder',()=>{
 const f=fixture(),tab=f.tabs.children.find(el=>el.dataset.sessionId==='a'),e={button:0,isPrimary:true,pointerId:1,clientX:10,clientY:10,target:tab,preventDefault(){}};
 tab.listeners.pointerdown(e);tab.listeners.pointermove({...e,clientX:13});tab.listeners.pointerup(e);tab.listeners.click(e);assert.equal(f.state.active,'a');assert.equal(f.saved,0);
 const current=f.tabs.children.find(el=>el.dataset.sessionId==='a');f.modal=true;current.listeners.pointerdown({...e,target:current});assert.equal(current.capture,undefined);f.modal=false;
 current.listeners.pointerdown({...e,target:{closest:()=>true}});assert.equal(current.capture,undefined);
});
