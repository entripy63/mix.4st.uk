import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const source = await readFile(new URL('./collector.js', import.meta.url), 'utf8');
process.env.TZ = 'UTC';

function session(host = 't.4st.uk') {
  let now = Date.parse('2026-11-06T11:07:04.453Z');
  let monotonic = 0;
  let tick;
  let permission = 'granted';
  let failWrite = false, writeGate = null;
  const files = new Map();
  const media = { currentTime: 100, playbackRate: 1, paused: false, ended: false,
    seeking: false, readyState: 4, currentSrc: 'blob:private-identity', srcObject: null };
  let ranges = [[0, 104], [200, 500]];
  const aud = new EventTarget();
  for (const name of Object.keys(media)) {
    Object.defineProperty(aud, name, { get: () => media[name],
      set() { throw new Error(`Collector must not write ${name}`); } });
  }
  Object.defineProperty(aud, 'buffered', { get: () => ({ length: ranges.length,
    start: index => ranges[index][0], end: index => ranges[index][1] }) });
  for (const name of ['play', 'pause', 'load', 'fastSeek']) aud[name] = () => { throw new Error(`Must not call ${name}`); };
  const player = () => Object.assign(new EventTarget(), { state: 'playing', playbackMethod: 'mediasource' });
  const report = () => ({ schemaVersion: 1, page: `https://${host}/`,
    generatedAt: new Date(now).toISOString(), current: { currentTime: now / 1000,
      requested: { address: 'https://example.invalid/audio' } } });
  const directory = {
    queryPermission: async () => permission,
    async getFileHandle(name, options) {
      if (!files.has(name) && !options?.create) {
        throw Object.assign(new Error('Missing'), { name: 'NotFoundError' });
      }
      return { async createWritable() {
        let data;
        return {
          async write(text) {
            if (failWrite) throw new Error('Disk full');
            if (writeGate) await writeGate;
            data = text;
          },
          async close() { files.set(name, data); },
          async abort() {}
        };
      } };
    }
  };
  const context = vm.createContext({
    window: Object.assign(new EventTarget(), { showDirectoryPicker: async () => directory }),
    location: { origin: `https://${host}`, pathname: '/', href: `https://${host}/` },
    document: Object.assign(new EventTarget(), { hidden: false, scripts: [
      { src: `https://${host}/stream-player.js?v=wrapper-hash` },
      { src: `https://${host}/vendor/icecast-metadata-player-1.17.13.main.min.js?v=vendor-hash` }
    ] }),
    playbackDiagnostics: { report, attempt: 1,
      captureArrivals(enabled) { this.enabled = enabled; },
      arrivals() { return this.enabled ? { version: 1, producers: { fetch: 1, vendor: 1 }, requests: [], decoders: [] } : null; }
    }, URL, aud, streamPlayer: player(),
    state: { isStream: true, userPausedStream: false }, crypto: webcrypto,
    performance: { now: () => monotonic, timeOrigin: now },
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    },
    console: { info() {}, warn() {}, error() {} },
    setInterval(callback) { tick = callback; return 1; },
    clearInterval() { tick = null; }
  });
  vm.runInContext(source, context);
  return {
    api: context.window.diagnosticCollector, files, context, report, media, player,
    reports: () => [...files.keys()].filter(name => name.startsWith('MR-')),
    study: () => JSON.parse(files.get(context.window.diagnosticCollector.status().study.lastFile)),
    ranges(value) { ranges = value; },
    mediaEvent(type) { aud.dispatchEvent(new Event(type)); },
    append(reserve, overrides = {}) {
      const event = new Event('reserveappend');
      event.detail = { source: media.currentSrc, ms: monotonic, media: media.currentTime,
        reserve, rate: media.playbackRate, completionMs: 2, ...overrides };
      aud.dispatchEvent(event);
    },
    elapse(ms) { now += ms; monotonic += ms; },
    libraryEvent(type, detail) {
      const event = new Event(type);
      event.detail = detail;
      context.streamPlayer.dispatchEvent(event);
    },
    wallJump(ms) { now += ms; },
    deny() { permission = 'denied'; }, allow() { permission = 'granted'; },
    diskFull(value) { failWrite = value; },
    holdWrites() {
      let release;
      writeGate = new Promise(resolve => { release = resolve; });
      return () => { writeGate = null; release(); };
    },
    async advance(ms) {
      now += ms;
      monotonic += ms;
      tick?.();
      await new Promise(resolve => setImmediate(resolve));
    }
  };
}

