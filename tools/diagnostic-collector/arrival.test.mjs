import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../../playback-diagnostics.js', import.meta.url), 'utf8');
function capture({ rateEvents = [], discardedEvents = 0, saved = null } = {}) {
  let ms = 0;
  const context = vm.createContext({
    performance: { now: () => ms, getEntriesByType: () => [] },
    aud: Object.assign(new EventTarget(), { buffered: { length: 0 }, currentTime: 12, paused: false }),
    document: Object.assign(new EventTarget(), {
      scripts: [], getElementById: () => new EventTarget()
    }), window: new EventTarget(), sessionStorage: {
      getItem: () => saved === null ? null : JSON.stringify(saved), removeItem() {}, setItem() {}
    },
    location: { href: 'https://example.invalid/', origin: 'https://example.invalid', pathname: '/' },
    navigator: { userAgent: 'Firefox/test', onLine: true }, URL, TextEncoder,
    state: { isStream: true }, analyserNode: null, audioCtx: null, gainNode: null, declickNode: null,
    volume: { get: () => .5, isMuted: () => false },
    streamRateControl: { report: () => ({ schema: 1, timeOrigin: 123456,
      status: { phase: 'active', recovery: { reference: 10 } }, discardedEvents,
      events: structuredClone(rateEvents) }) },
    setInterval: () => 1
  });
  vm.runInContext(source, context);
  return { api: vm.runInContext('playbackDiagnostics', context), at(value) { ms = value; } };
}
const plain = value => JSON.parse(JSON.stringify(value));

test('diagnostic export preserves rate events unchanged when within budget and distinguishes omissions', () => {
  const rateEvents = [
    { sequence: 8, ms: 13, type: 'reserve-reference', reference: 6 },
    { sequence: 9, ms: 30, type: 'correct', reserveMode: 'recovery' },
    { sequence: 10, ms: 90, type: 'reserve-refinement-qualified', applied: false }
  ];
  const { api } = capture({ rateEvents, discardedEvents: 7 });
  for (const phase of ['startup-proxy-fallback', 'startup-proxy-start', 'startup-proxy-resumed']) {
    api.milestone(phase, { httpStatus: 502, retryCount: 1 });
  }
  const result = plain(api.report());
  assert.deepEqual(result.transitions.map(event => event.type), [
    'startup-proxy-fallback', 'startup-proxy-start', 'startup-proxy-resumed'
  ]);
  assert.ok(result.transitions.every(event => event.httpStatus === 502 && event.retryCount === 1));
  assert.deepEqual(result.rateControl.events, rateEvents);
  assert.equal(result.rateControl.timeOrigin, 123456);
  assert.equal(result.rateControl.controllerDiscardedEvents, 7);
  assert.equal(result.rateControl.exportDiscardedEvents, 0);
  assert.equal(result.rateControl.protectedTailDiscardedEvents, 0);
  assert.equal(result.rateControl.discardedEvents, 7);
});

test('oversized diagnostic export protects the latest 32 rate events before trimming older incident detail', () => {
  const at = new Date().toISOString();
  const rateEvents = Array.from({ length: 80 }, (_, i) => ({ sequence: i + 1, ms: i * 5000,
    type: ['reserve-reference', 'correct', 'reserve-refinement-qualified'][i % 3], detail: '測'.repeat(200) }));
  const incident = { at, attempt: 1, reason: 'stalled-playback', firstError: { at, reason: 'stalled-playback' },
    events: Array.from({ length: 60 }, () => ({ at, type: 'sample', detail: '界'.repeat(1000) })),
    recovery: [], errors: [] };
  const saved = { schemaVersion: 1, attempt: 1, incident, incidents: [incident], recent: [] };
  const { api } = capture({ rateEvents, discardedEvents: 3, saved });
  const result = plain(api.report());
  assert.deepEqual(result.rateControl.events, rateEvents.slice(-32));
  assert.equal(result.rateControl.controllerDiscardedEvents, 3);
  assert.equal(result.rateControl.exportDiscardedEvents, 48);
  assert.equal(result.rateControl.discardedEvents, 51);
  assert.equal(result.rateControl.protectedTailDiscardedEvents, 0);
  assert.ok(result.incident.events.length < 60);
  assert.equal(result.incident.reason, 'stalled-playback');
  assert.equal(result.rateControl.status.recovery.reference, 10);
  assert.equal(result.current.currentTime, 12);
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= 131072);
  assert.deepEqual(plain(api.report()).rateControl, result.rateControl, 'Export trimming must not mutate the recorder');
  assert.equal(rateEvents.length, 80);
});

