// SPDX-License-Identifier: MIT
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { BradleyTerryRouter, featurize } from '../src/router.js';
import { SemanticCache } from '../src/cache.js';
import { ScriptedProvider } from '../src/providers.js';
import { createGateway } from '../src/gateway.js';
import { startGateway } from '../src/server.js';

const CHAT = '/v1/chat/completions';
const MESSAGES = '/v1/messages';
const JSON_TYPE = { 'content-type': 'application/json' };
const valid = { messages: [{ role: 'user', content: 'hello' }] };

async function start(t, frontier = new ScriptedProvider('frontier', 'strong answer')) {
  const gateway = createGateway({
    router: new BradleyTerryRouter(new Array(featurize('x').length).fill(0)),
    cache: new SemanticCache({ threshold: 0.94 }),
    providers: { fast: new ScriptedProvider('fast', 'fast answer'), frontier },
    threshold: 0.5,
  });
  const server = await startGateway({ gateway, port: 0 });
  t.after(() => { server.server.closeAllConnections(); return server.close(); });
  return server;
}

const post = (server, path, body, headers = JSON_TYPE) => fetch(`${server.url}${path}`, {
  method: 'POST',
  headers,
  body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body),
});

async function assertError(res, status, message) {
  assert.equal(res.status, status);
  assert.match(res.headers.get('content-type'), /application\/json/);
  const body = await res.json();
  assert.deepEqual(Object.keys(body), ['error']);
  assert.match(body.error, message);
}

async function assertStillServing(server) {
  const res = await post(server, CHAT, valid);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).choices[0].message.content, 'strong answer');
}

describe('malformed requests', () => {
  const cases = [
    ['invalid JSON', '{not json', /invalid JSON/],
    ['empty body', '', /invalid JSON/],
    ['null body', 'null', /JSON object/],
    ['array body', '[]', /JSON object/],
    ['string body', '"hi"', /JSON object/],
    ['no messages', { foo: 1 }, /messages must be/],
    ['no messages, streaming', { foo: 1, stream: true }, /messages must be/],
    ['messages is a string', { messages: 'hi' }, /messages must be/],
    ['messages is an object', { messages: { length: 1 } }, /messages must be/],
    ['messages is empty', { messages: [] }, /messages must be/],
    ['a message is null', { messages: [valid.messages[0], null] }, /messages\[1\] must be an object/],
    ['a message is a string', { messages: ['hi'] }, /messages\[0\] must be an object/],
    ['content is missing', { messages: [{ role: 'user' }] }, /messages\[0\]\.content/],
    ['content is a number', { messages: [{ role: 'user', content: 5 }] }, /messages\[0\]\.content/],
    ['content is an object', { messages: [{ role: 'user', content: {} }] }, /messages\[0\]\.content/],
    ['content part is null', { messages: [{ role: 'user', content: [null] }] }, /messages\[0\]\.content/],
    ['id is an object', { ...valid, id: { toString: null } }, /id must be/],
    ['response_format is a string', { ...valid, response_format: 'json' }, /response_format must be/],
  ];
  for (const path of [CHAT, MESSAGES]) {
    for (const [name, body, message] of cases) {
      test(`${path}: ${name} is a 400 and the next request works`, async (t) => {
        const server = await start(t);
        await assertError(await post(server, path, body), 400, message);
        await assertStillServing(server);
      });
    }

    test(`${path}: a content type other than JSON is a 415`, async (t) => {
      const server = await start(t);
      for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'application/jsonx']) {
        await assertError(await post(server, path, valid, { 'content-type': type }), 415, /application\/json/);
      }
      await assertStillServing(server);
    });

    test(`${path}: a body over 1 MiB is a 413`, async (t) => {
      const server = await start(t);
      const big = { messages: [{ role: 'user', content: 'x'.repeat(1024 * 1024) }] };
      await assertError(await post(server, path, big), 413, /too large/);
      await assertStillServing(server);
    });
  }

  test('JSON content types and a missing one are accepted', async (t) => {
    const server = await start(t);
    for (const headers of [{ 'content-type': 'Application/JSON; charset=utf-8' }, { 'content-type': 'application/vnd.api+json' }, {}]) {
      // Bytes, because fetch adds text/plain to a string body.
      const res = await post(server, CHAT, new TextEncoder().encode(JSON.stringify(valid)), headers);
      assert.equal(res.status, 200);
    }
  });

  test('content parts and an assistant message without content are accepted', async (t) => {
    const server = await start(t);
    const res = await post(server, CHAT, {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }, { role: 'assistant', content: null, tool_calls: [] }],
    });
    assert.equal(res.status, 200);
  });

  test('a client that hangs up mid-body does not stop the server', async (t) => {
    const server = await start(t);
    const { port } = server.server.address();
    for (const end of ['destroy', 'resetAndDestroy', 'end']) {
      const seen = new Promise((resolve) => server.server.once('request', resolve));
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => {});
      socket.write(`POST ${CHAT} HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\ncontent-length: 500\r\n\r\n{"mess`);
      const req = await seen;
      const closed = new Promise((resolve) => req.once('close', resolve));
      socket[end]();
      await closed;
      await assertStillServing(server);
    }
  });
});

describe('unexpected failures', () => {
  class FailingProvider extends ScriptedProvider {
    constructor(error) { super('frontier', 'strong answer'); this.error = error; }
    async complete(request) { if (request.prompt.includes('boom')) throw this.error; return super.complete(request); }
  }
  const boom = { messages: [{ role: 'user', content: 'boom' }] };

  // A provider's own `status` is not ours to repeat: 999 is not even a valid one.
  for (const error of [new Error('secret detail'), Object.assign(new Error('secret detail'), { status: 999 }), null]) {
    test(`a provider that throws ${error && `status ${error.status}`} is a 500 for that request only`, async (t) => {
      t.mock.method(console, 'error', () => {});
      const server = await start(t, new FailingProvider(error));
      for (const [path, body] of [[CHAT, boom], [CHAT, { ...boom, stream: true }], [MESSAGES, boom]]) {
        await assertError(await post(server, path, body), 500, /^internal server error$/);
      }
      assert.equal(console.error.mock.callCount(), 3);
      await assertStillServing(server);
    });
  }

  test('a stream that fails half way is cut off, not ended as if complete', async (t) => {
    t.mock.method(console, 'error', () => {});
    const gateway = { async *stream() { yield { type: 'delta', content: 'half' }; throw new Error('late'); } };
    const server = await startGateway({ gateway, port: 0 });
    t.after(() => server.close());
    await assert.rejects(async () => (await post(server, CHAT, { ...valid, stream: true })).text());
    assert.equal((await fetch(`${server.url}/health`)).status, 200);
  });
});