test('actual report identity names captures; due times, late saves and stop', async () => {
  const t = session();
  const m = session('m.4st.uk');
  await t.api.start();
  await m.api.start({ hours: 3 });
  const first = 'MR-261106-110704-453-t.4st.uk.txt';
  assert.equal(t.api.status().lastFile, first);
  assert.deepEqual(JSON.parse(t.files.get(first)), t.report());
  assert.equal(m.api.status().lastFile, 'MR-261106-110704-453-m.4st.uk.txt');
  await t.advance(12 * 3600000 - 1);
  assert.equal(t.reports().length, 1);
  await t.advance(1);
  assert.equal(t.reports().length, 2);
  assert.equal(t.api.status().lastFile, 'MR-261106-230704-453-t.4st.uk.txt');
  await t.advance(25 * 3600000);
  assert.equal(t.reports().length, 3); // One actual capture, not two invented missed ones.
  assert.equal(t.api.status().lastFile, 'MR-261108-000704-453-t.4st.uk.txt');
  t.elapse(1); await t.api.stop();
  assert.equal(t.reports().length, 4); // stop writes the final checkpoint.
  await t.advance(24 * 3600000);
  assert.equal(t.reports().length, 4);
  assert.equal(t.api.status().running, false);
  assert.equal(t.api.status().nextDue, null);
});

test('simple startup defaults to arrivals and refinement requests save controller evidence without playback writes', async () => {
  const s = session();
  let baseline = 0;
  s.context.streamRateControl = { status: () => ({ phase: 'active', recovery: { enabled: true, refinementEnabled: true, baselinePpm: baseline } }) };
  s.context.playbackDiagnostics.report = () => ({ ...s.report(), rateControl: {
    status: s.context.streamRateControl.status(), events: [{ type: 'reserve-baseline-refined', baselinePpm: baseline }] } });
  const started = await s.api.start();
  assert.equal(started.options.hours, 12); assert.equal(started.options.arrivals, true);
  assert.equal(started.arrivalProducers.fetch, 1); assert.equal(started.arrivalProducers.vendor, 1);
  assert.equal(started.rateControl.recovery.refinementEnabled, true);
  assert.equal(s.study().arrivalRequested, true);
  baseline = -25; s.context.window.dispatchEvent(new Event('streamratecontrolrefined'));
  s.diskFull(true); await s.advance(5000);
  assert.equal(s.api.status().refinementReportPending, true);
  s.diskFull(false); await s.advance(60000);
  const saved = JSON.parse(s.files.get(s.api.status().lastFile));
  assert.equal(saved.rateControl.status.recovery.baselinePpm, -25);
  assert.equal(s.api.status().refinementReportPending, false);
  assert.equal(s.reports().length, 2); // No wait for the 12-hour deadline.
  s.media.paused = true; s.mediaEvent('pause'); s.elapse(1);
  const stopped = await s.api.stop();
  assert.equal(stopped.running, false); assert.equal(stopped.stopping, false);
  assert(s.study().minutes.some(m => m.events.some(e => e.type === 'media:pause')));
  assert.equal(s.reports().length, 3);
});

test('finish waits for an existing write and failed final saves leave collection available to retry', async () => {
  const s = session(); await s.api.start(); s.elapse(10);
  const release = s.holdWrites();
  const writing = s.api.saveStudy();
  await new Promise(resolve => setImmediate(resolve));
  const finishing = s.api.stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.api.status().running, true); assert.equal(s.api.status().stopping, true);
  await assert.rejects(s.api.start(), /already starting or running/);
  release(); await writing; await finishing;
  assert.equal(s.api.status().running, false);
  s.elapse(1); await s.api.start(); s.elapse(1); s.diskFull(true);
  await assert.rejects(s.api.stop(), /Disk full/);
  assert.equal(s.api.status().running, true); assert.equal(s.api.status().stopping, false);
  s.diskFull(false); s.elapse(1); await s.api.stop();
  assert.equal(s.api.status().running, false);
});

