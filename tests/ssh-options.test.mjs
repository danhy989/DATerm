import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const coreSource = await readFile(new URL('../src/core.js', import.meta.url), 'utf8');
const app = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
const context = vm.createContext({ TextEncoder, forwardEditor: { set(rules) { this.rules = rules; }, read() { return this.rules; } } }); vm.runInContext(coreSource, context);
const core = context.DATermCore;
test('advanced SSH fields round-trip literal values, agent selection and defaults in the actual editor helpers', () => {
  const fields = new Map(['compression','forwardAgent','aliveInterval','aliveCountMax','command','environment'].map(key => [`ssh-${key}`, { value: '', checked: false }]));
  const form = { elements: { namedItem: key => fields.get(key) } };
  vm.runInContext('const core = DATermCore;', context);
  for (const name of ['setHostSshOptions','readHostSshOptions']) {
    const start = app.indexOf(`function ${name}(`);
    vm.runInContext(app.slice(start, app.indexOf('\n}', start) + 2), context);
  }
  const options = { compression: true, forwardAgent: true, aliveInterval: 0, aliveCountMax: 10,
    forwards: [], command: "printf '日本語 · Việt\\n'; exit 7", environment: [{ name: 'DATERM_LITERAL', value: ' 100% = "quoted" \\ Unicode 日本語 ' }, { name: 'EMPTY', value: '' }] };
  context.setHostSshOptions(form, options);
  assert.deepEqual(JSON.parse(JSON.stringify(context.readHostSshOptions(form))), options);
  assert.equal(core.validateSshOptions(context.readHostSshOptions(form)), '');
  context.setHostSshOptions(form);
  assert.deepEqual(JSON.parse(JSON.stringify(context.readHostSshOptions(form))), JSON.parse(JSON.stringify(core.sshOptions())));
  assert.deepEqual(JSON.parse(JSON.stringify(core.parseEnvironment('A=one=two\r\n\r\nB=space '))), [{ name:'A', value:'one=two' }, { name:'B', value:'space ' }]);
});
test('advanced SSH validation rejects malformed environments, duplicate names, expansion and limits', () => {
  for (const options of [
    { aliveInterval: -1 }, { aliveInterval: 3601 }, { aliveInterval: 0.5 }, { aliveCountMax: 0 }, { aliveCountMax: 11 },
    { command: 'x'.repeat(16385) }, { command: 'bad\0command' },
    ...['1BAD','-BAD','WITH SPACE'].map(name => ({ environment: [{ name, value: 'x' }] })),
    ...['a\nvalue','a\0value','${HOME}'].map(value => ({ environment: [{ name:'VALID', value }] })),
    { environment: [{ name:'DUP', value:'a' }, { name:'DUP', value:'b' }] },
    { environment: Array.from({ length:51 }, (_, i) => ({ name:`V${i}`, value:'' })) },
    { environment: [{ name:'BIG', value:'日'.repeat(2731) }] },
  ]) assert.notEqual(core.validateSshOptions(options), '', JSON.stringify(options).slice(0,100));
  assert.throws(() => core.parseEnvironment('NOT_AN_ASSIGNMENT'), /NAME=value/);
  const host = { name:'Agent fixture', hostname:'localhost', port:22, username:'demo', authMethod:'agent', keyPath:'' };
  assert.equal(core.validateHost(host), '');
  assert.notEqual(core.validateHost({ ...host, sshOptions:{ aliveInterval:5000 } }), '');
});
