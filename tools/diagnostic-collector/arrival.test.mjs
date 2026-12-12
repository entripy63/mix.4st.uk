import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../../playback-diagnostics.js', import.meta.url), 'utf8');
function capture({ rateEvents = [], discardedEvents = 0, saved = null, origin = 123456 } = {}) {
  let ms = 0, writes = 0, reports = 0, wallOffset = 0;
  const wallStart = Date.parse(saved?.generatedAt) || Date.now();
  const context = vm.createContext({
    performance: { now: () => ms, timeOrigin: origin, getEntriesByType: () => [] },
    aud: Object.assign(new EventTarget(), { buffered: { length: 0 }, currentTime: 12, paused: false }),
    document: Object.assign(new EventTarget(), {
      scripts: [], getElementById: () => new EventTarget()
    }), window: new EventTarget(), sessionStorage: {
      getItem: () => saved === null ? null : JSON.stringify(saved), removeItem() {}, setItem() { writes++; }
    },
    location: { href: 'https://example.invalid/', origin: 'https://example.invalid', pathname: '/' },
    navigator: { userAgent: 'Firefox/test', onLine: true }, URL, Request, TextEncoder,
    CustomEvent: class extends Event { constructor(type, options) { super(type); this.detail = options?.detail; } },
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [wallStart + ms + wallOffset])); }
      static now() { return wallStart + ms + wallOffset; }
    },
    state: { isStream: true }, analyserNode: null, audioCtx: null, gainNode: null, declickNode: null,
    volume: { get: () => .5, isMuted: () => false },
    streamRateControl: { report: () => { reports++; return ({ schema: 1, timeOrigin: 123456,
      status: { phase: 'active', recovery: { reference: 10 } }, discardedEvents,
      events: structuredClone(rateEvents) }); } },
    setInterval: () => 1
  });
  vm.runInContext(source, context);
  return { api: vm.runInContext('playbackDiagnostics', context), context, at(value) { ms = value; },
    wallJump(value) { wallOffset += value; }, costs: () => ({ writes, reports }) };
}
const plain = value => JSON.parse(JSON.stringify(value));

function emit(target, type, detail) {
  const event = new Event(type); event.detail = detail; target.dispatchEvent(event);
}

test('reconnection summaries separate failed requests, pipeline delays, exact overlap and actual waiting', () => {
  const { api, at, context } = capture();
  const audio = context.aud, player = new EventTarget();
  Object.assign(audio, { currentSrc: 'blob:decoder', buffered: { length: 1, start: () => 0, end: () => 43 } });
  api.watchPlayer(player, 0);
  const old = api.connectionRequest(0, 'https://old.example/stream?secret=old');
  at(50); api.arrival('bytes', { request: old, count: 10 });
  at(80); api.arrival('frames', { request: old, count: 2 });
  at(1000); api.reconnectStart();
  const failed = api.connectionRequest(0, 'https://alice:secret@c2.example/private?token=secret');
  at(1100); api.connectionEvent(failed, 'network-error');
  const next = api.connectionRequest(0, 'https://us.example/stream?token=secret');
  api.connectionEvent(next, 'timeout', { timeoutMs: 10000, bufferSeconds: 31 });
  at(1200); api.arrival('bytes', { request: old, count: 3 });
  at(1800); api.connectionEvent(next, 'headers', { status: 200 });
  at(2300); api.arrival('bytes', { request: next, count: 0 });
  at(2700); api.arrival('bytes', { request: next, count: 11 });
  at(5300); api.arrival('frames', { request: next, count: 4 });
  at(5500); emit(player, 'warn', ['Synchronized old and new request.',
    'Found 103 frames (2.731 seconds) of overlapping audio data in new request.', 'secret-warning']);
  at(5600); emit(audio, 'waiting');
  at(5650); emit(audio, 'reserveappend', { source: audio.currentSrc, end: 43, completedEnd: 44, completedMs: 5650 });
  let episode = plain(api.report()).reconnections.episodes[0];
  assert.equal(episode.outcome, 'unresolved', 'A successful match or append does not prove playback resumed');
  assert.equal(episode.minimumReserve, 31);
  assert.equal(episode.lastOldBytesMs, 1200);
  assert.equal(episode.lastOldFramesMs, 80);
  assert.deepEqual(episode.requests.map(request => request.id), [failed, next]);
  assert.equal(episode.requests[0].outcome, 'network-error');
  assert.equal(episode.requests[0].headersMs, undefined);
  assert.deepEqual(episode.matches[0], { ms: 5500, requestId: next, sync: 'frames', overlapSeconds: 2.731 });
  assert.equal(episode.firstAppend.ms, 5650);
  assert.equal(episode.firstAppend.requestId, null, 'The append hook cannot attribute queued frames to a request');
  assert.deepEqual([episode.requests[1].startMs, episode.requests[1].headersMs,
    episode.requests[1].firstBytesMs, episode.requests[1].firstFramesMs], [1100, 1800, 2700, 5300]);
  assert.deepEqual([episode.requests[1].timeoutMs, episode.requests[1].overlapRemainingMs], [10000, null]);
  at(5900); emit(audio, 'playing');
  at(6000); api.reconnectFinish('resumed');
  episode = plain(api.report()).reconnections.episodes[0];
  assert.equal(episode.outcome, 'resumed');
  assert.equal(episode.waitingMs, 300);
  assert.deepEqual(episode.waits, [{ startMs: 5600, endMs: 5900 }]);
  assert.ok(!JSON.stringify(episode).match(/alice|secret|private|blob:/));
  assert.equal(episode.requests[0].proxy, 'c2.example');
  at(8000); api.arrival('bytes', { request: next, count: 50 });
  assert.deepEqual(plain(api.report()).reconnections.episodes[0], episode);
});

