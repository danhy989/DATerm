/* Editable SSH forwarding rules. Values remain data; no shell syntax is accepted. */
(function (root) {
  'use strict';
  class Editor {
    constructor(container, add, translate) {
      this.container = container; this.addButton = add; this.t = translate; this.rows = [];
      add.addEventListener('click', () => this.add());
    }
    set(rules = []) { this.container.replaceChildren(); this.rows = []; for (const rule of rules) this.add(rule); this.addButton.disabled = this.rows.length >= 20; }
    add(rule = { kind: 'local', bindAddress: '127.0.0.1', listenPort: '', destinationHost: '127.0.0.1', destinationPort: '' }) {
      if (this.rows.length >= 20) return;
      const card = document.createElement('div'); card.className = 'forward-rule';
      const controls = {};
      const field = (name, title, type = 'text') => {
        const label = document.createElement('label'), caption = document.createElement('span'); caption.textContent = this.t(title);
        const input = document.createElement(type === 'select' ? 'select' : 'input');
        if (type !== 'select') { input.type = type; input.spellcheck = false; input.required = true; }
        if (type === 'number') { input.min = 1; input.max = 65535; input.step = 1; }
        input.value = rule[name] ?? ''; controls[name] = input; label.append(caption, input); card.append(label); return label;
      };
      field('kind', 'Loại tunnel', 'select');
      for (const [value, text] of [['local','Local'],['remote','Remote'],['socks','SOCKS']]) { const option = document.createElement('option'); option.value = value; option.textContent = this.t(text); controls.kind.append(option); }
      controls.kind.value = rule.kind;
      field('bindAddress', 'Địa chỉ lắng nghe'); field('listenPort', 'Port lắng nghe', 'number');
      const destination = [field('destinationHost', 'Host đích'), field('destinationPort', 'Port đích', 'number')];
      const mode = () => { const socks = controls.kind.value === 'socks'; for (const label of destination) label.classList.toggle('hidden', socks); controls.destinationHost.required = controls.destinationPort.required = !socks; controls.destinationHost.disabled = controls.destinationPort.disabled = socks; };
      controls.kind.addEventListener('change', mode); mode();
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'text-button danger-button'; remove.textContent = this.t('Xoá tunnel');
      remove.addEventListener('click', () => { card.remove(); this.rows = this.rows.filter(row => row !== controls); this.addButton.disabled = false; }); card.append(remove);
      this.rows.push(controls); this.container.append(card); this.addButton.disabled = this.rows.length >= 20;
    }
    read() {
      return this.rows.map(row => ({ kind: row.kind.value, bindAddress: row.bindAddress.value.trim(), listenPort: Number(row.listenPort.value),
        ...(row.kind.value === 'socks' ? {} : { destinationHost: row.destinationHost.value.trim(), destinationPort: Number(row.destinationPort.value) }) }));
    }
  }
  root.DATermForwarding = { Editor };
})(globalThis);
