import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import vm from 'node:vm';
import { allowed, options, record } from './trial.mjs';

test('planning is the default; execution requires an output path and bounded duration', () => {
  assert.deepEqual(options([]), { run: false, hours: 6, output: null });
  assert.throws(() => options(['--run']), /output/);
  for (const hours of ['0', '-1', 'NaN', '13']) assert.throws(() => options(['--hours', hours]), /hours/);
  assert.throws(() => options(['--proxy', 'https://other.example']), /Unknown/);
  assert.equal(options(['--run', '--output', '/tmp/new', '--hours', '2']).hours, 2);
  const result = spawnSync(process.execPath, ['tools/minimum-reserve/trial.mjs'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.match(plan.mode, /PLAN ONLY/);
  assert.equal(plan.startupSeconds, 3);
  assert.equal(plan.playbackRate, 1);
  assert.equal(plan.samplingMs, 100);
});

test('only the selected c2 DVR playlist/stream path is allowed', () => {
  const proxy = 'https://c2.proxy.4st.uk';
  const request = (upstream, method = 'GET', base = proxy) => ({ method: () => method,
    url: () => `${base}/?url=${encodeURIComponent(upstream)}` });
  assert.equal(allowed(request('http://88.208.218.19:9106/listen.pls'), proxy), true);
  assert.equal(allowed(request('http://88.208.218.19:9106/stream?icy=1'), proxy), true);
  for (const req of [
    request('http://88.208.218.19:9107/stream'), request('http://88.208.218.19:9106/other'),
    request('https://streaming.live365.com/a52904'), request('https://jungletrain.net/live'),
    request('http://88.208.218.19:9106/stream', 'POST'),
    request('http://88.208.218.19:9106/stream', 'GET', 'https://h.proxy.4st.uk'),
    request('http://user:pass@88.208.218.19:9106/stream')
  ]) assert.equal(allowed(req, proxy), false);
});

// Run the serialized recorder against synthetic clocks/media only. No Chromium,
// audio service, proxy, endurance tab or collector is accessed by these tests.
async function fixture(overrides = {}) {
  let now = 0, id = 0;
  const timeouts = new Map(), intervals = new Map(), listeners = new Map(), rows = [];
  const aud = { currentTime: 0, currentSrc: 'data:placeholder', paused: false, seeking: false,
    readyState: 4, playbackRate: 1, defaultPlaybackRate: 1,
    buffered: { length: 2, start: i => [0, 20][i], end: i => [3, 40][i] },
    addEventListener(type, fn) { const list = listeners.get(type) || []; list.push(fn); listeners.set(type, list); } };
  class Player { constructor(_url, opts) { this.playbackMethod = 'mediasource'; this.bufferLength = opts.bufferLength; } addEventListener() {} }
  const sandbox = { aud, audioCtx: { state: 'running', sampleRate: 48000 }, streamPlayer: null,
    performance: { now: () => now, timeOrigin: 100000 }, navigator: { userAgent: 'synthetic' },
    document: { visibilityState: 'visible', addEventListener() {} },
    streamRateControl: { status: () => ({ phase: 'off' }), disable() {} },
    playbackDiagnostics: { report: () => ({ synthetic: true }) },
    volume: { set: n => assert.equal(n, 1) },
    resolveStreamPlaybackUrl: async () => 'synthetic-playback', setCurrentStream() {},
    setInterval(fn) { intervals.set(++id, fn); return id; }, clearInterval(n) { intervals.delete(n); },
    setTimeout(fn, delay) { timeouts.set(++id, { fn, delay }); return id; }, clearTimeout(n) { timeouts.delete(n); },
    window: { IcecastMetadataPlayer: Player, saveReserveBatch: async batch => { rows.push(...batch); } } };
  sandbox.playStream = () => {
    if (sandbox.streamRateControl.automatic) sandbox.streamRateControl.phase = 'active';
    sandbox.streamPlayer = new sandbox.window.IcecastMetadataPlayer('test', { bufferLength: 10 });
  };
  Object.assign(sandbox, overrides);
  const context = vm.createContext(sandbox);
  const result = vm.runInContext(`(${record.toString()})({hours: 1})`, context);
  await Promise.resolve(); await Promise.resolve();
  return { aud, sandbox, rows, result,
    fire: (type, detail) => { for (const fn of listeners.get(type) || []) fn({ type, detail }); },
    tick(ms) { now = ms; for (const fn of intervals.values()) fn(); },
    async finish() { const timer = [...timeouts.values()].find(t => t.delay === 15000); assert(timer); timer.fn(); return result; },
    async duration() { [...timeouts.values()].find(t => t.delay === 3600000).fn(); return result; } };
}

test('initial placeholder/source setup is not a failure; first real wait retains zero reserve and append evidence', async () => {
  const f = await fixture();
  f.tick(100); f.fire('playing'); // Silent warmup must not arm fault detection.
  f.fire('waiting');
  f.aud.currentSrc = 'blob:real'; f.tick(200); f.fire('playing'); f.tick(300);
  f.fire('reserveappend', { source: 'blob:real', rate: 1, ms: 250, media: 0.05, reserve: 1.17, completionMs: 4 });
  f.aud.currentTime = 3; f.fire('waiting');
  const outcome = await f.finish();
  assert.equal(outcome.reason, 'boundary-observed');
  assert.equal(outcome.firstPlaying, 200);
  assert.equal(outcome.issue.reason, 'waiting');
  assert.equal(outcome.issue.reserve, 0); // Must not report the disconnected 20–40s range.
  assert.equal(outcome.lost, 0);
  assert.equal(f.rows.find(r => r.kind === 'pre-append').preAppendReserve, 1.17);
  assert.equal(f.rows.find(r => r.kind === 'construction').trialBufferLength, 3);
});

test('the disposable trial stays uncompensated despite automatic test-site defaults', async () => {
  const control = { automatic: true, phase: 'off',
    status() { return { phase: this.phase }; },
    disable() { this.automatic = false; this.phase = 'off'; } };
  const f = await fixture({ streamRateControl: control });
  f.aud.currentSrc = 'blob:real'; f.fire('playing'); f.tick(1000);
  const outcome = await f.duration();
  assert.equal(outcome.issue, null);
  assert.equal(control.phase, 'off');
  assert.equal(f.rows.at(-1).rate, 1);
});

test('clock resets invalidate the segment rather than yielding a low-reserve conclusion', async () => {
  const f = await fixture();
  f.aud.currentSrc = 'blob:real'; f.fire('playing');
  f.aud.currentTime = 2; f.tick(100);
  f.aud.currentTime = 0.5; f.tick(200);
  const outcome = await f.finish();
  assert.equal(outcome.issue.reason, 'media-clock-reset');
  assert.equal(outcome.issue.reserve, 2.5);
});

test('a hanging resolver still reaches the startup deadline', async () => {
  const f = await fixture({ resolveStreamPlaybackUrl: () => new Promise(() => {}) });
  f.tick(61000);
  const outcome = await f.result;
  assert.equal(outcome.reason, 'startup-timeout');
  assert.equal(outcome.firstPlaying, null);
});

test('failed evidence writes are counted and cannot become a clean result', async () => {
  const f = await fixture();
  f.sandbox.window.saveReserveBatch = async () => { throw new Error('synthetic disk failure'); };
  f.aud.currentSrc = 'blob:real'; f.fire('playing'); f.fire('waiting');
  const outcome = await f.finish();
  assert.equal(outcome.reason, 'recording-error');
  assert(outcome.lost > 0);
  assert.match(outcome.error, /disk failure/);
});

test('duration limit without an event is recorded without inventing a failure threshold', async () => {
  const f = await fixture();
  f.aud.currentSrc = 'blob:real'; f.fire('playing'); f.tick(100);
  const outcome = await f.duration();
  assert.equal(outcome.reason, 'duration-limit');
  assert.equal(outcome.issue, null);
});
