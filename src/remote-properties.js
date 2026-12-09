(function (root) {
  'use strict';
  const parseMode = value => typeof value === 'string' && value.length >= 3 && value.length <= 4 && !/[^0-7]/.test(value) ? parseInt(value, 8) : null;
  const formatMode = value => value.toString(8).padStart(4, '0');
  function symbolicMode(mode) {
    const chars = [...'rwxrwxrwx'].map((char, index) => mode & (1 << (8 - index)) ? char : '-');
    for (const [bit, index, on, off] of [[0o4000,2,'s','S'],[0o2000,5,'s','S'],[0o1000,8,'t','T']]) if (mode & bit) chars[index] = chars[index] === 'x' ? on : off;
    return chars.join('');
  }
  function create({ document, t, errorText, request, alive, onSaved, language }) {
    let open = false;
    return { async open(session, path, name) {
      if (open || document.querySelector('dialog[open]') || !alive(session)) return;
      open = true;
      const node = (tag, className = '', text = '') => {
        const result = document.createElement(tag); result.className = className; result.textContent = text; return result;
      };
      const dialog = node('dialog', 'modal remote-properties');
      const title = node('h2', '', t('Thông tin và quyền'));
      title.id = 'remote-properties-title'; dialog.setAttribute('aria-labelledby', title.id);
      const heading = node('div', 'modal-heading'); heading.append(title);
      const filename = node('p', 'remote-editor-path', `${path.replace(/\/$/, '')}/${name}`);
      const details = node('dl', 'remote-properties-details');
      const permissions = node('fieldset', 'remote-permissions'); permissions.append(node('legend', '', t('Quyền truy cập')));
      const controls = [], checkboxes = [];
      let expected = null, busy = true, message = t('Đang đọc thông tin…');
      const octalLabel = node('label', '', t('Mã quyền bát phân'));
      const octal = node('input'); octal.type = 'text'; octal.maxLength = 4; octal.inputMode = 'numeric'; octal.autocomplete = 'off'; octal.spellcheck = false; octal.placeholder = '0644';
      octal.setAttribute('aria-label', t('Mã quyền bát phân')); octalLabel.append(octal);
      const symbolic = node('output', 'mono'); symbolic.setAttribute('aria-live', 'polite');
      const status = node('p', 'remote-properties-status'); status.setAttribute('role', 'status');
      const actions = node('div', 'utility-actions');
      const makeButton = (label, className, action) => { const result = node('button', className, t(label)); result.type = 'button'; result.addEventListener('click', action); return result; };
      const close = makeButton('Đóng', 'secondary-button', () => { if (!busy) { dialog.close(); dialog.remove(); open = false; } });
      const save = makeButton('Áp dụng quyền', 'primary-button', async () => {
        const mode = parseMode(octal.value);
        if (busy || !expected?.canChmod || mode === null || !alive(session)) return;
        busy = true; message = t('Đang đổi quyền…'); update();
        try {
          expected = await request('sftpChmod', { id: session.id, expected, mode: formatMode(mode) });
          populate(); message = t('Đã đổi quyền.'); onSaved(session);
        } catch (error) { message = errorText(String(error.message || error)); }
        finally { busy = false; update(); }
      });
      const update = () => {
        const mode = parseMode(octal.value);
        for (const control of controls) control.disabled = busy || !expected?.canChmod || !alive(session);
        save.disabled = busy || !expected?.canChmod || !alive(session) || mode === null || mode === expected.mode;
        close.disabled = busy;
        symbolic.textContent = mode === null ? '—' : symbolicMode(mode);
        status.textContent = !busy && !alive(session) ? t('Phiên SSH đã kết thúc.') : message;
      };
      const syncChecks = () => {
        const mode = parseMode(octal.value);
        if (mode !== null) for (const { input, bit } of checkboxes) input.checked = Boolean(mode & bit);
        symbolic.textContent = mode === null ? '—' : symbolicMode(mode);
      };
      for (const [label, bits] of [
        [t('Chủ sở hữu'), [[t('Đọc'),0o400],[t('Ghi'),0o200],[t('Thực thi / truy cập'),0o100]]],
        [t('Nhóm'), [[t('Đọc'),0o40],[t('Ghi'),0o20],[t('Thực thi / truy cập'),0o10]]],
        [t('Người khác'), [[t('Đọc'),0o4],[t('Ghi'),0o2],[t('Thực thi / truy cập'),0o1]]],
        [t('Quyền đặc biệt'), [['setuid',0o4000],['setgid',0o2000],['sticky',0o1000]]],
      ]) {
        const group = node('div', 'permission-group'); group.append(node('strong', '', label));
        for (const [text, bit] of bits) {
          const row = node('label', 'permission-check'); const input = node('input'); input.type = 'checkbox';
          input.setAttribute('aria-label', `${label}: ${text}`);
          row.append(input, node('span', '', text)); group.append(row); controls.push(input); checkboxes.push({ input, bit });
          input.addEventListener('change', () => {
            octal.value = formatMode(checkboxes.reduce((mode, check) => mode | (check.input.checked ? check.bit : 0), 0));
            message = t('Chưa áp dụng quyền mới.'); update();
          });
        }
        permissions.append(group);
      }
      controls.push(octal); permissions.append(octalLabel, symbolic);
      const note = node('p', 'muted', t('Chỉ áp dụng cho mục này, không đệ quy. Quyền đặc biệt setuid/setgid/sticky cũng được áp dụng nếu đã chọn.'));
      const support = node('p', 'muted');
      const populate = () => {
        details.replaceChildren();
        const date = value => value === null || value === undefined ? '—' : new Date(value * 1000).toLocaleString(language());
        const type = { file:t('File thường'), directory:t('Thư mục'), symlink:t('Liên kết tượng trưng'), other:t('File đặc biệt / chưa xác định') }[expected.kind];
        for (const [label, value] of [[t('Loại'),type],[t('Kích thước (byte)'),expected.size],[t('UID'),expected.uid],[t('GID'),expected.gid],[t('Sửa lần cuối'),date(expected.modified)],[t('Truy cập lần cuối'),date(expected.accessed)]]) {
          details.append(node('dt', '', label), node('dd', '', value === null || value === undefined ? '—' : String(value)));
        }
        if (expected.target !== null && expected.target !== undefined) details.append(node('dt', '', t('Đích liên kết')), node('dd', 'mono', expected.target));
        octal.value = expected.mode === null || expected.mode === undefined ? '' : formatMode(expected.mode); syncChecks();
        support.textContent = expected.canChmod ? '' : t('Chỉ xem: liên kết/file đặc biệt hoặc server không hỗ trợ đổi quyền không theo liên kết.');
      };
      octal.addEventListener('input', () => { syncChecks(); message = parseMode(octal.value) === null ? t('Quyền phải gồm 3 hoặc 4 chữ số từ 0 đến 7 (ví dụ 0644).') : t('Chưa áp dụng quyền mới.'); update(); });
      dialog.addEventListener('cancel', event => { event.preventDefault(); if (!busy) close.click(); });
      actions.append(close, save); dialog.append(heading, filename, details, permissions, note, support, status, actions);
      document.body.append(dialog); update(); dialog.showModal();
      try {
        expected = await request('sftpProperties', { id:session.id, path, name }); populate(); message = '';
      } catch (error) { message = errorText(String(error.message || error)); }
      finally { busy = false; update(); close.focus(); }
    } };
  }
  root.DATermRemoteProperties = { parseMode, formatMode, symbolicMode, create };
})(globalThis);
