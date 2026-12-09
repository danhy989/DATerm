import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
const source = await readFile(new URL('../src/remote-properties.js',import.meta.url),'utf8');
function fixture(props={}) {
  const elements=[],calls=[];let saved=0;
  class Element {
    constructor(tag) { this.tag=tag;this.children=[];this.events=new Map();this.value='';this.disabled=false;this.attrs={};elements.push(this); }
    setAttribute(key,value) { this.attrs[key]=value; } append(...children) { this.children.push(...children); }
    replaceChildren() {this.children=[];}
    addEventListener(type,callback) {this.events.set(type,callback);} click() {return this.disabled?undefined:this.events.get('click')?.({});}
    change(value) {if(this.type==='checkbox') {this.checked=value;this.events.get('change')?.();} else {this.value=value;this.events.get('input')?.();}}
    showModal(){this.open=true;} close(){this.open=false;} remove(){this.removed=true;} focus(){}
  }
  const document={createElement:tag=>new Element(tag),body:new Element('body'),querySelector:()=>elements.find(e=>e.tag==='dialog'&&e.open)};
  const expected={path:'/日本語/<config>',kind:'file',size:'18446744073709551615',uid:501,gid:20,mode:0o4640,modified:0,accessed:1,target:null,canChmod:true,...props};
  const session={id:'ssh',running:true};let save=async payload=>({...payload.expected,mode:parseInt(payload.mode,8)}),load=async()=>expected;
  const context=vm.createContext({});vm.runInContext(source,context);const api=context.DATermRemoteProperties;
  const editor=api.create({document,t:key=>key,errorText:text=>text,alive:owner=>owner===session&&owner.running,language:()=> 'en',onSaved:()=>saved++,request:async(action,payload)=>{calls.push({action,payload});return action==='sftpProperties'?load():save(payload);}});
  return {api,editor,session,elements,calls,expected,get saved(){return saved;},get octal(){return elements.find(e=>e.attrs['aria-label']==='Mã quyền bát phân');},button:text=>elements.find(e=>e.tag==='button'&&e.textContent===text),setSave:fn=>save=fn,setLoad:fn=>load=fn};
}
test('all octal modes round-trip; symbolic permissions include setuid, setgid and sticky',()=>{
  const {api}=fixture();for(let mode=0;mode<=0o7777;mode++)assert.equal(api.parseMode(api.formatMode(mode)),mode);
  for(const value of ['',null,644,'64','888','10000','644\n','0644 ','0o644','644;id'])assert.equal(api.parseMode(value),null);
  assert.equal(api.symbolicMode(0o4755),'rwsr-xr-x');assert.equal(api.symbolicMode(0o2644),'rw-r-Sr--');assert.equal(api.symbolicMode(0o1700),'rwx-----T');assert.equal(api.symbolicMode(0o1777),'rwxrwxrwt');
});
test('properties render literal values and exact size; checkboxes and octal mode preserve special bits',async()=>{
  const f=fixture();await f.editor.open(f.session,'/日本語','<config>');
  assert.equal(f.octal.value,'4640');assert.ok(f.elements.some(e=>e.textContent===f.expected.size));assert.ok(f.elements.some(e=>e.textContent==='/日本語/<config>'));
  const ownerExecute=f.elements.find(e=>e.attrs['aria-label']==='Chủ sở hữu: Thực thi / truy cập');ownerExecute.change(true);assert.equal(f.octal.value,'4740');
  f.octal.change('0750');assert.equal(f.elements.find(e=>e.attrs['aria-label']==='Quyền đặc biệt: setuid').checked,false);
  await f.button('Áp dụng quyền').click();assert.equal(f.calls.at(-1).action,'sftpChmod');assert.equal(f.calls.at(-1).payload.mode,'0750');assert.equal(f.calls.at(-1).payload.id,'ssh');assert.equal(f.calls.at(-1).payload.expected,f.expected);assert.equal(f.saved,1);assert.equal(f.button('Áp dụng quyền').disabled,true);
});
test('invalid input, unchanged mode, links, unsupported servers and a disconnected owner cannot apply permissions',async()=>{
  const cases=[{}, {kind:'symlink',target:'../<target>',canChmod:false},{kind:'other',mode:null,canChmod:false},{canChmod:false}];
  for(const props of cases){const f=fixture(props);await f.editor.open(f.session,'/','file');assert.equal(f.button('Áp dụng quyền').disabled,true);f.octal.change('888');assert.equal(f.button('Áp dụng quyền').disabled,true);await f.button('Áp dụng quyền').click();assert.equal(f.calls.length,1);
    if(!props.canChmod&&Object.hasOwn(props,'canChmod')) {f.octal.change('0777');await f.button('Áp dụng quyền').click();assert.equal(f.calls.length,1);}
    f.session.running=false;f.octal.change('0600');await f.button('Áp dụng quyền').click();assert.equal(f.calls.length,1);
  }
});
test('failed or conflicting save retains the selected mode and original revision for review',async()=>{
  const f=fixture();await f.editor.open(f.session,'/','file');f.octal.change('0600');f.setSave(async()=>{throw Error('conflict');});await f.button('Áp dụng quyền').click();
  assert.equal(f.octal.value,'0600');assert.equal(f.saved,0);assert.equal(f.calls.at(-1).payload.expected,f.expected);assert.ok(f.elements.some(e=>e.textContent==='conflict'));
  await f.editor.open(f.session,'/','other');assert.equal(f.calls.length,2);
  f.button('Đóng').click();assert.equal(f.elements.find(e=>e.tag==='dialog').removed,true);
});
test('pending apply blocks edits/close, and loading errors leave a closable read-only dialog',async()=>{
  const f=fixture();await f.editor.open(f.session,'/','file');f.octal.change('0600');let complete;f.setSave(payload=>new Promise(resolve=>{complete=()=>resolve({...payload.expected,mode:0o600});}));
  const applying=f.button('Áp dụng quyền').click();assert.equal(f.octal.disabled,true);assert.equal(f.button('Đóng').disabled,true);complete();await applying;assert.equal(f.octal.value,'0600');
  f.button('Đóng').click();const broken=fixture();broken.setLoad(async()=>{throw Error('denied');});await broken.editor.open(broken.session,'/','file');assert.equal(broken.octal.disabled,true);assert.equal(broken.button('Đóng').disabled,false);broken.button('Đóng').click();
});
