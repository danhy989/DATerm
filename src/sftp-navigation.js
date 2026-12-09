/* SFTP view preferences and bookmarks are local. Directory history stays in RAM. */
(function (root) {
  'use strict';
  const KEY = 'daterm.sftpBrowser';
  const defaults = () => ({ width:300, sort:'name', descending:false, showHidden:false });
  function view(value = {}) {
    return { width:Number.isFinite(value.width) ? Math.round(Math.min(640,Math.max(220,value.width))) : 300,
      sort:['name','size','modified','kind'].includes(value.sort) ? value.sort : 'name',
      descending:value.descending === true, showHidden:value.showHidden === true };
  }
  const validPath = path => typeof path === 'string' && path.startsWith('/') && path.length <= 4096 && !/[\x00-\x1f\x7f-\x9f]/.test(path);
  class Preferences {
    constructor(storage) {
      this.storage = storage; this.data = { version:1, view:defaults(), bookmarks:[] }; this.error = false;
      try {
        const raw = storage?.getItem(KEY); if (!raw) return;
        if (raw.length > 2 * 1024 * 1024) throw Error();
        const data = JSON.parse(raw);
        if (data?.version !== 1 || !Array.isArray(data.bookmarks) || data.bookmarks.length > 500) throw Error();
        const bookmarks = [];
        for (const mark of data.bookmarks) {
          if (!mark || typeof mark.hostID !== 'string' || !mark.hostID || mark.hostID.length > 512 || !validPath(mark.path)) throw Error();
          if (!bookmarks.some(saved => saved.hostID === mark.hostID && saved.path === mark.path)) bookmarks.push({hostID:mark.hostID,path:mark.path});
          if (bookmarks.filter(saved => saved.hostID === mark.hostID).length > 30) throw Error();
        }
        this.data = {version:1,view:view(data.view || {}),bookmarks};
      } catch { this.error = true; }
    }
    write(data, reset = false) {
      if (this.error && !reset) throw Error('Tuỳ chọn SFTP bị lỗi. Hãy đặt lại trong quản lý dấu thư mục.');
      const serialized = JSON.stringify(data);
      if (serialized.length > 2 * 1024 * 1024) throw Error('Tuỳ chọn SFTP quá lớn. Hãy bỏ bớt dấu thư mục.');
      try { this.storage.setItem(KEY, serialized); }
      catch { throw Error('Không lưu được tuỳ chọn SFTP trên máy này.'); }
      this.data = data; this.error = false;
    }
    setView(values) { this.write({...this.data,view:view({...this.data.view,...values})}); }
    bookmarks(hostID) { return this.data.bookmarks.filter(mark => mark.hostID === hostID).map(mark => mark.path); }
    toggle(hostID, path) {
      if (!validPath(path)) throw Error('Chỉ đánh dấu đường dẫn tuyệt đối tối đa 4096 ký tự, không có ký tự điều khiển.');
      if (typeof hostID !== 'string' || !hostID || hostID.length > 512) throw Error('Không tìm thấy server. Hãy lưu server trước.');
      const bookmarks = this.data.bookmarks.filter(mark => mark.hostID !== hostID || mark.path !== path);
      if (bookmarks.length === this.data.bookmarks.length) {
        if (bookmarks.length >= 500 || this.bookmarks(hostID).length >= 30) throw Error('Tối đa 30 dấu thư mục mỗi server và 500 dấu trong ứng dụng.');
        bookmarks.push({hostID,path});
      }
      this.write({...this.data,bookmarks});
    }
    clear(hostID) { this.write({...this.data,bookmarks:this.data.bookmarks.filter(mark => mark.hostID !== hostID)}); }
    reset() { this.write({version:1,view:defaults(),bookmarks:[]},true); }
  }
  class Navigation {
    constructor(preferences = {}) { this.view = view(preferences); this.filter = ''; this.history = []; this.index = -1; this.localBookmarks = new Set(); }
    commit(path, index = null) {
      const changed = this.history[this.index] !== path;
      if (Number.isInteger(index) && this.history[index] === path) this.index = index;
      else if (changed) {
        this.history = this.history.slice(0,this.index+1); this.history.push(path);
        if (this.history.length > 100) this.history.shift(); this.index = this.history.length-1;
      }
      if (changed) this.filter = '';
    }
    step(direction) { const index = this.index+direction; return index >= 0 && index < this.history.length ? {path:this.history[index],index} : null; }
  }
  function entries(list, preferences, filter = '', locale = 'en') {
    const query = filter.trim().toLocaleLowerCase(locale), collator = new Intl.Collator(locale,{numeric:true,sensitivity:'base'});
    const name = (a,b) => collator.compare(a.name,b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const key = preferences.sort;
    const descending = preferences.descending ? -1 : 1;
    return list.filter(entry => (preferences.showHidden || !entry.name.startsWith('.')) && entry.name.toLocaleLowerCase(locale).includes(query)).sort((a,b) => {
      const folders = Number(b.kind === 'directory')-Number(a.kind === 'directory'); if (folders) return folders;
      if (key === 'size' || key === 'modified') {
        const knownA = Number.isFinite(a[key]), knownB = Number.isFinite(b[key]);
        if (knownA !== knownB) return knownA ? -1 : 1;
        if (knownA && a[key] !== b[key]) return descending*(a[key]-b[key]);
      } else if (key === 'kind' && a.kind !== b.kind) return descending*collator.compare(a.kind,b.kind);
      return descending*name(a,b);
    });
  }
  function breadcrumbs(path) {
    if (!path.startsWith('/')) return [];
    const result = [{name:'/',path:'/'}], parts = path.split('/').filter(Boolean); let current = '';
    for (const name of parts) { current += `/${name}`; result.push({name,path:current}); }
    return result.length <= 7 ? result : [result[0],{name:'…',path:result[result.length-6].path},...result.slice(-5)];
  }
  function resizer({document,handle,pane,width,onResize,onSave,frame}) {
    let current = width, drag = null, scheduled = false;
    const change = value => {
      current = view({width:value}).width; pane.style.width = `${current}px`; handle.setAttribute('aria-valuenow',String(current));
      if (!scheduled) { scheduled = true; frame(() => { scheduled = false; onResize(); }); }
    };
    const end = event => {
      if (!drag || event?.pointerId !== undefined && event.pointerId !== drag.id) return;
      drag = null; document.removeEventListener('pointermove',move); document.removeEventListener('pointerup',end); document.removeEventListener('pointercancel',end);
      document.defaultView?.removeEventListener('blur',end); pane.classList.remove('resizing'); onSave(current);
    };
    const move = event => { if (drag && event.pointerId === drag.id) { event.preventDefault(); change(drag.width+event.clientX-drag.x); } };
    handle.addEventListener('pointerdown',event => {
      if (event.button !== 0 || drag) return; handle.focus(); event.preventDefault();
      drag = {id:event.pointerId,x:event.clientX,width:pane.getBoundingClientRect().width}; pane.classList.add('resizing');
      document.addEventListener('pointermove',move); document.addEventListener('pointerup',end); document.addEventListener('pointercancel',end); document.defaultView?.addEventListener('blur',end);
    });
    handle.addEventListener('keydown',event => {
      const next = {ArrowLeft:current-20,ArrowRight:current+20,Home:220,End:640,Enter:300}[event.key];
      if (next === undefined) return; event.preventDefault(); change(next); onSave(current);
    });
    handle.addEventListener('dblclick',() => {change(300);onSave(current);});
    handle.setAttribute('aria-valuemin','220'); handle.setAttribute('aria-valuemax','640'); change(width);
    return () => end();
  }
  root.DATermSftpNavigation = { Preferences, Navigation, entries, breadcrumbs, resizer, validPath };
})(globalThis);
