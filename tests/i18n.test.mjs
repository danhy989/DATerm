import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const source = await readFile(new URL('../src/i18n.js', import.meta.url), 'utf8');
const catalogs = Object.fromEntries(await Promise.all(['vi', 'en', 'ja'].map(async code => [code, JSON.parse(await readFile(new URL(`../src/locales/${code}.json`, import.meta.url), 'utf8'))])));
function fixture(storage = new Map(), preferred = 'en-US') {
  const context = vm.createContext({ navigator: { language: preferred }, localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) }, fetch: async path => ({ ok: true, json: async () => catalogs[path.match(/(vi|en|ja)\.json$/)[1]] }) });
  vm.runInContext(source, context); return context.DATermI18n;
}
const placeholders = text => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
test('all three catalogs cover app, static HTML, native menus and validation messages', async () => {
  const keys = Object.keys(catalogs.vi).sort();
  for (const [code, catalog] of Object.entries(catalogs)) {
    assert.deepEqual(Object.keys(catalog).sort(), keys, code);
    for (const key of keys) { assert.ok(catalog[key], `${code}: ${key}`); assert.deepEqual(placeholders(catalog[key]), placeholders(key), `${code}: ${key}`); }
  }
  const app = (await Promise.all(['app.js', 'remote-editor.js', 'remote-properties.js', 'sftp-navigation.js', 'sftp-selection.js'].map(file => readFile(new URL(`../src/${file}`, import.meta.url), 'utf8')))).join('\n');
  for (const match of app.matchAll(/\bt\(\s*('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")/g)) {
    const key = vm.runInNewContext(match[1]); assert.ok(Object.hasOwn(catalogs.en, key), key);
  }
  const html = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
  for (const match of html.matchAll(/data-i18n(?:-placeholder|-title|-aria-label)?="([^"]+)"/g)) assert.ok(Object.hasOwn(catalogs.en, match[1]), match[1]);
});
test('language switches immediately and survives reopening without changing interpolation values', async () => {
  const storage = new Map(), i18n = fixture(storage); await i18n.load();
  assert.equal(i18n.language, 'en'); assert.equal(i18n.t('Thư mục mới'), 'New folder');
  i18n.setLanguage('ja'); assert.equal(i18n.t('Thư mục mới'), '新規フォルダー');
  const name = 'Tiếng Việt <file> {v1}';
  assert.equal(i18n.t('Đã tạo {v0}', { v0: name }), `${name}を作成しました`);
  const reopened = fixture(storage, 'vi-VN'); await reopened.load(); assert.equal(reopened.language, 'ja');
  reopened.setLanguage('vi'); assert.equal(reopened.t('Thư mục mới'), 'Thư mục mới');
  assert.throws(() => reopened.setLanguage('de'), /Unsupported/);
});
test('native errors translate their application text while preserving paths and OS details', async () => {
  const i18n = fixture(); await i18n.load();
  assert.equal(i18n.error('Không có quyền truy cập: Permission denied'), 'Permission denied: Permission denied');
  assert.equal(i18n.error('Không tìm thấy sftp. Hãy cài OpenSSH Client trên hệ điều hành này.'), 'sftp was not found. Install OpenSSH Client on this operating system.');
  assert.equal(i18n.error('Remote error: /home/Thư mục mới'), 'Remote error: /home/Thư mục mới');
  i18n.setLanguage('ja');
  assert.equal(i18n.error('Invalid SFTP path.'), 'SFTPパスが無効です。');
});