test('permission and disk failures stay visible, preserve last success, and retry', async () => {
  const s = session();
  await s.api.start({ hours: 1 });
  const first = s.api.status().lastFile;
  s.deny();
  await s.advance(3600000);
  assert.equal(s.reports().length, 1);
  assert.match(s.api.status().error, /permission lost/);
  assert.equal(s.api.status().lastFile, first);
  s.allow();
  s.diskFull(true);
  await s.advance(60000);
  assert.match(s.api.status().error, /Disk full/);
  assert.equal(s.reports().length, 1);
  s.diskFull(false);
  await s.advance(60000);
  assert.equal(s.reports().length, 2);
  assert.equal(s.api.status().error, null);
});

test('wrong page, duplicate names, invalid intervals and cancelled picker cannot save', async () => {
  const s = session();
  await assert.rejects(s.api.start({ hours: 0 }), /positive/);
  await s.api.start();
  const original = [...s.files.values()][0];
  await assert.rejects(s.api.saveNow(), /already exists/);
  assert.equal([...s.files.values()][0], original);
  s.context.playbackDiagnostics.report = () => ({ ...s.report(), page: 'https://m.4st.uk/' });
  await s.advance(12 * 3600000);
  assert.match(s.api.status().error, /identity changed/);
  assert.equal(s.reports().length, 1);
  await assert.rejects(s.api.start(), /already starting or running/);
  await assert.rejects(s.api.stop(), /identity changed/);
  assert.equal(s.api.status().running, true);
  s.context.playbackDiagnostics.report = s.report;
  s.elapse(1); await s.api.stop();
  s.context.window.showDirectoryPicker = async () => { throw new Error('User cancelled'); };
  await assert.rejects(s.api.start(), /User cancelled/);
  assert.equal(s.api.status().running, false);
  assert.equal(s.reports().length, 2);
});

test('study records contiguous reserve and independent clocks, not the furthest buffered range', async () => {
  const s = session();
  s.media.currentTime = 300000; // Beyond the original 75-hour boundary.
  s.ranges([[299999, 300010], [400000, 400200]]);
  await s.api.start();
  for (let i = 1; i <= 12; i++) {
    s.media.currentTime = 300000 + i * 5;
    s.ranges([[s.media.currentTime - 2, 300010 + i * 5 * 0.9998], [400000, 400200]]);
    await s.advance(5000);
  }
  const study = s.study();
  assert.equal(study.minutes[0].samples.length, 12);
  const samples = study.minutes.flatMap(minute => minute.samples);
  const first = samples[0], last = samples.at(-1);
  assert.equal(first[3], 10);
  assert.ok(Math.abs(last[3] - 9.988) < 1e-8);
  assert.ok(Math.abs((last[2] - first[2]) / (last[1] - first[1]) - 0.9998) < 1e-10);
  assert.ok(samples.every(sample => sample[8] === 1 && sample[5] === first[5]));
  assert.equal(study.assets.at(-1).version, 'vendor-hash');
  assert.equal(study.assets[0].version, 'wrapper-hash');
  assert.ok(!JSON.stringify(study).includes('blob:private-identity'));
  // Time in a disconnected later range is not playable reserve.
  s.media.currentTime = 300100;
  await s.advance(5000);
  await s.api.saveStudy();
  const absent = s.study().minutes.at(-1).samples.at(-1);
  assert.equal(absent[2], null);
  assert.equal(absent[3], null);
  assert.equal(absent[8], 0);
});

