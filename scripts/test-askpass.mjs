// Exercise the actual packaged binary's early askpass entry, including Windows GUI stdio.
import net from 'node:net';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import path from 'node:path';
const token = randomUUID(), secret = `test-only-${randomUUID()}`;
const server = net.createServer(socket => {
  let data = '';
  socket.setTimeout(5000, () => socket.destroy());
  socket.on('data', bytes => {
    data += bytes;
    if (data.length > 65536) return socket.destroy();
    if (!data.endsWith('\n')) return;
    const request = JSON.parse(data);
    assert.equal(request.token, token); assert.equal(request.prompt, 'Password:');
    socket.end(JSON.stringify({ value: secret }) + '\n');
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const executable = path.resolve(process.argv[2] || `src-tauri/target/release/daterm${process.platform === 'win32' ? '.exe' : ''}`);
  const child = spawn(executable, ['Password:'], { env: { ...process.env, DATERM_ASKPASS_MODE: '1', DATERM_ASKPASS_ADDRESS: `127.0.0.1:${server.address().port}`, DATERM_ASKPASS_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'] });
  const timer = setTimeout(() => child.kill(), 10000);
  let stdout = '', stderr = ''; child.stdout.on('data', bytes => { stdout += bytes; }); child.stderr.on('data', bytes => { stderr += bytes; });
  try {
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    assert.equal(code, 0, 'Askpass helper must succeed');
    assert.ok(stdout === secret, 'Only the response must reach OpenSSH');
    assert.ok(!stderr.includes(secret), 'Secret must not reach diagnostics');
    console.log('Packaged askpass helper: passed');
  } finally { clearTimeout(timer); }
} finally { server.close(); }
