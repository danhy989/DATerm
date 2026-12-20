'use strict';

const $ = selector => document.querySelector(selector);
const core = globalThis.DATermCore;
const i18n = globalThis.DATermI18n;
const appearance = globalThis.DATermAppearance;
const t = (key, values) => i18n.t(key, values);
const workspace = new DATermWorkspace.Workspace();
const state = { hosts: [], sessions: new Map(), uploads: new Map(), transferHistory: [], uploadErrors: [], active: 'home', selectedHost: null, editingID: null, home: '', platform: 'macos', sftpBrowser: false };
let sessionSequence = 0;
let macroRecording = null, macroPlayback = null;
let workspaceReady = false, restoringWorkspace = false, workspaceStorageFailed = false, previousWorkspace = null;
let terminalPreferences;
let connectionsBusy = false;
let quickConnecting = false;
let snippetsBusy = false;
let sftpPreferences;
try { sftpPreferences = new DATermSftpNavigation.Preferences(localStorage); } catch { sftpPreferences = new DATermSftpNavigation.Preferences(); }
const remoteEditor = DATermRemoteEditor.create({ document, t, errorText: text => i18n.error(text),
  request: (...args) => request(...args), alive: session => state.sessions.get(session.id) === session && session.running,
  onSaved: session => { if (state.sessions.get(session.id) === session && session.running) refreshFileBrowser(session); },
});
const remoteProperties = DATermRemoteProperties.create({ document, t, errorText: text => i18n.error(text), language: () => i18n.language,
  request: (...args) => request(...args), alive: session => state.sessions.get(session.id) === session && session.running,
  onSaved: session => { if (state.sessions.get(session.id) === session && session.running) refreshFileBrowser(session); },
});
const forwardEditor = new DATermForwarding.Editor($('#ssh-forwards'), $('#add-forward'), key => t(key));
let catalog;
try { catalog = new DATermCatalog.Catalog(localStorage); } catch { catalog = new DATermCatalog.Catalog(); }
try { terminalPreferences = core.terminalPreferences(JSON.parse(localStorage.getItem('daterm.terminal') || '{}') || {}); } catch { terminalPreferences = core.terminalPreferences(); }
document.documentElement.addEventListener('appearancechange', () => {
  if (terminalPreferences.theme === 'system') applyTerminalTheme();
});
const sessionTitle = session => session.customName || `${core.sessionLabel(session.kind, session.host, t)} #${session.sequence}`;
const icons = {
  terminal: '<path d="m5 7 5 5-5 5m8 0h6"/>',
  server: '<rect x="4" y="3" width="16" height="7" rx="2"/><rect x="4" y="14" width="16" height="7" rx="2"/><path d="M8 6.5h.01M8 17.5h.01M12 6.5h5M12 17.5h5"/>',
  key: '<circle cx="8" cy="9" r="4"/><path d="m11 12 9 9m-4-4 3-3m-6 0 3-3"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
  shield: '<path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6z"/><path d="m8 12 3 3 5-6"/>',
  search: '<circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/>',
  folder: '<path d="M3 7V5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/>',
  file: '<path d="M14 3H5v18h14V8zM14 3v6h5"/>',
  grid: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>',
  upload: '<path d="M12 16V3m-5 5 5-5 5 5M4 15v5h16v-5"/>',
  download: '<path d="M12 3v13m-5-5 5 5 5-5M4 15v5h16v-5"/>',
  refresh: '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M6 7a7 7 0 0 1 12-1l2 6M4 12l2 6a7 7 0 0 0 12-1"/>',
  edit: '<path d="m15 4 5 5M4 20l5-1L21 7l-5-5L4 14z"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/>',
  trash: '<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/>',
};

function icon(name) {
  const span = document.createElement('span');
  span.className = 'button-icon';
  // Only static, application-owned SVG paths are inserted as HTML.
  span.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] || icons.terminal}</svg>`;
  return span;
}
function node(tag, className = '', text = '') {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}
function button(label, className, action, iconName) {
  const result = node('button', className);
  result.type = 'button';
  if (iconName) result.append(icon(iconName));
  result.append(document.createTextNode(label));
  result.addEventListener('click', action);
  return result;
}
function send(action, payload = {}, options = {}) {
  return window.DATermBridge.send(action, payload, options);
}
function request(action, payload = {}, onEvent) {
  return window.DATermBridge.request(action, payload, onEvent).catch(error => { throw new Error(i18n.error(error instanceof Error ? error.message : String(error))); });
}
window.nativeEvent = event => {
  if (event.type === 'error') return toast(event.message, true);
  const session = state.sessions.get(event.id);
  if (!session) return;
  if (event.type === 'transfer-info') session.term.write(t('Cây thư mục: {v0} mục; bỏ qua {v1} liên kết.\r\n', { v0:event.entries, v1:event.skipped }));
  if (event.type === 'authentication') queueAuthentication(event);
  if (event.type === 'data') session.term.write(core.decodeTerminal(event.data));
  if (event.type === 'exit') {
    interruptMacros(session);
    if (authenticationSession === session.id) $('#utility-dialog').close();
    session.running = false;
    session.exitCode = event.code;
    if (session.browser) {
      cancelBrowserUploads(session);
      clearTimeout(session.browser.timer);
      session.browser.status = 'closed';
      renderFileBrowser(session);
    }
    const source = state.sessions.get(session.sourceSession);
    if (event.code === 0 && source?.running && source.browser) refreshFileBrowser(source);
    session.term.write(t("\r\n\u001b[90m[Phiên đã kết thúc · exit {v0}]\u001b[0m\r\n", { v0: event.code }));
    if (event.code !== 0 && session.kind !== 'local') session.term.write(t('\x1b[90mKiểm tra kết nối, địa chỉ, tài khoản và phương thức đăng nhập trên server.\x1b[0m\r\n'));
    renderTabs();
    renderSidebar();
    if (state.active === session.id) renderTerminalToolbar(session);
    updateStatus();
  }
};
window.nativeFileDrop = event => {
  const session = state.sessions.get(state.active);
  const browser = session?.browser;
  const transferPanel = document.querySelector('#transfer-manager:not(.hidden)');
  const covered = transferPanel && core.dropInside(event.position, transferPanel.getBoundingClientRect(), state.platform, window.devicePixelRatio);
  const target = event.type !== 'leave' && session?.running && browser && !browser.hidden
    && browser.status === 'ready' && !browser.busy && !document.querySelector('dialog[open]') && !covered
    && core.dropInside(event.position, browser.pane.getBoundingClientRect(), state.platform, window.devicePixelRatio);
  for (const entry of state.sessions.values()) entry.browser?.pane.classList.toggle('drop-target', Boolean(target && entry === session && event.type !== 'drop'));
  if (event.type === 'drop' && target && Array.isArray(event.paths)) queueBrowserUploads(session, event.paths);
};
window.appAction = ({ action }) => {
  if (document.querySelector('dialog[open]')) return;
  if (action === 'newHost') editHost();
  if (action === 'local') openSession('local');
  if (action === 'closeTab' && state.sessions.has(state.active)) closeSession(state.active);
  if (action === 'checkForUpdates' && !$('#check-for-updates').disabled) checkForUpdates();
};

let exitDialogOpen = false;
window.requestAppExit = async () => {
  if (exitDialogOpen) return;
  exitDialogOpen = true;
  try {
    if (document.querySelector('dialog[open]')) { toast(t('Hãy hoàn tất hoặc đóng hộp thoại trước khi thoát.'), true); return; }
    if (![...state.sessions.values()].some(session => session.running) && !state.uploads.size) { await request('quit'); return; }
    const approved = await utilityDialog(t('Thoát DATerm?'), t('Các phiên terminal, SSH và truyền file đang chạy sẽ bị ngắt.'), { acceptLabel: t('Ngắt kết nối và thoát'), cancelLabel: t('Giữ app mở'), danger: true });
    if (approved) await request('quit');
  } finally { exitDialogOpen = false; }
};

let toastTimer;
function toast(message, error = false) {
  $('#toast').textContent = error ? i18n.error(message) : message;
  $('#toast').className = `toast${error ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('#toast').classList.add('hidden'), error ? 7000 : 3500);
}

const updateDialog = $('#update-dialog');
const updateProgress = $('#update-progress');
const updateStatusText = $('#update-status');
updateDialog.addEventListener('cancel', event => event.preventDefault());

async function checkForUpdates() {
  if (document.querySelector('dialog[open]')) return;
  if (state.uploads.size || [...state.sessions.values()].some(session => session.running)) {
    toast(t('Hãy đóng các phiên và chờ truyền file hoàn tất trước khi cập nhật DATerm.'), true);
    return;
  }
  updateStatusText.textContent = t('Đang kiểm tra bản cập nhật…');
  updateProgress.removeAttribute('value');
  updateDialog.showModal();
  let restarting = false;
  try {
    const result = await request('checkForUpdates', {}, ({ stage, version, percent }) => {
      if (stage === 'installing') {
        updateProgress.removeAttribute('value');
        updateStatusText.textContent = t('Đang cài đặt DATerm {v0}. App sẽ tự mở lại.', { v0: version });
      } else if (Number.isInteger(percent)) {
        updateProgress.value = percent;
      } else {
        updateStatusText.textContent = t('Đang tải DATerm {v0}…', { v0: version });
      }
    });
    restarting = result === 'restarting';
    if (result === 'current') toast(t('Bạn đang dùng phiên bản DATerm mới nhất.'));
    if (result === 'unconfigured') toast(t('Bản cài đặt này chưa được cấu hình để tự cập nhật.'), true);
    if (result === 'noPackage') toast(t('Bản phát hành mới chưa có gói cập nhật cho nền tảng này.'));
    if (result === 'packageManager') toast(t('Hãy cập nhật DATerm bằng trình quản lý gói.'));
  } catch (error) {
    toast(error.message, true);
  } finally {
    if (!restarting) updateDialog.close();
  }
}

function saveCatalog() {
  if (!catalog.save()) toast(t('Không thể lưu yêu thích và lịch sử trên máy này.'), true);
}
function favoriteButton(host) {
  const active = catalog.favorites.has(host.id);
  const control = button(active ? '★' : '☆', 'favorite-button', () => {
    catalog.toggleFavorite(host.id); saveCatalog(); renderSidebar();
    if (state.active === 'host' && state.selectedHost === host.id) showHost(host.id);
  });
  control.setAttribute('aria-label', t(active ? 'Bỏ yêu thích {v0}' : 'Yêu thích {v0}', { v0: host.name }));
  control.setAttribute('aria-pressed', String(active));
  control.title = control.getAttribute('aria-label');
  return control;
}
function sidebarHost(host) {
  const row = node('div', 'host-row');
  const item = button('', `host-item${state.selectedHost === host.id ? ' selected' : ''}`, () => showHost(host.id));
  item.title = t('{v0}@{v1}:{v2}\nNhấp đôi để SSH', { v0: host.username, v1: host.hostname, v2: host.port });
  const glyph = node('span', 'host-glyph'); glyph.append(icon('server'));
  const text = node('span', 'host-text');
  text.append(node('strong', '', host.name), node('small', '', `${host.username}@${host.hostname}`));
  item.append(glyph, text);
  if ([...state.sessions.values()].some(session => session.hostID === host.id && session.running)) item.append(node('span', 'host-live'));
  item.addEventListener('dblclick', () => openSession('connect', host.id));
  row.append(item, favoriteButton(host));
  return row;
}
function renderSidebar() {
  $('#host-count').textContent = state.hosts.length;
  const list = $('#host-list'); list.replaceChildren();
  $('#catalog-mode').value = catalog.mode;
  $('#clear-recent').classList.toggle('hidden', catalog.mode !== 'recent' || !catalog.recent.length);
  const filtered = core.filterHosts(catalog.hosts(state.hosts), $('#search').value);
  if (!filtered.length) {
    const message = !state.hosts.length ? 'Workspace của bạn đang trống.\nThêm server để bắt đầu.' : $('#search').value.trim() ? 'Không tìm thấy server.' : catalog.mode === 'favorites' ? 'Bấm ☆ bên cạnh server để thêm vào yêu thích.' : catalog.mode === 'recent' ? 'Chưa mở phiên SSH hoặc SFTP nào.' : 'Không tìm thấy server.';
    const empty = node('div', 'sidebar-empty', t(message));
    if (!state.hosts.length) empty.append(button(t('+ Thêm server'), 'secondary-button', () => editHost()));
    list.append(empty);
  }
  if (catalog.mode === 'recent') {
    list.append(node('p', 'catalog-hint', t('Các phiên vừa mở, kể cả lần kết nối chưa thành công.')));
    for (const host of filtered) list.append(sidebarHost(host));
    return;
  }
  const searching = Boolean($('#search').value.trim());
  function appendBranch(branch, parent) {
    const details = node('details', 'host-group');
    details.open = searching || !catalog.collapsed.has(branch.key);
    const heading = node('summary', 'host-group-label');
    heading.append(icon('folder'), node('span', '', branch.name), node('span', 'group-count', branch.count));
    const manage = button('⋯', 'group-menu', event => { event.preventDefault(); event.stopPropagation(); manageGroup(branch); });
    manage.setAttribute('aria-label', t('Quản lý nhóm {v0}', { v0: branch.name }));
    heading.append(manage);
    details.append(heading);
    for (const host of branch.hosts) details.append(sidebarHost(host));
    for (const child of branch.children) appendBranch(child, details);
    details.addEventListener('toggle', () => {
      if (searching || !details.isConnected) return;
      const wasCollapsed = catalog.collapsed.has(branch.key);
      if (wasCollapsed === !details.open) return;
      details.open ? catalog.collapsed.delete(branch.key) : catalog.collapsed.add(branch.key); saveCatalog();
    });
    parent.append(details);
  }
  for (const branch of DATermCatalog.tree(filtered, t('Chưa phân nhóm'))) appendBranch(branch, list);
}

let groupBusy = false;
async function manageGroup(branch) {
  if (groupBusy || document.querySelector('dialog[open]')) return;
  groupBusy = true;
  try {
    const key = JSON.parse(branch.key), source = key[0] ? key.slice(1).join('/') : '';
    const hosts = DATermCatalog.members(state.hosts, source);
    const content = node('div', 'group-manager');
    const actionLabel = node('label', '', t('Thao tác nhóm'));
    const action = document.createElement('select');
    for (const [value, title] of [['move', 'Đổi tên / di chuyển nhóm'], ['open', 'Mở các kết nối SSH'], ['add', 'Thêm server vào nhóm']]) {
      const option = node('option', '', t(title)); option.value = value; action.append(option);
    }
    actionLabel.append(action);
    const targetLabel = node('label', '', t('Đường dẫn nhóm đích'));
    const target = document.createElement('input'); target.value = source; target.maxLength = 120; target.autocomplete = 'off';
    targetLabel.append(target, node('small', '', t('Dùng / để tạo nhóm con. Để trống để chuyển ra ngoài; nhóm con vẫn được giữ. Nhóm trùng tên sẽ được gộp.')));
    const preview = node('div', 'group-preview'), choices = new Map();
    const update = () => {
      targetLabel.classList.toggle('hidden', action.value === 'open'); preview.replaceChildren(); choices.clear();
      if (action.value === 'add') return;
      let plan;
      try { plan = action.value === 'move' ? DATermCatalog.movePlan(state.hosts, source, target.value) : hosts; }
      catch (error) { preview.append(node('p', 'form-error', t(error.message))); return; }
      for (const [index, host] of plan.entries()) {
        const row = node('label', 'group-preview-row');
        if (action.value === 'open') {
          const check = document.createElement('input'); check.type = 'checkbox'; check.checked = index < 20; choices.set(host.id, check); row.append(check);
        }
        row.append(node('span', '', `${host.name} → ${host.group || t('Chưa phân nhóm')}`)); preview.append(row);
      }
    };
    action.addEventListener('change', update); target.addEventListener('input', update);
    content.append(actionLabel, targetLabel, node('p', 'muted', t('Áp dụng cho toàn bộ nhánh, kể cả server đang bị ẩn bởi tìm kiếm hoặc bộ lọc. Di chuyển chỉ đổi nhóm của cấu hình; phiên đang chạy và mật khẩu đã nhớ vẫn được giữ. Mỗi lần mở tối đa 20 kết nối đã chọn.')), preview);
    update();
    const accepted = await utilityDialog(t('Quản lý nhóm {v0}', { v0: source || t('Chưa phân nhóm') }), t('{v0} server trong nhánh', { v0: hosts.length }), {
      content, acceptLabel: t('Áp dụng'), validate: () => {
        if (action.value === 'open') { const count = [...choices.values()].filter(check => check.checked).length; return count < 1 || count > 20 ? 'Hãy chọn từ 1 đến 20 kết nối.' : ''; }
        if (action.value === 'move') { try { DATermCatalog.movePlan(state.hosts, source, target.value); } catch (error) { return error.message; } }
        return [...target.value].length > 120 || /[\p{Cc}]/u.test(target.value) ? 'Đường dẫn nhóm tối đa 120 ký tự và không có ký tự điều khiển.' : '';
      },
    });
    if (!accepted) return;
    if (action.value === 'add') { editHost(null, DATermCatalog.groupParts(target.value).join('/')); return; }
    if (action.value === 'open') {
      for (const [id, check] of choices) if (check.checked) await openSession('connect', id);
      return;
    }
    const result = await request('moveGroup', { source, destination: target.value, expected: hosts.map(({ id, group }) => ({ id, group })) });
    state.hosts = result.hosts; renderHome(); renderSidebar();
    if (state.active === 'host') showHost(state.selectedHost);
    toast(t('Đã cập nhật nhóm cho {v0} server.', { v0: result.count }));
  } catch (error) { toast(error.message, true); }
  finally { groupBusy = false; }
}

function renderHome() {
  const grid = $('#server-grid'); grid.replaceChildren();
  $('#server-summary').textContent = state.hosts.length ? t("{v0} server được lưu trên máy này", { v0: state.hosts.length }) : t('Chưa có kết nối nào. Thêm server của bạn để bắt đầu.');
  $('#add-host-hero').lastChild.textContent = state.hosts.length ? t(' Thêm server') : t(' Thêm server đầu tiên');
  const entries = [...state.hosts].sort((a, b) => a.name.localeCompare(b.name)).slice(0, 6);
  for (const entry of entries) {
    const card = button('', 'server-card', () => showHost(entry.id));
    const top = node('div', 'server-card-top');
    top.append(icon('server'), node('span', 'card-arrow', '↗'));
    card.append(top, node('strong', '', entry.name), node('small', '', `${entry.username}@${entry.hostname}`));
    grid.append(card);
  }
}

function moveSessionTab(source, target, after) {
  const previous = [...state.sessions.keys()], ids = DATermWorkspace.moveTab(previous, source, target, after);
  if (ids.every((id, index) => id === previous[index])) return;
  state.sessions = new Map(ids.map(id => [id, state.sessions.get(id)]));
  renderWorkspace(); renderTabs(); saveWorkspace();
  $('#tabs').querySelector(`[data-session-id="${source}"]`)?.focus();
}