test('the actual fetch wrapper allocates IDs before header failure and preserves finite audio payloads', async () => {
  const { api, at, context } = capture();
  Object.assign(context, { AbortController, AbortSignal, DOMException, Response, TransformStream });
  const failure = new TypeError('private connection failure');
  let calls = 0;
  context.window.fetch = async () => {
    if (++calls === 1) throw failure;
    return new Response(new Uint8Array([19, 37, 59]), { headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '3' } });
  };
  const wrapper = await readFile(new URL('../../stream-player.js', import.meta.url), 'utf8');
  vm.runInContext(wrapper.slice(0, wrapper.indexOf('\nlet streamPlayer =')), context);
  const url = 'https://proxy.example/stream?token=secret';
  api.watchStream(url, 0); api.reconnectStart();
  await assert.rejects(context.window.fetch(url), error => error === failure);
  at(350);
  const response = await context.window.fetch(url);
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [19, 37, 59]);
  const requests = plain(api.report()).reconnections.episodes[0].requests;
  assert.equal(requests.length, 2); assert.notEqual(requests[0].id, requests[1].id);
  assert.equal(requests[0].outcome, 'network-error'); assert.equal(requests[0].headersMs, undefined);
  assert.equal(requests[1].headersMs, 350); assert.equal(requests[1].firstBytesMs, 350);
  assert.equal(response[Symbol.for('mix.streamArrivalRequest')], requests[1].id);
});

test('matching categories validate overlap and reject stale players and ambiguous request associations', () => {
  const { api, at } = capture();
  const stale = new EventTarget(), current = new EventTarget();
  api.watchPlayer(stale, 0); api.watchPlayer(current, 0); api.reconnectStart();
  const request = api.connectionRequest(0, 'https://proxy.example/');
  api.arrival('frames', { request, count: 1 });
  emit(stale, 'warn', ['Synchronized old and new request.']);
  assert.equal(api.report().reconnections.episodes[0].matches.length, 0);
  for (const text of ['Found 0 frames (2.731 seconds) of overlapping audio data in new request.',
    'Found 12 frames (-2.731 seconds) of overlapping audio data in new request.',
    'Found 12 frames (301.000 seconds) of overlapping audio data in new request.',
    'Found 12 frames (2.731 seconds) of overlapping audio data in new request. secret']) {
    emit(current, 'warn', ['Synchronized old and new request.', text]);
  }
  emit(current, 'warn', ['Synchronized old and new request with 98.76% confidence.',
    'Found 12 frames (2.731 seconds) of overlapping audio data in new request.']);
  emit(current, 'warn', ['Unable to sync old and new request.']);
  let matches = plain(api.report()).reconnections.episodes[0].matches;
  assert.ok(matches.every(match => match.overlapSeconds === undefined));
  assert.equal(matches[4].sync, 'pcm'); assert.equal(matches[4].confidence, 98.76);
  assert.equal(matches[5].sync, 'failed');
  const concurrent = api.connectionRequest(0, 'https://other.example/');
  api.arrival('frames', { request: concurrent, count: 1 });
  emit(current, 'warn', ['Synchronized old and new request.']);
  matches = plain(api.report()).reconnections.episodes[0].matches;
  assert.equal(matches.at(-1).requestId, null);
  at(100); api.begin();
  api.arrival('bytes', { request, count: 1 }); api.reconnectStart(0); api.reconnectFinish('resumed', 0);
  assert.equal(api.report().reconnections.episodes[0].outcome, 'user-cancelled');
  assert.equal(api.connectionRequest(0, 'https://stale.example/'), undefined);
});

