(function (root) {
  'use strict';
  class Draft {
    constructor(file) { this.accept(file); this.value = this.baseline; }
    accept(file) {
      this.expected = file;
      this.bom = file.content.startsWith('\ufeff') ? '\ufeff' : '';
      this.crlf = file.content.includes('\r\n');
      this.baseline = file.content.slice(this.bom.length).replaceAll('\r\n', '\n');
    }
    get content() { return this.bom + (this.crlf ? this.value.replaceAll('\n', '\r\n') : this.value); }
    get dirty() { return this.value !== this.baseline; }
    async save(request, id) {
      const file = await request('sftpSaveText', { id, expected: this.expected, content: this.content });
      // Keep keystrokes entered while saving. Only the committed baseline changes.
      this.accept(file);
    }
  }

  function create({ document, t, errorText, request, alive, onSaved }) {
    let current = null;
    return { async open(session, path, name) {
      if (current || document.querySelector('dialog[open]') || !alive(session)) return;
      const element = (tag, className = '', text = '') => {
        const result = document.createElement(tag); result.className = className; result.textContent = text; return result;
      };
      const dialog = element('dialog', 'modal remote-editor');
      const heading = element('div', 'modal-heading');
      const title = element('h2', '', t('Sửa file trên server'));
      title.id = 'remote-editor-title'; dialog.setAttribute('aria-labelledby', title.id);
      const filename = element('p', 'remote-editor-path', `${path.replace(/\/$/, '')}/${name}`);
      const help = element('p', 'muted', t('UTF-8 tối đa 2 MiB. Lưu thay thế file, giữ chủ sở hữu/nhóm và quyền rwx; không giữ ACL, thuộc tính mở rộng hoặc liên kết cứng.'));
      const input = element('textarea', 'remote-editor-input');
      input.setAttribute('aria-label', t('Nội dung file')); input.spellcheck = false; input.wrap = 'off';
      const status = element('p', 'remote-editor-status'); status.setAttribute('role', 'status');
      const confirm = element('div', 'remote-editor-discard hidden');
      confirm.append(element('p', '', t('Bỏ các thay đổi chưa lưu?')));
      const actions = element('div', 'utility-actions');
      const makeButton = (label, action, className = 'secondary-button') => {
        const result = element('button', className, t(label)); result.type = 'button'; result.addEventListener('click', action); return result;
      };
      let draft = null, busy = true, message = t('Đang đọc file…');
      const update = () => {
        input.disabled = !draft;
        save.disabled = busy || !draft?.dirty || !alive(session);
        copy.disabled = busy || !draft;
        close.disabled = busy;
        status.textContent = busy ? message : !alive(session) && draft ? t('Phiên SSH đã kết thúc. Có thể copy bản nháp trước khi đóng.') : message;
        title.textContent = t('Sửa file trên server') + (draft?.dirty ? ' *' : '');
      };
      const finish = async () => {
        if (busy) return;
        busy = true; message = t('Đang đóng…'); update();
        try {
          await request('sftpCloseText');
          dialog.close(); dialog.remove(); current = null;
        } catch (error) { message = errorText(String(error.message || error)); }
        finally { busy = false; if (current) update(); }
      };
      const close = makeButton('Đóng', () => {
        if (busy) return;
        if (draft?.dirty) confirm.classList.remove('hidden'); else finish();
      });
      const save = makeButton('Lưu lên server', async () => {
        if (busy || !draft?.dirty) return;
        if (!alive(session)) { update(); return; }
        busy = true; message = t('Đang lưu file…'); confirm.classList.add('hidden'); update();
        try {
          await draft.save(request, session.id);
          message = draft.dirty ? t('Chưa lưu thay đổi.') : t('Đã lưu lên server.'); onSaved(session);
        } catch (error) { message = errorText(String(error.message || error)); }
        finally { busy = false; update(); }
      }, 'primary-button');
      const copy = makeButton('Copy bản nháp', async () => {
        if (busy || !draft) return;
        busy = true; update();
        try { await request('clipboard', { text: draft.content }); message = t('Đã copy bản nháp.'); }
        catch (error) { message = errorText(String(error.message || error)); }
        finally { busy = false; update(); }
      });
      const discard = makeButton('Bỏ thay đổi và đóng', finish, 'secondary-button danger-button');
      confirm.append(makeButton('Tiếp tục sửa', () => confirm.classList.add('hidden')), discard);
      input.addEventListener('input', () => { draft.value = input.value; message = t('Chưa lưu thay đổi.'); update(); });
      dialog.addEventListener('cancel', event => { event.preventDefault(); close.click(); });
      dialog.addEventListener('keydown', event => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') { event.preventDefault(); if (!save.disabled) save.click(); }
      });
      heading.append(title); actions.append(copy, close, save);
      dialog.append(heading, filename, help, input, status, confirm, actions);
      document.body.append(dialog); current = dialog; update(); dialog.showModal();
      try {
        draft = new Draft(await request('sftpReadText', { id: session.id, path, name }));
        input.value = draft.value;
        message = `UTF-8${draft.bom ? ' BOM' : ''} · ${draft.crlf ? 'CRLF' : 'LF'}`;
      } catch (error) { message = errorText(String(error.message || error)); }
      finally { busy = false; update(); if (draft) input.focus(); else close.focus(); }
    } };
  }
  root.DATermRemoteEditor = { Draft, create };
})(globalThis);