function bindTabDrag(tab, session) {
  let drag = null, suppressClick = false;
  const clear = () => {
    drag = null;
    for (const item of $('#tabs').querySelectorAll('.tab')) item.classList.remove('tab-drop-before', 'tab-drop-after');
  };
  tab.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || event.target.closest('.tab-close') || document.querySelector('dialog[open]')) return;
    suppressClick = false;
    drag = {pointer:event.pointerId,x:event.clientX,y:event.clientY,moved:false,target:null};
    tab.setPointerCapture(event.pointerId);
  });
  tab.addEventListener('pointermove', event => {
    if (!drag || drag.pointer !== event.pointerId) return;
    if (!drag.moved && Math.hypot(event.clientX-drag.x,event.clientY-drag.y) < 6) return;
    drag.moved = true; event.preventDefault();
    for (const item of $('#tabs').querySelectorAll('.tab')) item.classList.remove('tab-drop-before', 'tab-drop-after');
    const target = document.elementFromPoint(event.clientX,event.clientY)?.closest('[data-session-id]');
    drag.target = null;
    if (!target || target === tab || !state.sessions.has(target.dataset.sessionId)) return;
    const rect = target.getBoundingClientRect();
    drag.target = target.dataset.sessionId; drag.after = event.clientX >= rect.left+rect.width/2;
    target.classList.add(drag.after ? 'tab-drop-after' : 'tab-drop-before');
  });
  tab.addEventListener('pointerup', event => {
    if (!drag || drag.pointer !== event.pointerId) return;
    const finished = drag; suppressClick = finished.moved; clear();
    if (tab.hasPointerCapture(event.pointerId)) tab.releasePointerCapture(event.pointerId);
    if (finished.moved && finished.target && !document.querySelector('dialog[open]') && state.sessions.get(session.id) === session) moveSessionTab(session.id,finished.target,finished.after);
  });
  tab.addEventListener('pointercancel', () => { suppressClick = Boolean(drag?.moved); clear(); });
  tab.addEventListener('lostpointercapture', clear);
  tab.addEventListener('click', event => {
    if (suppressClick) { suppressClick = false; event.preventDefault(); return; }
    activateSession(session.id);
  });
}

function renderTabs() {
  const tabs = $('#tabs'); tabs.replaceChildren();
  const homeTab = button(t('Tổng quan'), `tab${state.active === 'home' || state.active === 'host' ? ' active' : ''}`, showHome, 'grid');
  tabs.append(homeTab);
  for (const session of state.sessions.values()) {
    const tab = node('div', `tab${state.active === session.id ? ' active' : ''}`);
    tab.setAttribute('role', 'tab'); tab.tabIndex = 0;
    tab.setAttribute('aria-selected', String(state.active === session.id));
    tab.append(node('span', `tab-running${session.running ? '' : ' tab-ended'}`), node('span', 'tab-label', session.label));
    tab.title = session.label + '\n' + t('Kéo để sắp xếp tab. Alt + ←/→ để đổi vị trí bằng bàn phím.');
    const close = button(t('×'), 'tab-close', e => { e.stopPropagation(); closeSession(session.id); });
    close.setAttribute('aria-label', t("Đóng {v0}", { v0: session.label }));
    tab.append(close);
    tab.dataset.sessionId = session.id;
    bindTabDrag(tab, session);
    tab.addEventListener('keydown', e => {
      if (e.target !== tab) return;
      if (['Home', 'End'].includes(e.key)) {
        e.preventDefault(); const ids = [...state.sessions.keys()], target = e.key === 'Home' ? ids[0] : ids.at(-1);
        if (e.altKey) moveSessionTab(session.id, target, e.key === 'End');
        else { activateSession(target, false); $('#tabs').querySelector(`[data-session-id="${target}"]`)?.focus(); }
        return;
      }
      if (['ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault(); const ids = [...state.sessions.keys()], from = ids.indexOf(session.id), to = (from + (e.key === 'ArrowLeft' ? -1 : 1) + ids.length) % ids.length;
        if (e.altKey && ids.length > 1) { [ids[from], ids[to]] = [ids[to], ids[from]]; state.sessions = new Map(ids.map(id => [id, state.sessions.get(id)])); renderTabs(); saveWorkspace(); $('#tabs').querySelector(`[data-session-id="${session.id}"]`).focus(); }
        else { activateSession(ids[to], false); $('#tabs').querySelector(`[data-session-id="${ids[to]}"]`).focus(); }
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activateSession(session.id); } });
    tabs.append(tab);
  }
}

function switchView(view) {
  $('#home-view').classList.toggle('hidden', view !== 'home');
  $('#host-view').classList.toggle('hidden', view !== 'host');
  $('#terminal-view').classList.toggle('hidden', view !== 'terminal');
}
function showHome() {
  state.active = 'home'; state.selectedHost = null;
  $('#header-title').textContent = t('Tổng quan');
  switchView('home'); renderHome(); renderTabs(); renderSidebar(); updateStatus();
}
function showHost(id) {
  const host = state.hosts.find(h => h.id === id);
  if (!host) return showHome();
  state.active = 'host'; state.selectedHost = id;
  $('#header-title').textContent = host.name;
  switchView('host');
  const view = $('#host-view'); view.replaceChildren();
  const top = node('div', 'host-details-header');
  const intro = node('div');
  const glyph = node('div', 'host-title-icon'); glyph.append(icon('server'));
  intro.append(glyph, node('span', 'eyebrow accent', host.group || t('SERVER')), node('h1', '', host.name), node('div', 'host-address', `${host.username}@${host.hostname}:${host.port}`));
  const actions = node('div', 'host-top-actions');
  actions.append(favoriteButton(host), button(t('Sửa'), 'secondary-button', () => editHost(host), 'edit'), button(t('Xoá'), 'secondary-button danger-button', () => deleteHost(host)));
  top.append(intro, actions); view.append(top);
  const details = node('div', 'details-grid');
  for (const [label, value] of [[t('Hostname / IP'), host.hostname], [t('Tài khoản & port'), `${host.username} · ${host.port}`], [t('Phương thức đăng nhập'), host.authMethod === 'password' ? t('Mật khẩu') : host.authMethod === 'agent' ? t('SSH agent') : t('SSH key')], [host.authMethod === 'password' ? t('Mật khẩu server') : host.authMethod === 'agent' ? t('SSH agent') : t('Private key trên máy này'), host.authMethod === 'password' ? t('Tự dùng mật khẩu đã nhớ trong kho bảo mật của máy') : host.authMethod === 'agent' ? t('Dùng key đã nạp trong SSH agent của hệ điều hành') : host.keyPath]]) {
    const cell = node('div', 'detail-cell'); cell.append(node('small', '', label), node('strong', '', value)); details.append(cell);
  }
  view.append(details, sshSettingsDescription(host));
  const route = core.hostRoute(state.hosts, host.id);
  if (route.length > 1) view.append(node('p', 'connection-tip', t('Tuyến SSH: {v0}', { v0: route.map(hop => `${hop.name} (${hop.username}@${hop.hostname}:${hop.port})`).join(' → ') })));
  const mainActions = node('div', 'host-main-actions');
  mainActions.append(button(t('Kết nối SSH'), 'primary-button', () => openSession('connect', id), 'terminal'), button(t('SFTP console'), 'secondary-button', () => openSession('sftp', id), 'folder'), button(t('Upload'), 'secondary-button', () => upload(host), 'upload'), button(t('Download'), 'secondary-button', () => download(host), 'download'));
  if (core.sshOptions(host.sshOptions).forwards.length) mainActions.append(button(t('Mở tunnel riêng'), 'secondary-button', () => openSession('tunnel', id), 'lock'));
  view.append(mainActions);
  if (host.authMethod === 'password') view.append(button(t('Quên mật khẩu đã lưu'), 'text-button', async () => {
    try { await request('forgetPassword', { hostID: host.id }); toast(t('Đã xoá mật khẩu đã nhớ. Lần kết nối tiếp theo sẽ hỏi lại.')); }
    catch (error) { toast(error.message, true); }
  }, 'lock'));
  if (host.note) view.append(node('div', 'host-note', host.note));
  const tip = node('div', 'connection-tip'); tip.append(icon('shield'), node('span', '', t('Đối chiếu fingerprint của server qua một kênh đáng tin cậy trước khi xác nhận host key lần đầu.')));
  view.append(tip); renderTabs(); renderSidebar(); updateStatus();
}

function updateAuthenticationFields() {
  const form = $('#host-form');
  const method = form.elements.namedItem('authMethod').value;
  $('#key-fields').classList.toggle('hidden', method !== 'key');
  $('#password-hint').classList.toggle('hidden', method !== 'password');
  $('#password-hint').textContent = t(quickConnecting && !$('#quick-save').checked ? 'Phiên tạm: mật khẩu chỉ dùng cho lần đăng nhập này và không lưu vào kho bảo mật.' : 'Khi kết nối, chọn “Nhớ mật khẩu” trong hộp đăng nhập để lần sau tự đăng nhập. Mật khẩu được giữ trong Keychain / Credential Manager / Secret Service của máy.');
  $('#agent-hint').classList.toggle('hidden', method !== 'agent');
  const key = form.elements.namedItem('keyPath');
  key.required = method === 'key';
  key.disabled = method !== 'key';
}
$('#host-form').elements.namedItem('authMethod').addEventListener('change', updateAuthenticationFields);

function editHost(host = null, group = '') {
  quickConnecting = false;
  $('#quick-save-option').classList.add('hidden');
  $('#host-intro').textContent = t('Lưu kết nối trên máy này. Tự chọn tài khoản và phương thức đăng nhập cho kết nối.');
  $('#host-submit').textContent = t('Lưu server');
  state.editingID = host?.id ?? null;
  const form = $('#host-form'); form.reset();
  const gateways = form.elements.namedItem('jumpHostID'); gateways.replaceChildren();
  const direct = node('option', '', t('Không dùng gateway (kết nối trực tiếp)')); direct.value = ''; gateways.append(direct);
  for (const candidate of [...state.hosts].sort((a, b) => a.name.localeCompare(b.name))) {
    if (candidate.id === host?.id || core.hostRoute(state.hosts, candidate.id).some(hop => hop.id === host?.id)) continue;
    const option = node('option', '', `${candidate.name} · ${candidate.username}@${candidate.hostname}:${candidate.port}`);
    option.value = candidate.id; gateways.append(option);
  }
  const values = host || { name: '', group, hostname: '', port: 22, username: '', keyPath: '', note: '' };
  for (const [key, value] of Object.entries(values)) if (form.elements.namedItem(key)) form.elements.namedItem(key).value = value ?? '';
  setHostSshOptions(form, host?.sshOptions);
  updateAuthenticationFields();
  $('#host-dialog-title').textContent = host ? t('Sửa server') : t('Thêm server');
  $('#host-form-error').textContent = '';
  $('#group-options').replaceChildren(...[...new Set(state.hosts.map(h => h.group).filter(Boolean))].map(group => {
    const option = document.createElement('option'); option.value = group; return option;
  }));
  $('#host-dialog').showModal();
  setTimeout(() => form.elements.namedItem('name').focus(), 20);
}

async function quickConnect() {
  if (document.querySelector('dialog[open]')) return;
  const endpoint = await utilityDialog(t('Kết nối nhanh'), t('Nhập đích SSH rồi kiểm tra cấu hình trước khi kết nối. Không lưu server hoặc mật khẩu nếu chưa chọn lưu cấu hình.'), {
    input: '', label: t('Đích SSH'), validate: value => { try { core.quickConnect(value); return ''; } catch (error) { return error.message; } },
  });
  if (endpoint === null) return;
  const host = core.quickConnect(endpoint); editHost();
  const form = $('#host-form');
  for (const [key, value] of Object.entries(host)) if (form.elements.namedItem(key)) form.elements.namedItem(key).value = value;
  quickConnecting = true; updateAuthenticationFields();
  $('#host-intro').textContent = t('Kiểm tra cấu hình trước khi kết nối. Mặc định chỉ mở phiên tạm; chọn lưu cấu hình nếu muốn dùng lại.');
  $('#host-dialog-title').textContent = t('Kết nối nhanh');
  $('#host-submit').textContent = t('Kết nối');
  $('#quick-save-option').classList.remove('hidden');
}
function sessionHost(id) {
  return state.hosts.find(host => host.id === id) || [...state.sessions.values()].find(session => session.temporary && session.hostID === id)?.host;
}

function setHostSshOptions(form, value) {
  const options = core.sshOptions(value);
  for (const key of ['compression', 'forwardAgent']) form.elements.namedItem(`ssh-${key}`).checked = options[key];
  for (const key of ['aliveInterval', 'aliveCountMax', 'command']) form.elements.namedItem(`ssh-${key}`).value = options[key];
  form.elements.namedItem('ssh-environment').value = options.environment.map(variable => `${variable.name}=${variable.value}`).join('\n');
  forwardEditor.set(options.forwards);
}

function readHostSshOptions(form) {
  const field = key => form.elements.namedItem(`ssh-${key}`);
  return { compression: field('compression').checked, forwardAgent: field('forwardAgent').checked,
    aliveInterval: Number(field('aliveInterval').value), aliveCountMax: Number(field('aliveCountMax').value),
    command: field('command').value, environment: core.parseEnvironment(field('environment').value), forwards: forwardEditor.read() };
}

function sshSettingsDescription(host) {
  const options = core.sshOptions(host.sshOptions), details = node('details', 'ssh-settings-summary');
  details.append(node('summary', '', t('Thiết lập SSH nâng cao')),
    node('p', '', t('Keepalive: {v0} giây · {v1} lần chờ', { v0: options.aliveInterval, v1: options.aliveCountMax })),
    node('p', '', t('Nén dữ liệu: {v0} · Chuyển tiếp agent: {v1}', { v0: options.compression ? t('Bật') : t('Tắt'), v1: options.forwardAgent ? t('Bật') : t('Tắt') })));
  if (options.command) details.append(node('p', '', t('Lệnh khi mở terminal SSH')), node('pre', '', options.command));
  if (options.environment.length) details.append(node('p', '', t('Biến môi trường gửi tới server')), node('pre', '', options.environment.map(variable => `${variable.name}=${variable.value}`).join('\n')));
  if (options.forwards.length) details.append(node('p', '', t('SSH tunnel')), node('pre', '', options.forwards.map(rule => core.forwardSummary(rule, t)).join('\n')));
  return details;
}

async function manageConnections(action) {
  if (connectionsBusy || document.querySelector('dialog[open]')) return;
  connectionsBusy = true;
  for (const selector of ['#import-connections', '#export-connections']) $(selector).disabled = true;
  try {
    if (action === 'export') {
      const accepted = await utilityDialog(t('Xuất kết nối JSON'), t('Xuất cấu hình kết nối, ghi chú, lệnh và biến môi trường dạng văn bản. Kiểm tra trước khi chia sẻ. Mật khẩu trong kho bảo mật và nội dung private key không được xuất.'), { acceptLabel: t('Chọn nơi lưu…') });
      if (!accepted) return;
      const result = await request('exportConnections');
      if (result) toast(t('Đã xuất {v0} kết nối.', { v0: result.count }));
      return;
    }
    const imported = await request('readConnections');
    if (!imported) return;
    if (document.querySelector('dialog[open]')) { toast(t('Hãy đóng hộp thoại đang mở rồi nhập lại.'), true); return; }
    if (!imported.hosts.length) {
      if (imported.warnings?.length) await utilityDialog(t('Không có kết nối có thể nhập'), t('Các host sau chưa thể chuyển sang cấu hình DATerm:'), { content: node('pre', '', imported.warnings.join('\n')), acceptLabel: t('Đóng') });
      else toast(t('File không có kết nối nào.'));
      return;
    }
    const content = node('div', 'connection-preview');
    content.append(node('p', 'muted', imported.fileName));
    if (imported.source === 'openssh') content.append(node('p', '', t('OpenSSH được chuyển thành profile DATerm với một phương thức đăng nhập cố định. Kiểm tra tài khoản, key và gateway; cơ chế thử nhiều phương thức của OpenSSH không được giữ lại.')));
    if (imported.warnings?.length) content.append(node('p', '', t('Các host sau chưa thể chuyển sang cấu hình DATerm:')), node('pre', '', imported.warnings.join('\n')));
    const allLabel = node('label', 'connection-choice');
    const all = document.createElement('input'); all.type = 'checkbox';
    allLabel.append(all, node('span', '', t('Chọn tất cả'))); content.append(allLabel);
    const choices = imported.hosts.map(host => {
      const duplicate = state.hosts.some(existing => existing.hostname.toLowerCase() === host.hostname.toLowerCase() && existing.port === host.port && existing.username === host.username);
      const row = node('div', 'connection-preview-row');
      const label = node('label', 'connection-choice'), input = document.createElement('input');
      input.type = 'checkbox'; input.checked = !duplicate;
      label.append(input, node('strong', '', host.name)); row.append(label);
      row.append(node('p', 'mono', `${host.username}@${host.hostname}:${host.port}`));
      if (host.group) row.append(node('p', 'muted', host.group));
      if (duplicate) row.append(node('p', 'muted', t('Đã có cùng tài khoản và địa chỉ. Chọn để thêm bản sao.')));
      const details = node('details'); details.append(node('summary', '', t('Xem cấu hình')));
      details.append(node('p', '', host.authMethod === 'password' ? t('Mật khẩu') : host.authMethod === 'agent' ? t('SSH agent') : t('SSH key')));
      if (!host.authMethod || host.authMethod === 'key') details.append(node('p', 'mono', host.keyPath));
      if (host.sshOptions) details.append(sshSettingsDescription(host));
      const gateway = imported.hosts.find(candidate => candidate.id === host.jumpHostID);
      if (gateway) details.append(node('p', '', t('SSH gateway: {v0}', { v0: gateway.name })));
      if (host.note) details.append(node('pre', '', host.note));
      row.append(details); content.append(row);
      return { host, input };
    });
    const updateAll = () => {
      const count = choices.filter(choice => choice.input.checked).length;
      all.checked = count === choices.length; all.indeterminate = count > 0 && count < choices.length;
    };
    all.addEventListener('change', () => { for (const { input } of choices) input.checked = all.checked; updateAll(); });
    for (const { input } of choices) input.addEventListener('change', updateAll);
    updateAll();
    for (;;) {
      // A running SSH session can ask for authentication while the save is pending.
      // Preserve that dialog and our draft if the user needs to retry an import.
      let openDialog;
      while ((openDialog = document.querySelector('dialog[open]'))) {
        await new Promise(resolve => openDialog.addEventListener('close', resolve, { once: true }));
      }
      const accepted = await utilityDialog(t('Xem trước kết nối nhập'), t('Chỉ thêm các kết nối được chọn bằng ID mới. Không thay thế server hiện có, không kết nối tự động. Mật khẩu cần nhập lại; kiểm tra đường dẫn private key trên máy này.'), { content, acceptLabel: t('Thêm kết nối đã chọn'), validate: () => {
        const selected = new Set(choices.filter(choice => choice.input.checked).map(choice => choice.host.id));
        if (!selected.size) return 'Hãy chọn ít nhất một kết nối.';
        return choices.some(choice => selected.has(choice.host.id) && choice.host.jumpHostID && !selected.has(choice.host.jumpHostID)) ? 'Hãy chọn cả SSH gateway của các kết nối đã chọn.' : '';
      } });
      if (!accepted) return;
      try {
        const result = await request('importConnections', { hosts: choices.filter(choice => choice.input.checked).map(choice => choice.host) });
        state.hosts = result.hosts; renderHome(); renderSidebar();
        toast(t('Đã nhập {v0} kết nối.', { v0: result.count })); return;
      } catch (error) { toast(error.message, true); }
    }
  } catch (error) { toast(error.message, true); }
  finally {
    connectionsBusy = false;
    for (const selector of ['#import-connections', '#export-connections']) $(selector).disabled = false;
  }
}

$('#host-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const host = Object.fromEntries(new FormData(form));
  try { host.sshOptions = readHostSshOptions(form); }
  catch (error) { $('#host-form-error').textContent = t(error.message); return; }
  for (const key of Object.keys(host)) if (key.startsWith('ssh-')) delete host[key];
  host.keyPath ??= '';
  for (const key of ['name', 'group', 'hostname', 'username', 'keyPath']) host[key] = host[key].trim();
  host.port = Number(host.port); host.id = state.editingID || crypto.randomUUID();
  host.jumpHostID ||= null;
  const error = core.validateHost(host);
  if (error) { $('#host-form-error').textContent = t(error); return; }
  try { core.hostRoute([...state.hosts.filter(old => old.id !== host.id), host], host.id); }
  catch (error) { $('#host-form-error').textContent = t(error.message); return; }
  const submit = form.querySelector('[type=submit]'); submit.disabled = true;
  try {
    if (quickConnecting) {
      const save = $('#quick-save').checked;
      if (save) state.hosts = await request('saveHost', { host });
      $('#host-dialog').close(); renderHome(); renderSidebar();
      await openSession('connect', host.id, save ? {} : { temporaryHost: host });
    } else {
      state.hosts = await request('saveHost', { host });
      $('#host-dialog').close(); renderHome(); showHost(host.id); toast(t('Đã lưu server trên máy này.'));
    }
  } catch (error) { $('#host-form-error').textContent = error.message; }
  finally { submit.disabled = false; }
});

