import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../../playback-diagnostics.js', import.meta.url), 'utf8');
function capture() {
  let ms = 0;
  const context = vm.createContext({
    performance: { now: () => ms },
    aud: new EventTarget(), document: Object.assign(new EventTarget(), {
      getElementById: () => new EventTarget()
    }), window: new EventTarget(), sessionStorage: { getItem: () => null },
    setInterval: () => 1
  });
  vm.runInContext(source, context);
  return { api: vm.runInContext('playbackDiagnostics', context), at(value) { ms = value; } };
}
const plain = value => JSON.parse(JSON.stringify(value));

test('arrival capture is opt-in, bounded, numeric and separates requests and decoder coverage', () => {
  const { api, at } = capture();
  api.arrival('bytes', { request: 1, count: 50 });
  assert.equal(api.arrivals(), null);
  api.arrivalProducer('fetch', 1);
  api.captureArrivals(true);
  at(10); api.arrival('bytes', { request: 1, attempt: 3, count: 101 });
  at(90); api.arrival('bytes', { request: 1, attempt: 3, count: 307 });
  at(200); api.arrival('frames', { request: 1, count: 7 });
  at(220); api.arrival('bytes', { request: 2, attempt: 3, count: 53 });
  const source = {}, buffer = { updating: false };
  const audio = { currentTime: 10, readyState: 2,
    buffered: { length: 1, start: () => 20, end: () => 100 } };
  api.arrival('append-start', { source, buffer, audio, count: 17 });
  api.arrival('append-return', { source, buffer, audio, verified: false, failed: true });
  const snapshot = plain(api.arrivals());
  assert.deepEqual(snapshot.producers, { fetch: 1, vendor: 0 });
  assert.equal(snapshot.requests[0].bytes.total, 408);
  assert.equal(snapshot.requests[0].bytes.largestGapMs, 80);
  assert.equal(snapshot.requests[0].frames.total, 7);
  assert.equal(snapshot.requests[1].bytes.total, 53);
  assert.equal(snapshot.decoders[0]['append-start'].position.end, null);
  assert.equal(snapshot.decoders[0]['append-start'].position.readyState, 2);
  assert.equal(snapshot.decoders[0].verifiedReturns, 0);
  assert.equal(snapshot.decoders[0].failedReturns, 1);
  snapshot.requests[0].bytes.total = -1;
  assert.equal(api.arrivals().requests[0].bytes.total, 408);
  for (let request = 3; request <= 1000; request++) api.arrival('bytes', { request, count: 1 });
  const bounded = api.arrivals();
  assert.equal(bounded.requests.length, 4);
  assert.equal(bounded.droppedRequests, 996);
  assert.ok(JSON.stringify(bounded).length < 2000);
  api.captureArrivals(false);
  assert.equal(api.arrivals(), null);
});

test('observing a body read preserves payload, EOF and rejection, and shows pending demand', async () => {
  const { api, at } = capture();
  const chunk = { done: false, value: new Uint8Array([11, 29, 47]) };
  const promise = Promise.resolve(chunk);
  assert.equal(api.arrivalRead({ read: () => promise }, 1), promise); // Off means no extra promise.
  api.captureArrivals(true);
  let deliver;
  const pending = api.arrivalRead({ read: () => new Promise(resolve => { deliver = resolve; }) }, 1);
  assert.equal(api.arrivals().requests[0]['read-start'].calls, 1);
  assert.equal(api.arrivals().requests[0]['read-end'], undefined);
  deliver(chunk);
  assert.equal(await pending, chunk);
  assert.equal(api.arrivals().requests[0]['read-end'].total, 3);
  const eof = { done: true, value: undefined };
  at(34);
  assert.equal(await api.arrivalRead({ read: () => Promise.resolve(eof) }, 1), eof);
  assert.equal(api.arrivals().requests[0].endedMs, 34);
  const failure = new Error('private URL or payload must not be retained');
  at(55);
  await assert.rejects(api.arrivalRead({ read: () => Promise.reject(failure) }, 1), error => error === failure);
  assert.equal(api.arrivals().requests[0]['read-error'].calls, 1);
  assert.equal(api.arrivals().requests[0].failedMs, 55);
  assert.ok(!JSON.stringify(api.arrivals()).includes('private'));
  let finishOld;
  const old = api.arrivalRead({ read: () => new Promise(resolve => { finishOld = resolve; }) }, 2);
  api.captureArrivals(false);
  api.captureArrivals(true);
  finishOld(chunk);
  assert.equal(await old, chunk);
  assert.deepEqual(plain(api.arrivals().requests), []);
});
