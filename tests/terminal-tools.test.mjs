import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/core.js';
const core=globalThis.DATermCore;
test('export joins physical wraps without losing significant spaces, Unicode, or explicit blank lines',()=>{
 const rows=[['日本語  ',false],['Tiếng Việt',true],['',false],['next',false],['',false]];
 const buffer={length:rows.length,getLine:i=>rows[i]&&{isWrapped:rows[i][1],translateToString:trim=>trim?rows[i][0].trimEnd():rows[i][0]}};
 assert.equal(core.terminalText(buffer),'日本語  Tiếng Việt\n\nnext\n');
});
test('export works for empty scrollback and a viewport beginning in a wrapped line',()=>{
 assert.equal(core.terminalText({length:0,getLine(){}}),'\n');
 assert.equal(core.terminalText({length:1,getLine:i=>i===0?{isWrapped:true,translateToString:()=> 'tail'}:undefined}),'tail\n');
});
test('terminal preferences enforce resource limits and discard unknown saved fields',()=>{
 assert.deepEqual(core.terminalPreferences({fontSize:100,scrollback:1e9,cursorBlink:'yes',theme:'unknown',shell:'unexpected'}),{fontSize:12,scrollback:10000,theme:'system',cursorBlink:true});
 assert.deepEqual(core.terminalPreferences({fontSize:18,scrollback:5000,cursorBlink:false,theme:'light'}),{fontSize:18,scrollback:5000,theme:'light',cursorBlink:false});
});
test('terminal themes supply all ANSI colors, reject unknown names and cannot mutate later terminal palettes',()=>{
 for(const name of ['dark','light','contrast']) {
   assert.equal(core.terminalPreferences({theme:name}).theme,name);
   const palette=core.terminalTheme(name);
   for(const key of ['background','foreground','cursor','selectionBackground','black','red','green','yellow','blue','magenta','cyan','white','brightBlack','brightRed','brightGreen','brightYellow','brightBlue','brightMagenta','brightCyan','brightWhite']) assert.match(palette[key],/^#[0-9a-f]{6}$/i);
   assert.notEqual(palette.background,palette.foreground);
   palette.background='mutated'; assert.notEqual(core.terminalTheme(name).background,'mutated');
 }
 assert.deepEqual(core.terminalTheme('__proto__'),core.terminalTheme('dark'));
});
test('terminal defaults to the system palette and preserves explicit saved themes', () => {
  assert.equal(core.terminalPreferences().theme, 'system');
  assert.equal(core.terminalPreferences({ theme: 'system' }).theme, 'system');
  for (const systemIsDark of [true, false]) {
    assert.deepEqual(core.terminalTheme('system', systemIsDark), core.terminalTheme(systemIsDark ? 'dark' : 'light'));
    for (const theme of ['dark', 'light', 'contrast']) {
      assert.deepEqual(core.terminalTheme(theme, systemIsDark), core.terminalTheme(theme));
    }
  }
});