function utilityDialog(title, description, options = {}) {
  return new Promise(resolve => {
    const dialog = $('#utility-dialog'); dialog.replaceChildren();
    const heading = node('div', 'modal-heading');
    const headingText = node('h2', '', title); headingText.id = 'utility-dialog-title'; heading.append(headingText);
    const close = button(t('×'), 'icon-button', () => dialog.close()); close.setAttribute('aria-label', t('Đóng')); heading.append(close);
    dialog.append(heading);
    if (description) dialog.append(node('p', '', description));
    let input, result = null;
    if (options.content) dialog.append(options.content);
    if (options.input !== undefined) {
      const label = node('label', '', options.label || t('Đường dẫn trên server'));
      input = document.createElement('input'); input.type = options.secret ? 'password' : 'text'; input.value = options.input; input.spellcheck = false; input.autocomplete = 'off';
      label.append(input); dialog.append(label);
    }
    const error = node('div', 'form-error'); error.setAttribute('role', 'alert'); dialog.append(error);
    const actions = node('div', 'utility-actions');
    if (!options.hideCancel) actions.append(button(options.cancelLabel || t('Huỷ'), 'secondary-button', () => dialog.close()));
    const accept = () => {
      if (options.validate) { const problem = options.validate(input?.value); if (problem) { error.textContent = t(problem); return; } }
      if (input && (options.secret ? !input.value || /[\r\n\0]/.test(input.value) : !input.value.trim() || /[\x00-\x1f\x7f]/.test(input.value))) { error.textContent = options.secret ? t('Hãy nhập thông tin đăng nhập hợp lệ.') : t('Hãy nhập đường dẫn không có ký tự điều khiển.'); return; }
      result = input ? input.value : true; if (input && options.secret) input.value = ''; dialog.close();
    };
    actions.append(button(options.acceptLabel || t('Tiếp tục'), options.danger ? 'secondary-button danger-button' : 'primary-button', accept));
    if (!options.hideActions) dialog.append(actions);
    // Wait for the close event before callers can reuse this dialog. Otherwise an
    // old close event can resolve a newly opened dialog in a multi-step workflow.
    dialog.addEventListener('close', () => { if (input && options.secret) input.value = ''; resolve(result); }, { once: true });
    dialog.showModal();
    if (input) { input.focus(); input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); accept(); } }); }
  });
}

let authenticationQueue = Promise.resolve();
let authenticationSession = null;
function queueAuthentication(event) {
  const terminal = state.sessions.get(event.id);
  if (terminal) {
    interruptMacros(terminal);
    terminal.pendingAuthentication = (terminal.pendingAuthentication || 0) + 1;
  }
  authenticationQueue = authenticationQueue.then(async () => {
    while (document.querySelector('dialog[open]')) {
      await new Promise(resolve => document.querySelector('dialog[open]').addEventListener('close', resolve, { once: true }));
    }
    const session = state.sessions.get(event.id) || [...state.uploads.values()].map(owner => owner.browser.transfer).find(transfer => transfer?.id === event.id);
    if (!session?.running) return;
    if (state.sessions.has(session.id)) activateSession(session.id);
    authenticationSession = session.id;
    const content = node('div');
    if (event.ambiguous) content.append(node('p', 'muted', t('Prompt không xác định rõ máy nào trong tuyến SSH. Kiểm tra nội dung bên dưới; câu trả lời này chỉ dùng một lần, không tự lấy hoặc lưu vào kho mật khẩu.')));
    const remember = document.createElement('input'); remember.type = 'checkbox'; remember.checked = true;
    if (event.password && event.canRemember !== false) {
      const label = node('label', 'remember-password');
      label.append(remember, document.createTextNode(t('Nhớ mật khẩu trong kho bảo mật của máy')));
      content.append(label, node('small', 'muted', t('Lần kết nối tiếp theo sẽ tự đăng nhập. Có thể xoá bằng “Quên mật khẩu đã lưu”.')));
    }
    if (event.password && event.canRemember === false && !event.ambiguous) content.append(node('p', 'muted', t('Phiên tạm: mật khẩu chỉ dùng cho lần đăng nhập này và không lưu vào kho bảo mật.')));
    try {
      const host = session.host || state.hosts.find(host => host.id === session.hostID);
      const endpoint = event.endpoint || event.route || (host ? `${host.username}@${host.hostname}:${host.port}` : session.label);
      const value = await utilityDialog(event.confirm ? t('Xác minh server SSH') : t('Đăng nhập SSH'), `${endpoint}\n\n${event.prompt}`, {
        ...(event.confirm ? {} : { input: '', secret: true, label: event.password ? t('Mật khẩu') : t('Thông tin xác thực') }),
        content, acceptLabel: event.confirm ? t('Tin cậy server này') : t('Đăng nhập'), cancelLabel: t('Huỷ kết nối'),
      });
      await request('answerAuthentication', { requestID: event.requestID, answer: { value: value === null ? null : event.confirm ? 'yes' : value, remember: event.password && event.canRemember !== false && remember.checked } });
      if (value === null && session.running) await request('close', { id: session.id });
    } catch (error) { if (session.running) toast(error.message, true); }
    finally { authenticationSession = null; }
  }).catch(error => toast(error.message, true)).finally(() => {
    if (terminal) terminal.pendingAuthentication--;
  });
}

async function deleteHost(host) {
  const confirmed = await utilityDialog(t("Xoá {v0}?", { v0: host.name }), t('Chỉ xoá cấu hình kết nối khỏi DATerm. Các tab đang mở vẫn hoạt động.'), { acceptLabel: t('Xoá server'), danger: true });
  if (!confirmed) return;
  try { state.hosts = await request('deleteHost', { id: host.id }); showHome(); toast(t('Đã xoá cấu hình server.')); }
  catch (error) { toast(error.message, true); }
}

async function showPublicKey(keyPath) {
  try {
    const result = await request('publicKey', { keyPath: keyPath || '~/.ssh/id_ed25519' });
    if (!result) return;
    const content = node('div'); content.append(node('div', 'public-path', result.path), node('pre', '', result.key));
    const copy = await utilityDialog(t('Public key trên máy này'), t('Đây là public key có thể gửi cho quản trị viên. Private key vẫn ở trên máy này.'), { content, acceptLabel: t('Copy public key'), cancelLabel: t('Đóng') });
    if (copy) { await request('clipboard', { text: result.key }); toast(t('Đã copy public key.')); }
  } catch (error) { toast(error.message, true); }
}

function createFileBrowser(session) {
  const pane = node('aside', 'sftp-browser');
  pane.setAttribute('aria-label', t('File SFTP · {v0}', { v0: session.label }));
  const navigation = new DATermSftpNavigation.Navigation(sftpPreferences.data.view);
  session.browser = { pane, navigation, selection: new DATermSftpSelection.Selection(), path: '.', entries: [], status: 'waiting', busy: false, showHidden: navigation.view.showHidden, hidden: false, error: '', uploads: [] };
  renderFileBrowser(session);
  return pane;
}

function saveSftpView(session, values) {
  Object.assign(session.browser.navigation.view,values);
  try { sftpPreferences.setView(values); } catch (error) { toast(error.message,true); }
}

function sftpBookmarks(session) {
  return session.temporary ? [...session.browser.navigation.localBookmarks] : sftpPreferences.bookmarks(session.hostID);
}

function toggleSftpBookmark(session, path) {
  try {
    if (session.temporary) {
      const marks = session.browser.navigation.localBookmarks;
      if (!DATermSftpNavigation.validPath(path)) throw Error(t('Chỉ đánh dấu đường dẫn tuyệt đối tối đa 4096 ký tự, không có ký tự điều khiển.'));
      if (marks.has(path)) marks.delete(path);
      else { if (marks.size >= 30) throw Error(t('Tối đa 30 dấu thư mục mỗi server và 500 dấu trong ứng dụng.')); marks.add(path); }
    } else sftpPreferences.toggle(session.hostID,path);
    for (const owner of state.sessions.values()) if (owner.browser && (owner === session || !owner.temporary && owner.hostID === session.hostID)) renderFileBrowser(owner);
    if (session.temporary) toast(t('Dấu thư mục của phiên tạm chỉ giữ đến khi đóng tab.'));
    return true;
  } catch (error) { toast(error.message,true); return false; }
}

async function manageSftpBookmarks(session) {
  if (document.querySelector('dialog[open]')) return;
  if (sftpPreferences.error && !session.temporary) {
    const reset = await utilityDialog(t('Đặt lại tuỳ chọn SFTP?'),t('Dữ liệu tuỳ chọn SFTP không đọc được. Đặt lại sẽ xoá toàn bộ dấu thư mục và đưa sắp xếp, file ẩn, chiều rộng về mặc định. Không xoá file trên server.'),{acceptLabel:t('Đặt lại'),danger:true});
    if (reset) try {
      sftpPreferences.reset();
      for (const owner of state.sessions.values()) if (owner.browser) {
        Object.assign(owner.browser.navigation.view,sftpPreferences.data.view); owner.browser.showHidden = sftpPreferences.data.view.showHidden; renderFileBrowser(owner);
      }
    } catch (error) { toast(error.message,true); }
    return;
  }
  const paths = sftpBookmarks(session), content = node('div','sftp-bookmark-list');
  if (!paths.length) content.append(node('p','muted',t('Chưa có dấu thư mục cho server này.')));
  for (const path of paths) {
    const row = node('div','sftp-bookmark-row'); row.append(node('code','',path));
    const remove = button(t('Bỏ dấu'),'secondary-button',() => { if (toggleSftpBookmark(session,path)) row.remove(); });
    row.append(remove); content.append(row);
  }
  await utilityDialog(t('Quản lý dấu thư mục'),session.temporary ? t('Dấu thư mục của phiên tạm chỉ giữ đến khi đóng tab.') : t('Dấu thư mục lưu trên máy này theo cấu hình server, không có trong file xuất kết nối.'),{content,acceptLabel:t('Đóng'),hideCancel:true});
}

function fileBrowserNavigation(session) {
  const browser = session.browser, navigation = browser.navigation;
  const disabled = browser.busy || browser.status !== 'ready' || !session.running;
  const historyBar = node('div','sftp-navigation');
  for (const [label,text,direction] of [[t('Thư mục trước'),'←',-1],[t('Thư mục tiếp theo'),'→',1]]) {
    const target = navigation.step(direction), control = button(text,'secondary-button',() => { if (target) refreshFileBrowser(session,target.path,target.index); });
    control.setAttribute('aria-label',label); control.title = label; control.disabled = disabled || !target; historyBar.append(control);
  }
  const home = button('⌂','secondary-button',() => refreshFileBrowser(session,'.')); home.title = t('Thư mục home trên server'); home.setAttribute('aria-label',home.title); home.disabled = disabled; historyBar.append(home);
  const history = node('select'); history.setAttribute('aria-label',t('Lịch sử thư mục')); history.disabled = disabled || !navigation.history.length;
  for (let index = navigation.history.length-1; index >= 0; index--) { const option = node('option','',navigation.history[index]); option.value = String(index); history.append(option); }
  history.value = String(navigation.index); history.addEventListener('change',() => { const index = Number(history.value); if (navigation.history[index]) refreshFileBrowser(session,navigation.history[index],index); }); historyBar.append(history);
  const crumbs = node('nav','sftp-breadcrumbs'); crumbs.setAttribute('aria-label',t('Các cấp thư mục SFTP'));
  for (const crumb of DATermSftpNavigation.breadcrumbs(browser.path)) {
    const control = button(crumb.name,'text-button',() => refreshFileBrowser(session,crumb.path)); control.title = crumb.path;
    control.disabled = disabled || crumb.path === browser.path; if (crumb.path === browser.path) control.setAttribute('aria-current','page'); crumbs.append(control);
  }
  const bookmarks = node('div','sftp-bookmarks'), paths = sftpBookmarks(session), marked = paths.includes(browser.path);
  const toggle = button(marked ? '★' : '☆','secondary-button',() => toggleSftpBookmark(session,browser.path));
  toggle.title = marked ? t('Bỏ đánh dấu thư mục này') : t('Đánh dấu thư mục này'); toggle.setAttribute('aria-label',toggle.title); toggle.setAttribute('aria-pressed',String(marked)); toggle.disabled = disabled;
  const select = node('select'); select.setAttribute('aria-label',t('Thư mục đã đánh dấu')); select.disabled = disabled || !paths.length;
  const placeholder = node('option','',t('Thư mục đã đánh dấu')); placeholder.value = ''; select.append(placeholder);
  for (const path of paths) { const option = node('option','',path); option.value = path; select.append(option); }
  select.value = ''; select.addEventListener('change',() => { if (select.value) refreshFileBrowser(session,select.value); });
  const manage = button('⋯','secondary-button',() => manageSftpBookmarks(session)); manage.setAttribute('aria-label',t('Quản lý dấu thư mục')); manage.title = t('Quản lý dấu thư mục'); bookmarks.append(toggle,select,manage);
  const search = node('div','sftp-filter'), filter = node('input'); filter.type = 'search'; filter.value = navigation.filter; filter.placeholder = t('Lọc tên trong thư mục…'); filter.setAttribute('aria-label',t('Lọc tên trong thư mục')); filter.dataset.sftpControl = 'filter'; search.append(filter);
  const applyFilter = () => { navigation.filter = filter.value; browser.resetScroll = true; renderFileBrowser(session); };
  filter.addEventListener('input',(event = {}) => { if (!event.isComposing) applyFilter(); });
  filter.addEventListener('compositionend',applyFilter);
  const controls = node('div','sftp-view-controls'), sort = node('select'); sort.setAttribute('aria-label',t('Sắp xếp file')); sort.dataset.sftpControl = 'sort';
  for (const [value,label] of [['name',t('Tên')],['size',t('Kích thước')],['modified',t('Thời gian sửa')],['kind',t('Loại')]]) { const option = node('option','',label); option.value = value; sort.append(option); }
  sort.value = navigation.view.sort; sort.addEventListener('change',() => { saveSftpView(session,{sort:sort.value}); browser.resetScroll = true; renderFileBrowser(session); });
  const reverse = button(navigation.view.descending ? '↓' : '↑','secondary-button',() => { saveSftpView(session,{descending:!navigation.view.descending}); browser.resetScroll = true; renderFileBrowser(session); });
  reverse.title = navigation.view.descending ? t('Giảm dần') : t('Tăng dần'); reverse.setAttribute('aria-label',reverse.title);
  controls.append(sort,reverse);
  return [historyBar,crumbs,bookmarks,search,controls];
}

