import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const asModule = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const protocolURL = asModule(await readFile(new URL('../static/tunnel/js/protocol.js', import.meta.url), 'utf8'));
const clientSource = (await readFile(new URL('../static/tunnel/js/uart-client.js', import.meta.url), 'utf8'))
  .replace('"./protocol.js"', JSON.stringify(protocolURL));
const { EspargosUartClient } = await import(asModule(clientSource));
const { parseFrame, buildFrame, FRAME } = await import(protocolURL);

test('a short HELLO timeout removes its pending request without changing subsequent timeouts', async () => {
  const sent = [];
  const client = new EspargosUartClient(bytes => sent.push(bytes), { timeout: 5000 });
  await assert.rejects(client.hello({ timeout: 10 }), /timed out/);
  assert.equal(client._pending.size, 0);
  assert.equal(client.timeout, 5000);
  const next = client.hello();
  const request = parseFrame(sent.at(-1).subarray(0, sent.at(-1).length - 1));
  client.feed(buildFrame(FRAME.HELLO_RESP, request.requestId, new Uint8Array()));
  assert.deepEqual(await next, {});
  assert.equal(client._pending.size, 0);
});

test('controller frames survive split reads, boot noise and a dropped delimiter', async () => {
  const { FrameDecoder } = await import(protocolURL);
  // Empty HELLO response from the controller. No encoder participates in this check.
  const reply = Uint8Array.of(4, 1, 2, 37, 1, 1, 1, 1, 1, 0);
  const decoder = new FrameDecoder();
  const noise = new Uint8Array(65536).fill(0x61);
  for (let i = 0; i < 80; i++) assert.deepEqual(decoder.push(noise), []);
  assert.deepEqual(decoder.push(reply), []);
  for (const byte of reply.subarray(0, -1)) assert.deepEqual(decoder.push(Uint8Array.of(byte)), []);
  const [frame] = decoder.push(Uint8Array.of(0));
  assert.deepEqual(frame, { frameType: FRAME.HELLO_RESP, requestId: 37, payload: new Uint8Array() });
});

test('connection loss releases pending requests and prevents writes on a closed client', async () => {
  const sent = [];
  const client = new EspargosUartClient(b => sent.push(b));
  const pending = client.request('GET', 'large.js');
  await Promise.resolve();
  client.feed(Uint8Array.of(3, 1));
  client.close(new Error('USB port closed'));
  await assert.rejects(pending, /USB port closed/);
  await assert.rejects(client.hello(), /USB port closed/);
  assert.equal(sent.length, 1);
});

test('only the matching partial reply extends an RPC deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const sent = [];
  const client = new EspargosUartClient(b => sent.push(b), { timeout: 100 });
  async function begin() {
    const reply = client.request('GET', 'large.js');
    await Promise.resolve();
    const id = parseFrame(sent.at(-1).subarray(0, -1)).requestId;
    return { reply, id };
  }
  const first = await begin();
  const response = buildFrame(FRAME.RPC_RESP, first.id, Uint8Array.of(200, 0, 0, 0, 1, 0, 0, 0, 42));
  now = 80;
  client.feed(response.subarray(0, 8));
  now = 100;
  t.mock.timers.tick(100);
  client.feed(response.subarray(8));
  assert.deepEqual((await first.reply).body, Uint8Array.of(42));

  const next = await begin();
  client.feed(buildFrame(FRAME.CSI_DATA, next.id, new Uint8Array(64)).subarray(0, 16));
  now = 200;
  t.mock.timers.tick(100);
  await assert.rejects(next.reply, /timed out/);
});