test('equal-rate burst delivery retains its buffer oscillation without a net rate deficit', async () => {
  const s = session();
  s.ranges([[99, 130]]);
  await s.api.start();
  for (let i = 1; i <= 18; i++) {
    s.media.currentTime = 100 + i * 5;
    s.ranges([[s.media.currentTime - 2, 130 + Math.floor(i / 3) * 15]]);
    await s.advance(5000);
  }
  await s.api.saveStudy();
  const samples = s.study().minutes.flatMap(minute => minute.samples);
  const first = samples[0], last = samples.at(-1);
  assert.equal((last[2] - first[2]) / (last[1] - first[1]), 1);
  assert.equal(Math.min(...samples.map(sample => sample[3])), 20);
  assert.equal(Math.max(...samples.map(sample => sample[3])), 30);
  assert.ok(samples.every(sample => sample[5] === first[5] && sample[8] === 1));
});

test('recovery, pauses, rate/backend/source changes and scheduling gaps split study segments', async () => {
  const s = session();
  await s.api.start();
  const before = s.study().minutes[0].samples[0][5];
  s.libraryEvent('retrying');
  const overlap = 'Found 103 frames (2.731 seconds) of overlapping audio data in new request.';
  s.libraryEvent('warn', ['Synchronized old and new request.', overlap]);
  const later = 'Later-frame CRC recovery skipped 48 incoming frames.';
  s.libraryEvent('warn', ['Synchronized old and new request.', later, 'private-warning']);
  for (const count of ['0', '8193', '-1', '8.5', '8 incoming frames. private']) {
    s.libraryEvent('warn', ['Synchronized old and new request.', `Later-frame CRC recovery skipped ${count} incoming frames.`]);
  }
  s.libraryEvent('warn', [later]); // An anchor alone is not successful recovery.
  s.libraryEvent('warn', ['Synchronized old and new request with 98% confidence.', later, overlap]);
  s.libraryEvent('warn', ['Unable to sync old and new request.', later, overlap]);
  s.ranges([[99, 100.008], [200, 500]]);
  s.mediaEvent('waiting');
  s.libraryEvent('warn', ['Unable to sync old and new request.', 'Buffer underrun after syncing for 2 seconds.', 'https://secret.invalid/?token=private']);
  s.mediaEvent('pause');
  s.mediaEvent('playing'); // Even if the whole pause is shorter than a sample interval.
  s.media.playbackRate = 0.999;
  s.context.document.hidden = true;
  s.context.document.dispatchEvent(new Event('visibilitychange'));
  s.wallJump(3600000);
  await s.advance(20000);
  s.context.streamPlayer = s.player();
  s.context.streamPlayer.playbackMethod = 'webaudio';
  s.media.currentSrc = 'blob:another-private-identity';
  s.media.currentTime = 0;
  s.context.playbackDiagnostics.attempt = 2;
  await s.advance(5000);
  await s.api.saveStudy();
  const minutes = s.study().minutes;
  const samples = minutes.flatMap(minute => minute.samples);
  assert.equal(samples.length, 3); // No invented samples during the gap.
  assert.ok(samples[1][5] > before);
  assert.equal(samples[1][4], 0.999);
  assert.equal(samples[2][6], 2);
  assert.equal(samples[2][7], 2);
  assert.equal(samples[2][8], 0); // Web Audio is not a measurable MSE reserve.
  assert.equal(samples[2][9], 2);
  const events = minutes.flatMap(minute => minute.events);
  for (const type of ['library:retrying', 'media:waiting', 'media:pause', 'media:playing',
    'sample-gap', 'wall-clock-change', 'rate-change', 'media-clock-jump', 'source-change', 'backend-change', 'visibility-change']) {
    assert.ok(events.some(event => event.type === type), type);
  }
  assert.equal(events.filter(event => event.sync === 'frames').length, 7);
  assert.deepEqual(events.filter(event => event.overlapSeconds !== undefined).map(event => event.overlapSeconds), [2.731]);
  assert.deepEqual(events.filter(event => event.crcPath).map(({ sync, crcPath, skippedFrames }) => ({ sync, crcPath, skippedFrames })),
    [{ sync: 'frames', crcPath: 'later', skippedFrames: 48 }]);
  assert.ok(events.filter(event => event.crcPath !== 'later').every(event => !('skippedFrames' in event)));
  assert.ok(Math.abs(events.find(event => event.type === 'media:waiting').playback.reserve - 0.008) < 1e-10);
  assert.ok(events.some(event => event.sync === 'failed' && event.reason === 'reserve-exhausted'));
  assert.ok(!JSON.stringify(s.study()).includes('private'));
  s.elapse(1); await s.api.stop();
  const original = s.files.get(s.api.status().study.lastFile);
  s.mediaEvent('waiting');
  s.libraryEvent('retrying');
  await s.advance(60000);
  assert.equal(s.files.get(s.api.status().study.lastFile), original);
});