function renderFileBrowser(session) {
  const browser = session.browser;
  if (!browser) return;
  const pane = browser.pane;
  const focused = pane.contains(document.activeElement) ? document.activeElement : null;
  const focusName = focused?.dataset.sftpControl;
  const selection = focusName && focused.tagName === 'INPUT' && ['text','search'].includes(focused.type) ? [focused.selectionStart,focused.selectionEnd] : null;
  const scrollTop = pane.querySelector('.sftp-files')?.scrollTop || 0;
  const optionsScrollTop = pane.querySelector('.sftp-options')?.scrollTop || 0;
  const toolbarScrollTop = pane.querySelector('.sftp-toolbar')?.scrollTop || 0;
  browser.disposeResizer?.();
  pane.replaceChildren(); pane.classList.toggle('hidden', browser.hidden);
  const navigation = browser.navigation;
  const visible = DATermSftpNavigation.entries(browser.entries, {...navigation.view,showHidden:browser.showHidden}, navigation.filter, i18n.language);
  browser.selection.reconcile(browser.path,visible);
  const heading = node('div', 'sftp-heading');
  heading.append(icon('folder'), node('strong', '', 'SFTP'), node('span', 'sftp-count', navigation.filter ? t('{v0}/{v1} mục', {v0:visible.length,v1:browser.entries.length}) : t("{v0} mục", { v0:visible.length })));
  if (browser.sudo) heading.append(node('span', 'sftp-count', t('Đang dùng sudo')));
  const options = node('div', 'sftp-options'); options.id = `sftp-options-${session.id}`; options.classList.toggle('hidden', !browser.optionsOpen);
  const more = button('⋯', 'icon-button sftp-options-toggle', () => { browser.optionsOpen = !browser.optionsOpen; renderFileBrowser(session); });
  more.title = t('Tuỳ chọn SFTP'); more.setAttribute('aria-label',more.title); more.setAttribute('aria-expanded',String(Boolean(browser.optionsOpen))); more.setAttribute('aria-controls',options.id); more.dataset.sftpControl = 'options'; heading.append(more);
  const hide = button(t('×'), 'icon-button', () => toggleFileBrowser(session)); hide.setAttribute('aria-label', t('Ẩn khung SFTP')); heading.append(hide);
  const nav = node('form', 'sftp-path');
  const up = button('↑', 'secondary-button', () => refreshFileBrowser(session, core.parentRemotePath(browser.path)));
  up.setAttribute('aria-label', t('Thư mục cha')); up.title = t('Thư mục cha'); up.disabled = browser.busy || browser.status !== 'ready' || !session.running || browser.path === '/';
  const path = node('input'); path.value = browser.pathDraft ?? browser.path; path.setAttribute('aria-label', t('Đường dẫn SFTP')); path.spellcheck = false; path.dataset.sftpControl = 'path';
  path.addEventListener('input', () => { browser.pathDraft = path.value; });
  path.disabled = !session.running;
  nav.addEventListener('submit', event => { event.preventDefault(); refreshFileBrowser(session, path.value.trim() || '.'); });
  const refresh = button('', 'secondary-button sftp-refresh', () => refreshFileBrowser(session), 'refresh'); refresh.disabled = browser.busy || !session.running;
  refresh.title = t('Làm mới'); refresh.setAttribute('aria-label',refresh.title);
  nav.append(up, path, refresh);
  const [historyBar, crumbs, bookmarks, search, viewControls] = fileBrowserNavigation(session);
  const actions = node('div', 'sftp-actions');
  const extraActions = node('div', 'sftp-actions sftp-extra-actions');
  const uploadButton = button(t('Upload'), 'secondary-button', () => uploadToBrowser(session), 'upload');
  uploadButton.disabled = browser.busy || browser.status !== 'ready' || !session.running;
  const uploadFolder = button(t('Upload thư mục'), 'secondary-button', () => uploadFolderToBrowser(session), 'folder');
  uploadFolder.disabled = uploadButton.disabled;
  const newFile = button(t('File mới'), 'secondary-button', () => createRemoteEntry(session, 'file'), 'file');
  const newFolder = button(t('Thư mục mới'), 'secondary-button', () => createRemoteEntry(session, 'directory'), 'folder');
  newFile.disabled = newFolder.disabled = uploadButton.disabled;
  actions.append(uploadButton, newFolder);
  extraActions.append(uploadFolder, newFile);
  const hiddenLabel = node('label', 'sftp-hidden-toggle');
  const hidden = node('input'); hidden.type = 'checkbox'; hidden.checked = browser.showHidden; hidden.dataset.sftpControl = 'show-hidden';
  hidden.addEventListener('change', () => { browser.showHidden = hidden.checked; saveSftpView(session,{showHidden:hidden.checked}); renderFileBrowser(session); });
  hiddenLabel.append(hidden, document.createTextNode(t('Hiện file ẩn')));
  const listing = node('div', 'sftp-files'); listing.setAttribute('role', 'list');
  for (const entry of visible) {
    const row = node('div', 'sftp-file'); row.setAttribute('role', 'listitem');
    const checked = node('input','sftp-entry-selection'); checked.type = 'checkbox'; checked.checked = browser.selection.selected.has(entry.name);
    checked.setAttribute('aria-label',t('Chọn {v0}',{v0:entry.name})); checked.dataset.sftpControl = `select-${encodeURIComponent(entry.name)}`;
    checked.disabled = browser.busy || !session.running || !DATermSftpSelection.eligible(entry);
    checked.addEventListener('click',event => {
      try { browser.selection.set(entry.name,checked.checked,event.shiftKey); } catch (error) { toast(error.message,true); }
      renderFileBrowser(session);
    });
    row.classList.toggle('selected',checked.checked); row.append(checked);
    const remotePath = core.remotePath(browser.path, entry.name);
    const isFolder = entry.kind === 'directory';
    const open = button('', 'sftp-file-name', (event = {}) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey) {
        try { browser.selection.set(entry.name,event.shiftKey || !browser.selection.selected.has(entry.name),event.shiftKey); } catch (error) { toast(error.message,true); }
        renderFileBrowser(session); return;
      }
      if (isFolder || entry.kind === 'symlink') refreshFileBrowser(session, remotePath);
      else downloadFromBrowser(session, remotePath);
    }, isFolder ? 'folder' : 'file');
    open.append(node('span', '', entry.name)); open.title = `${entry.name}${entry.kind === 'symlink' ? t(' · Liên kết (nhấp để mở thư mục)') : ''}`;
    open.disabled = browser.busy || !session.running || entry.kind === 'other' || (entry.kind === 'file' && /[\x00-\x1f\x7f]/.test(remotePath));
    row.append(open, node('small', 'sftp-file-size', isFolder ? '' : entry.kind === 'symlink' ? '↗' : core.fileSize(entry.size)));
    const properties = button('', 'sftp-download icon-button', () => remoteProperties.open(session, browser.path, entry.name), 'info');
    properties.setAttribute('aria-label', t('Thông tin và quyền của {v0}', { v0:entry.name })); properties.title = t('Thông tin và quyền của {v0}', { v0:entry.name });
    properties.disabled = browser.busy || !session.running; row.append(properties);
    if (entry.kind === 'file') {
      const edit = button('', 'sftp-download icon-button', () => remoteEditor.open(session, browser.path, entry.name), 'file');
      edit.setAttribute('aria-label', t('Sửa nội dung {v0}', { v0: entry.name })); edit.title = t('Sửa nội dung {v0}', { v0: entry.name });
      edit.disabled = browser.busy || !session.running; row.append(edit);
    }
    if (entry.kind === 'file' || isFolder) {
      const downloadButton = button('', 'sftp-download icon-button', () => downloadFromBrowser(session, remotePath, isFolder), 'download');
      downloadButton.setAttribute('aria-label', t("Tải về {v0}", { v0: entry.name })); downloadButton.title = t("Tải về {v0}", { v0: entry.name });
      downloadButton.disabled = browser.busy || !session.running || /[\x00-\x1f\x7f]/.test(remotePath);
      row.append(downloadButton);
    }
    const rename = button('', 'sftp-download icon-button', () => changeRemoteEntry(session, entry, 'rename'), 'edit');
    rename.setAttribute('aria-label', t("Đổi tên {v0}", { v0: entry.name })); rename.title = t("Đổi tên {v0}", { v0: entry.name });
    const remove = button('', 'sftp-download icon-button danger-button', () => changeRemoteEntry(session, entry, 'remove'), 'trash');
    remove.setAttribute('aria-label', t("Xoá {v0}", { v0: entry.name })); remove.title = t("Xoá {v0}", { v0: entry.name });
    rename.disabled = remove.disabled = browser.busy || !session.running;
    row.append(rename, remove); listing.append(row);
  }
  const message = node('div', 'sftp-message'); message.setAttribute('role', 'status');
  message.textContent = browser.status === 'closed' ? t('Phiên SSH đã kết thúc.') : browser.busy ? browser.busyLabel || t('Đang đọc thư mục…') : browser.error || (browser.status === 'waiting' ? t('Đang chờ đăng nhập SSH… Hoàn tất hộp đăng nhập hoặc yêu cầu trong terminal.') : listing.childElementCount ? '' : navigation.filter && browser.entries.length ? t('Không có tên khớp bộ lọc trong thư mục này.') : t('Thư mục trống.'));
  message.classList.toggle('error', Boolean(browser.error));
  const consoleButton = button(t('Mở SFTP console ↗'), 'text-button sftp-console', () => openSession('sftp', session.hostID));
  const transfer = node('div', 'sftp-message sftp-transfer', browser.uploading ? t(browser.currentUploadAction === 'download' ? 'Đang tải về: {v0}\n{v1} mục đang chờ' : "Đang upload: {v0}\n{v1} mục đang chờ", { v0: browser.currentUpload, v1: browser.uploads.length }) : browser.transferMessage || '');
  transfer.setAttribute('role', 'status'); transfer.classList.toggle('error', Boolean(browser.transferError));
  const dropHint = node('div', 'sftp-drop-hint', t('Thả file hoặc thư mục để tự upload. Thư mục trùng tên được gộp, file trùng tên bị ghi đè. Không đi theo liên kết tượng trưng.'));
  const dropOverlay = node('div', 'sftp-drop-overlay', t('Thả để upload vào thư mục này'));
  if (browser.failures?.length) transfer.append(button(t('Chi tiết lỗi'), 'text-button', () => utilityDialog(t('Truyền file thất bại'), browser.failures.join('\n\n'), { acceptLabel: t('Đóng') })));
  const resize = node('div','sftp-resizer'); resize.tabIndex = 0; resize.setAttribute('role','separator'); resize.setAttribute('aria-orientation','vertical'); resize.setAttribute('aria-label',t('Đổi chiều rộng khung SFTP'));
  const toolbar = node('div', 'sftp-toolbar'); toolbar.append(nav, search, actions);
  options.append(historyBar, crumbs, bookmarks, viewControls, hiddenLabel, extraActions, dropHint);
  // The root channel needs the Windows private SFTP connection; Unix shares the login's own user.
  if (state.platform === 'windows') {
    const sudoButton = button(browser.sudo ? t('Tắt quyền sudo') : t('Duyệt bằng sudo (root)'), 'secondary-button', () => toggleSftpSudo(session), 'lock');
    sudoButton.disabled = browser.busy || browser.uploading || !session.running;
    options.append(sudoButton);
  }
  options.append(consoleButton);
  pane.append(heading, toolbar, options, fileBrowserSelection(session), message, listing, transfer, dropOverlay, resize);
  options.scrollTop = optionsScrollTop;
  toolbar.scrollTop = toolbarScrollTop;
  listing.scrollTop = browser.resetScroll ? 0 : scrollTop; browser.resetScroll = false;
  browser.disposeResizer = DATermSftpNavigation.resizer({document,handle:resize,pane,width:navigation.view.width,frame:requestAnimationFrame,onResize:fitWorkspace,onSave:width => saveSftpView(session,{width})});
  if (focusName) {
    const replacement = pane.querySelector(`[data-sftp-control="${focusName}"]`);
    if (replacement && !replacement.disabled) { replacement.focus(); if (selection) replacement.setSelectionRange(...selection); }
  }
}

async function refreshFileBrowser(session, path, historyIndex = null) {
  const browser = session.browser;
  if (!session.running || state.sessions.get(session.id) !== session) return;
  if (browser.busy) {
    if (path === undefined) browser.refreshPending = true;
    else browser.pendingNavigation = {path,index:historyIndex};
    return;
  }
  const requestedPath = path ?? browser.path;
  const submittedDraft = browser.pathDraft;
  clearTimeout(browser.timer); browser.busy = true; browser.busyLabel = ''; browser.error = ''; renderFileBrowser(session);
  try {
    const result = await request('sftpList', { id: session.id, path:requestedPath });
    if (state.sessions.get(session.id) !== session || !session.running) return;
    if (result.waiting) {
      browser.status = 'waiting';
      if (!browser.hidden) browser.timer = setTimeout(() => refreshFileBrowser(session, requestedPath, historyIndex), 1000);
    } else {
      browser.resetScroll = browser.path !== result.path;
      browser.path = result.path; browser.entries = result.entries; browser.status = 'ready';
      browser.navigation.commit(result.path,historyIndex);
    }
  } catch (error) { if (state.sessions.get(session.id) === session && session.running) browser.error = error.message; }
  finally {
    browser.busy = false;
    if (path !== undefined && browser.pathDraft === submittedDraft && !browser.pendingNavigation) browser.pathDraft = null;
    if (state.sessions.get(session.id) === session && session.running) {
      resumeFileBrowser(session);
    }
  }
}

function resumeFileBrowser(session, refresh = false) {
  const browser = session.browser;
  if (!session.running || state.sessions.get(session.id) !== session) return;
  renderFileBrowser(session);
  if (browser.pendingNavigation) {
    const next = browser.pendingNavigation; browser.pendingNavigation = null; browser.refreshPending = false;
    refreshFileBrowser(session,next.path,next.index);
  } else if (browser.refreshPending || refresh) { browser.refreshPending = false; refreshFileBrowser(session); }
}

async function toggleSftpSudo(session) {
  const browser = session.browser;
  if (!browser || browser.busy || browser.uploading) return toast(t('SFTP đang bận. Hãy chờ thao tác hiện tại hoàn tất.'), true);
  try {
    if (browser.sudo) {
      await request('sftpSudo', { id: session.id, enable: false });
      browser.sudo = false; toast(t('Đã tắt quyền sudo.'));
    } else {
      const password = await utilityDialog(t('Duyệt file bằng quyền root'), t('Khung SFTP sẽ chạy sudo trên server để đọc và sửa file của root. Nhập mật khẩu sudo của tài khoản đang đăng nhập. Mật khẩu chỉ dùng cho phiên này và không được lưu.'), { input: '', secret: true, label: t('Mật khẩu sudo'), acceptLabel: t('Bật sudo') });
      if (password === null || state.sessions.get(session.id) !== session || !session.running) return;
      browser.busy = true; browser.busyLabel = t('Đang bật quyền sudo…'); renderFileBrowser(session);
      try { await request('sftpSudo', { id: session.id, enable: true, password }); } finally { browser.busy = false; }
      browser.sudo = true; toast(t('Đã bật quyền sudo cho khung SFTP.'));
    }
  } catch (error) { browser.busy = false; toast(error.message, true); }
  if (state.sessions.get(session.id) === session && session.running) refreshFileBrowser(session, browser.path);
}

function toggleFileBrowser(session) {
  if (!session.browser) return;
  session.browser.hidden = !session.browser.hidden;
  if (session.browser.hidden) clearTimeout(session.browser.timer);
  renderFileBrowser(session);
  if (!session.browser.hidden && session.browser.status === 'waiting') refreshFileBrowser(session);
  requestAnimationFrame(() => session.fit.fit());
}

async function uploadToBrowser(session) {
  try {
    const locals = await request('chooseUploads');
    if (locals?.length && session.running && state.sessions.get(session.id) === session) queueBrowserUploads(session, locals.map(local => local.path));
  } catch (error) { toast(error.message, true); }
}

async function uploadFolderToBrowser(session) {
  try {
    const local = await request('chooseUploadFolder');
    if (local && session.running && state.sessions.get(session.id) === session) queueBrowserUploads(session, [local.path]);
  } catch (error) { toast(error.message, true); }
}

async function createRemoteEntry(session, kind) {
  const browser = session.browser, path = browser.path;
  const title = kind === 'directory' ? t('Tạo thư mục mới') : t('Tạo file mới');
  const name = await utilityDialog(title, t('Trong: {v0}', { v0: path }), { input: '', label: kind === 'directory' ? t('Tên thư mục') : t('Tên file'), acceptLabel: t('Tạo'), validate: core.validateEntryName });
  if (name === null || !session.running || !state.sessions.has(session.id)) return;
  browser.busy = true; browser.busyLabel = t('Đang tạo…'); browser.error = ''; renderFileBrowser(session);
  try {
    await request('sftpCreate', { id: session.id, path, name, kind });
    if (name.startsWith('.')) browser.showHidden = true;
    toast(t("Đã tạo {v0}", { v0: core.remotePath(path, name) }));
  } catch (error) { browser.error = error.message; toast(error.message, true); }
  finally {
    browser.busy = false; browser.busyLabel = '';
    resumeFileBrowser(session,!browser.error);
  }
}

async function changeRemoteEntry(session, entry, operation) {
  const browser = session.browser, path = browser.path;
  const rename = operation === 'rename';
  const value = await utilityDialog(rename ? t('Đổi tên') : t("Xoá {v0}?", { v0: entry.name }), rename ? t('Trong: {v0}', { v0: path }) : t("Đích: {v0}\n{v1}\nKhông thể hoàn tác.", { v0: core.remotePath(path, entry.name), v1: entry.kind === 'directory' ? t('Thư mục và toàn bộ nội dung bên trong sẽ bị xoá.') : t('File sẽ bị xoá.') }), rename
    ? { input: entry.name, label: t('Tên mới'), acceptLabel: t('Đổi tên'), validate: core.validateEntryName }
    : { acceptLabel: t('Xoá'), danger: true });
  if (value === null || !session.running || !state.sessions.has(session.id) || (rename && value === entry.name)) return;
  browser.busy = true; browser.busyLabel = rename ? t('Đang đổi tên…') : t('Đang xoá…'); browser.error = ''; renderFileBrowser(session);
  try {
    await request(rename ? 'sftpRename' : 'sftpRemove', { id: session.id, path, name: entry.name, newName: rename ? value : undefined, kind: entry.kind });
    if (rename && value.startsWith('.')) browser.showHidden = true;
    toast(rename ? t('Đã đổi tên.') : t('Đã xoá.'));
  } catch (error) { browser.error = error.message; toast(error.message, true); }
  finally {
    browser.busy = false; browser.busyLabel = '';
    resumeFileBrowser(session,!browser.error);
  }
}

function queueBrowserUploads(session, paths) {
  const browser = session.browser;
  if (!uploadOwnerAlive(session)) return;
  if (browser.busy) return toast(t('SFTP đang bận. Hãy chờ thao tác hiện tại hoàn tất rồi chọn file lại.'),true);
  if (paths.length + browser.uploads.length > 1000) return toast(t('Mỗi hàng đợi hỗ trợ tối đa 1000 mục.'), true);
  // Capture the destination now; later navigation or tab changes cannot redirect a queued file.
  for (const localPath of paths) {
    if (typeof localPath !== 'string') continue;
    const name = core.localFileName(localPath, state.platform);
    browser.uploads.push({ localPath, remotePath: core.remotePath(browser.path, name), name });
  }
  trackBrowserTransfers(session);
  if (!browser.uploading && browser.uploads.length) processBrowserUploads(session);
}

// RAM-only history: retain all live work and at most 500 finished attempts.
function trackBrowserTransfers(session) {
  state.transferHistory ||= [];
  for (const file of session.browser.uploads) {
    if (file.job) continue;
    const job = { id:String(state.transferSequence = (state.transferSequence || 0) + 1), owner:session, file:{...file}, status:'queued', log:'', skipped:0 };
    file.job = job; state.transferHistory.push(job);
  }
  trimTransferHistory(); renderTransferManager();
}

function trimTransferHistory() {
  let completed = state.transferHistory.filter(job => !['queued','running'].includes(job.status)).length;
  state.transferHistory = state.transferHistory.filter(job => ['queued','running'].includes(job.status) || completed-- <= 500);
}

function cancelTransferJob(job) {
  const browser = job.owner.browser;
  if (job.status === 'queued') {
    browser.uploads = browser.uploads.filter(file => file.job !== job);
    job.status = 'cancelled'; browser.cancelledTransfers = (browser.cancelledTransfers || 0) + 1;
  } else if (job.status === 'running' && browser.transfer?.job === job && !browser.transfer.cancelled) {
    browser.cancelledTransfers = (browser.cancelledTransfers || 0) + 1;
    browser.transfer.cancelled = true; send('close',{id:browser.transfer.id}); browser.transfer.finish(-1);
  }
  renderTransferManager();
}

async function retryTransferJob(job) {
  if (!['failed','cancelled'].includes(job.status) || job.retrying || !uploadOwnerAlive(job.owner) || job.owner.browser.busy || document.querySelector('dialog[open]')) return;
  job.retrying = true; renderTransferManager();
  try {
    const file = job.file;
    const details = [job.owner.host?.name || job.owner.label || job.owner.hostID, file.localPath || file.downloadPath || file.downloadDirectory, file.remotePath].join('\n');
    if (!await utilityDialog(t('Thử lại truyền file'), details + '\n\n' + t('Thử lại từ đầu với đường dẫn đã chọn. Gộp thư mục và ghi đè file trùng tên; dữ liệu nguồn có thể đã thay đổi.'), {acceptLabel:t('Thử lại')})) return;
    if (!uploadOwnerAlive(job.owner) || job.owner.browser.busy) return;
    if (job.owner.browser.uploads.length >= 1000) return toast(t('Mỗi hàng đợi hỗ trợ tối đa 1000 mục.'),true);
    job.owner.browser.uploads.push({...file});
    trackBrowserTransfers(job.owner);
    if (!job.owner.browser.uploading) processBrowserUploads(job.owner);
  } finally { job.retrying = false; renderTransferManager(); }
}

function transferProgressText(progress) {
  const number = new Intl.NumberFormat(i18n.language);
  return t('{v0} / {v1} byte · {v2}% · {v3}/s',{
    v0:number.format(BigInt(progress.completed)),v1:number.format(BigInt(progress.total)),
    v2:number.format(progress.percent),v3:core.fileSize(Math.round(progress.bytesPerSecond))
  });
}

function updateTransferProgressView(job) {
  if ($('#transfer-manager').classList.contains('hidden')) return;
  const row = [...$('#transfer-list').children].find(element => element.dataset.transferID === job.id);
  const meter = row?.querySelector('progress');
  if (!meter) return renderTransferManager();
  meter.value = job.progress.percent; row.querySelector('.transfer-progress-text').textContent = transferProgressText(job.progress);
  if (job.status === 'running' && job.progress.completed === job.progress.total && !row.querySelector('.transfer-finalizing')) row.append(node('small','muted transfer-finalizing',t('Đang hoàn tất truyền file…')));
}

