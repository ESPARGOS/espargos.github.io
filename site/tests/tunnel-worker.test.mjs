import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../static/tunnel/sw.js', import.meta.url), 'utf8');

test('registering a host reclaims hard-reloaded pages before acknowledging readiness', async () => {
  const handlers = {};
  const replies = [];
  let finishClaim;
  let claims = 0;
  const self = {
    addEventListener(type, handler) { handlers[type] = handler; },
    clients: {
      claim() {
        claims++;
        return new Promise(resolve => { finishClaim = resolve; });
      },
    },
  };
  vm.runInNewContext(source, { self });
  for (let attempt = 0; attempt < 2; attempt++) {
    let lifetime;
    handlers.message({
      data: { type: 'register-owner' },
      source: { id: 'host', postMessage(message) { replies.push(message.type); } },
      waitUntil(promise) { lifetime = promise; },
    });
    assert.equal(claims, attempt + 1);
    assert.equal(replies.length, attempt);
    finishClaim();
    await lifetime;
    assert.equal(replies.at(-1), 'owner-registered');
  }
});

test('each device frame keeps its own USB connection after the worker restarts', async () => {
  const page = 'https://example.test/tunnel/device/';
  const clients = new Map([
    ['one', { id: 'one' }], ['two', { id: 'two' }],
    ['frame-one', { url: page + '?owner=one' }], ['frame-two', { url: page + '?owner=two' }],
  ]);
  const self = { addEventListener() {}, clients: { get: id => clients.get(id) } };
  const getOwner = vm.runInNewContext(source + '\ngetOwner', { self, URL });
  for (const id of ['one', 'two']) {
    const url = page + '?owner=' + id;
    assert.equal((await getOwner({ request: { mode: 'navigate', url } })).id, id);
    assert.equal((await getOwner({ clientId: 'frame-' + id, request: {} })).id, id);
    assert.equal((await getOwner({ request: { referrer: url } })).id, id);
  }
  clients.delete('one');
  assert.equal(await getOwner({ clientId: 'frame-one', request: {} }), undefined);
});

test('USB assets retain their MIME type and use the plain file when gzip is absent', async () => {
  const { gzipSync } = await import('node:zlib');
  const bytes = Uint8Array.of(0, 97, 115, 109);
  const zipped = gzipSync(bytes);
  const requests = [];
  let available = true;
  const context = vm.createContext({ self: { addEventListener() {} }, Response, DecompressionStream });
  const tunnel = vm.runInContext(source + '\ntunnel', context);
  context.getOwner = () => ({});
  context.rpc = async (_, { path }) => {
    requests.push(path);
    if (path.endsWith('.gz')) return { ok: true, status: available ? 200 : 404, body: zipped };
    return { ok: true, status: 200, contentType: 'application/wasm', body: bytes };
  };
  for (available of [true, false]) {
    requests.length = 0;
    const response = await tunnel({ request: { method: 'GET' } }, 'decoder.wasm');
    assert.equal(response.headers.get('Content-Type'), 'application/wasm');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
    assert.deepEqual(requests, available ? ['decoder.wasm.gz'] : ['decoder.wasm.gz', 'decoder.wasm']);
  }
});