test('default arrival evidence survives Waiting while explicit opt-out supports older pages', async () => {
  const legacy = session();
  delete legacy.context.playbackDiagnostics.captureArrivals;
  delete legacy.context.playbackDiagnostics.arrivals;
  await assert.rejects(legacy.api.start(), /Arrival capture requires/);
  await legacy.api.start({ arrivals: false });
  assert.equal(legacy.study().arrivalRequested, false);
  const s = session();
  delete s.context.playbackDiagnostics.captureArrivals;
  await assert.rejects(s.api.start(), /Arrival capture requires/);
  assert.equal(s.files.size, 0);
  let enabled = false;
  s.context.playbackDiagnostics.captureArrivals = value => { enabled = value; };
  s.context.playbackDiagnostics.arrivals = () => enabled ? { version: 1,
    requests: [{ id: 2, bytes: { total: 301 } }], decoders: [], producers: { fetch: 1, vendor: 0 } } : null;
  await s.api.start({ arrivals: true });
  s.media.readyState = 2;
  s.mediaEvent('waiting');
  await s.advance(5000);
  await s.api.saveStudy();
  const study = s.study();
  const row = Object.fromEntries(study.columns.map((key, i) => [key, study.minutes[0].samples.at(-1)[i]]));
  assert.equal(study.arrivalRequested, true);
  assert.equal(row.eligible, 0);
  assert.equal(row.refill, null);
  assert.equal(row.arrival.requests[0].bytes.total, 301);
  assert.equal(row.arrival.producers.vendor, 0); // Unsupported is not an observed absence.
  s.elapse(1); await s.api.stop();
  assert.equal(enabled, false);
});

test('paired study exports timed window minima, not the latest append or held amber', async () => {
  const s = session();
  await s.api.start();
  s.elapse(750);
  s.append(1.4, { completionMs: 9 });
  s.elapse(1000);
  s.append(0); // A genuine zero is a valid low, not missing data.
  s.elapse(250);
  s.append(2.7, { completionMs: 4 });
  await s.advance(3000);
  await s.api.saveStudy();
  const study = s.study();
  assert.equal(study.schemaVersion, 4);
  assert.equal(study.collectorVersion, 6);
  const row = Object.fromEntries(study.columns.map((key, i) => [key, study.minutes[0].samples.at(-1)[i]]));
  assert.equal(row.reserve, 4); // Purple still comes from the native containing range.
  assert.equal(row.appendReserve, 0);
  assert.equal(row.appendMs, 1750);
  assert.equal(row.appendMedia, 100);
  assert.equal(row.appendCount, 3);
  assert.equal(row.appendCompletionMs, 9); // Largest delay, not just the selected low's delay.
  assert.equal(row.appendSinceMs, 0);
  assert.equal(row.refill, null); // Old observers do not acquire invented post-append geometry.
  await s.advance(5000);
  await s.api.saveStudy();
  const empty = Object.fromEntries(s.study().columns.map((key, i) => [key, s.study().minutes[0].samples.at(-1)[i]]));
  assert.equal(empty.appendReserve, null);
  assert.equal(empty.appendMs, null);
  assert.equal(empty.appendMedia, null);
  assert.equal(empty.appendCompletionMs, null);
  assert.equal(empty.appendCount, 0);
  assert.equal(empty.appendSinceMs, null);
  assert.ok(!JSON.stringify(study).includes('blob:private-identity'));
});

