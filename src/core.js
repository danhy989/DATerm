/* Pure helpers shared by the UI and its tests. */
(function (root) {
  'use strict';
  const api = {
    quickConnect(text) {
      const value = text.trim().replace(/^ssh:\/\//, '');
      const match = value.match(/^(?:([A-Za-z_][A-Za-z0-9_.-]{0,63})@)?(?:\[([A-Za-z0-9:.%_-]+)\]|([A-Za-z0-9][A-Za-z0-9.%_-]*))(?::([0-9]+))?$/);
      if (!match || value.length > 512 || match[4] && (Number(match[4]) < 1 || Number(match[4]) > 65535)) throw new Error('Nhập [user@]host[:port] hoặc [user@][IPv6]:port, không có mật khẩu hay lệnh.');
      const hostname = match[2] || match[3], username = match[1] || '';
      return { name: [...(username ? username + '@' + hostname : hostname)].slice(0, 120).join(''), hostname, username, port: Number(match[4] || 22), group: '', authMethod: 'password', keyPath: '', note: '' };
    },
    filterHosts(hosts, query) {
      const search = query.trim().toLocaleLowerCase('vi');
      return hosts.filter(h => [h.name, h.group, h.hostname, h.username].join(' ').toLocaleLowerCase('vi').includes(search));
    },
    groupHosts(hosts, emptyGroup = 'Chưa phân nhóm') {
      const groups = new Map();
      for (const host of [...hosts].sort((a, b) => a.name.localeCompare(b.name))) {
        const group = host.group || emptyGroup;
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(host);
      }
      return [...groups].sort(([a], [b]) => a.localeCompare(b));
    },
    validateHost(host) {
      if (!host.name.trim()) return 'Hãy nhập tên server.';
      if (!/^[A-Za-z0-9][A-Za-z0-9.:%_-]*$/.test(host.hostname)) return 'IP hoặc hostname không hợp lệ.';
      if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(host.username)) return 'Tên tài khoản SSH không hợp lệ.';
      if (!Number.isInteger(host.port) || host.port < 1 || host.port > 65535) return 'Port phải từ 1 đến 65535.';
      const authMethod = host.authMethod ?? 'key';
      if (!['key', 'password', 'agent'].includes(authMethod)) return 'Phương thức đăng nhập không hợp lệ.';
      if (authMethod === 'key' && (!host.keyPath || host.keyPath.endsWith('.pub') || /[\x00\r\n]/.test(host.keyPath))) return 'Chọn private key không có đuôi .pub.';
      return api.validateSshOptions(host.sshOptions);
    },
    sshOptions(value = {}) {
      return { compression: false, forwardAgent: false, aliveInterval: 30, aliveCountMax: 3, command: '', environment: [], forwards: [], ...value };
    },
    forwardSummary(rule, translate = value => value) {
      const address = value => value.includes(':') ? `[${value}]` : value;
      const type = { local: 'Local', remote: 'Remote', socks: 'SOCKS' }[rule.kind];
      return `${translate(type)} ${address(rule.bindAddress)}:${rule.listenPort}${rule.kind === 'socks' ? '' : ` → ${address(rule.destinationHost)}:${rule.destinationPort}`}`;
    },
    validateForwards(rules) {
      if (!Array.isArray(rules) || rules.length > 20) return 'Mỗi server hỗ trợ tối đa 20 tunnel.';
      const ip = value => { if (typeof value !== 'string') return null; if (value.includes(':')) { try { return new URL(`http://[${value}]/`).hostname.slice(1,-1); } catch { return null; } } return /^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/.test(value) && value.split('.').every(v => Number(v) <= 255) ? value : null; };
      const port = value => Number.isInteger(value) && value >= 1 && value <= 65535;
      const listeners = [];
      for (const rule of rules) {
        if (!rule || !['local','remote','socks'].includes(rule.kind)) return 'Loại tunnel không hợp lệ.';
        const bind = ['localhost','*'].includes(rule.bindAddress) ? rule.bindAddress : ip(rule.bindAddress);
        if (!bind) return 'Tunnel: địa chỉ lắng nghe phải là IP, localhost hoặc *.';
        if (!port(rule.listenPort)) return 'Tunnel: port phải từ 1 đến 65535.';
        if (rule.kind === 'socks') {
          if (rule.destinationHost || rule.destinationPort) return 'SOCKS không có địa chỉ hoặc port đích cố định.';
        } else {
          if (typeof rule.destinationHost !== 'string' || rule.destinationHost.length > 253 || !(/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rule.destinationHost) || ip(rule.destinationHost))) return 'Tunnel: hostname hoặc IP đích không hợp lệ.';
          if (!port(rule.destinationPort)) return 'Tunnel: port phải từ 1 đến 65535.';
        }
        const remote = rule.kind === 'remote';
        if (listeners.some(old => old.remote === remote && old.port === rule.listenPort && (old.bind === bind || [old.bind,bind].some(v => ['*','0.0.0.0','::'].includes(v)) || [old.bind,bind].includes('localhost') && [old.bind,bind].some(v => ['127.0.0.1','::1'].includes(v))))) return 'Các tunnel có địa chỉ và port lắng nghe chồng nhau.';
        listeners.push({ remote, port:rule.listenPort, bind });
      }
      return '';
    },
    parseEnvironment(text) {
      return text.split(/\r?\n/).filter(line => line.trim()).map(line => {
        const separator = line.indexOf('=');
        if (separator < 0) throw new Error('Biến môi trường: tên duy nhất dạng NAME=value, không có ký tự điều khiển hoặc ${ trong giá trị.');
        return { name: line.slice(0, separator).trim(), value: line.slice(separator + 1) };
      });
    },
    validateSshOptions(value) {
      const options = api.sshOptions(value);
      if (!Number.isInteger(options.aliveInterval) || options.aliveInterval < 0 || options.aliveInterval > 3600 || !Number.isInteger(options.aliveCountMax) || options.aliveCountMax < 1 || options.aliveCountMax > 10) return 'Keepalive: khoảng gửi từ 0 đến 3600 giây, số lần chờ từ 1 đến 10.';
      if (typeof options.command !== 'string' || [...options.command].length > 16384 || options.command.includes('\0')) return 'Lệnh SSH tối đa 16384 ký tự và không được chứa NUL.';
      if (!Array.isArray(options.environment)) return 'Tối đa 50 biến môi trường và 8192 byte.';
      const names = new Set(); let bytes = 0;
      for (const variable of options.environment) {
        if (!variable || typeof variable.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(variable.name) || names.has(variable.name) || typeof variable.value !== 'string' || /[\p{Cc}]/u.test(variable.value) || variable.value.includes('${')) return 'Biến môi trường: tên duy nhất dạng NAME=value, không có ký tự điều khiển hoặc ${ trong giá trị.';
        names.add(variable.name); bytes += new TextEncoder().encode(variable.name + variable.value).length;
      }
      if (options.environment.length > 50 || bytes > 8192) return 'Tối đa 50 biến môi trường và 8192 byte.';
      return api.validateForwards(options.forwards);
    },
    hostRoute(hosts, id) {
      const indexed = new Map(hosts.map(host => [host.id, host])), route = [], seen = new Set();
      let current = indexed.get(id);
      if (!current) throw new Error('Không tìm thấy server. Hãy lưu server trước.');
      while (current) {
        if (seen.has(current.id)) throw new Error('Cấu hình SSH gateway tạo vòng lặp.');
        seen.add(current.id); route.unshift(current);
        if (route.length > 9) throw new Error('Mỗi kết nối hỗ trợ tối đa 8 SSH gateway.');
        if (!current.jumpHostID) break;
        current = indexed.get(current.jumpHostID);
        if (!current) throw new Error('Không tìm thấy SSH gateway trong cấu hình.');
      }
      return route;
    },
    decodeTerminal(base64) {
      return Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    },
    terminalText(buffer) {
      const lines = [];
      for (let row = 0; row < buffer.length; row++) {
        const line = buffer.getLine(row);
        if (!line) continue;
        const text = line.translateToString(!buffer.getLine(row + 1)?.isWrapped);
        if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
        else lines.push(text);
      }
      return lines.join('\n').replace(/\n+$/, '') + '\n';
    },
    terminalTheme(name = 'dark', appearanceIsDark = true) {
      const themes = {
        dark: { background: '#0e1319', foreground: '#c7d2dc', cursor: '#8fe1c5', selectionBackground: '#345c50', black: '#1c2530', red: '#e89393', green: '#98d4aa', yellow: '#d8c590', blue: '#88b5dc', magenta: '#b7a1d8', cyan: '#83cbbb', white: '#d8e2ec', brightBlack: '#6a7b8e', brightRed: '#ffb4aa', brightGreen: '#b4ebbf', brightYellow: '#f4e1a2', brightBlue: '#b1d4f2', brightMagenta: '#d1bceb', brightCyan: '#b3ebd8', brightWhite: '#f3f7fb' },
        light: { background: '#f8fafc', foreground: '#18222f', cursor: '#135b43', selectionBackground: '#bddeed', black: '#17212b', red: '#a51d2d', green: '#176133', yellow: '#765400', blue: '#174a9b', magenta: '#713b91', cyan: '#00616a', white: '#596879', brightBlack: '#586577', brightRed: '#b51f35', brightGreen: '#1d6e38', brightYellow: '#805900', brightBlue: '#245bc0', brightMagenta: '#803e9b', brightCyan: '#006d76', brightWhite: '#6b7788' },
        contrast: { background: '#000000', foreground: '#ffffff', cursor: '#ffff00', selectionBackground: '#315b80', black: '#000000', red: '#ff6961', green: '#8fff81', yellow: '#ffff80', blue: '#81b4ff', magenta: '#ff9bff', cyan: '#80ffff', white: '#eeeeee', brightBlack: '#aaaaaa', brightRed: '#ff9999', brightGreen: '#b3ffb3', brightYellow: '#ffffb3', brightBlue: '#b3d1ff', brightMagenta: '#ffb3ff', brightCyan: '#b3ffff', brightWhite: '#ffffff' },
      };
      const resolved = name === 'system' ? (appearanceIsDark ? 'dark' : 'light') : name;
      return { ...(Object.hasOwn(themes, resolved) ? themes[resolved] : themes.dark) };
    },
    terminalPreferences(value = {}) {
      return {
        fontSize: Number.isInteger(value.fontSize) && value.fontSize >= 9 && value.fontSize <= 32 ? value.fontSize : 12,
        scrollback: Number.isInteger(value.scrollback) && value.scrollback >= 1000 && value.scrollback <= 100000 ? value.scrollback : 10000,
        theme: ['system', 'dark', 'light', 'contrast'].includes(value.theme) ? value.theme : 'system',
        cursorBlink: typeof value.cursorBlink === 'boolean' ? value.cursorBlink : true,
      };
    },
    remotePath(directory, name) {
      return `${directory.replace(/\/+$/, '')}/${name}`;
    },
    validateEntryName(name) {
      return !name.trim() || name === '.' || name === '..' || /[\/\x00-\x1f\x7f-\x9f]/.test(name)
        ? 'Nhập tên file hoặc thư mục, không chứa / hoặc ký tự điều khiển.' : '';
    },
    localFileName(path, platform) {
      return path.split(platform === 'windows' ? /[\\/]/ : /\//).at(-1);
    },
    dropInside(position, bounds, platform, scale = 1) {
      if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return false;
      // Wry 0.57 uses Cocoa/GTK logical coordinates; WebView2 uses physical pixels.
      const ratio = platform === 'windows' ? scale : 1;
      const x = position.x / ratio, y = position.y / ratio;
      return bounds.width > 0 && bounds.height > 0 && x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom;
    },
    parentRemotePath(directory) {
      return directory.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/';
    },
    visibleRemoteEntries(entries, showHidden) {
      return entries.filter(entry => showHidden || !entry.name.startsWith('.'));
    },
    fileSize(bytes) {
      if (bytes == null) return '—';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let unit = 0;
      while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++; }
      return `${unit ? bytes.toFixed(1) : bytes} ${units[unit]}`;
    },
    sessionLabel(kind, host, translate = value => value) {
      const prefix = { local: 'Local terminal', tunnel: 'SSH tunnel', sftp: 'SFTP', upload: 'Upload', download: 'Download' }[kind];
      return kind === 'local' ? translate(prefix) : prefix ? `${translate(prefix)} · ${host.name}` : host.name;
    },
  };
  root.DATermCore = api;
})(globalThis);
