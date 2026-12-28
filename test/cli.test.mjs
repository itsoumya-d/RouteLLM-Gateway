// SPDX-License-Identifier: MIT
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

// Runs `node bin/route-gateway.mjs ...args` until it is listening or has exited.
function run(t, args) {
  const child = spawn(process.execPath, ['bin/route-gateway.mjs', ...args], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => child.kill());
  return new Promise((resolve) => {
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
      const url = stderr.match(/listening on (\S+)\n/)?.[1];
      if (url) resolve({ url, stderr });
    });
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

describe('route-gateway command', () => {
  test('the README start command and example request work', async (t) => {
    const command = readme.match(/^node bin\/route-gateway\.mjs([^#\n]*)/m)[1].trim().split(/\s+/);
    // Same flags, but any free port, so the test does not depend on 8788 being unused.
    const args = command.map((arg) => (arg === '8788' ? '0' : arg));
    const { url, stderr } = await run(t, args);
    assert.match(url ?? stderr, /^http:\/\/127\.0\.0\.1:\d+$/);

    const [, path, type, body] = readme.match(/^curl http:\/\/127\.0\.0\.1:8788(\S+) \\\n\s+-H 'content-type: ([^']+)' \\\n\s+-d '([^']+)'/m);
    const res = await fetch(url + path, { method: 'POST', headers: { 'content-type': type }, body });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).object, 'chat.completion');
  });

  test('flags work in either order and form, and an empty host stays on loopback', async (t) => {
    for (const args of [['--port', '0', '--host', '127.0.0.1'], ['--host', '127.0.0.1', '--port', '0'], ['--port=0'], ['--port', '0', '--host', '']]) {
      const { url, stderr } = await run(t, args);
      assert.match(url ?? stderr, /^http:\/\/127\.0\.0\.1:\d+$/, args.join(' '));
    }
  });

  test('an unknown flag or a flag without its value prints the usage and exits 2', async (t) => {
    for (const args of [['--prot', '1'], ['--port'], ['--port', '--host', '127.0.0.1']]) {
      const { code, stderr } = await run(t, args);
      assert.equal(code, 2, args.join(' '));
      assert.match(stderr, /Usage: route-gateway/);
    }
  });

  test('a port already in use still ends the process with an error', async (t) => {
    const first = await run(t, ['--port', '0']);
    const { code, stderr } = await run(t, ['--port', new URL(first.url).port]);
    assert.equal(code, 1);
    assert.match(stderr, /EADDRINUSE/);
  });
});
