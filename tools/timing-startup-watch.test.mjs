import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('./timing-startup-watch-20261216.js', import.meta.url), 'utf8');
const HOUR = 3600000;
const flush = () => new Promise(resolve => setImmediate(resolve));

function harness({ hostname = 'f.4st.uk', collision = false } = {}) {
  let now = 0, nextTimer = 0, fail = false, holdClose = false, release = null;
  const files = new Map(), timers = new Map(), commits = [];
  const forbidden = () => { throw new Error('Watcher must remain passive'); };
  function worker() {
    return Object.assign(new EventTarget(), { postMessage: forbidden, terminate: forbidden });
  }
  const initialWorker = worker();
  const context = vm.createContext({
    window: { showDirectoryPicker: async () => ({
      async getFileHandle(name, { create = false } = {}) {
        if (!files.has(name) && !create && !collision) throw new DOMException('Missing', 'NotFoundError');
        if (create && !files.has(name)) files.set(name, '');
        return { async createWritable() {
          let text;
          return {
            async write(value) { if (fail) throw new Error('Disk unavailable'); text = value; },
            async close() {
              if (holdClose) {
                holdClose = false;
                await new Promise(resolve => { release = resolve; });
              }
              files.set(name, text); commits.push({ name, text });
            },
            async abort() {}
          };
        } };
      }
    }) },
    location: { hostname }, navigator: { userAgent: 'isolated-test' },
    crypto: { randomUUID: () => 'test-run' },
    performance: { now: () => now, timeOrigin: 123456 },
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [Date.UTC(2026, 11, 17) + now])); }
      static now() { return Date.UTC(2026, 11, 17) + now; }
    },
    setTimeout(callback, ms) { timers.set(++nextTimer, { callback, due: now + ms }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    document: { hidden: false, hasFocus: () => true }, console: { info() {} },
    tempoWorker: initialWorker,
    aud: Object.freeze({ currentTime: 17, paused: false, readyState: 4, playbackRate: .9998,
      play: forbidden, pause: forbidden,
      buffered: { length: 2, start: i => [10, 100][i], end: i => [76, 180][i] } }),
    audioCtx: Object.freeze({ currentTime: 29, state: 'running', sampleRate: 48000,
      suspend: forbidden, resume: forbidden }),
    tempo: { bpm: 91, sampleRate: 47993, shsPeriod: 31, shsPer: .73, maxLag: 101, lastCorrMax: .61 },
    fetch: forbidden, Worker: forbidden,
    analyserNode: new Proxy({}, { get: forbidden }),
    playbackDiagnostics: { report: forbidden }, streamRateControl: new Proxy({}, { get: forbidden })
  });
  vm.runInContext(source, context);
  const api = context.window.timingStartupWatch;
  return { api, context, files, commits, timers, worker,
    at(ms) { assert.ok(ms >= now); now = ms; },
    emit(data = { type: 'tick' }, target = context.tempoWorker) {
      const event = new Event('message'); event.data = data; target.dispatchEvent(event);
    },
    async check(ms) {
      this.at(ms);
      const entry = [...timers].sort((a, b) => a[1].due - b[1].due)[0];
      assert.ok(entry && entry[1].due <= now, 'A watcher timer must actually be due');
      timers.delete(entry[0]); entry[1].callback(); await flush();
    },
    reports() { return [...files.values()].filter(Boolean).map(text => JSON.parse(text)); },
    fail(value) { fail = value; },
    hold() { holdClose = true; }, release() { assert.ok(release); release(); release = null; }
  };
}