function renderTransferManager() {
  const panel = $('#transfer-manager');
  if (!panel || panel.classList.contains('hidden')) return;
  const list = $('#transfer-list'), scroll = list.scrollTop, focused = document.activeElement?.dataset?.transferControl;
  const expanded = new Set([...list.querySelectorAll('details[open]')].map(element => element.dataset.job));
  list.replaceChildren();
  const statuses = {queued:t('Đang chờ'),running:t('Đang truyền'),succeeded:t('Hoàn tất'),failed:t('Thất bại'),cancelled:t('Đã huỷ')};
  const history = state.transferHistory || [];
  if (!history.length) list.append(node('p','muted',t('Chưa có lượt truyền file.')));
  for (const job of [...history].reverse()) {
    const row = node('article','transfer-record'), file = job.file; row.dataset.transferID = job.id;
    row.append(node('strong','',file.name), node('span','transfer-record-status',`${file.action === 'download' ? t('Download') : t('Upload')} · ${statuses[job.status]}`));
    row.append(node('div','muted',job.owner.host?.name || job.owner.label || job.owner.hostID));
    row.append(node('pre','transfer-paths',[file.localPath || file.downloadPath || file.downloadDirectory, file.remotePath].join('\n')));
    if (job.progress) {
      const progress = job.progress, meter = node('progress','transfer-progress'); meter.max = 100; meter.value = progress.percent;
      meter.setAttribute('aria-label',t('Tiến độ truyền file'));
      row.append(meter,node('div','transfer-progress-text',transferProgressText(progress)));
      if (job.status === 'running' && progress.completed === progress.total) row.append(node('small','muted transfer-finalizing',t('Đang hoàn tất truyền file…')));
    }
    if (job.skipped) row.append(node('small','',t(' Bỏ qua {v0} liên kết tượng trưng.',{v0:job.skipped})));
    if (job.log && job.status === 'failed') { const details = node('details'); details.dataset.job = job.id; details.open = expanded.has(job.id); details.append(node('summary','',t('Chi tiết lỗi')),node('pre','',job.log)); row.append(details); }
    if (['queued','running'].includes(job.status)) {
      const stop = button(t('Dừng'),'secondary-button',()=>cancelTransferJob(job)); stop.dataset.transferControl = `stop-${job.id}`; stop.disabled = Boolean(job.owner.browser.transfer?.job === job && job.owner.browser.transfer.cancelled); row.append(stop);
    } else if (['failed','cancelled'].includes(job.status)) {
      const retry = button(t('Thử lại'),'secondary-button',()=>retryTransferJob(job)); retry.dataset.transferControl = `retry-${job.id}`; retry.disabled = Boolean(job.retrying || !uploadOwnerAlive(job.owner) || job.owner.browser.busy); row.append(retry);
      if (!uploadOwnerAlive(job.owner)) row.append(node('small','muted',t('Phiên SSH đã kết thúc. Kết nối lại để truyền file.')));
    }
    list.append(row);
  }
  list.scrollTop = scroll;
  if (focused) [...list.querySelectorAll('[data-transfer-control]')].find(element => element.dataset.transferControl === focused)?.focus({preventScroll:true});
}

function cancelBrowserUploads(session) {
  const browser = session.browser, transfer = browser.transfer;
  if (browser.uploading) browser.cancelledTransfers = (browser.cancelledTransfers || 0) + browser.uploads.length + (transfer && !transfer.cancelled ? 1 : 0);
  for (const file of browser.uploads) if (file.job) file.job.status = 'cancelled';
  browser.uploads = [];
  renderTransferManager();
  if (transfer) { transfer.cancelled = true; send('close', { id: transfer.id }); transfer.finish(-1); }
}

function uploadOwnerAlive(session) {
  return session.running && (session.detached || state.sessions.get(session.id) === session);
}

async function uploadBrowserFile(session, file) {
  const id = crypto.randomUUID(), decoder = new TextDecoder();
  let finish, log = '', skipped = 0;
  const completion = new Promise(resolve => { finish = resolve; });
  const transfer = { id, finish, job:file.job, running: true, hostID: session.hostID, label: session.host?.name };
  session.browser.transfer = transfer;
  try {
    const started = await request(file.action || 'upload', { id, background:true, hostID: session.hostID, sourceSession: session.detached ? undefined : session.id, localPath: file.localPath, remotePath: file.remotePath, ...(file.action === 'download' ? {...(file.downloadPath ? {downloadPath:file.downloadPath} : {downloadDirectory:file.downloadDirectory}),recursive:file.recursive} : {}) }, event => {
      if (event.type === 'data') log = (log + decoder.decode(core.decodeTerminal(event.data), { stream: true })).slice(-8192);
      if (event.type === 'exit') finish(event.code);
      if (event.type === 'error') { log += event.message; toast(event.message, true); }
      if (event.type === 'authentication') queueAuthentication(event);
      if (event.type === 'transfer-info') skipped = event.skipped;
      if (event.type === 'transfer-progress' && file.job && !transfer.cancelled && transfer.running) {
        const previous = file.job.progress; file.job.progress = DATermTransferProgress.update(previous,event);
        if (file.job.progress !== previous) updateTransferProgressView(file.job);
      }
    });
    if (!started || transfer.cancelled || !uploadOwnerAlive(session)) { send('close', { id }); finish(-1); }
  } catch (error) { log = error.message; finish(-1); }
  const code = await completion;
  transfer.running = false;
  if (authenticationSession === id) $('#utility-dialog').close();
  session.browser.transfer = null;
  return { code, skipped, cancelled:Boolean(transfer.cancelled), log: log.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '') };
}

async function processBrowserUploads(session) {
  const browser = session.browser;
  browser.uploading = true; browser.transferError = false; browser.failures = []; browser.cancelledTransfers = 0;
  trackBrowserTransfers(session);
  state.uploads.set(session.id, session); updateStatus();
  let succeeded = 0, failed = 0, skipped = 0, downloaded = 0, downloadFailed = 0, hasDownloads = false;
  while (uploadOwnerAlive(session) && browser.uploads.length) {
    const file = browser.uploads.shift(); browser.currentUpload = file.name; browser.currentUploadAction = file.action || 'upload'; hasDownloads ||= file.action === 'download';
    file.job.status = 'running'; renderTransferManager();
    if (!session.detached) renderFileBrowser(session);
    const result = await uploadBrowserFile(session, file);
    Object.assign(file.job,{status:result.cancelled ? 'cancelled' : result.code === 0 ? 'succeeded' : 'failed', log:result.code === 0 ? '' : result.log, skipped:result.skipped});
    trimTransferHistory(); renderTransferManager();
    skipped += result.skipped;
    if (result.cancelled) continue;
    if (result.code === 0) { if (file.action === 'download') downloaded++; else succeeded++; }
    else { if (file.action === 'download') downloadFailed++; else failed++; browser.failures.push(`${file.name}\n${result.log || t('Truyền file bị ngắt.')}`); browser.failures = browser.failures.slice(-10); }
  }
  for (const file of browser.uploads) if (file.job) file.job.status = 'cancelled';
  browser.uploads = []; browser.uploading = false;
  trimTransferHistory(); renderTransferManager();
  state.uploads.delete(session.id); updateStatus();
  browser.transferError = failed + downloadFailed > 0;
  browser.transferSummary = { succeeded, failed, skipped, downloaded, downloadFailed, hasDownloads, cancelled:browser.cancelledTransfers };
  browser.transferMessage = uploadSummary(browser.transferSummary);
  if (uploadOwnerAlive(session)) {
    if (!session.detached) { renderFileBrowser(session); refreshFileBrowser(session); }
    toast(browser.transferMessage, failed + downloadFailed > 0);
    if (session.detached && failed + downloadFailed) { state.uploadErrors = [...state.uploadErrors, ...browser.failures].slice(-10); updateStatus(); }
  }
}

function fileBrowserSelection(session) {
  const browser = session.browser, selection = browser.selection, entries = selection.snapshot();
  const bar = node('div','sftp-selection-controls');
  const unavailable = browser.busy || browser.status !== 'ready' || !session.running;
  const label = node('label','sftp-select-all'), all = node('input'); all.type = 'checkbox';
  all.checked = selection.visible.length > 0 && entries.length === selection.visible.length; all.indeterminate = entries.length > 0 && !all.checked;
  all.setAttribute('aria-label',t('Chọn tất cả mục đang hiển thị')); all.disabled = unavailable || !selection.visible.length; all.dataset.sftpControl = 'select-all';
  all.addEventListener('change',() => { try { selection.all(all.checked); } catch (error) { toast(error.message,true); } renderFileBrowser(session); });
  label.append(all,node('span','',t('Đã chọn {v0}',{v0:entries.length}))); bar.append(label);
  if (entries.length) {
    const clear = button(t('Bỏ chọn'),'text-button',() => { selection.clear(); renderFileBrowser(session); }); clear.disabled = browser.busy; bar.append(clear);
    const download = button(t('Tải mục đã chọn'),'secondary-button',() => actOnSftpSelection(session,'download'),'download');
    download.disabled = unavailable || entries.some(entry => entry.kind === 'symlink');
    download.title = t('Tải nhóm hỗ trợ file thường và thư mục thật. Bỏ chọn liên kết tượng trưng trước khi tải.');
    const remove = button(t('Xoá mục đã chọn'),'secondary-button danger-button',() => actOnSftpSelection(session,'remove'),'trash'); remove.disabled = unavailable || browser.uploading;
    bar.append(download,remove);
  }
  if (browser.batchOperation) {
    const operation = browser.batchOperation;
    bar.append(node('div','sftp-batch-status',t('Đang xoá {v0}/{v1}: {v2}',{v0:operation.index,v1:operation.total,v2:operation.name || ''})));
    const stop = button(operation.cancelled ? t('Đang dừng…') : t('Dừng sau mục hiện tại'),'secondary-button',() => { operation.cancelled = true; renderFileBrowser(session); }); stop.disabled = operation.cancelled; bar.append(stop);
  } else if (browser.batchSummary) {
    const result = browser.batchSummary;
    const status = node('div','sftp-batch-status',t('Đã xoá {v0} · lỗi {v1} · chưa xử lý {v2}',{v0:result.succeeded,v1:result.failed,v2:result.pending})); status.setAttribute('role','status'); bar.append(status);
    if (browser.batchFailures?.length) bar.append(button(t('Chi tiết lỗi'),'text-button',() => utilityDialog(t('Xoá theo nhóm'),browser.batchFailures.join('\n\n'),{acceptLabel:t('Đóng')})));
  }
  if (browser.uploading) bar.append(button(t('Dừng truyền file'),'secondary-button',() => cancelBrowserUploads(session)));
  return bar;
}

async function actOnSftpSelection(session, action) {
  const browser = session.browser;
  if (!['download','remove'].includes(action) || !session.running || state.sessions.get(session.id) !== session || browser.busy || browser.selectionReview || document.querySelector('dialog[open]')) return;
  const entries = browser.selection.snapshot(), path = browser.path;
  if (!entries.length || action === 'remove' && browser.uploading || action === 'download' && entries.some(entry => entry.kind === 'symlink')) return;
  browser.selectionReview = true;
  try {
    const content = node('div','sftp-batch-review');
    for (const entry of entries) content.append(node('code','',core.remotePath(path,entry.name)));
    const approved = await utilityDialog(action === 'remove' ? t('Xoá {v0} mục đã chọn?',{v0:entries.length}) : t('Tải {v0} mục đã chọn?',{v0:entries.length}),action === 'remove'
      ? t('Xoá các mục trong danh sách và toàn bộ nội dung thư mục. Không thể hoàn tác. Từng mục được xử lý lần lượt; lỗi có thể để lại thư mục đã xoá một phần. Dừng chỉ ngăn các mục tiếp theo.')
      : t('Chọn một thư mục trên máy để tải toàn bộ danh sách. Gộp thư mục trùng tên, ghi đè file trùng tên, giữ tên nguồn. Không đi theo liên kết; file tải một phần được giữ nếu ngắt.'),{content,acceptLabel:action === 'remove' ? t('Xoá danh sách này') : t('Chọn nơi lưu…'),danger:action === 'remove'});
    if (!approved || !uploadOwnerAlive(session)) return;
    if (action === 'download') {
      const directory = await request('chooseDownloadDirectory');
      if (!directory || !uploadOwnerAlive(session)) return;
      queueBrowserDownloads(session,entries.map(entry => ({name:entry.name,remotePath:core.remotePath(path,entry.name),downloadDirectory:directory.path,recursive:entry.kind === 'directory'})));
      return;
    }
    const operation = {index:0,total:entries.length,cancelled:false}; browser.batchOperation = operation;
    browser.busy = true; browser.error = ''; browser.batchFailures = []; let succeeded = 0, failed = 0;
    try {
      for (const entry of entries) {
        if (operation.cancelled || !uploadOwnerAlive(session)) break;
        operation.index++; operation.name = entry.name; browser.busyLabel = t('Đang xoá…'); renderFileBrowser(session);
        try {
          await request('sftpRemove',{id:session.id,path,name:entry.name,kind:entry.kind}); succeeded++;
          if (browser.selection.path === path) browser.selection.selected.delete(entry.name);
        } catch (error) { failed++; browser.batchFailures.push(`${entry.name}\n${error.message}`); browser.batchFailures = browser.batchFailures.slice(-10); }
      }
    } finally {
      browser.batchOperation = null; browser.busy = false; browser.busyLabel = '';
      browser.batchSummary = {succeeded,failed,pending:entries.length-succeeded-failed};
      resumeFileBrowser(session,true);
    }
  } catch (error) { toast(error.message,true); }
  finally { browser.selectionReview = false; }
}

function queueBrowserDownloads(session, files) {
  if (!uploadOwnerAlive(session)) return false;
  const browser = session.browser;
  if (files.length + browser.uploads.length > 1000) { toast(t('Mỗi hàng đợi hỗ trợ tối đa 1000 mục.'),true); return false; }
  browser.uploads.push(...files.map(file => ({...file,action:'download'})));
  trackBrowserTransfers(session);
  if (!browser.uploading && browser.uploads.length) processBrowserUploads(session);
  return true;
}

async function downloadFromBrowser(session, remotePath, recursive = false) {
  const browser = session.browser;
  if (!uploadOwnerAlive(session) || browser.downloadChoosing || browser.busy || document.querySelector('dialog[open]')) return;
  browser.downloadChoosing = true;
  try {
    if (recursive && !await utilityDialog(t('Tải thư mục'), t('Tải {v0} vào thư mục trên máy này. Gộp thư mục trùng tên và ghi đè file trùng tên. Không đi theo liên kết tượng trưng; file đã tải một phần được giữ lại nếu lỗi hoặc ngắt phiên.', { v0:remotePath }), { acceptLabel:t('Chọn nơi lưu…') })) return;
    if (!uploadOwnerAlive(session)) return;
    const name = remotePath.slice(remotePath.lastIndexOf('/') + 1);
    const chosen = await request(recursive ? 'chooseDownloadDirectory' : 'chooseDownloadFile',recursive ? {} : {name});
    if (!chosen || !uploadOwnerAlive(session)) return;
    queueBrowserDownloads(session,[{name,remotePath,recursive,...(recursive ? {downloadDirectory:chosen.path} : {downloadPath:chosen.path})}]);
  } catch (error) { toast(error.message,true); }
  finally { browser.downloadChoosing = false; }
}

function setTerminalSurfaceColors(surface, palette) {
  surface.style.setProperty('--terminal-surface-bg', palette.background);
  surface.style.setProperty('--terminal-surface-text', palette.foreground);
}

function createTerminal(session) {
  const panel = node('div', 'session-workspace'); panel.id = `panel-${session.id}`;
  $('#terminal-panels').append(panel);
  if (session.kind === 'connect' && state.sftpBrowser) panel.append(createFileBrowser(session));
  const tile = node('section', 'terminal-tile hidden');
  const heading = node('div', 'terminal-tile-heading');
  tile.append(heading, panel); $('#terminal-panels').append(tile);
  tile.addEventListener('pointerdown', event => { if (!event.target.closest('select, button') && state.active !== session.id) activateSession(session.id, false); });
  tile.addEventListener('focusin', event => { if (!event.target.closest('select, button') && state.active !== session.id) activateSession(session.id, false); });
  const surface = node('div', 'terminal-surface'); panel.append(surface);
  const terminalHost = node('div', 'terminal-host'); surface.append(terminalHost);
  const { theme, ...options } = terminalPreferences;
  const palette = core.terminalTheme(theme, appearance.isDark);
  const term = new Terminal({
    cursorStyle: 'bar', fontFamily: '"SF Mono", Menlo, monospace', lineHeight: 1.32,
    ...options, allowProposedApi: false, macOptionIsMeta: true, theme: palette, disableStdin: session.kind === 'tunnel',
  });
  const fit = new FitAddon.FitAddon(); term.loadAddon(fit); term.open(terminalHost);
  session.term = term; session.fit = fit; session.panel = tile; session.heading = heading;
  createTerminalSearch(session, tile, panel);
  setTerminalSurfaceColors(surface, palette);
  term.onData(data => { if (session.running && session.kind !== 'tunnel') { captureMacroInput(session, data); send('input', { id: session.id, data }); } });
  term.onResize(({ cols, rows }) => { if (session.running) send('resize', { id: session.id, cols, rows }); updateStatus(); });
  term.attachCustomKeyEventHandler(event => {
    if (event.type !== 'keydown') return true;
    const key = event.key.toLowerCase();
    const modifier = state.platform === 'macos' ? event.metaKey : event.ctrlKey && event.shiftKey;
    const windowsPaste = state.platform === 'windows' && event.ctrlKey && key === 'v';
    if (!modifier && !windowsPaste) return true;
    if (key === 'f') { event.preventDefault(); showTerminalSearch(session); return false; }
    if (key === 'c' && term.hasSelection()) { event.preventDefault(); request('clipboard', { text: term.getSelection() }).catch(error => toast(error.message, true)); return false; }
    if (key === 'v') {
      event.preventDefault();
      request('paste').then(text => { if (text && session.running) term.paste(text); }).catch(error => toast(error.message, true)); return false;
    }
    if (['k', 'n', 't', 'w'].includes(key)) return false;
    if (key === '+' || key === '=' || key === '-') {
      event.preventDefault(); term.options.fontSize = Math.min(24, Math.max(9, term.options.fontSize + (key === '-' ? -1 : 1))); fit.fit(); return false;
    }
    return true;
  });
}

async function openSession(kind, hostID = null, extra = {}) {
  const host = extra.temporaryHost || sessionHost(hostID);
  const temporary = Boolean(host && !state.hosts.some(saved => saved.id === host.id));
  if (kind !== 'local' && !host) return toast(t('Server đã bị xoá. Hãy thêm lại cấu hình để kết nối.'), true);
  const session = { id: crypto.randomUUID(), kind, hostID, host: host ? { ...host } : null, temporary, sequence: ++sessionSequence, label: '', running: true, exitCode: null, sourceSession: extra.sourceSession };
  session.customName = extra.customName || ''; session.label = sessionTitle(session);
  state.sessions.set(session.id, session); createTerminal(session);
  activateSession(session.id);
  session.term.write(`\x1b[32mDATerm\x1b[0m \x1b[90m/ ${kind === 'local' ? t('Local terminal') : host.authMethod === 'password' ? temporary ? t('OpenSSH · Phiên tạm, nhập mật khẩu khi được hỏi') : t('OpenSSH · Mật khẩu (tự dùng mật khẩu đã nhớ, hoặc mở hộp đăng nhập)') : host.authMethod === 'agent' ? t('OpenSSH · SSH agent') : 'OpenSSH · SSH key'}\x1b[0m\r\n\r\n`);
  if (kind === 'tunnel') session.term.write(t('Tunnel chạy không mở shell. Kiểm tra thông báo xác thực hoặc lỗi cổng bên dưới. Ngắt phiên để đóng tunnel.\r\n'));
  if (host && ['connect','tunnel'].includes(kind) && core.sshOptions(host.sshOptions).forwards.length) session.term.write(core.sshOptions(host.sshOptions).forwards.map(rule => core.forwardSummary(rule,t)).join('\r\n') + '\r\n\r\n');
  if (kind === 'sftp') session.term.write('\x1b[90mSFTP: ls · cd · pwd · get "remote-file" · put "local-file" · bye\x1b[0m\r\n\r\n');
  try {
    const started = await request(kind, { id: session.id, hostID, cols: session.term.cols, rows: session.term.rows, ...extra, ...(temporary ? { temporaryHost: host } : {}) });
    if (!state.sessions.has(session.id)) { send('close', { id: session.id }); return session; }
    if (!started) { await closeSession(session.id, true); return; }
    session.started = true;
    if (host && !temporary && ['connect', 'sftp', 'tunnel'].includes(kind)) { catalog.opened(host.id); saveCatalog(); }
    if (session.browser) refreshFileBrowser(session);
    if (state.active === session.id) session.term.focus();
    renderSidebar(); updateStatus();
  } catch (error) {
    session.running = false; session.exitCode = -1;
    if (session.browser) { session.browser.status = 'closed'; renderFileBrowser(session); }
    session.term.write(`\r\n\x1b[31m${error.message.replace(/[\x00-\x1f\x7f]/g, ' ')}\x1b[0m\r\n`);
    toast(error.message, true); renderTabs(); renderSidebar();
    if (state.active === session.id) renderTerminalToolbar(session);
    updateStatus();
  }
  return session;
}