test('refill summaries retain timed geometry without conflating pre/post extrema or holding old data', async () => {
  const s = session();
  await s.api.start();
  const emit = (advance, ms, media, end, completedMs, completedMedia, completedEnd) => {
    s.elapse(advance);
    s.media.currentTime = completedMedia;
    s.append(end - media, { ms, media, end, completedMs, completedMedia, completedEnd,
      completionMs: completedMs - ms });
  };
  emit(1000, 750, 100, 101.4, 1000, 100.25, 102.4);
  emit(1100, 1900, 100.5, 100.5, 2100, 100.8, 103);
  emit(1100, 3150, 101, 103.7, 3200, 101.05, 104);
  emit(1000, 4180, 101.2, 101.9, 4200, 101.3, 102.1);
  await s.advance(800);
  await s.api.saveStudy();
  const study = s.study();
  const row = Object.fromEntries(study.columns.map((key, i) => [key, study.minutes[0].samples.at(-1)[i]]));
  assert.equal(study.schemaVersion, 4);
  assert.equal(study.collectorVersion, 6);
  assert.equal(row.appendReserve, 0);
  assert.equal(row.appendCompletionMs, 250);
  assert.equal(row.refill.count, 4);
  assert.equal(row.refill.missingCount, 0);
  assert.ok(Math.abs(row.refill.endAdvanceSeconds - 4) < 1e-9);
  assert.equal(row.refill.largestGapMs, 1250);
  assert.deepEqual(row.refill.first, [750, 100, 101.4, 1000, 100.25, 102.4]);
  assert.deepEqual(row.refill.last, [4180, 101.2, 101.9, 4200, 101.3, 102.1]);
  assert.deepEqual(row.refill.lowestPre, [1900, 100.5, 100.5, 2100, 100.8, 103]);
  assert.deepEqual(row.refill.lowestPost, row.refill.last);
  assert.deepEqual(row.refill.highestPost, [3150, 101, 103.7, 3200, 101.05, 104]);
  assert.ok(!JSON.stringify(row.refill).includes('blob:'));
  await s.advance(5000);
  await s.api.saveStudy();
  assert.equal(s.study().minutes[0].samples.at(-1)[study.columns.indexOf('refill')], null);
});

test('richer capture discloses partial legacy/invalid observations and stays bounded during dense appends', async () => {
  const s = session();
  await s.api.start();
  s.elapse(1000);
  s.append(1); // Older player: still valid amber, no refill geometry.
  s.append(1, { end: 101, completedMs: 1000, completedMedia: 100, completedEnd: NaN });
  for (let i = 1; i <= 2000; i++) {
    s.elapse(1);
    s.append(2, { end: 102, completedMs: 1000 + i, completedMedia: 100, completedEnd: 103, completionMs: 0 });
  }
  await s.advance(2000);
  await s.api.saveStudy();
  const study = s.study();
  const row = Object.fromEntries(study.columns.map((key, i) => [key, study.minutes[0].samples.at(-1)[i]]));
  assert.equal(row.appendCount, 2002);
  assert.equal(row.refill.count, 2000);
  assert.equal(row.refill.missingCount, 2);
  assert.equal(row.refill.endAdvanceSeconds, 2000);
  assert.equal(row.refill.largestGapMs, 1);
  assert.equal(row.refill.first[0], 1001);
  assert.equal(row.refill.last[0], 3000);
  assert.ok(JSON.stringify(row.refill).length < 1000); // Size is not proportional to append count.
});