test('the default run saves 48 bounded hourly parts and stops without a 49th part', async () => {
  const h = harness();
  await h.api.start();
  assert.equal(h.api.status().limitMinutes, 2880);
  // Exercise a full hour of five-second sampling, then later hours sparsely.
  // Advancing simulated time skips absent observations rather than backfilling.
  for (let ms = 5000; ms < HOUR; ms += 5000) await h.check(ms);
  for (let hour = 1; hour < 48; hour++) {
    await h.check(hour * HOUR);
    await h.check(hour * HOUR + 5000);
  }
  const firstPart = [...h.files.values()][0];
  await h.check(48 * HOUR);
  const reports = h.reports();
  assert.equal(reports.length, 48);
  assert.equal(reports[0].minutes.length, 60);
  assert.equal(reports[0].minutes.flatMap(m => m?.observations ?? []).length, 720);
  assert.equal([...h.files.values()][0], firstPart, 'Completed parts are not rewritten by later hours');
  for (const [i, report] of reports.entries()) {
    assert.equal(report.schema, 2);
    assert.equal(report.runId, 'test-run');
    assert.equal(report.part, i + 1);
    assert.equal(report.firstMinute, i * 60);
    assert.equal(report.timeOrigin, 123456);
    assert.equal(report.durationMs, 48 * HOUR);
    assert.ok(report.minutes.length <= 60);
    const rows = report.minutes.flatMap(m => m?.observations ?? []);
    assert.equal(rows[0].ms, i * HOUR);
    assert.ok(rows.every(row => row.ms >= i * HOUR && row.ms < (i + 1) * HOUR));
    assert.ok(rows.every(row => row.reserve === 59 && row.playbackRate === .9998 && row.bpm === 91));
    assert.equal(report.stopReason, i === 47 ? 'duration reached' : 'hourly rollover');
  }
  assert.equal(h.api.status().active, false);
  assert.equal(h.api.status().pendingWrites, 0);
  assert.equal(h.api.status().unsavedPart, null);
  assert.equal(h.timers.size, 0);
  h.at(49 * HOUR); h.emit(); await h.api.save();
  assert.equal(h.api.status().elapsedMinutes, 2880);
  assert.deepEqual(h.reports(), reports);
});

test('worker delivery crosses hourly boundaries without losing gaps or confusing Worker replacements', async () => {
  const h = harness(); await h.api.start();
  h.at(HOUR - 70); h.emit();
  h.at(HOUR - 20); h.emit();
  h.at(HOUR + 5); h.emit();
  h.at(HOUR + 7); h.emit({ type: 'result', sampleRate: 48005 });
  h.at(HOUR + 15); h.emit();
  h.at(HOUR + 25); h.emit({ type: 'result', sampleRate: 47991 });
  assert.equal(h.commits.length, 1, 'Worker callbacks never serialize or save files');
  await h.api.save();
  let [a, b] = h.reports();
  assert.deepEqual([a.minutes[59].ticks, a.minutes[59].gaps, a.minutes[59].gapSumMs], [2, 1, 50]);
  assert.deepEqual([b.minutes[0].minute, b.minutes[0].ticks, b.minutes[0].gaps,
    b.minutes[0].gapSumMs, b.minutes[0].maxGapMs], [60, 2, 2, 35, 25]);
  assert.deepEqual([b.minutes[0].minSampleRate, b.minutes[0].maxSampleRate], [47991, 48005]);
  const oldWorker = h.context.tempoWorker;
  h.context.tempoWorker = h.worker();
  await h.check(HOUR + 5000);
  h.at(HOUR + 5010); h.emit({ type: 'tick' }, oldWorker); h.emit();
  h.at(HOUR + 5040); h.emit();
  await h.api.stop();
  [a, b] = h.reports();
  assert.equal(b.minutes[0].ticks, 4);
  assert.equal(b.minutes[0].gaps, 3);
  assert.equal(b.minutes[0].gapSumMs, 65);
  assert.equal(b.minutes[0].observations[0].workerId, 2);
  assert.equal(b.minutes[0].observations[0].sampleGapMs, HOUR + 5000);
  assert.equal(b.stopReason, 'manual');
});