function activateSession(id, focus = true) {
  const session = state.sessions.get(id); if (!session) return;
  state.active = id; state.selectedHost = session.hostID;
  $('#header-title').textContent = session.label;
  switchView('terminal');
  workspace.activate(id, [...state.sessions.keys()]); renderWorkspace();
  renderTabs(); renderSidebar(); renderTerminalToolbar(session);
  requestAnimationFrame(() => { fitWorkspace(); if (focus) session.term.focus(); updateStatus(); });
}

function createTerminalSearch(session, tile, panel) {
  const addon = new SearchAddon.SearchAddon(); session.term.loadAddon(addon);
  const bar = node('form', 'terminal-search hidden');
  const input = node('input'); input.type = 'search'; input.maxLength = 2048;
  input.setAttribute('aria-label', t('Tìm trong terminal')); input.dataset.i18nAriaLabel = 'Tìm trong terminal';
  const status = node('span', 'terminal-search-status'); status.setAttribute('role', 'status');
  const caseLabel = node('label'); const sensitive = node('input'); sensitive.type = 'checkbox';
  const caseText = node('span', '', t('Phân biệt hoa thường')); caseText.dataset.i18n = 'Phân biệt hoa thường';
  caseLabel.append(sensitive, caseText);
  const find = (backwards = false, incremental = false) => {
    if (!input.value) { addon.clearDecorations(); status.textContent = ''; return; }
    const found = addon[backwards ? 'findPrevious' : 'findNext'](input.value, { caseSensitive: sensitive.checked, incremental });
    status.textContent = found ? '' : t('Không tìm thấy.');
  };
  const close = () => { bar.classList.add('hidden'); addon.clearDecorations(); session.term.clearSelection(); fitWorkspace(); session.term.focus(); };
  bar.append(input, caseLabel, button('↑', 'icon-button', () => find(true)), button('↓', 'icon-button', () => find()), status, button('×', 'icon-button', close));
  for (const [index, key] of [[2, 'Kết quả trước'], [3, 'Kết quả tiếp'], [5, 'Đóng tìm kiếm']]) { bar.children[index].setAttribute('aria-label', t(key)); bar.children[index].dataset.i18nAriaLabel = key; }
  bar.addEventListener('submit', event => { event.preventDefault(); find(); });
  input.addEventListener('input', () => find(false, true)); sensitive.addEventListener('change', () => find(false, true));
  input.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); close(); } else if (event.key === 'Enter') { event.preventDefault(); find(event.shiftKey); } });
  tile.insertBefore(bar, panel); session.search = { bar, input, addon };
}

function showTerminalSearch(session) {
  session.search.bar.classList.remove('hidden'); fitWorkspace(); session.search.input.focus(); session.search.input.select();
}

async function executeAcrossSessions(initialCommand = '', posixOnly = false) {
  const candidates = [...state.sessions.values()].filter(entry => entry.running && ['local', 'connect'].includes(entry.kind)
    && (!posixOnly || entry.kind !== 'local' || state.platform !== 'windows'));
  if (!candidates.length) return;
  const content = node('div', 'multi-exec');
  const commandLabel = node('label', '', t('Lệnh cần chạy'));
  const command = node('textarea'); command.rows = 5; command.maxLength = 16384; command.spellcheck = false; command.value = typeof initialCommand === 'string' ? initialCommand : '';
  commandLabel.append(command); content.append(commandLabel);
  const selected = new Map();
  for (const entry of candidates) {
    const label = node('label', 'remember-password'); const checkbox = node('input'); checkbox.type = 'checkbox';
    checkbox.checked = entry.id === state.active; selected.set(entry.id, checkbox);
    label.append(checkbox, document.createTextNode(entry.host ? `${entry.label} · ${entry.host.username}@${entry.host.hostname}:${entry.host.port}` : entry.label)); content.append(label);
  }
  const accepted = await utilityDialog(t('Chạy lệnh nhiều phiên'), t('Chọn đúng các phiên nhận lệnh. Lệnh sẽ được gửi và thực thi ở mỗi phiên đã chọn.'), { content, acceptLabel: t('Gửi lệnh đến các phiên đã chọn') });
  if (!accepted) return;
  if (!command.value.trim() || command.value.includes('\0')) return toast(t('Hãy nhập lệnh hợp lệ.'), true);
  const targets = candidates.filter(entry => selected.get(entry.id).checked && entry.running
    && !entry.pendingAuthentication && state.sessions.get(entry.id) === entry);
  if (!targets.length) return toast(t('Chưa chọn phiên đang chạy.'), true);
  const data = command.value.replace(/\r?\n/g, '\r') + '\r';
  const results = await Promise.allSettled(targets.map(entry => send('input', { id: entry.id, data })));
  const sent = results.filter(result => result.status === 'fulfilled' && result.value === true).length;
  if (!sent) return toast(t('Không gửi được lệnh đến các phiên đã chọn.'), true);
  if (sent === targets.length) toast(t('Đã gửi lệnh đến {v0} phiên.', { v0: sent }));
  else toast(t('Đã gửi lệnh đến {v0}/{v1} phiên.', { v0: sent, v1: targets.length }), true);
  return true;
}

function saveWorkspace() {
  if (!workspaceReady || restoringWorkspace || workspaceStorageFailed) return;
  try { localStorage.setItem('daterm.workspace', JSON.stringify(DATermWorkspace.snapshot(state.sessions, workspace, state.active))); }
  catch (error) { workspaceStorageFailed = true; toast(error.message, true); }
}

async function restoreWorkspace() {
  if (!previousWorkspace || restoringWorkspace) return;
  const saved = previousWorkspace;
  const approved = await utilityDialog(t('Khôi phục phiên?'), t('Mở lại {v0} phiên đã lưu. Các kết nối SSH sẽ đăng nhập lại, mở tunnel và chạy lệnh khởi động đã cấu hình, nếu có. Nội dung terminal và các lệnh đã gõ không được khôi phục.', { v0: saved.sessions.length }), { acceptLabel: t('Khôi phục phiên') });
  if (!approved) return;
  restoringWorkspace = true; $('#restore-workspace').disabled = true;
  const restored = [];
  try {
    for (const entry of saved.sessions) {
      if (entry.kind !== 'local' && !state.hosts.some(host => host.id === entry.hostID)) { restored.push(null); continue; }
      const session = await openSession(entry.kind, entry.hostID, { customName: entry.name }); restored.push(session?.id || null);
    }
    for (let index = 0; index < restored.length; index++) if (!state.sessions.has(restored[index])) restored[index] = null;
    workspace.size = saved.size; workspace.slots = saved.slots.map(index => restored[index] || null); workspace.focus = Math.max(0, workspace.slots.indexOf(restored[saved.active]));
    const active = restored[saved.active] || restored.find(Boolean);
    if (active) activateSession(active);
    previousWorkspace = null; $('#restore-workspace').classList.add('hidden');
  } catch (error) { toast(error.message, true); }
  finally { restoringWorkspace = false; $('#restore-workspace').disabled = false; renderWorkspace(); renderTabs(); fitWorkspace(); saveWorkspace(); }
}
$('#restore-workspace').addEventListener('click', restoreWorkspace);

function fitWorkspace() {
  for (const id of workspace.slots) { const entry = state.sessions.get(id); if (entry && !entry.panel.classList.contains('hidden')) entry.fit.fit(); }
}

function renderWorkspace() {
  const panels = $('#terminal-panels'); panels.dataset.layout = workspace.size;
  if (state.sessions.size) saveWorkspace();
  for (const entry of state.sessions.values()) {
    const slot = workspace.slots.indexOf(entry.id);
    entry.panel.classList.toggle('hidden', slot < 0);
    entry.panel.classList.toggle('focused', entry.id === state.active);
    if (slot < 0) continue;
    entry.panel.style.gridArea = workspace.size === 4 ? `${Math.floor(slot / 2) + 1} / ${slot % 2 + 1}` : `1 / ${slot + 1}`;
    entry.heading.replaceChildren();
    const select = node('select'); select.setAttribute('aria-label', t('Phiên trong ô {v0}', { v0: slot + 1 }));
    for (const candidate of state.sessions.values()) { const option = node('option', '', candidate.label); option.value = candidate.id; select.append(option); }
    select.value = entry.id;
    select.addEventListener('change', () => { workspace.place(select.value, slot); activateSession(select.value); });
    entry.heading.append(select);
    entry.heading.append(button('×', 'icon-button', () => closeSession(entry.id)));
    entry.heading.lastChild.setAttribute('aria-label', t('Đóng {v0}', { v0: entry.label }));
  }
  requestAnimationFrame(fitWorkspace);
}

async function terminalTools(session, action) {
  if (action === 'rename') {
    const name = await utilityDialog(t('Đổi tên phiên'), t('Tên này chỉ áp dụng cho tab hiện tại.'), { input: session.label, label: t('Tên phiên'), validate: value => value.trim().length > 120 ? t('Tên phiên tối đa 120 ký tự.') : '' });
    if (name !== null && state.sessions.has(session.id)) { session.customName = name.trim(); session.label = sessionTitle(session); if (state.active === session.id) $('#header-title').textContent = session.label; renderWorkspace(); renderTabs(); }
  }
  if (action === 'duplicate') await reopenSession(session);
  if (action === 'export') {
    try { if (await request('exportTerminal', { content: core.terminalText(session.term.buffer.active) })) toast(t('Đã xuất nội dung terminal.')); }
    catch (error) { toast(error.message, true); }
  }
  if (action === 'clear') session.term.clear();
  if (action === 'settings') await editTerminalPreferences();
  if (action === 'snippets') await openSnippetLibrary(session);
  if (action === 'macros') await manageMacros();
  if (action === 'record') await startMacroRecording(session);
}

async function reopenSession(session) {
  if (state.sessions.get(session.id) !== session || ['upload', 'download'].includes(session.kind) || session.reopening) return;
  session.reopening = true;
  try {
    return await openSession(session.kind, session.hostID, {
      customName: session.customName || '',
      ...(session.temporary ? {temporaryHost: session.host} : {}),
    });
  } finally { session.reopening = false; }
}

function snippetTargetReady(session) {
  return session && state.active === session.id && state.sessions.get(session.id) === session
    && session.running && session.started && ['local', 'connect'].includes(session.kind)
    && !session.pendingAuthentication && macroRecording?.session !== session && !macroPlayback?.targets.includes(session);
}

async function insertSnippet(session, command) {
  if (!DATermSnippets.canInsert(command)) return toast(t('Chỉ có thể chèn lệnh một dòng, không chứa ký tự điều khiển.'), true);
  if (!snippetTargetReady(session)) return toast(t('Chèn lệnh cần một phiên terminal đang chạy.'), true);
  const bracketed = session.term.modes.bracketedPasteMode && !session.term.options.ignoreBracketedPasteMode;
  const data = bracketed ? `\x1b[200~${command}\x1b[201~` : command;
  try {
    if (await send('input', { id: session.id, data }) !== true) return toast(t('Chèn lệnh cần một phiên terminal đang chạy.'), true);
    if (snippetTargetReady(session) && !document.querySelector('dialog[open]')) session.term.focus();
    toast(t('Đã chèn lệnh vào {v0}.', { v0: session.label }));
    return true;
  } catch (error) { toast(error.message, true); }
}

function personalSnippets(library) {
  return (library?.entries || []).map(entry => ({
    ...entry, source: 'personal',
    ...(entry.parameterized ? {
      template: entry.command,
      fields: DATermSnippets.parameterNames(entry.command).map(name => ({ name })),
    } : {}),
  }));
}

function snippetTitle(entry) {
  return entry.source === 'linux' ? t(entry.name) : entry.name;
}

function snippetSearchText(entry) {
  return [snippetTitle(entry), entry.command, entry.help ? t(entry.help) : '', entry.group ? t(entry.group) : '',
    entry.requires, ...(entry.fields || []).map(field => field.label ? t(field.label) : field.name)].join(' ');
}

async function openCommandPalette() {
  if (document.querySelector('dialog[open]')) return;
  const activeSession = () => state.sessions.get(state.active);
  const openLibrary = entry => openSnippetLibrary(activeSession(), entry);
  const entries = [
    { name: t('Lệnh mẫu'), run: () => openLibrary() },
    { name: t('Kết nối nhanh'), hint: 'SSH', run: quickConnect },
    { name: t('Local terminal'), run: () => openSession('local') },
  ];
  const active = activeSession();
  if (active?.kind === 'connect' && active.running) {
    entries.push({
      name: t('Mở SFTP của phiên hiện tại'), hint: active.label,
      run: () => {
        if (activeSession() !== active || !active.running) return;
        if (!active.browser) return openSession('sftp', active.hostID, {
          ...(active.temporary ? { temporaryHost: active.host } : {}),
        });
        if (active.browser.hidden) toggleFileBrowser(active);
        active.browser.pane.querySelector('input')?.focus();
      },
    });
  }
  for (const session of state.sessions.values()) {
    entries.push({
      name: session.label, hint: t('Chuyển tab'), keywords: [session.host?.hostname, session.host?.name].join(' '),
      run: () => { if (state.sessions.get(session.id) === session) activateSession(session.id); },
    });
  }
  for (const host of state.hosts) {
    const endpoint = `${host.username}@${host.hostname}:${host.port}`;
    const keywords = [endpoint, host.group].join(' ');
    entries.push(
      { name: host.name, hint: `SSH · ${endpoint}`, keywords, run: () => openSession('connect', host.id) },
      { name: t('Mở SFTP · {v0}', { v0: host.name }), hint: endpoint, keywords, run: () => openSession('sftp', host.id) },
    );
  }
  let library;
  try { library = new DATermSnippets.Library(localStorage); } catch { /* Built-in results remain available. */ }
  for (const entry of [...DATermLinuxCommands, ...personalSnippets(library)]) {
    entries.push({
      name: snippetTitle(entry), hint: t('Lệnh mẫu'), keywords: snippetSearchText(entry),
      run: () => openLibrary(entry),
    });
  }

  const content = node('div', 'command-palette');
  const search = node('input');
  search.type = 'search';
  search.autofocus = true;
  search.maxLength = 160;
  search.autocomplete = 'off';
  search.spellcheck = false;
  search.placeholder = t('Tìm server, tab, SFTP hoặc lệnh mẫu…');
  search.setAttribute('aria-label', t('Tìm nhanh'));
  search.setAttribute('role', 'combobox');
  search.setAttribute('aria-autocomplete', 'list');
  const list = node('div', 'command-palette-results');
  list.id = 'command-palette-results';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', t('Kết quả tìm nhanh'));
  search.setAttribute('aria-controls', list.id);
  const empty = node('p', '', t('Không tìm thấy kết quả.'));
  empty.setAttribute('role', 'status');
  content.append(search, list, empty);

  let results = [], options = [], index = 0, action;
  function select(next, scroll = false) {
    options[index]?.setAttribute('aria-selected', 'false');
    index = next;
    const option = options[index];
    if (!option) {
      search.removeAttribute('aria-activedescendant');
      return;
    }
    option.setAttribute('aria-selected', 'true');
    search.setAttribute('aria-activedescendant', option.id);
    if (scroll) option.scrollIntoView({ block: 'nearest' });
  }
  function choose(entry) {
    action = entry.run;
    $('#utility-dialog').close();
  }
  const searchable = entries.map(entry => ({
    entry, name: DATermSnippets.searchText(entry.name),
    text: DATermSnippets.searchText([entry.name, entry.hint, entry.keywords].join(' ')),
  }));
  function render() {
    const query = DATermSnippets.searchText(search.value.trim());
    const words = query.split(/\s+/);
    const rank = item => item.name === query ? 0 : item.name.startsWith(query) ? 1 : item.name.includes(query) ? 2 : 3;
    results = query ? searchable.filter(item => words.every(word => item.text.includes(word))).sort((a, b) => rank(a) - rank(b))
      .map(item => item.entry) : entries;
    list.replaceChildren();
    options = results.map((entry, position) => {
      const row = button(entry.name, 'command-palette-result', () => choose(entry));
      row.id = `command-palette-result-${position}`;
      row.tabIndex = -1;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', 'false');
      if (entry.hint) row.append(node('small', '', entry.hint));
      row.addEventListener('mousedown', event => event.preventDefault());
      list.append(row);
      return row;
    });
    list.hidden = !options.length;
    empty.hidden = Boolean(options.length);
    search.setAttribute('aria-expanded', String(Boolean(options.length)));
    select(0);
    list.scrollTop = 0;
  }
  search.addEventListener('input', render);
  search.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      $('#utility-dialog').close();
    } else if (results.length && event.key === 'Enter') {
      event.preventDefault();
      choose(results[index]);
    } else if (results.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      select((index + (event.key === 'ArrowDown' ? 1 : results.length - 1)) % results.length, true);
    }
  });
  render();
  try {
    await utilityDialog(t('Tìm nhanh'), '', { content, hideActions: true });
    if (action) await action();
  } catch (error) { toast(error.message, true); }
}

