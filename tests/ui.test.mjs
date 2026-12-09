import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const context = vm.createContext({ atob, Uint8Array });
vm.runInContext(await readFile(new URL('../src/core.js', import.meta.url), 'utf8'), context);
const core = context.DATermCore;
const host = { id: 'test', name: 'Example server', group: 'Development', hostname: '192.0.2.10', username: 'demo', port: 22, keyPath: '~/.ssh/id_ed25519' };

test('search finds hosts by group, address, or user without case sensitivity', () => {
  for (const query of ['EXAMPLE', 'development', '  192.0.2  ', 'demo']) assert.equal(core.filterHosts([host], query).length, 1);
  assert.equal(core.filterHosts([host], 'Other server').length, 0);
});
test('blank groups have a stable fallback without changing saved hosts', () => {
  const original = [host, { ...host, name: 'Other server', group: '' }];
  const groups = core.groupHosts(original);
  assert.equal(groups.find(([name]) => name === 'Chưa phân nhóm')[1][0].name, 'Other server');
  assert.equal(original[0].name, 'Example server');
});
test('rejects command-like hosts, usernames, public keys and invalid ports', () => {
  assert.equal(core.validateHost(host), '');
  for (const patch of [
    { hostname: '-oProxyCommand=evil' }, { hostname: 'host;whoami' }, { hostname: 'user@host' },
    { username: 'demo\nroot' }, { keyPath: 'key.pub' }, { keyPath: 'key\nother' },
    { port: 0 }, { port: 65536 }, { port: 22.5 }, { name: '   ' },
  ]) assert.notEqual(core.validateHost({ ...host, ...patch }), '');
});
test('terminal chunks preserve bytes when UTF-8 characters cross read boundaries', () => {
  const bytes = Buffer.from('Tiếng Việt 🔑\x1b[32mSSH\x1b[0m');
  for (let split = 1; split < bytes.length; split++) {
    const chunks = [bytes.subarray(0, split), bytes.subarray(split)].map(b => core.decodeTerminal(b.toString('base64')));
    assert.deepEqual(Buffer.concat(chunks), bytes);
  }
});
test('password authentication requires no key, while existing hosts still require one', () => {
  assert.equal(core.validateHost({ ...host, authMethod: 'password', keyPath: '' }), '');
  assert.equal(core.validateHost({ ...host, authMethod: 'password', keyPath: undefined }), '');
  assert.notEqual(core.validateHost({ ...host, keyPath: '' }), '');
  assert.notEqual(core.validateHost({ ...host, authMethod: 'key', keyPath: '' }), '');
  assert.notEqual(core.validateHost({ ...host, authMethod: 'unexpected' }), '');
});
test('transfer and terminal tabs have distinct labels', () => {
  assert.equal(core.sessionLabel('local'), 'Local terminal');
  assert.equal(core.sessionLabel('connect', host), 'Example server');
  assert.equal(core.sessionLabel('upload', host), 'Upload · Example server');
});
test('remote paths preserve file names and handle root navigation', () => {
  assert.equal(core.remotePath('/', 'Tiếng Việt [1] "file".txt'), '/Tiếng Việt [1] "file".txt');
  assert.equal(core.remotePath('/home/demo/', 'folder space'), '/home/demo/folder space');
  assert.equal(core.parentRemotePath('/home/demo/'), '/home');
  assert.equal(core.parentRemotePath('/home'), '/');
  assert.equal(core.parentRemotePath('/'), '/');
});
test('file browser can reveal hidden entries without modifying its listing', () => {
  const entries = [{ name: '.config' }, { name: 'documents' }];
  assert.equal(core.visibleRemoteEntries(entries, false).length, 1);
  assert.equal(core.visibleRemoteEntries(entries, true).length, 2);
  assert.equal(entries.length, 2);
  assert.equal(core.fileSize(0), '0 B');
  assert.equal(core.fileSize(1536), '1.5 KB');
  assert.equal(core.fileSize(null), '—');
});
test('entry names accept Unicode and quotes but reject traversal and control characters', () => {
  for (const name of ['', ' ', '.', '..', '../file', 'a/b', 'a\nb', 'a\x85b']) assert.notEqual(core.validateEntryName(name), '');
  for (const name of ['Tiếng Việt [1] "file".txt', '.env', 'folder space', 'a\\b']) assert.equal(core.validateEntryName(name), '');
});
test('native file drops hit only the SFTP pane at normal and Retina/HiDPI scale', () => {
  const bounds = { left: 260, right: 520, top: 180, bottom: 700, width: 260, height: 520 };
  for (const platform of ['macos', 'linux', 'windows']) {
    const ratio = platform === 'windows' ? 2 : 1;
    const hit = (x, y) => core.dropInside({ x: x * ratio, y: y * ratio }, bounds, platform, 2);
    assert.equal(hit(300, 250), true);
    for (const [x, y] of [[180, 250], [600, 250], [300, 140], [300, 720], [520, 250]]) assert.equal(hit(x, y), false);
  }
  assert.equal(core.dropInside(null, bounds, 'macos', 2), false);
  assert.equal(core.dropInside({ x: NaN, y: 250 }, bounds, 'macos', 2), false);
  assert.equal(core.localFileName('/tmp/quoted\\name.txt', 'macos'), 'quoted\\name.txt');
  assert.equal(core.localFileName('C:\\Users\\demo\\file.txt', 'windows'), 'file.txt');
});
