import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const context=vm.createContext({});vm.runInContext(await readFile(new URL('../src/transfer-progress.js',import.meta.url),'utf8'),context);
const {update}=context.DATermTransferProgress;
const event=(completed,total,phase='transferring')=>({completed,total,phase,bytesPerSecond:32768});
test('progress keeps exact u64 counters above Number precision and computes bounded percentages',()=>{
 const progress=update(null,event('9007199254740993','18446744073709551615'));
 assert.equal(progress.completed,'9007199254740993');assert.equal(progress.total,'18446744073709551615');assert.equal(progress.percent,0.04);
 assert.equal(update(null,event('18446744073709551615','18446744073709551615','complete')).percent,100);
 assert.equal(update(null,event('0','0')).percent,0);assert.equal(update(null,event('0','0','complete')).percent,100);
});
test('malformed, regressing, changing-total, premature completion and late events cannot falsify progress',()=>{
 const previous=update(null,event('50','100'));
 for(const invalid of [event('49','100'),event('50','101'),event('51','100','complete'),event('101','100'),event('-1','100'),event('01','100'),event('18446744073709551616','18446744073709551616'),event(50,'100'),{...event('51','100'),bytesPerSecond:NaN},{...event('51','100'),bytesPerSecond:-1},event('51','100','unknown')]) assert.equal(update(previous,invalid),previous);
 const complete=update(previous,event('100','100','complete'));assert.equal(update(complete,event('100','100')),complete);
});