function snippetBrowser(session, library, usage, view, onAction) {
  const linux = DATermLinuxCommands;
  const custom = personalSnippets(library);
  const all = [...linux, ...custom];
  const title = snippetTitle;
  const content = node('div', 'command-library');
  const tabs = node('div', 'command-library-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', t('Thư viện lệnh'));
  const panel = node('div', 'command-library-panel');
  panel.id = 'command-library-panel';
  panel.setAttribute('role', 'tabpanel');
  const searchLabel = node('label', 'command-library-search', t('Tìm lệnh'));
  const search = node('input');
  search.type = 'search'; search.maxLength = 160; search.autocomplete = 'off';
  search.autofocus = true;
  search.placeholder = t('Ví dụ: log, cổng, df');
  search.value = view.query;
  searchLabel.append(search);
  const keyboardHelp = node('span', 'command-library-visually-hidden', t('Dùng phím mũi tên để chọn lệnh, rồi nhấn Tab để đến các thao tác.'));
  keyboardHelp.id = 'command-library-keyboard-help';
  search.setAttribute('aria-describedby', keyboardHelp.id);
  const columns = node('div', 'command-library-columns');
  const list = node('div', 'command-library-list');
  const detail = node('section', 'command-library-detail');
  const add = button(t('Thêm lệnh mẫu'), 'secondary-button', () => onAction('add'));
  add.disabled = !library;
  const personalNote = node('p', 'command-library-note', t('Lưu lệnh trên máy này dưới dạng văn bản. Không lưu mật khẩu hoặc token trong lệnh mẫu.'));
  const personalActions = node('div', 'command-library-personal');
  personalActions.append(add, personalNote);
  columns.append(list, detail);
  panel.append(searchLabel, keyboardHelp, columns, personalActions);
  content.append(tabs, panel);
  const options = [['linux', t('Lệnh Linux')], ['personal', t('Lệnh của bạn')]];
  const tabButtons = options.map(([id, label], index) => {
    const tab = button(label, 'command-library-tab', () => chooseTab(id));
    tab.id = `command-library-tab-${id}`;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', panel.id);
    tab.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : 1 - index;
      chooseTab(options[next][0]);
      tabButtons[next].focus();
    });
    tabs.append(tab);
    return tab;
  });

  let selected;
  let rows = [];
  let copyTimer;
  function selectRow(item, focus = false) {
    selected = item;
    view.selected = item && { id: item.entry.id, source: item.entry.source, frequent: item.frequent };
    for (const candidate of rows) {
      candidate.button.tabIndex = candidate === item ? 0 : -1;
      candidate.button.setAttribute('aria-pressed', String(candidate === item));
    }
    renderDetail();
    if (focus && item) {
      item.button.focus({ preventScroll: true });
      item.button.scrollIntoView({ block: 'nearest' });
    }
  }

  function renderDetail() {
    clearTimeout(copyTimer);
    detail.replaceChildren();
    detail.hidden = !selected;
    if (!selected) return;
    const { entry } = selected;
    detail.append(node('h3', '', title(entry)));
    if (entry.help) detail.append(node('p', '', t(entry.help)));
    if (entry.requires) detail.append(node('p', '', t('Yêu cầu {v0}', { v0: entry.requires })));
    const fields = entry.fields || [];
    const parameters = node('div', 'snippet-parameters');
    const key = `${entry.source}:${entry.id}`;
    const draft = view.drafts.get(key) || Object.create(null);
    let command = entry.command;
    for (const field of fields) {
      const label = node('label', '', field.label ? t(field.label) : field.name);
      const input = node('input');
      input.type = 'text';
      if (field.type === 'minutes') input.inputMode = 'numeric';
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.maxLength = field.type === 'minutes' ? 6 : 1024;
      input.value = draft[field.name] ?? field.value ?? '';
      draft[field.name] = input.value;
      input.addEventListener('input', () => {
        draft[field.name] = input.value;
        updatePreview();
      });
      label.append(input);
      parameters.append(label);
    }
    if (fields.length) {
      view.drafts.set(key, draft);
      detail.append(parameters, node('p', 'snippet-preview-label', t('Xem trước lệnh')));
    }
    const preview = node('code');
    const example = node('pre'); example.append(preview); detail.append(example);
    const pinned = usage?.get(entry).pinned;
    const status = node('p', 'command-library-feedback');
    status.setAttribute('role', 'status');
    const feedback = (message, error = false) => {
      status.classList.toggle('command-library-visually-hidden', !error);
      status.textContent = message;
    };
    feedback('');
    const pin = button(pinned ? t('Bỏ ghim lệnh') : t('Ghim lệnh'), 'secondary-button', () => {
      try { usage.togglePin(entry); render(); detail.querySelector('.command-library-pin')?.focus(); }
      catch (error) { feedback(t(error.message), true); }
    });
    pin.classList.add('command-library-pin');
    pin.disabled = !usage;
    const copy = button(t('Copy'), 'secondary-button command-library-copy', async () => {
      if (copy.getAttribute('aria-busy') === 'true') return;
      const copiedCommand = command;
      copy.setAttribute('aria-busy', 'true');
      clearTimeout(copyTimer);
      copy.textContent = t('Copy');
      feedback('');
      try {
        await request('clipboard', { text: copiedCommand });
        if (!copy.isConnected || copiedCommand !== command) return;
        copy.textContent = t('Đã sao chép');
        feedback(t('Đã sao chép lệnh.'));
        copyTimer = setTimeout(() => {
          copy.textContent = t('Copy');
          feedback('');
        }, 2200);
      } catch (error) {
        if (copy.isConnected) feedback(t('Không sao chép được lệnh. {v0}', { v0: error.message }), true);
      } finally {
        copy.removeAttribute('aria-busy');
      }
    });
    const insert = button(t('Chèn vào terminal'), 'primary-button', () => onAction('insert', entry, command));
    const ready = snippetTargetReady(session);
    const compatible = !fields.length || session?.kind !== 'local' || state.platform !== 'windows';
    const actions = node('div', 'command-library-actions');
    actions.append(copy, insert, pin);
    const actionArea = node('div');
    actionArea.append(actions, status);
    detail.append(actionArea, node('p', 'command-library-target', ready
      ? t('Phiên nhận lệnh: {v0}', { v0: session.label })
      : t('Chèn lệnh cần một phiên terminal đang chạy.')));
    if (!fields.length && !DATermSnippets.canInsert(entry.command)) detail.append(node('p', '', t('Chỉ có thể chèn lệnh một dòng, không chứa ký tự điều khiển.')));
    else if (ready) detail.append(node('p', '', t('Đặt con trỏ tại dấu nhắc shell trước khi chèn lệnh.')));
    if (fields.length) detail.append(node('p', '', t('Lệnh có tham số dùng cú pháp shell POSIX.')));
    let run;
    if (entry.source === 'personal') {
      const management = node('div', 'command-library-actions');
      run = button(t('Chạy nhiều phiên'), 'secondary-button', () => onAction('run', entry, command));
      management.append(run);
      for (const [kind, label] of [['edit', t('Sửa')], ['remove', t('Xoá')]]) {
        management.append(button(label, 'secondary-button', () => onAction(kind, entry)));
      }
      detail.append(management);
    }
    function updatePreview() {
      clearTimeout(copyTimer);
      copy.textContent = t('Copy');
      feedback('');
      command = fields.length ? DATermSnippets.compose(entry.template, fields, draft) : entry.command;
      preview.textContent = command || t('Điền tham số hợp lệ để xem lệnh.');
      copy.disabled = !command;
      insert.disabled = !ready || !compatible || !command || !DATermSnippets.canInsert(command);
      if (run) run.disabled = !command;
    }
    updatePreview();
  }

  function appendGroup(name, entries, frequent = false, expandable = false) {
    if (!entries.length) return;
    const section = node('section', 'command-library-group');
    if (name) {
      const heading = node('div', 'command-library-group-heading');
      heading.append(node('h3', '', t(name)));
      if (expandable) {
        const toggle = button(view.frequentExpanded ? t('Thu gọn') : t('Xem tất cả'), 'text-button command-library-toggle', () => {
          view.frequentExpanded = !view.frequentExpanded;
          render();
          list.querySelector('.command-library-toggle')?.focus();
        });
        toggle.setAttribute('aria-expanded', String(view.frequentExpanded));
        toggle.setAttribute('aria-controls', 'command-library-frequent');
        heading.append(toggle);
      }
      section.append(heading);
    }
    const items = node('div');
    if (frequent) items.id = 'command-library-frequent';
    for (const entry of entries) {
      const item = { entry, frequent, button: button(title(entry), 'command-library-entry', () => selectRow(item)) };
      const row = item.button;
      row.append(frequent
        ? node('small', '', t('{v0} lượt dùng', { v0: usage.get(entry).count }))
        : node('code', '', entry.command.trim().split(/\s+/, 1)[0]));
      rows.push(item);
      items.append(row);
    }
    section.append(items);
    list.append(section);
  }

  function render() {
    if (view.query !== search.value) list.scrollTop = 0;
    view.query = search.value;
    list.replaceChildren();
    rows = [];
    const query = DATermSnippets.searchText(view.query.trim());
    const matches = entry => !query || DATermSnippets.searchText(snippetSearchText(entry)).includes(query);
    if (view.tab === 'linux') {
      const frequent = usage?.frequent(all).filter(matches) || [];
      const expandable = !query && frequent.length > 3;
      const visibleFrequent = expandable && !view.frequentExpanded ? frequent.slice(0, 3) : frequent;
      const shown = new Set(query ? visibleFrequent : []);
      if (visibleFrequent.length) appendGroup('Thường dùng', visibleFrequent, true, expandable);
      else if (usage && !query) {
        const section = node('section', 'command-library-group');
        section.append(node('h3', '', t('Thường dùng')), node('p', '', t('Ghim hoặc dùng một lệnh mẫu để thấy lệnh ở đây.')));
        list.append(section);
      }
      for (const group of new Set(linux.map(entry => entry.group))) {
        appendGroup(group, linux.filter(entry => entry.group === group && !shown.has(entry) && matches(entry)));
      }
    } else {
      appendGroup('', custom.filter(matches));
    }
    if (!rows.length) list.append(node('p', '', view.tab === 'personal' && !custom.length && !query
      ? t('Chưa có lệnh tự lưu.') : t('Không tìm thấy lệnh phù hợp.')));
    const previous = view.selected;
    const sameEntry = item => item.entry.id === previous?.id && item.entry.source === previous.source;
    selectRow(rows.find(item => sameEntry(item) && item.frequent === previous.frequent) || rows.find(sameEntry) || rows[0]);
  }

  function chooseTab(id) {
    if (view.tab !== id) { search.value = ''; view.selected = undefined; list.scrollTop = 0; }
    view.tab = id;
    tabButtons.forEach((tab, index) => {
      const active = options[index][0] === id;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active) panel.setAttribute('aria-labelledby', tab.id);
    });
    personalActions.hidden = id !== 'personal';
    render();
  }
  search.addEventListener('input', render);
  search.addEventListener('keydown', event => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey
      || !rows.length || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    selectRow(event.key === 'ArrowUp' ? rows.at(-1) : selected || rows[0], true);
  });
  list.addEventListener('keydown', event => {
    if (event.isComposing || event.target !== selected?.button || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = rows.indexOf(selected);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
      : Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
    if (next !== index) selectRow(rows[next], true);
  });
  chooseTab(view.tab);
  if (view.reveal) {
    requestAnimationFrame(() => {
      if (selected?.button.isConnected) {
        const top = selected.button.getBoundingClientRect().top - list.getBoundingClientRect().top;
        list.scrollTop = Math.max(0, top - list.clientHeight / 3);
      }
    });
    view.reveal = false;
  }
  return content;
}

async function openSnippetLibrary(session, initialEntry) {
  if (snippetsBusy || document.querySelector('dialog[open]')) return;
  snippetsBusy = true;
  try { await manageSnippets(session, initialEntry); }
  finally { snippetsBusy = false; }
}

async function manageSnippets(session, initialEntry) {
  let library, usage;
  try { library = new DATermSnippets.Library(localStorage); } catch (error) { toast(error.message, true); }
  try { usage = new DATermSnippets.Usage(localStorage, [...DATermLinuxCommands, ...personalSnippets(library)]); }
  catch { toast(t('Không đọc được thống kê lệnh mẫu.'), true); }
  const record = entry => {
    try { usage?.record(entry); }
    catch { toast(t('Không thể lưu thống kê lệnh mẫu trên máy này.'), true); }
  };
  const view = { tab: initialEntry?.source === 'personal' ? 'personal' : 'linux', query: '',
    selected: initialEntry, reveal: Boolean(initialEntry), frequentExpanded: false, drafts: new Map() };
  while (true) {
    let action;
    const content = snippetBrowser(session, library, usage, view, (kind, entry, command) => {
      action = { kind, entry, command };
      $('#utility-dialog').close();
    });
    await utilityDialog(t('Lệnh mẫu'), '', { content, acceptLabel: t('Đóng'), hideCancel: true });
    if (!action) return;
    if (action.kind === 'insert') {
      if (await insertSnippet(session, action.command)) record(action.entry);
      return;
    }
    if (action.kind === 'run') {
      if (await executeAcrossSessions(action.command, Boolean(action.entry.fields?.length))) record(action.entry);
      continue;
    }
    if (action.kind === 'remove') {
      const accepted = await utilityDialog(t('Xoá lệnh mẫu?'), action.entry.name, { acceptLabel: t('Xoá'), danger: true });
      if (accepted) {
        try { library.remove(action.entry.id); usage?.remove(action.entry); }
        catch (error) { toast(error.message, true); }
      }
      continue;
    }
    const entry = action.entry;
    const contentEditor = node('label', '', t('Lệnh cần chạy'));
    const command = node('textarea'); command.rows = 6; command.maxLength = 16384; command.spellcheck = false; command.value = entry?.command || ''; contentEditor.append(command);
    const parameterLabel = node('label', 'remember-password');
    const parameterized = node('input'); parameterized.type = 'checkbox'; parameterized.checked = Boolean(entry?.parameterized);
    parameterLabel.append(parameterized, document.createTextNode(t('Dùng tham số')));
    const example = node('p', '', t('Dùng {{ten}} làm đối số riêng trong một lệnh shell POSIX, ví dụ: grep -F -e {{mau}} -- {{tep}}.'));
    example.hidden = !parameterized.checked;
    parameterized.addEventListener('change', () => { example.hidden = !parameterized.checked; });
    const editor = node('div'); editor.append(contentEditor, parameterLabel, example);
    const name = await utilityDialog(entry ? t('Sửa lệnh mẫu') : t('Thêm lệnh mẫu'), t('Lệnh chỉ được chạy sau khi bạn chọn phiên đích và xác nhận.'), {
      content: editor, input: entry?.name || '', label: t('Tên lệnh mẫu'), acceptLabel: t('Lưu'),
      validate: value => DATermSnippets.validate(value, command.value, parameterized.checked),
    });
    if (name !== null) {
      try {
        const id = entry?.id || crypto.randomUUID();
        library.save({ id, name, command: command.value, parameterized: parameterized.checked });
        if (entry) view.drafts.delete(`${entry.source}:${entry.id}`);
        else { view.query = ''; view.selected = { id, source: 'personal' }; view.reveal = true; }
      } catch (error) { toast(error.message, true); }
    }
  }
}

function macroSessionAlive(session) {
  return session.running && state.sessions.get(session.id) === session;
}

function renderMacroStatus() {
  const bar = $('#macro-status'); bar.replaceChildren(); bar.classList.toggle('hidden', !macroRecording && !macroPlayback);
  if (macroRecording) {
    bar.append(node('strong', '', t('Đang ghi macro: {v0} · {v1} bước', { v0: macroRecording.session.label, v1: macroRecording.recorder.steps.length })), button(t('Dừng và xem lại'), 'secondary-button', () => stopMacroRecording()), button(t('Huỷ bản ghi'), 'text-button', () => stopMacroRecording(false)));
  } else if (macroPlayback) {
    bar.append(node('strong', '', t('Đang phát macro: {v0} · {v1}/{v2} bước', { v0: macroPlayback.entry.name, v1: macroPlayback.completed, v2: macroPlayback.entry.steps.length })), button(t('Dừng phát'), 'secondary-button', () => macroPlayback?.controller.abort()));
  }
  requestAnimationFrame(fitWorkspace);
}

function refreshMacroControls() {
  renderMacroStatus();
  const session = state.sessions.get(state.active); if (session) renderTerminalToolbar(session);
}

async function startMacroRecording(session) {
  if (macroRecording || macroPlayback || !macroSessionAlive(session) || !['local','connect'].includes(session.kind)) return;
  try { new DATermMacros.Library(localStorage); } catch (error) { toast(error.message, true); return; }
  const approved = await utilityDialog(t('Ghi macro?'), t('Chỉ ghi phím bạn nhập trong phiên này, tối đa 5 phút. Không nhập mật khẩu hoặc token khi đang ghi. Khoảng chờ được giữ tối đa 10 giây mỗi bước. Bản ghi chỉ được lưu khi bạn xem lại và bấm Lưu.'), { acceptLabel: t('Bắt đầu ghi') });
  if (!approved || macroRecording || macroPlayback || !macroSessionAlive(session) || authenticationSession === session.id) return;
  macroRecording = { session, recorder: new DATermMacros.Recorder(), timer: setTimeout(() => stopMacroRecording(), DATermMacros.limits.duration) };
  refreshMacroControls(); session.term.focus();
}

function captureMacroInput(session, data) {
  if (macroRecording?.session !== session) return;
  try { macroRecording.recorder.append(data); renderMacroStatus(); }
  catch (error) { toast(error.message, true); stopMacroRecording(); }
}

async function stopMacroRecording(save = true) {
  const recording = macroRecording; if (!recording) return;
  clearTimeout(recording.timer); macroRecording = null; refreshMacroControls();
  if (!save || !recording.recorder.steps.length) return;
  try {
    // Another modal may be open when the duration limit stops recording.
    while (document.querySelector('dialog[open]')) await new Promise(resolve => document.querySelector('dialog[open]').addEventListener('close', resolve, { once: true }));
    const library = new DATermMacros.Library(localStorage);
    await editMacro(library, { id: crypto.randomUUID(), name: '', steps: recording.recorder.steps });
  } catch (error) { toast(error.message, true); }
}

function interruptMacros(session) {
  if (macroRecording?.session === session) { stopMacroRecording(false); toast(t('Đã huỷ ghi macro vì phiên đóng hoặc yêu cầu xác thực.'), true); }
  if (macroPlayback?.targets.includes(session)) macroPlayback.controller.abort();
}

function macroPreview(entry) {
  const preview = node('pre', 'macro-preview');
  preview.textContent = entry.steps.map((step, index) => `${index + 1}. +${step.delay} ms  ${DATermMacros.describe(step.data)}`).join('\n');
  return preview;
}

async function editMacro(library, entry) {
  let draft = { ...entry, steps: entry.steps.map(step => ({ ...step })) };
  while (true) {
    const content = node('div', 'macro-editor'), fields = [];
    for (const [index, step] of draft.steps.entries()) {
      const row = node('div', 'macro-step');
      const delayLabel = node('label', '', t('Bước {v0} · Chờ (ms)', { v0: index + 1 }));
      const delay = node('input'); delay.type = 'number'; delay.required = true; delay.min = 0; delay.max = 10000; delay.step = 1; delay.value = step.delay; delayLabel.append(delay);
      const dataLabel = node('label', '', t('Nội dung gửi')); const data = node('textarea'); data.rows = 2; data.maxLength = 65536; data.spellcheck = false;
      const initial = step.data.replace(/\r\n?/g, '\n'); data.value = initial; dataLabel.append(data);
      const preview = node('pre', 'macro-keys', DATermMacros.describe(step.data)); data.addEventListener('input', () => { preview.textContent = DATermMacros.describe(data.value.replace(/\n/g, '\r')); });
      const removeLabel = node('label', 'remember-password'); const remove = node('input'); remove.type = 'checkbox'; removeLabel.append(remove, document.createTextNode(t('Bỏ bước này')));
      fields.push({ step, delay, data, initial, remove }); row.append(delayLabel, dataLabel, preview, removeLabel); content.append(row);
    }
    const steps = () => fields.filter(field => !field.remove.checked).map(field => ({ delay: Number(field.delay.value), data: field.data.value === field.initial ? field.step.data : field.data.value.replace(/\n/g, '\r') }));
    const name = await utilityDialog(t('Xem lại và lưu macro'), t('Mỗi bước gửi đúng nội dung phím đã ghi. Xuống dòng trong ô nội dung tương ứng phím Enter. Kiểm tra và bỏ dữ liệu nhạy cảm trước khi lưu trên máy này.'), { content, input: draft.name, label: t('Tên macro'), acceptLabel: t('Lưu'), validate: value => fields.some(field => !field.remove.checked && !field.delay.checkValidity()) ? t('Mỗi bước macro cần nội dung và thời gian chờ từ 0 đến 10000 ms.') : DATermMacros.validate(value, steps()) });
    if (name === null) return;
    draft = { id: draft.id, name, steps: steps() };
    try { library.save(draft); return; } catch (error) { toast(error.message, true); }
  }
}

async function manageMacros() {
  let library;
  try { library = new DATermMacros.Library(localStorage); } catch (error) { toast(error.message, true); return; }
  while (true) {
    let action = null; const content = node('div', 'snippet-list');
    if (!library.entries.length) content.append(node('p', '', t('Chưa có macro. Chọn Ghi macro trong công cụ terminal để bắt đầu.')));
    for (const entry of library.entries) {
      const row = node('div'); row.append(node('strong', '', entry.name), node('p', 'muted', t('{v0} bước · {v1} ms', { v0: entry.steps.length, v1: entry.steps.reduce((sum, step) => sum + step.delay, 0) })));
      for (const [kind, title] of [['run', t('Phát macro')], ['edit', t('Sửa')], ['remove', t('Xoá')]]) row.append(button(title, 'secondary-button', () => { action = { kind, entry }; $('#utility-dialog').close(); }));
      content.append(row);
    }
    await utilityDialog(t('Macro'), t('Macro lưu phím nhập và khoảng chờ trên máy này. Chỉ phát sau khi xem lại và chọn phiên đích.'), { content, acceptLabel: t('Đóng'), hideCancel: true });
    if (!action) return;
    if (action.kind === 'edit') await editMacro(library, action.entry);
    if (action.kind === 'run') { await replayMacro(action.entry); return; }
    if (action.kind === 'remove') {
      const accepted = await utilityDialog(t('Xoá macro?'), action.entry.name, { acceptLabel: t('Xoá'), danger: true });
      if (accepted) { try { library.remove(action.entry.id); } catch (error) { toast(error.message, true); } }
    }
  }
}

