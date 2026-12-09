import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source = fs.readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
const start = source.indexOf('async function executeAcrossSessions(');
const fn = source.slice(start, source.indexOf('\n}', start) + 2);
function fixture(onDialog, write = () => true) {
  const elements = [], sent = [], messages = [];
  const sessions = new Map(['a','b','c','d'].map((id,index) => [id,{id,label:id,running:true,kind:index === 3?'sftp':'connect'}]));
  const context = { state:{sessions, active:'a'}, node:(tag)=>{const e={tag,value:'',append(){}};elements.push(e);return e;}, document:{createTextNode:v=>v},t:k=>k,toast:m=>messages.push(m),send:(action,payload)=>{sent.push({action,...payload});return Promise.resolve(write(payload));},utilityDialog:async()=>onDialog({elements,sessions}) };
  vm.createContext(context);vm.runInContext(fn,context);
  return {run:()=>context.executeAcrossSessions(), sent, messages};
}
test('multi-exec only sends to selected live shell sessions and keeps terminal tabs unchanged', async()=>{
  const f=fixture(({elements})=>{elements.find(e=>e.tag==='textarea').value='echo 日本語\necho Tiếng Việt';const checks=elements.filter(e=>e.tag==='input');assert.equal(checks.length,3);checks[1].checked=true;return true;});
  await f.run();assert.deepEqual(f.sent.map(e=>e.id),['a','b']);assert.ok(f.sent.every(e=>e.data==='echo 日本語\recho Tiếng Việt\r'));
});
test('cancelling sends nothing; a session closed while the dialog is open receives nothing',async()=>{
  const cancelled=fixture(()=>false);await cancelled.run();assert.equal(cancelled.sent.length,0);
  const closed=fixture(({elements,sessions})=>{elements.find(e=>e.tag==='textarea').value='whoami';sessions.get('a').running=false;return true;});await closed.run();assert.equal(closed.sent.length,0);
});
test('a removed or replaced session cannot receive the reviewed command',async()=>{
  const f=fixture(({elements,sessions})=>{elements.find(e=>e.tag==='textarea').value='hostname';sessions.set('a',{id:'a',running:true});return true;});await f.run();assert.equal(f.sent.length,0);
});
test('multi-exec reports usage only when a selected terminal acknowledges the write', async () => {
  const review = ({ elements }) => {
    elements.find(e => e.tag === 'textarea').value = 'pwd';
    elements.filter(e => e.tag === 'input')[1].checked = true;
    return true;
  };
  const partial = fixture(review, ({ id }) => id === 'a');
  assert.equal(await partial.run(), true);
  assert.match(partial.messages.at(-1), /\{v0\}\/\{v1\}/);
  const failed = fixture(review, () => false);
  assert.notEqual(await failed.run(), true);
  assert.match(failed.messages.at(-1), /Không gửi được/);
});
