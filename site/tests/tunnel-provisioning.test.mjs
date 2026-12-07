import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const app = await readFile(new URL('../static/tunnel/js/tunnel-app.js', import.meta.url), 'utf8');
const shim = app.match(/const DEVICE_SHIM = `<script>([\s\S]*?)<\\\/script>`/)[1];

test('the device shim forwards provisioning and status, and rejects image uploads', async () => {
  const baseURI = 'https://example.org/tunnel/device/';
  const calls = [];
  const window = { fetch(input, init) {
    calls.push([String(input), init]);
    return Promise.resolve(new Response('{}'));
  } };
  vm.runInNewContext(shim, { window, document: { baseURI }, location: new URL(baseURI), URL, Request, Response });
  const path = '/api/v6/updates/sensors/flash';
  const start = { method: 'POST', body: '{"sensor":"T1"}' };
  await window.fetch(path, start);
  await window.fetch(path);
  await window.fetch('flash_sensor_firmware', start);
  const blocked = await window.fetch('/api/v6/updates/partition?partition=sensorfw', { method: 'POST' });
  assert.equal(blocked.status, 501);
  assert.deepEqual(calls, [
    [baseURI + path.slice(1), start],
    [baseURI + path.slice(1), undefined],
    ['flash_sensor_firmware', start],
  ]);
});