test('paired observations never cross recovery, source, rate or sampling boundaries', async () => {
  const scenarios = [
    ['wait', s => s.mediaEvent('waiting')],
    ['retry', s => s.libraryEvent('retrying')],
    ['visibility', s => s.context.document.dispatchEvent(new Event('visibilitychange'))],
    ['rate', s => { s.media.playbackRate = 0.9998; }],
    ['source', s => { s.media.currentSrc = 'blob:replacement'; }],
    ['player', s => { s.context.streamPlayer = s.player(); }],
    ['attempt', s => { s.context.playbackDiagnostics.attempt++; }],
    ['clock', s => { s.media.currentTime = 1; }],
    ['gap', s => s.elapse(16000)]
  ];
  for (const [label, boundary] of scenarios) {
    const s = session();
    await s.api.start();
    s.append(0.75, { end: 100.75, completedMs: 0, completedMedia: 100,
      completedEnd: 102, completionMs: 0 });
    boundary(s);
    await s.advance(5000);
    await s.api.saveStudy();
    const study = s.study();
    const sample = Object.fromEntries(study.columns.map((key, i) => [key, study.minutes.at(-1).samples.at(-1)[i]]));
    assert.equal(sample.appendReserve, null, label);
    assert.equal(sample.appendCount, 0, label);
    assert.equal(sample.refill, null, label);
    s.elapse(1); await s.api.stop();
  }
  const s = session();
  await s.api.start();
  s.elapse(1000);
  s.mediaEvent('playing');
  s.append(.3, { ms: 999 }); // Append started before the boundary, completed after it.
  s.append(.4, { source: 'blob:old' });
  s.append(.5, { rate: .9998 });
  s.append(.6, { ms: -20000 });
  s.media.paused = true;
  s.append(.7);
  s.media.paused = false;
  s.context.streamPlayer.playbackMethod = 'webaudio';
  s.append(.8);
  s.context.streamPlayer.playbackMethod = 'mediasource';
  await s.advance(4000);
  await s.api.saveStudy();
  const study = s.study();
  assert.equal(study.minutes[0].samples.at(-1)[study.columns.indexOf('appendReserve')], null);
  s.append(1.2, { end: 101.2, completedMs: 5000, completedMedia: 100,
    completedEnd: 102, completionMs: 0 });
  s.elapse(1); await s.api.stop();
  s.append(.1);
  s.elapse(1); await s.api.start();
  await s.advance(5000);
  await s.api.saveStudy();
  const restarted = s.study();
  assert.equal(restarted.minutes[0].samples.at(-1)[restarted.columns.indexOf('appendReserve')], null);
  assert.equal(restarted.minutes[0].samples.at(-1)[restarted.columns.indexOf('refill')], null);
});

test('study rolls files without gaps and bounds memory during extended disk failure', async () => {
  const s = session();
  await s.api.start();
  const firstFile = s.api.status().study.lastFile;
  // A compressed clock is not a real 76-hour browser endurance run.
  for (let i = 1; i <= 76 * 60 * 12; i++) {
    s.media.currentTime = 100 + i * 5;
    s.ranges([[s.media.currentTime - 2, s.media.currentTime + 3.25]]);
    if (i % 720 === 1) s.append(1.75); // Paired samples survive hourly file rotation too.
    await s.advance(5000);
  }
  await s.api.saveStudy();
  assert.ok(s.api.status().study.retainedMinutes <= 61);
  assert.equal(s.api.status().study.lostMinutes, 0);
  const parts = [...s.files].filter(([name]) => name.startsWith('RS-')).map(([, text]) => JSON.parse(text));
  assert.equal(parts.length, 76);
  // Partial boundary samples are replaced by the next file's full minute, not lost.
  const times = parts.flatMap(part => part.minutes.flatMap(minute => minute.samples.map(sample => sample[0])));
  assert.equal(new Set(times).size, 76 * 60 * 12 + 1);
  const pairedTimes = new Set();
  for (const part of parts) {
    for (const row of part.minutes.flatMap(minute => minute.samples)) {
      if (row[part.columns.indexOf('appendCount')] > 0) {
        assert.equal(row[part.columns.indexOf('appendReserve')], 1.75);
        pairedTimes.add(row[0]);
      }
    }
  }
  assert.equal(pairedTimes.size, 76);
  const firstText = s.files.get(firstFile);
  s.diskFull(true);
  for (let i = 0; i < 130; i++) await s.advance(60000);
  assert.match(s.api.status().study.error, /Disk full/);
  assert.ok(s.api.status().study.retainedMinutes <= 61);
  assert.ok(s.api.status().study.lostMinutes > 0);
  assert.equal(s.files.get(firstFile), firstText);
  for (let i = 0; i < 200; i++) s.mediaEvent('waiting');
  assert.ok(s.api.status().study.lostEvents >= 80);
  s.diskFull(false);
  await s.api.saveStudy();
  assert.equal(s.api.status().study.error, null);
  assert.ok(s.study().lostMinutes > 0);
  assert.ok(s.study().minutes.at(-1).events.length <= 120);
});
