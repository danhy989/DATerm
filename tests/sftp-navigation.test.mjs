import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
const source=await readFile(new URL('../src/sftp-navigation.js',import.meta.url),'utf8');
const app=await readFile(new URL('../src/app.js',import.meta.url),'utf8');
const context=vm.createContext({});vm.runInContext(source,context);
vm.runInContext(await readFile(new URL('../src/sftp-selection.js',import.meta.url),'utf8'),context);
const selectionAPI=context.DATermSftpSelection;
const api=context.DATermSftpNavigation;
const plain=value=>JSON.parse(JSON.stringify(value));
function storage(initial=null){let value=initial;return {getItem:()=>value,setItem:(_,next)=>value=next};}
function extract(name){const start=app.search(new RegExp(`^(?:async )?function ${name}\\(`,'m'));assert(start>=0,name);return app.slice(start,app.indexOf('\n}',start)+2);}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('view settings and per-profile bookmarks survive reopening without persisting directory history or credentials',()=>{
 const backing=storage(),prefs=new api.Preferences(backing);prefs.setView({width:420,sort:'size',descending:true,showHidden:true});prefs.toggle('host-a','/日本語 Việt/<dir>');prefs.toggle('host-b','/private');
 const restored=new api.Preferences(backing);assert.deepEqual(plain(restored.data.view),{width:420,sort:'size',descending:true,showHidden:true});assert.deepEqual(plain(restored.bookmarks('host-a')),['/日本語 Việt/<dir>']);
 restored.toggle('host-a','/日本語 Việt/<dir>');assert.equal(restored.bookmarks('host-a').length,0);assert.equal(restored.bookmarks('host-b').length,1);
 const nav=new api.Navigation(prefs.data.view);nav.commit('/history-only');nav.filter='secret-query';assert.doesNotMatch(backing.getItem(),/history-only|secret-query|password|hostname|username/);
 restored.clear('host-b');assert.equal(restored.data.bookmarks.length,0);
});
test('storage failures preserve previous bookmarks and damaged or unknown-version data requires an explicit reset',()=>{
 for(const raw of ['oops','null','{"version":2,"bookmarks":[]}','{"version":1,"bookmarks":[{"hostID":"a","path":"relative"}]}']) {
  const backing=storage(raw),prefs=new api.Preferences(backing);assert.equal(prefs.error,true);assert.throws(()=>prefs.toggle('a','/safe'));assert.equal(backing.getItem(),raw);prefs.reset();assert.equal(prefs.error,false);assert.equal(JSON.parse(backing.getItem()).version,1);
 }
 const backing=storage(),prefs=new api.Preferences(backing);prefs.toggle('a','/old');const before=backing.getItem();backing.setItem=()=>{throw Error('quota');};assert.throws(()=>prefs.toggle('a','/new'));assert.deepEqual(plain(prefs.bookmarks('a')),['/old']);assert.equal(backing.getItem(),before);
 const unavailable=new api.Preferences({getItem(){throw Error();}});assert(unavailable.error);assert.throws(()=>unavailable.reset());
});
test('bookmarks and view data are bounded and projected through their schema',()=>{
 const prefs=new api.Preferences(storage());for(const path of ['relative','/line\nbreak','/'+ 'a'.repeat(4096)])assert.throws(()=>prefs.toggle('a',path));
 for(let n=0;n<30;n++)prefs.toggle('a',`/${n}`);assert.throws(()=>prefs.toggle('a','/overflow'));prefs.toggle('a','/0');prefs.toggle('a','/replacement');
 const marks=Array.from({length:500},(_,n)=>({hostID:`host-${Math.floor(n/30)}`,path:`/${n}`}));const full=new api.Preferences(storage(JSON.stringify({version:1,view:{width:9999,sort:'unknown',password:'drop'},bookmarks:marks,password:'drop'})));
 assert(!full.error);assert.equal(full.data.view.width,640);assert.equal(full.data.view.sort,'name');assert.throws(()=>full.toggle('new-host','/new'));full.setView({width:-10});assert.equal(full.data.view.width,220);assert.doesNotMatch(JSON.stringify(full.data),/password/);
});
test('history commits only confirmed directories, caps memory and branches after going back',()=>{
 const nav=new api.Navigation();assert.equal(nav.step(-1),null);nav.commit('/a');nav.commit('/a');nav.commit('/b');assert.equal(nav.history.length,2);
 const back=nav.step(-1);assert.equal(nav.index,1);nav.filter='query';nav.commit(back.path,back.index);assert.equal(nav.index,0);assert.equal(nav.filter,'');assert.equal(nav.step(1).path,'/b');
 nav.commit('/branch');assert.deepEqual(plain(nav.history),['/a','/branch']);assert.equal(nav.step(1),null);
 for(let n=0;n<120;n++)nav.commit(`/dir/${n}`);assert.equal(nav.history.length,100);assert.equal(nav.index,99);assert.equal(nav.history[0],'/dir/20');
});
test('filename filtering and sorting are local, stable, nonmutating, directory-first, with unknown metadata last',()=>{
 const list=[{name:'file10',kind:'file',size:10,modified:2},{name:'file2',kind:'file',size:2,modified:3},{name:'.hidden',kind:'file',size:20,modified:1},{name:'日本語 Việt',kind:'directory',size:30,modified:1},{name:'unknown',kind:'file',size:null,modified:null}];const before=JSON.stringify(list),names=items=>plain(items.map(item=>item.name));
 assert.deepEqual(names(api.entries(list,{sort:'name'},'','en')),['日本語 Việt','file2','file10','unknown']);
 assert.deepEqual(names(api.entries(list,{sort:'size',descending:true,showHidden:true},'','en')),['日本語 Việt','.hidden','file10','file2','unknown']);
 assert.deepEqual(names(api.entries(list,{sort:'modified'},'','en')),['日本語 Việt','file10','file2','unknown']);
 assert.deepEqual(names(api.entries(list,{sort:'name'},' VIỆT ','vi')),['日本語 Việt']);assert.equal(JSON.stringify(list),before);
 const crumbs=api.breadcrumbs('/a/b/c/d/e/f/日本語');assert.equal(crumbs.length,7);assert.equal(crumbs.at(-1).path,'/a/b/c/d/e/f/日本語');assert.equal(crumbs[1].name,'…');assert.equal(api.breadcrumbs('.')[0],undefined);
});
function refreshFixture(){
 const nav=new api.Navigation();nav.commit('/start');const browser={path:'/start',entries:[],navigation:nav,status:'ready',busy:false};const session={id:'ssh',running:true,browser};const state={sessions:new Map([['ssh',session]])},calls=[],renders=[],timers=new Map();let sequence=0;
 const ctx=vm.createContext({state,renderFileBrowser:owner=>renders.push(owner.browser.path),request:(action,payload)=>new Promise((resolve,reject)=>calls.push({action,payload,resolve,reject})),clearTimeout:id=>timers.delete(id),setTimeout:fn=>{const id=++sequence;timers.set(id,fn);return id;}});
 vm.runInContext(extract('refreshFileBrowser')+'\n'+extract('resumeFileBrowser'),ctx);return {ctx,session,browser,state,calls,renders,timers};
}
test('latest explicit directory wins while busy, automatic refresh cannot redirect it, and failure retains the confirmed path/history',async()=>{
 const f=refreshFixture();const first=f.ctx.refreshFileBrowser(f.session,'/first');await f.ctx.refreshFileBrowser(f.session,'/discarded');await f.ctx.refreshFileBrowser(f.session,'/latest');await f.ctx.refreshFileBrowser(f.session);
 assert.equal(f.calls.length,1);assert.equal(f.browser.path,'/start');f.calls[0].resolve({path:'/canonical-first',entries:[]});await first;await tick();assert.equal(f.calls[1].payload.path,'/latest');assert.equal(f.browser.busy,true);
 f.calls[1].resolve({path:'/latest',entries:[{name:'file'}]});await tick();assert.equal(f.browser.path,'/latest');assert.equal(f.calls.length,2);assert.deepEqual(plain(f.browser.navigation.history),['/start','/canonical-first','/latest']);
 const failing=f.ctx.refreshFileBrowser(f.session,'/denied');f.calls.at(-1).reject(Error('denied'));await failing;assert.equal(f.browser.path,'/latest');assert.equal(f.browser.error,'denied');assert.equal(f.browser.navigation.index,2);
});
test('unsubmitted path drafts survive background refresh and newer typing, but a completed explicit submission clears its draft',async()=>{
 const f=refreshFixture();f.browser.pathDraft='/typing';const first=f.ctx.refreshFileBrowser(f.session);f.calls[0].resolve({path:'/start',entries:[]});await first;assert.equal(f.browser.pathDraft,'/typing');
 f.browser.pathDraft='/submitted';const second=f.ctx.refreshFileBrowser(f.session,'/submitted');f.browser.pathDraft='/next-typing';f.calls[1].resolve({path:'/submitted',entries:[]});await second;assert.equal(f.browser.pathDraft,'/next-typing');
 const third=f.ctx.refreshFileBrowser(f.session,'/next-typing');f.calls[2].resolve({path:'/next-typing',entries:[]});await third;assert.equal(f.browser.pathDraft,null);
});
test('closed/replaced owners cannot apply stale results or start queued requests; waiting polls are cancelled by the queued navigation',async()=>{
 for(const replace of [false,true]){const f=refreshFixture(),pending=f.ctx.refreshFileBrowser(f.session,'/late');await f.ctx.refreshFileBrowser(f.session,'/queued');if(replace)f.state.sessions.set('ssh',{...f.session});else f.session.running=false;f.calls[0].resolve({path:'/late',entries:[]});await pending;assert.equal(f.browser.path,'/start');assert.equal(f.calls.length,1);assert.equal(f.renders.length,1);}
 const f=refreshFixture(),pending=f.ctx.refreshFileBrowser(f.session);await f.ctx.refreshFileBrowser(f.session,'/after-login');f.calls[0].resolve({waiting:true});await pending;assert.equal(f.calls[1].payload.path,'/after-login');assert.equal(f.timers.size,0);f.calls[1].resolve({path:'/after-login',entries:[]});await tick();
});
test('temporary-session bookmarks never touch persistent storage or another profile',()=>{
 const prefs=new api.Preferences(storage()),owner={id:'temp',hostID:'temporary',temporary:true,browser:{navigation:new api.Navigation()}};const state={sessions:new Map([['temp',owner]])};let rendered=0;
 const ctx=vm.createContext({state,sftpPreferences:prefs,DATermSftpNavigation:api,t:key=>key,toast(){},renderFileBrowser(){rendered++;}});vm.runInContext(extract('sftpBookmarks')+'\n'+extract('toggleSftpBookmark'),ctx);
 assert.equal(ctx.toggleSftpBookmark(owner,'/日本語'),true);assert.deepEqual(plain(ctx.sftpBookmarks(owner)),['/日本語']);assert.equal(prefs.data.bookmarks.length,0);assert.equal(rendered,1);ctx.toggleSftpBookmark(owner,'/日本語');assert.equal(ctx.sftpBookmarks(owner).length,0);
});
test('resizer supports pointer, keyboard, cancellation and cleanup without retaining document listeners',()=>{
 const events=new Map(),keys=new Map(),saved=[],frames=[];const document={addEventListener:(type,fn)=>events.set(type,fn),removeEventListener:type=>events.delete(type)};
 let focused=false;const attrs={},handle={focus:()=>{focused=true;},setAttribute:(key,value)=>attrs[key]=value,addEventListener:(type,fn)=>keys.set(type,fn)},pane={style:{},classList:{add(){},remove(){}},getBoundingClientRect:()=>({width:300})};let fits=0;
 const dispose=api.resizer({document,handle,pane,width:300,onResize:()=>fits++,onSave:value=>saved.push(value),frame:fn=>frames.push(fn)});
 keys.get('pointerdown')({button:0,pointerId:1,clientX:300,preventDefault(){}});events.get('pointermove')({pointerId:1,clientX:420,preventDefault(){}});assert.equal(pane.style.width,'420px');events.get('pointerup')({pointerId:1});assert.deepEqual(saved,[420]);assert.equal(events.size,0);assert(focused);
 keys.get('keydown')({key:'End',preventDefault(){}});assert.equal(attrs['aria-valuenow'],'640');keys.get('keydown')({key:'ArrowRight',preventDefault(){}});assert.equal(attrs['aria-valuenow'],'640');keys.get('dblclick')();assert.equal(attrs['aria-valuenow'],'300');
 keys.get('pointerdown')({button:0,pointerId:2,clientX:300,preventDefault(){}});dispose();assert.equal(events.size,0);assert.equal(frames.length,1);frames[0]();assert.equal(fits,1);
});