test('late callbacks skip unobserved hours and long-gap detail stays bounded', async () => {
  const h = harness(); await h.api.start();
  h.at(1); h.emit();
  await h.check(3 * HOUR + 600000);
  for (let i = 0; i < 40; i++) { h.at(3 * HOUR + 600001 + 200 * i); h.emit(); }
  await h.api.stop();
  const [a, b] = h.reports();
  assert.equal(h.files.size, 2);
  assert.equal(a.minutes.length, 1);
  assert.equal(b.firstMinute, 180);
  assert.equal(b.minutes.length, 11);
  assert.equal(b.minutes.filter(Boolean).length, 1);
  const minute = b.minutes[10];
  assert.equal(minute.ticks, 40);
  assert.equal(minute.over100Ms, 40);
  assert.equal(minute.longGaps.length, 32);
  assert.equal(minute.droppedLongGaps, 8);
  assert.equal(minute.observations[0].sampleGapMs, 3 * HOUR + 600000);
});

test('failed rollover saves retain both tails for retry and stop before an unbounded backlog', async () => {
  const h = harness(); await h.api.start();
  h.at(HOUR - 5); h.emit();
  h.fail(true);
  await h.check(HOUR);
  assert.match(h.api.status().error, /Disk unavailable/);
  assert.ok(h.api.status().unsavedPart.endsWith('part-001.json'));
  assert.equal(h.api.status().active, true);
  h.at(HOUR + 100); h.emit();
  await assert.rejects(h.api.save(), /Disk unavailable/);
  await h.check(2 * HOUR);
  assert.equal(h.api.status().active, false);
  assert.equal(h.api.status().part, 2);
  assert.equal(h.api.status().stopReason, 'unsaved hourly part');
  assert.equal(h.timers.size, 0);
  h.fail(false); await h.api.save();
  assert.equal(h.api.status().error, null);
  assert.equal(h.api.status().unsavedPart, null);
  const [a, b] = h.reports();
  assert.equal(a.minutes[59].ticks, 1);
  assert.equal(b.minutes[0].ticks, 1);
  assert.equal(b.stopReason, 'unsaved hourly part');
  assert.equal(h.files.size, 2);
});

test('an in-flight pre-rollover save cannot discard the hourly tail', async () => {
  const h = harness(); await h.api.start();
  h.at(HOUR - 100); h.emit();
  h.hold(); const pending = h.api.save(); await flush();
  h.at(HOUR - 10); h.emit();
  h.at(HOUR + 10); h.emit();
  h.release(); await pending;
  assert.ok(h.api.status().unsavedPart.endsWith('part-001.json'));
  await h.api.stop();
  const [a, b] = h.reports();
  assert.equal(a.minutes[59].ticks, 2);
  assert.equal(a.stopReason, 'hourly rollover');
  assert.equal(b.minutes[0].ticks, 1);
  assert.equal(b.minutes[0].gapSumMs, 20);
});

test('a failed final save can be retried after capture has stopped', async () => {
  const h = harness(); await h.api.start({ hours: 1 });
  h.at(500); h.emit();
  h.fail(true); await h.check(HOUR);
  assert.equal(h.api.status().active, false);
  assert.match(h.api.status().error, /Disk unavailable/);
  assert.equal(h.api.status().part, 1);
  h.at(HOUR + 100); h.emit();
  h.fail(false); await h.api.save();
  const [report] = h.reports();
  assert.equal(report.minutes[0].ticks, 1);
  assert.equal(report.stopReason, 'duration reached');
  assert.equal(report.durationMs, HOUR);
});

test('unsafe durations, production hosts and existing files are rejected', async () => {
  assert.throws(() => harness({ hostname: 'mixes.4st.uk' }), /test tab/);
  const h = harness();
  for (const hours of [0, 49, NaN]) await assert.rejects(h.api.start({ hours }), /1–48 hours/);
  assert.equal(h.files.size, 0);
  const existing = harness({ collision: true });
  await assert.rejects(existing.api.start(), /refusing to overwrite/);
  assert.equal(existing.commits.length, 0);
  assert.equal(existing.api.status().active, false);
});