test('reconnection progress remains bounded and never generates or persists reports per chunk', async () => {
  const fixture = capture(), { api, at, context } = fixture;
  api.reconnectStart();
  const id = api.connectionRequest(0, 'https://proxy.example/');
  const before = fixture.costs();
  for (let n = 0; n < 10000; n++) {
    at(n); api.arrival('bytes', { request: id, count: 10 }); api.arrival('frames', { request: id, count: 1 });
  }
  assert.deepEqual(fixture.costs(), before);
  const failure = new Error('private body failure');
  const pending = Promise.reject(failure);
  assert.equal(api.arrivalRead({ read: () => pending }, id), pending);
  await assert.rejects(pending, error => error === failure);
  assert.equal(api.report().reconnections.episodes[0].requests[0].outcome, 'body-error');
  const player = new EventTarget(); api.watchPlayer(player, 0);
  for (let n = 0; n < 10; n++) {
    api.connectionRequest(0, 'https://proxy.example/');
    emit(player, 'warn', ['Unable to sync old and new request.']);
    emit(context.aud, 'waiting'); emit(context.aud, 'playing');
  }
  const episode = api.report().reconnections.episodes[0];
  assert.equal(episode.requests.length, 8); assert.equal(episode.droppedRequests, 3);
  assert.equal(episode.matches.length, 8); assert.equal(episode.droppedMatches, 2);
  for (let n = 0; n < 6; n++) { api.reconnectFinish('resumed'); api.reconnectStart(); }
  assert.equal(api.report().reconnections.episodes.length, 4);
  assert.equal(api.report().reconnections.droppedEpisodes, 3);
  fixture.wallJump(48 * 3600000);
  assert.equal(api.report().reconnections.episodes.length, 4, 'Wall changes must not alter same-page monotonic expiry');
  at(24 * 3600000 + 10000);
  assert.equal(api.report().reconnections.episodes.length, 0);
});

test('unfinished reconnections survive incident reload with their original clock origin and stay unresolved', () => {
  const { api, at } = capture();
  api.reconnectStart(); api.connectionRequest(0, 'https://proxy.example/');
  at(100); api.problem('stream-error');
  const saved = plain(api.report());
  const restored = capture({ saved, origin: 234567 }).api;
  assert.deepEqual(plain(restored.report()).reconnections, saved.reconnections);
  restored.reconnectFinish('resumed');
  assert.equal(restored.report().reconnections.episodes[0].outcome, 'unresolved');
  restored.reconnectStart();
  assert.notEqual(restored.connectionRequest(restored.attempt, 'https://proxy.example/'), saved.reconnections.episodes[0].requests[0].id);
  restored.clear(); assert.equal(restored.report().reconnections.episodes.length, 0);
});

test('replacement decoders and waiting intervals stay independent of matching, and export omissions are explicit', () => {
  const { api, at, context } = capture();
  const audio = context.aud;
  Object.assign(audio, { currentSrc: 'blob:old', buffered: { length: 1, start: () => 0, end: () => 15 } });
  at(100); api.reconnectStart(0, true);
  assert.equal(api.report().reconnections.episodes[0].waits[0].startMs, 100, 'Retain the Waiting that opened the episode');
  const request = api.connectionRequest(0, 'https://proxy.example/');
  emit(audio, 'waiting'); // The ordinary listener must not duplicate the first wait.
  at(200); audio.currentSrc = 'data:placeholder'; audio.loop = true;
  emit(audio, 'playing');
  assert.equal(api.report().reconnections.episodes[0].waits[0].endMs, null);
  at(300); audio.currentSrc = 'blob:new'; audio.loop = false;
  api.arrival('frames', { request, count: 1 });
  emit(audio, 'reserveappend', { source: 'blob:old', end: 15, completedEnd: 18, completedMs: 300 });
  emit(audio, 'reserveappend', { source: audio.currentSrc, end: 15, completedEnd: 15, completedMs: 300 });
  assert.equal(api.report().reconnections.episodes[0].firstAppend, null);
  emit(audio, 'reserveappend', { source: audio.currentSrc, end: 15, completedEnd: 18, completedMs: 300 });
  for (let i = 0; i < 10; i++) { at(400 + i * 100); emit(audio, 'playing'); emit(audio, 'waiting'); }
  api.reconnectFinish('stopped');
  const episode = api.report().reconnections.episodes[0];
  assert.equal(episode.decoderChanges, 1, 'A silent startup placeholder is not a programme decoder');
  assert.equal(episode.firstAppend.ms, 300);
  assert.equal(episode.minimumReserve, 3);
  assert.equal(episode.matches.length, 0);
  assert.equal(episode.waits.length, 8); assert.equal(episode.droppedWaits, 3);
  for (let i = 0; i < 3; i++) {
    api.reconnectStart();
    for (let n = 0; n < 8; n++) api.connectionRequest(0, `https://${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.example/`);
    api.reconnectFinish('resumed');
  }
  context.streamRateControl.report = () => ({ status: { padding: 'x'.repeat(120000) }, events: [] });
  const bounded = plain(api.report());
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 131072);
  assert.ok(bounded.reconnections.droppedEpisodes > 0);
  assert.equal(bounded.reconnections.droppedEpisodes + bounded.reconnections.episodes.length, 4);
});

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
