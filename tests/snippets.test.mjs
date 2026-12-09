import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import '../src/snippets.js';
import '../src/linux-commands.js';
const {Library, Usage, canInsert, compose, parameterNames, searchText}=globalThis.DATermSnippets;
function storage(initial){let value=initial;return{getItem:()=>value,setItem:(_,next)=>{value=next;}};}
test('snippets persist edits, Unicode and multiline commands across reopening and deletion',()=>{
 const s=storage(null),lib=new Library(s);lib.save({id:'one',name:' 日本語 ',command:'echo Tiếng Việt\necho 日本語'});let reopened=new Library(s);assert.equal(reopened.entries[0].name,'日本語');assert.equal(reopened.entries[0].command,'echo Tiếng Việt\necho 日本語');reopened.save({id:'one',name:'Edited',command:'pwd'});assert.equal(new Library(s).entries.length,1);reopened.remove('one');assert.deepEqual(new Library(s).entries,[]);
});
test('malformed libraries are preserved and failed storage writes do not change memory',()=>{
 for(const value of ['{bad','{}','[{"id":"x"}]']){const s=storage(value);assert.throws(()=>new Library(s));assert.equal(s.getItem(),value);}
 const s=storage(null),lib=new Library(s);s.setItem=()=>{throw Error('quota');};assert.throws(()=>lib.save({id:'a',name:'name',command:'pwd'}),/quota/);assert.deepEqual(lib.entries,[]);
});
test('snippets reject empty, oversized and NUL commands and duplicate stored IDs',()=>{
 const lib=new Library(storage(null));for(const command of ['',' ', 'a'.repeat(16385),'echo\0'])assert.throws(()=>lib.save({id:'a',name:'n',command}));
 const entry={id:'x',name:'n',command:'pwd'};assert.throws(()=>new Library(storage(JSON.stringify([entry,entry]))));
 for(let i=0;i<100;i++)lib.save({id:String(i),name:'n',command:'pwd'});assert.throws(()=>lib.save({id:'extra',name:'n',command:'pwd'}));assert.equal(lib.entries.length,100);
});

test('the 45 Linux examples have stable IDs, translations and pasteable single-line commands', () => {
  const commands = globalThis.DATermLinuxCommands;
  assert.equal(commands.length, 45);
  assert.equal(new Set(commands.map(entry => entry.id)).size, 45);
  assert.equal(new Set(commands.map(entry => entry.group)).size, 6);
  for (const language of ['vi', 'en', 'ja']) {
    const catalog = JSON.parse(readFileSync(new URL(`../src/locales/${language}.json`, import.meta.url), 'utf8'));
    for (const entry of commands) {
      assert.ok(canInsert(entry.command), entry.id);
      for (const key of [entry.group, entry.name, entry.help]) assert.ok(catalog[key], `${language}: ${key}`);
    }
  }
  assert.equal(searchText('Xem cổng và dung lượng đĩa'), 'xem cong va dung luong dia');
  for (const command of ['pwd\n', 'pwd\r', 'pwd\x1b[201~', 'pwd\u2028whoami', ' ']) assert.equal(canInsert(command), false);
});

test('usage ranks pinned, frequent and recent entries and keeps personal and built-in IDs distinct', () => {
  const data = new Map();
  const storage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
  const linux = { source: 'linux', id: 'cwd', command: 'pwd' };
  const personal = { source: 'personal', id: 'cwd', command: 'echo local' };
  const recent = { source: 'linux', id: 'list', command: 'ls' };
  const favorite = { source: 'linux', id: 'disk-free', command: 'df -h' };
  const entries = [linux, personal, recent, favorite];
  const usage = new Usage(storage, entries);
  usage.record(linux, 10);
  usage.record(linux, 11);
  usage.record(personal, 12);
  usage.record(recent, 13);
  usage.togglePin(favorite);
  const renamed = { ...personal, name: 'New name' };
  const reopened = new Usage(storage, [linux, renamed, recent, favorite]);
  assert.deepEqual(reopened.frequent([linux, renamed, recent, favorite]), [favorite, linux, recent, renamed]);
  assert.equal(reopened.get(renamed).count, 1);
  reopened.remove(renamed);
  assert.equal(new Usage(storage, entries).get(personal).count, 0);
  assert.doesNotMatch(data.get('daterm.snippetUsage'), /echo local|df -h|New name/);
  storage.setItem = () => { throw Error('quota'); };
  assert.throws(() => reopened.record(linux), /quota/);
  assert.equal(reopened.get(linux).count, 2);
});