test('export retains decisions ahead of later ramp writes, including unknown decision types', () => {
  const at = new Date().toISOString();
  const decisions = Array.from({ length: 12 }, (_, i) => ({ sequence: i + 1, ms: i * 1000,
    type: ['correct', 'reserve-refinement-qualified', 'future-decision', 'reserve-surplus-released'][i % 4] }));
  const ramps = Array.from({ length: 68 }, (_, i) => ({ sequence: i + 13, ms: (i + 12) * 1000,
    type: 'rate', actual: 1 - (i + 1) / 1e6, target: 1 - 68 / 1e6 }));
  const incident = { at, attempt: 1, reason: 'stalled-playback', firstError: { at, reason: 'stalled-playback' },
    events: Array.from({ length: 60 }, () => ({ at, type: 'sample', detail: '界'.repeat(1000) })),
    recovery: [], errors: [] };
  const saved = { schemaVersion: 1, attempt: 1, incident, incidents: [incident], recent: [] };
  const rateEvents = [...decisions, ...ramps];
  const { api } = capture({ rateEvents, discardedEvents: 5, saved });
  const result = plain(api.report());
  assert.deepEqual(result.rateControl.events, [...decisions, ...ramps.slice(-20)]);
  assert.equal(result.rateControl.controllerDiscardedEvents, 5);
  assert.equal(result.rateControl.exportDiscardedEvents, 48);
  assert.equal(result.rateControl.protectedTailDiscardedEvents, 0);
  assert.equal(result.rateControl.discardedEvents, 53);
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= 131072);
  assert.deepEqual(plain(api.report()).rateControl, result.rateControl, 'Repeated exports must not trim the recorder');
  assert.equal(rateEvents.length, 80);
});

test('last-resort trimming shrinks the protected tail to fit UTF-8 bytes and reports the loss', () => {
  const rateEvents = Array.from({ length: 32 }, (_, i) => ({ sequence: i + 1, ms: i * 1000,
    type: 'reserve-refinement-qualified', detail: '界'.repeat(2000) }));
  assert.ok(JSON.stringify(rateEvents).length < 131072);
  assert.ok(Buffer.byteLength(JSON.stringify(rateEvents), 'utf8') > 131072);
  const { api } = capture({ rateEvents, discardedEvents: 9 });
  const result = plain(api.report());
  const retained = result.rateControl.events.length;
  assert.ok(retained > 0 && retained < 32);
  assert.deepEqual(result.rateControl.events, rateEvents.slice(-retained));
  assert.equal(result.rateControl.controllerDiscardedEvents, 9);
  assert.equal(result.rateControl.exportDiscardedEvents, 32 - retained);
  assert.equal(result.rateControl.protectedTailDiscardedEvents, 32 - retained);
  assert.equal(result.rateControl.discardedEvents, 9 + 32 - retained);
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= 131072);
  const mixed = rateEvents.map((event, i) => ({ ...event, type: i < 8 ? event.type : 'rate' }));
  const lastResort = plain(capture({ rateEvents: mixed }).api.report());
  const mixedRetained = lastResort.rateControl.events.length;
  assert.ok(mixedRetained > 8 && mixedRetained < 32);
  assert.deepEqual(lastResort.rateControl.events, [...mixed.slice(0, 8), ...mixed.slice(-(mixedRetained - 8))]);
  assert.equal(lastResort.rateControl.protectedTailDiscardedEvents, 32 - mixedRetained);
  assert.equal(lastResort.rateControl.exportDiscardedEvents, 32 - mixedRetained);
  assert.ok(Buffer.byteLength(JSON.stringify(lastResort), 'utf8') <= 131072);
  const huge = capture({ rateEvents: [{ type: 'correct', detail: '界'.repeat(50000) }] }).api.report();
  assert.equal(huge.rateControl.events.length, 0);
  assert.equal(huge.rateControl.protectedTailDiscardedEvents, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(huge), 'utf8') <= 131072);
});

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