// Run the real renderer so input replacement and focus handling are covered.
function browserFixture() {
 let document;
 class Element {
  constructor(tag,cls='',text=''){this.tagName=tag.toUpperCase();this.className=cls;this.textContent=text;this.children=[];this.dataset={};this.style={};this.attrs={};this.events={};this.type='text';this.scrollTop=0;this.classList={toggle(){},add(){},remove(){}};}
  append(...children){for(const child of children){child.parent=this;this.children.push(child);}}
  replaceChildren(...children){this.children=[];this.append(...children);}
  setAttribute(key,value){this.attrs[key]=value;}
  addEventListener(type,fn){this.events[type]=fn;}
  contains(item){return item===this||this.children.some(child=>child.contains(item));}
  get childElementCount(){return this.children.length;}
  all(){return this.children.flatMap(child=>[child,...child.all()]);}
  querySelector(selector){return this.all().find(child=>selector.startsWith('.')?child.className.split(' ').includes(selector.slice(1)):child.dataset.sftpControl===selector.match(/="(.*)"/)?.[1])||null;}
  focus(){document.activeElement=this;}
  setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;}
  getBoundingClientRect(){return {width:300};}
 }
 document={activeElement:null,createTextNode:text=>new Element('text','',text),addEventListener(){},removeEventListener(){}};
 const backing=storage(),prefs=new api.Preferences(backing),owner={id:'ssh',hostID:'host',label:'Fixture',running:true};
 const state={sessions:new Map([['ssh',owner]])};const calls=[];
 const ctx=vm.createContext({document,state,sftpPreferences:prefs,DATermSftpNavigation:api,DATermSftpSelection:selectionAPI,i18n:{language:'en'},
  node:(tag,cls,text)=>new Element(tag,cls,text),icon:()=>new Element('svg'),button:(text,cls,fn)=>{const button=new Element('button',cls,text);button.events.click=fn;return button;},
  t:(key,values={})=>key.replace(/\{(\w+)\}/g,(_,name)=>values[name]),toast(){},requestAnimationFrame:fn=>fn(),fitWorkspace(){},
  core:{remotePath:(path,name)=>`${path}/${name}`,fileSize:value=>String(value),parentRemotePath:()=> '/'},
  refreshFileBrowser:(...args)=>calls.push(args)});
 vm.runInContext(['createFileBrowser','saveSftpView','sftpBookmarks','toggleSftpBookmark','fileBrowserNavigation','fileBrowserSelection','renderFileBrowser'].map(extract).join('\n'),ctx);
 ctx.createFileBrowser(owner);Object.assign(owner.browser,{path:'/fixture',status:'ready',entries:[{name:'file10',kind:'file',size:10},{name:'file2',kind:'file',size:2},{name:'日本語',kind:'directory'},{name:'.hidden',kind:'file',size:1}]});owner.browser.navigation.commit('/fixture');ctx.renderFileBrowser(owner);
 const pane=owner.browser.pane,control=name=>pane.querySelector(`[data-sftp-control="${name}"]`),names=()=>pane.querySelector('.sftp-files').children.map(row=>row.children.find(child=>child.className==='sftp-file-name').children.at(-1).textContent);
 return {ctx,owner,pane,control,names,prefs,calls,document};
}
test('renderer preserves focus and caret through each filter keystroke, and preserves a path draft during background renders',()=>{
 const f=browserFixture();assert.deepEqual(f.names(),['日本語','file2','file10']);
 for(const value of ['f','fi','file2']){const input=f.control('filter');input.focus();input.value=value;input.setSelectionRange(value.length,value.length);input.events.input();assert.equal(f.document.activeElement,f.control('filter'));assert.equal(f.control('filter').selectionStart,value.length);}
 assert.deepEqual(f.names(),['file2']);
 const path=f.control('path');path.focus();path.value='/typed 日本語';path.setSelectionRange(4,7);path.events.input();f.owner.browser.pane.querySelector('.sftp-files').scrollTop=40;f.ctx.renderFileBrowser(f.owner);
 assert.equal(f.control('path').value,'/typed 日本語');assert.equal(f.document.activeElement,f.control('path'));assert.equal(f.control('path').selectionStart,4);assert.equal(f.pane.querySelector('.sftp-files').scrollTop,40);
});
test('renderer persists sorting, toggles bookmarks, and keeps the path editable while disabling upload during navigation',()=>{
 const f=browserFixture();let sort=f.control('sort');sort.value='size';sort.events.change();assert.equal(f.prefs.data.view.sort,'size');assert.deepEqual(f.names(),['日本語','file2','file10']);
 f.pane.all().find(el=>el.attrs['aria-label']==='Đánh dấu thư mục này').events.click();assert.deepEqual(plain(f.prefs.bookmarks('host')),['/fixture']);assert(f.pane.all().some(el=>el.attrs['aria-label']==='Bỏ đánh dấu thư mục này'));
 f.owner.browser.busy=true;f.ctx.renderFileBrowser(f.owner);assert.equal(f.control('path').disabled,false);assert.equal(f.pane.all().find(el=>el.textContent==='Upload').disabled,true);
 const form=f.control('path').parent;f.control('path').value='/queued';form.events.submit({preventDefault(){}});assert.equal(f.calls.at(-1)[1],'/queued');
});