test('frequent commands are capped at eight and each visible pin can be removed', () => {
  const commands = globalThis.DATermLinuxCommands.slice(0, 10);
  const usage = new Usage(storage(null), commands);
  commands.forEach((entry, index) => usage.record(entry, index + 1));
  commands.slice(0, 8).forEach(entry => usage.togglePin(entry));
  assert.throws(() => usage.togglePin(commands[8]), /8/);
  assert.deepEqual(usage.frequent(commands), commands.slice(0, 8).reverse());
  usage.togglePin(commands[0]);
  assert.equal(usage.frequent(commands).at(-1), commands[9]);
});

test('built-in templates resolve defaults, quote arguments and explain numeric time ranges', () => {
  for (const entry of globalThis.DATermLinuxCommands.filter(entry => entry.template)) {
    assert.deepEqual(parameterNames(entry.template), entry.fields.map(field => field.name));
    const defaults = Object.fromEntries(entry.fields.map(field => [field.name, field.value]));
    assert.ok(compose(entry.template, entry.fields, defaults), entry.id);
  }
  const log = globalThis.DATermLinuxCommands.find(entry => entry.id === 'journal-service');
  assert.equal(compose(log.template, log.fields, { service: 'api.service', minutes: '15' }),
    "journalctl -u api.service --since '15 minutes ago' --no-pager");
  for (const minutes of ['', '-1', '0', '1e2', '525601']) {
    assert.equal(compose(log.template, log.fields, { service: 'api', minutes }), null);
  }
  const find = globalThis.DATermLinuxCommands.find(entry => entry.id === 'find-files');
  assert.equal(compose(find.template, find.fields, { directory: '-delete', pattern: '*.log' }),
    "find ./-delete -type f -name '*.log'");
});

test('personal POSIX templates recognize only separate arguments and preserve legacy snippet text', () => {
  const template = "grep -F -e {{pattern}} -- {{file}}";
  const fields = parameterNames(template).map(name => ({ name }));
  assert.deepEqual(parameterNames("printf '%s  '  {{value}} {{value}}"), ['value']);
  assert.equal(compose(template, fields, { pattern: "can't; $(echo x)", file: 'my file.log' }),
    "grep -F -e 'can'\\''t; $(echo x)' -- 'my file.log'");
  assert.equal(compose(template, fields, { pattern: 'Line\nother', file: 'app.log' }), null);
  assert.equal(compose(template, fields, { pattern: 'x' }), null);
  for (const command of [
    'echo "{{arg}}"', 'echo --arg={{arg}}', 'echo {{arg}}; pwd', '{{cmd}} arg', 'X=y {{cmd}}',
    'echo {{arg}} > target', 'echo {{arg}} | cat', 'echo {{arg}}\npwd', 'echo "x\\" {{arg}}',
  ]) assert.throws(() => parameterNames(command), command);
  const backing = storage(null);
  const library = new Library(backing);
  library.save({ id: 'legacy', name: 'Literal', command: 'echo {{arg}}\npwd' });
  library.save({ id: 'params', name: 'Search', command: template, parameterized: true });
  const reopened = new Library(backing);
  assert.deepEqual(reopened.entries, [
    { id: 'legacy', name: 'Literal', command: 'echo {{arg}}\npwd' },
    { id: 'params', name: 'Search', command: template, parameterized: true },
  ]);
});