async function replayMacro(entry) {
  if (macroRecording || macroPlayback) return toast(t('Hãy dừng ghi hoặc phát macro hiện tại trước.'), true);
  const candidates = [...state.sessions.values()].filter(session => session.running && ['local','connect'].includes(session.kind));
  if (!candidates.length) return toast(t('Chưa chọn phiên đang chạy.'), true);
  const content = node('div'); content.append(macroPreview(entry)); const selected = new Map();
  for (const session of candidates) {
    const label = node('label', 'remember-password'), checkbox = node('input'); checkbox.type = 'checkbox'; checkbox.checked = session.id === state.active; selected.set(session, checkbox);
    label.append(checkbox, document.createTextNode(session.host ? `${session.label} · ${session.host.username}@${session.host.hostname}:${session.host.port}` : session.label)); content.append(label);
  }
  const approved = await utilityDialog(t('Phát macro?'), t('Nội dung phím sẽ được gửi và có thể thực thi lệnh trong các phiên đã chọn. Kiểm tra đúng phiên và trạng thái terminal trước khi phát.'), { content, acceptLabel: t('Phát đến các phiên đã chọn') });
  if (!approved || macroRecording || macroPlayback) return;
  const targets = candidates.filter(session => selected.get(session).checked && macroSessionAlive(session));
  if (!targets.length) return toast(t('Chưa chọn phiên đang chạy.'), true);
  const playback = { entry, targets, controller: new AbortController(), completed: 0 }; macroPlayback = playback; refreshMacroControls();
  try {
    const result = await DATermMacros.play(entry, { targets, isAlive: macroSessionAlive, write: (session, data, signal) => send('input', { id: session.id, data }, { signal }), signal: playback.controller.signal,
      onProgress: completed => { playback.completed = completed; renderMacroStatus(); } });
    toast(result.cancelled || result.completed < result.total ? t('Đã dừng phát macro.') : t('Đã phát xong macro.'));
  } catch (error) { toast(error.message, true); }
  finally { if (macroPlayback === playback) macroPlayback = null; refreshMacroControls(); }
}

function applyTerminalTheme(theme = terminalPreferences.theme) {
  const palette = core.terminalTheme(theme, appearance.isDark);
  for (const session of state.sessions.values()) {
    session.term.options.theme = palette;
    setTerminalSurfaceColors(session.panel.querySelector('.terminal-surface'), palette);
  }
}

async function editTerminalPreferences() {
  const content = node('div');
  const fields = {};
  for (const [key, title, min, max] of [['fontSize', t('Cỡ chữ'), 9, 32], ['scrollback', t('Số dòng scrollback'), 1000, 100000]]) {
    const label = node('label', '', title); const input = node('input'); input.type = 'number'; input.required = true; input.min = min; input.max = max; input.step = 1; input.value = terminalPreferences[key]; fields[key] = input; label.append(input); content.append(label);
  }
  const themeLabel = node('label', '', t('Màu terminal')); const theme = node('select');
  for (const [value, title] of [['system', t('Theo giao diện ứng dụng')], ['dark', t('Tối')], ['light', t('Sáng')], ['contrast', t('Tương phản cao')]]) { const option = node('option', '', title); option.value = value; theme.append(option); }
  theme.value = terminalPreferences.theme; themeLabel.append(theme); content.append(themeLabel);
  const label = node('label', 'remember-password'); const blink = node('input'); blink.type = 'checkbox'; blink.checked = terminalPreferences.cursorBlink; label.append(blink, document.createTextNode(t('Con trỏ nhấp nháy'))); content.append(label);
  const accepted = await utilityDialog(t('Thiết lập terminal'), t('Áp dụng cho tất cả terminal và lưu trên máy này.'), { content, acceptLabel: t('Lưu') });
  if (!accepted) return;
  if (Object.values(fields).some(input => !input.checkValidity())) { toast(t('Giá trị thiết lập terminal không hợp lệ.'), true); return; }
  terminalPreferences = core.terminalPreferences({ fontSize: Number(fields.fontSize.value), scrollback: Number(fields.scrollback.value), cursorBlink: blink.checked, theme: theme.value });
  try { localStorage.setItem('daterm.terminal', JSON.stringify(terminalPreferences)); } catch (error) { toast(error.message, true); }
  const { theme: savedTheme, ...options } = terminalPreferences;
  for (const entry of state.sessions.values()) Object.assign(entry.term.options, options);
  applyTerminalTheme(savedTheme);
  fitWorkspace();
}

function terminalToolbarMenu(label) {
  const details = node('details', 'terminal-tools');
  const summary = node('summary', 'secondary-button', label);
  const menu = node('div', 'terminal-tools-menu');
  details.append(summary, menu);
  details.addEventListener('toggle', () => {
    if (!details.open || !details.parentElement) return;
    for (const other of details.parentElement.querySelectorAll('.terminal-tools[open]')) {
      if (other !== details) other.open = false;
    }
  });
  details.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !details.open) return;
    event.preventDefault();
    details.open = false;
    summary.focus();
  });
  details.addEventListener('focusout', event => {
    if (event.relatedTarget && !details.contains(event.relatedTarget)) details.open = false;
  });
  const addAction = (title, action, icon) => {
    const control = button(title, 'text-button', () => {
      details.open = false;
      summary.focus();
      action();
    }, icon);
    menu.append(control);
    return control;
  };
  return { details, addAction };
}

function renderTerminalToolbar(session) {
  const bar = $('#terminal-toolbar'); bar.replaceChildren();
  const left = node('div');
  const endpoint = node('span', 'mono', session.host ? `${session.host.username}@${session.host.hostname}:${session.host.port}` : state.platform === 'windows' ? t('Local · PowerShell') : t('Local · shell'));
  endpoint.title = endpoint.textContent;
  left.append(icon(session.kind === 'local' ? 'terminal' : 'lock'), endpoint);
  const right = node('div');
  const layout = node('select', 'layout-select'); layout.setAttribute('aria-label', t('Bố cục terminal'));
  for (const count of [1, 2, 4]) { const option = node('option', '', t('{v0} ô', { v0: count })); option.value = count; layout.append(option); }
  layout.value = workspace.size;
  layout.addEventListener('change', () => { workspace.resize(Number(layout.value), [...state.sessions.keys()], session.id); renderWorkspace(); fitWorkspace(); });
  right.append(layout);
  const tools = terminalToolbarMenu(t('Công cụ terminal'));
  for (const [value, title] of [['rename', t('Đổi tên phiên')], ['duplicate', t('Nhân đôi phiên')], ['export', t('Xuất nội dung terminal')], ['clear', t('Xoá scrollback')], ['settings', t('Thiết lập terminal')], ['snippets', t('Lệnh mẫu')], ['record', t('Ghi macro')], ['macros', t('Macro')]]) {
    const action = tools.addAction(title, () => terminalTools(session, value));
    action.disabled = (session.kind === 'tunnel' && ['snippets','macros'].includes(value)) || (value === 'duplicate' && ['upload','download'].includes(session.kind)) || (value === 'record' && (!session.running || !['local','connect'].includes(session.kind) || Boolean(macroRecording || macroPlayback)));
  }
  right.append(tools.details);
  right.append(button(t('Tìm trong terminal'), 'secondary-button', () => showTerminalSearch(session), 'search'));
  right.append(button(t('Chạy nhiều phiên'), 'secondary-button', executeAcrossSessions));
  if (!session.running) {
    right.append(node('span', 'session-ended', t("Đã kết thúc · {v0}", { v0: session.exitCode })));
    if (!['upload', 'download'].includes(session.kind)) right.append(button(t('Mở lại'), 'secondary-button', () => reopenSession(session)));
  } else {
    if (session.host && session.kind !== 'tunnel') {
      const transfers = terminalToolbarMenu(t('Truyền file'));
      transfers.addAction(t('Upload'), () => upload(session.host), 'upload');
      transfers.addAction(t('Download'), () => download(session.host), 'download');
      right.append(transfers.details);
      if (session.kind === 'connect') right.append(button('SFTP', 'secondary-button', () => session.browser ? toggleFileBrowser(session) : openSession('sftp', session.hostID), 'folder'));
    }
    right.append(button(t('Ngắt'), 'text-button danger-button', () => closeSession(session.id)));
  }
  bar.append(left, right);
}

async function closeSession(id, force = false) {
  const session = state.sessions.get(id); if (!session) return;
  if (session.running && !force) {
    const approved = await utilityDialog(t('Ngắt phiên đang chạy?'), t("{v0}: thao tác này đóng terminal và ngắt kết nối. Nếu đang truyền file, quá trình sẽ bị dừng.", { v0: session.label }), { acceptLabel: t('Ngắt và đóng tab'), danger: true });
    if (!approved) return;
  }
  if (session.browser) {
    session.browser.disposeResizer?.(); clearTimeout(session.browser.timer); cancelBrowserUploads(session);
  }
  interruptMacros(session);
  session.running = false; renderTransferManager();
  send('close', { id }); session.term.dispose(); session.panel.remove(); state.sessions.delete(id); workspace.remove(id, [...state.sessions.keys()]); saveWorkspace();
  if (state.active === id) {
    const last = [...state.sessions.keys()].at(-1);
    if (last) activateSession(last); else showHome();
  } else { renderWorkspace(); fitWorkspace(); renderTabs(); renderSidebar(); updateStatus(); }
}

async function upload(host) {
  try {
    const active = state.sessions.get(state.active);
    if (active?.running && active.hostID === host.id && active.browser) return uploadToBrowser(active);
    const locals = await request('chooseUploads'); if (!locals?.length) return;
    const remotePath = await utilityDialog(t('Upload qua SFTP'), t("{v0} file → {v1}\nNhập thư mục đích trên server. File trùng tên sẽ được ghi đè.", { v0: locals.length, v1: host.name }), { input: '.', acceptLabel: t('Upload') });
    if (remotePath !== null) {
      const owner = { id: crypto.randomUUID(), hostID: host.id, host, detached: true, running: true, browser: { path: remotePath, uploads: [] } };
      queueBrowserUploads(owner, locals.map(local => local.path));
    }
  } catch (error) { toast(error.message, true); }
}
async function download(host) {
  const active = state.sessions.get(state.active);
  // Bind the session and its directory before either dialog; tab/navigation changes
  // must never redirect a download selected from this host.
  const source = active?.running && active.hostID === host.id && active.browser ? active : null;
  const directory = source?.browser.path;
  const remotePath = await utilityDialog(t('Download qua SFTP'), t("Từ {v0}. Nhập đường dẫn chính xác của một file trên server, sau đó chọn nơi lưu trên máy này.", { v0: host.name }), { input: '', label: t('Đường dẫn file trên server'), acceptLabel: t('Chọn nơi lưu…') });
  if (remotePath === null) return;
  if (source) return downloadFromBrowser(source,remotePath.startsWith('/') ? remotePath : core.remotePath(directory,remotePath));
  const owner = {id:crypto.randomUUID(),hostID:host.id,host:{...host},detached:true,running:true,browser:{path:'.',uploads:[]}};
  await downloadFromBrowser(owner,remotePath);
}

function updateStatus() {
  const running = [...state.sessions.values()].filter(s => s.running).length;
  $('#upload-error-details').classList.toggle('hidden', !state.uploadErrors.length);
  $('#session-count').textContent = t("{v0} phiên đang chạy", { v0: running });
  if (state.uploads.size) $('#session-count').textContent += t(" · {v0} hàng đợi truyền file", { v0: state.uploads.size });
  const session = state.sessions.get(state.active);
  $('#dimensions').textContent = session ? t("{v0} × {v1} · UTF-8", { v0: session.term.cols, v1: session.term.rows }) : 'UTF-8';
  $('#status-message').textContent = session ? `${session.running ? t('Phiên đang chạy') : t('Phiên đã kết thúc')} · ${session.kind === 'local' ? t('Local') : 'OpenSSH'}` : t("{v0} server · Cấu hình lưu cục bộ", { v0: state.hosts.length });
}

function uploadSummary({ succeeded, failed, skipped = 0, downloaded = 0, downloadFailed = 0, hasDownloads = false, cancelled = 0 }) {
  const cancelledText = cancelled ? t(' Đã huỷ {v0} mục.',{v0:cancelled}) : '';
  const download = hasDownloads || downloaded || downloadFailed ? t('Đã tải về {v0} mục{v1}',{v0:downloaded,v1:downloadFailed ? t(' · {v0} mục thất bại.',{v0:downloadFailed}) : '.'}) : '';
  if (download && !succeeded && !failed) return download + cancelledText + (skipped ? t(' Bỏ qua {v0} liên kết tượng trưng.',{v0:skipped}) : '');
  return (download ? download + '\n' : '') + t('Đã upload {v0} mục{v1}', { v0: succeeded, v1: failed ? t(' · {v0} mục thất bại.', { v0: failed }) : '.' }) + cancelledText + (skipped ? t(' Bỏ qua {v0} liên kết tượng trưng.', { v0:skipped }) : '');
}

function applyLanguage() {
  i18n.apply(document);
  $('#language').value = i18n.language;
  $('#add-host-small').title = t(state.platform === 'macos' ? 'Thêm server (⌘N)' : 'Thêm server (Ctrl+N)');
  for (const session of state.sessions.values()) {
    session.label = sessionTitle(session);
    if (session.browser) {
      if (session.browser.transferSummary) session.browser.transferMessage = uploadSummary(session.browser.transferSummary);
      session.browser.error = i18n.error(session.browser.error);
      session.browser.pane.setAttribute('aria-label', t('File SFTP · {v0}', { v0: session.label }));
      renderFileBrowser(session);
    }
  }
  renderWorkspace(); renderHome(); renderTabs(); renderSidebar(); updateStatus(); renderMacroStatus(); renderTransferManager();
  if (state.active === 'host') showHost(state.selectedHost);
  else if (state.active === 'home') $('#header-title').textContent = t('Tổng quan');
  else {
    const session = state.sessions.get(state.active);
    if (session) { $('#header-title').textContent = session.label; renderTerminalToolbar(session); requestAnimationFrame(() => session.fit.fit()); }
  }
}

const appearanceSelect = $('#appearance');
appearanceSelect.value = appearance.mode;
appearanceSelect.addEventListener('change', event => appearance.setMode(event.target.value));
$('#language').addEventListener('change', async event => {
  i18n.setLanguage(event.target.value); applyLanguage();
  try { await request('setLanguage', { language: i18n.language }); }
  catch (error) { toast(error.message, true); }
});
$('#show-transfers').addEventListener('click', () => {
  const panel = $('#transfer-manager'); panel.classList.toggle('hidden');
  $('#show-transfers').setAttribute('aria-expanded', String(!panel.classList.contains('hidden')));
  renderTransferManager();
});
$('#close-transfers').addEventListener('click', () => {
  $('#transfer-manager').classList.add('hidden'); $('#show-transfers').setAttribute('aria-expanded','false'); $('#show-transfers').focus();
});
$('#clear-transfers').addEventListener('click', () => {
  state.transferHistory = state.transferHistory.filter(job => ['queued','running'].includes(job.status) || job.retrying); renderTransferManager();
});
$('#upload-error-details').addEventListener('click', () => {
  if (!document.querySelector('dialog[open]')) utilityDialog(t('Upload thất bại'), state.uploadErrors.join('\n\n'), { acceptLabel: t('Đóng') });
});

for (const element of document.querySelectorAll('[data-icon]')) element.append(icon(element.dataset.icon));
$('#search-icon').append(icon('search'));
$('#import-connections').addEventListener('click', () => manageConnections('import'));
$('#export-connections').addEventListener('click', () => manageConnections('export'));
for (const selector of ['#add-host-small', '#add-host-hero']) $(selector).addEventListener('click', () => editHost());
for (const selector of ['#local-button', '#hero-local']) $(selector).addEventListener('click', () => openSession('local'));
for (const selector of ['#public-key-button', '#guide-key']) $(selector).addEventListener('click', () => {
  const host = state.hosts.find(h => h.id === state.selectedHost); showPublicKey(host?.keyPath);
});
$('#home-button').addEventListener('click', showHome);
$('#command-palette-button').addEventListener('click', openCommandPalette);
$('#check-for-updates').addEventListener('click', checkForUpdates);
$('#quick-connect').addEventListener('click', quickConnect);
$('#quick-save').addEventListener('change', updateAuthenticationFields);
$('#search').addEventListener('input', renderSidebar);
$('#catalog-mode').addEventListener('change', event => { catalog.mode = event.target.value; saveCatalog(); renderSidebar(); });
$('#clear-recent').addEventListener('click', () => { catalog.recent = []; saveCatalog(); renderSidebar(); });
$('#browse-key').addEventListener('click', async () => {
  try { const path = await request('chooseKey'); if (path) $('#host-form').elements.namedItem('keyPath').value = path; }
  catch (error) { $('#host-form-error').textContent = error.message; }
});
for (const close of document.querySelectorAll('#host-dialog .modal-close')) close.addEventListener('click', () => $('#host-dialog').close());
document.addEventListener('keydown', event => {
  const modifier = state.platform === 'macos' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (event.isComposing || event.key.toLowerCase() !== 'p' || !modifier || !event.shiftKey || event.altKey) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) openCommandPalette();
}, true);
document.addEventListener('keydown', event => {
  const modifier = state.platform === 'macos' ? event.metaKey : event.ctrlKey && event.shiftKey;
  if (modifier && event.key.toLowerCase() === 'k') { event.preventDefault(); $('#search').focus(); $('#search').select(); }
});
new ResizeObserver(() => {
  fitWorkspace(); updateStatus();
}).observe($('#terminal-panels'));
renderHome(); renderTabs(); renderSidebar(); updateStatus();
i18n.load().then(() => { applyLanguage(); return request('ready', { language: i18n.language }); }).then(result => {
  $('.version').textContent = ` / ${result.version}`;
  state.hosts = result.hosts; state.home = result.home; state.platform = result.platform; state.sftpBrowser = result.sftpBrowser === true;
  document.documentElement.dataset.platform = state.platform;
  const platform = { macos: 'macOS', windows: 'Windows', linux: 'Linux' }[state.platform] || state.platform;
  $('#platform-label').textContent = `${platform} / OpenSSH`;
  if (state.platform !== 'macos') {
    $('#search-shortcut').textContent = 'Ctrl ⇧ K';
    $('#local-shortcut').textContent = 'Ctrl ⇧ T';
    $('#add-host-small').title = t('Thêm server (Ctrl+N)');
  }
  $('#language').disabled = false;
  const paletteButton = $('#command-palette-button');
  paletteButton.title = state.platform === 'macos' ? '⌘⇧P' : 'Ctrl+Shift+P';
  paletteButton.setAttribute('aria-keyshortcuts', state.platform === 'macos' ? 'Meta+Shift+P' : 'Control+Shift+P');
  for (const selector of ['#import-connections', '#export-connections', '#check-for-updates']) $(selector).disabled = false;
  try { previousWorkspace = DATermWorkspace.readSnapshot(localStorage.getItem('daterm.workspace')); } catch (error) { workspaceStorageFailed = true; toast(error.message, true); }
  workspaceReady = true; $('#restore-workspace').classList.toggle('hidden', !previousWorkspace?.sessions.length);
  applyLanguage();
}).catch(error => toast(error.message, true));