test('a queued navigation is drained after a failed file mutation rather than left pending',async()=>{
 const f=refreshFixture();f.browser.busy=true;f.browser.error='mutation failed';await f.ctx.refreshFileBrowser(f.session,'/next');f.browser.busy=false;f.ctx.resumeFileBrowser(f.session,false);assert.equal(f.calls.length,1);assert.equal(f.calls[0].payload.path,'/next');assert.equal(f.browser.pendingNavigation,null);f.calls[0].resolve({path:'/next',entries:[]});await tick();assert.equal(f.browser.path,'/next');
});

test('composing Japanese or Vietnamese text does not replace the filter input before composition ends',()=>{
 const f=browserFixture(),input=f.control('filter');input.focus();input.value='日本語';input.setSelectionRange(3,3);input.events.input({isComposing:true});assert.equal(f.control('filter'),input);assert.equal(f.owner.browser.navigation.filter,'');input.events.compositionend();assert.notEqual(f.control('filter'),input);assert.equal(f.control('filter').value,'日本語');assert.equal(f.document.activeElement,f.control('filter'));assert.deepEqual(f.names(),['日本語']);
});

test('production checkboxes and modifier-click select ranges without opening or downloading entries',()=>{
 const f=browserFixture();let rows=f.pane.querySelector('.sftp-files').children;const checkbox=rows[1].children[0];checkbox.checked=true;checkbox.focus();checkbox.events.click({shiftKey:false});assert.equal(f.document.activeElement.dataset.sftpControl,'select-file2');
 rows=f.pane.querySelector('.sftp-files').children;rows[2].children.find(child=>child.className==='sftp-file-name').events.click({shiftKey:true});assert.deepEqual(plain(f.owner.browser.selection.snapshot().map(e=>e.name)),['file2','file10']);assert.equal(f.calls.length,0);assert.equal(f.control('select-all').indeterminate,true);
 const filter=f.control('filter');filter.value='file2';filter.events.input();assert.deepEqual(plain(f.owner.browser.selection.snapshot().map(e=>e.name)),['file2']);assert.equal(f.control('select-all').checked,true);
});
