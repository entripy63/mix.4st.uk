import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../stream-player.js', import.meta.url), 'utf8');
const analysisSource = fs.readFileSync(new URL('../../reserve-analysis.js', import.meta.url), 'utf8');
const coreSource = fs.readFileSync(new URL('../../core.js', import.meta.url), 'utf8');
const liveSource = fs.readFileSync(new URL('../../livedata.js', import.meta.url), 'utf8');
function harness({ browser = 'Chrome/156.0', backend = 'mediasource', host = 'localhost', balancePpm = -100, proxies = [] } = {}) {
  let now = 0, serial = 0;
  const timers = new Map(), writes = [], players = [], milestones = [];
  const stored = new Map(), watchedRequests = new Map();
  const aud = Object.assign(new EventTarget(), { paused: true, ended: false, seeking: false,
    currentTime: 0, readyState: 4, src: '', currentSrc: '', srcObject: null, preservesPitch: false,
    defaultPlaybackRate: 1, buffered: { length: 0 } });
  let rate = 1;
  Object.defineProperty(aud, 'playbackRate', { get: () => rate,
    set(value) { rate = value; writes.push({ now, rate }); } });
  class Player extends EventTarget {
    constructor(url, options) {
      super();
      this.url = url; this.options = options; players.push(this);
      this.playbackMethod = backend; this.state = 'stopped';
    }
    play() {
      this.state = 'playing'; aud.src = aud.currentSrc = `blob:${++serial}`; aud.paused = false;
      if (backend === 'webaudio') aud.srcObject = {};
    }
    stop() {
      aud.paused = true; this.state = 'stopped'; aud.dispatchEvent(new Event('pause')); this.options.onStop();
    }
    detachAudioElement() { aud.src = aud.currentSrc = ''; aud.srcObject = null; }
  }
  const window = Object.assign(new EventTarget(), {
    fetch: async () => new Response('Gateway failure', { status: 502, headers: { 'Content-Type': 'text/plain' } }),
    location: { href: `http://${host}/` },
    MediaSource: {}
  });
  const document = Object.assign(new EventTarget(), { hidden: false });
  const context = vm.createContext({ window, document, aud, navigator: { userAgent: browser },
    performance: { now: () => now, timeOrigin: 1000 }, URL, AbortController, Event,
    Request, Response, Headers, TransformStream, DOMException, location: window.location,
    state: { streamM3u: null, isStream: true, userPausedStream: false }, STREAM_STARTUP_BUFFER_SECONDS: 10,
    IcecastMetadataPlayer: Player, console, playbackDiagnostics: { attempt: 1,
      milestone(phase, details) { milestones.push({ phase, ...details }); }, problem() {},
      watchStream(url, attempt) { watchedRequests.set(url, attempt); }, watchPlayer() {},
      requestAttempt: input => watchedRequests.get(input instanceof Request ? input.url : input) },
    updatePlayPauseBtn() {}, updateTimeDisplay() {},
    storage: { set: (key, value) => stored.set(key, value), remove: key => stored.delete(key) },
    streamStartupFeedback: { show() { return {}; }, clear() {} },
    // Explicit known-balance provider isolates controller policy. Browser tests
    // exercise the real sampler, confirmation, normalization and section boundaries.
    reserveView: { interrupt() {}, estimate(source) {
      if (source === undefined) return { available: false, reason: 'No display estimator in actuator fixture.' };
      assert.equal(source, 'amber');
      if (balancePpm === null) return { available: false, reason: 'No saved observations.' };
      const baseline = run('streamRateControl.status().recovery.baselinePpm');
      return { available: true, source, windowMinutes: 360, observedMinutes: 45,
        continuity: aud.currentSrc,
        sampleMs: now - 270000, section: aud.playbackRate, segment: aud.currentSrc, epoch: 1,
        nominalRate: 1 + balancePpm / 1e6, baseRate: aud.playbackRate,
        correctionBaseRate: 1 + baseline / 1e6, remainingCorrectionPpm: balancePpm - baseline };
    } },
    setInterval(fn, ms) { const id = ++serial; timers.set(id, { fn, ms, at: now + ms }); return id; },
    clearInterval(id) { timers.delete(id); } });
  vm.runInContext(analysisSource, context);
  vm.runInContext(liveSource.slice(0, liveSource.lastIndexOf('loadProxyConfig();')), context);
  context.fixtureProxies = proxies;
  vm.runInContext('proxiesForNamed = fixtureProxies; proxiesForRawIP = fixtureProxies; loadProxyConfig = async () => {};', context);
  vm.runInContext(source, context);
  vm.runInContext(coreSource.slice(coreSource.indexOf('function setCurrentStream('), coreSource.indexOf('\nfunction clearCurrentStream(')), context);
  const run = code => vm.runInContext(code, context);
  function advance(ms, late = false) {
    const until = now + ms;
    if (late) { now = until; for (const t of [...timers.values()]) { t.at = now + t.ms; t.fn(); } return; }
    while (timers.size) {
      const next = Math.min(...[...timers.values()].map(t => t.at));
      if (next > until) break;
      now = next;
      for (const t of [...timers.values()]) if (t.at === now) { t.at += t.ms; t.fn(); }
    }
    now = until;
  }
  const status = () => JSON.parse(run('JSON.stringify(streamRateControl.status())'));
  async function start() { run('streamRateControl.arm()'); await run('streamPlay("http://localhost/stream", "synthetic")'); advance(1000); }
  function append(reserve, overrides = {}) {
    const event = new Event('reserveappend');
    event.detail = { source: aud.currentSrc, ms: now, media: aud.currentTime,
      rate: aud.playbackRate, reserve, completionMs: 1, ...overrides };
    aud.dispatchEvent(event);
  }
  return { run, advance, status, start, aud, writes, document, timers, append, players, milestones, stored,
    playFor(ms, reserve, low = null) {
      for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
        aud.currentTime += aud.playbackRate;
        const end = aud.currentTime + reserve;
        aud.buffered = reserve === null ? { length: 0 } : {
          length: 2, start: i => i ? end + 100 : 0, end: i => i ? end + 200 : end
        };
        if (low !== null) append(low);
        advance(1000);
      }
    },
    async flush() { await new Promise(resolve => setImmediate(resolve)); },
    async stop() { await run('streamStop()'); },
    event(type) { aud.dispatchEvent(new Event(type)); } };
}

const HOUR = 3600000;
async function surplusHarness(remaining = 175, baseline = -400, refine = true) {
  const h = harness({ balancePpm: baseline + remaining }); await h.start();
  h.run(`streamRateControl.correct(${baseline})`);
  h.playFor(120000, 10, 10);
  h.run(`streamRateControl.recovery(true, { refine: ${refine} })`);
  h.playFor(70000, 10, 10); // Keep ordinary references at ten, not the later high reserve.
  return h;
}

async function buildingHarness(remaining = 0, baseline = -250, reserve = 10) {
  const h = await surplusHarness(remaining, baseline);
  h.playFor(31 * 60000, reserve, reserve);
  h.run('streamRateControl.reserveBuilding()');
  h.playFor(5000, reserve, reserve);
  return h;
}

test('successful early and emergency builds refine once at handback and promote after settling', async () => {
  const h = harness({ balancePpm: -320 }); await h.start();
  h.run(`{
      const provider = reserveView.estimate;
      reserveView.estimate = (...args) => ({ ...provider(...args), sampleMs: performance.now() - 285000 });
    }
    streamRateControl.recovery(true, { refine: true });
    streamRateControl.reserveBuilding(true, { targetSeconds: 40, emergencyBelowSeconds: 25 });
    window.refinements = [];
    window.addEventListener('streamratecontrolrefined', () => window.refinements.push(streamRateControl.status()));`);
  h.playFor(31 * 60000, 10, 10);
  assert.equal(h.status().recovery.building.active, true);
  assert.equal(h.status().recovery.baselinePpm, 0);
  assert.equal(h.status().actual, .99);
  h.playFor(10000, 40, 40);
  assert.equal(h.status().recovery.building.phase, 'returning');
  assert.equal(h.status().target, .9998, 'Withdraw directly towards the provisional refinement');
  const withdrawalStart = h.writes.length;
  h.playFor(150000, 40, 40);
  assert.equal(h.status().recovery.baselinePpm, 0, 'The withdrawal ramp cannot apply learning');
  for (let i = 0; i < 180 && h.status().recovery.building.active; i++) h.playFor(1000, 40, 40);
  const completed = h.status();
  assert.equal(completed.recovery.building.active, false);
  assert.ok(Math.abs(completed.recovery.baselinePpm + 200) < 1e-6);
  assert.equal(completed.target, .9998, 'The sampling callback must not restore the old baseline target');
  assert.equal(completed.actual, .9998, 'Handback already sits at the refined destination');
  assert.ok(h.writes.slice(withdrawalStart).every(p => p.rate <= .9998), 'Never visit the old zero-ppm baseline');
  assert.equal(completed.recovery.reference, 10, 'Refinement cannot grant reserve-reference promotion');
  assert.equal(completed.recovery.refinementQualification.completionSource, 'building');
  assert.equal(completed.recovery.refinementQualification.decisionSource, 'fresh');
  assert.equal(h.run('window.refinements.length'), 1);
  assert.equal(h.run('window.refinements[0].target'), .9998, 'Notification observes the installed target');
  h.playFor(1000, 40, 40);
  assert.equal(h.status().actual, .9998, 'Handback needs no second correction ramp');
  h.playFor(150000, 40, 40);
  assert.equal(h.status().actual, .9998);
  assert.equal(h.status().recovery.reference, 40);
  assert.equal(h.status().recovery.low.reference, 40);
  assert.equal(h.run('window.refinements.length'), 1);
  // Low reserve also starts ordinary recovery while the emergency builder owns
  // the rate. Its completion must not create a second refinement opportunity.
  h.playFor(31 * 60000, 15, 15);
  assert.equal(h.status().recovery.mode, 'recovery');
  assert.equal(h.status().recovery.building.active, true);
  assert.equal(h.status().recovery.building.baselineRate, .9998, 'The emergency attempt uses the refined baseline');
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 200) < 1e-6);
  h.playFor(350000, 40, 40);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 250) < 1e-6);
  assert.equal(h.status().recovery.refinementQualification.requestedStepPpm, 50);
  assert.equal(h.run('window.refinements.length'), 2);
  h.playFor(120000, 40, 40);
  assert.equal(h.run('window.refinements.length'), 2);
});

test('builder returns directly to a growth refinement, with fresh surplus support afterward', async () => {
  const h = await surplusHarness(180, -300);
  h.playFor(48 * HOUR + 350000, 10, 10);
  assert.equal(h.status().recovery.surplus.reason, 'insufficient-headroom');
  h.run('streamRateControl.reserveBuilding()');
  h.playFor(5000, 10, 10);
  h.run(`window.refinements = [];
    window.addEventListener('streamratecontrolrefined', () => window.refinements.push(streamRateControl.status()));`);
  h.playFor(31 * 60000, 10, 10);
  assert.ok(Math.abs(h.status().actual - .9897) < 1e-12);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 300) < 1e-6);
  h.playFor(10000, 40, 40);
  assert.equal(h.status().target, .9998);
  const withdrawalStart = h.writes.length;
  h.playFor(150000, 40, 40);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 300) < 1e-6, 'No learning during withdrawal');
  for (let i = 0; i < 180 && h.status().recovery.building.active; i++) h.playFor(1000, 40, 40);
  const completed = h.status();
  assert.equal(completed.recovery.building.active, false);
  assert.ok(Math.abs(completed.recovery.baselinePpm + 200) < 1e-6);
  assert.equal(completed.target, .9998);
  assert.equal(completed.actual, .9998, 'Return to the proposed baseline before committing it');
  const withdrawal = h.writes.slice(withdrawalStart);
  assert.ok(withdrawal.every((p, i) => p.rate <= .9998 && (!i || p.rate >= withdrawal[i - 1].rate)),
    'Growth refinement uses one uninterrupted upward ramp');
  assert.ok(withdrawal.every((p, i) => !i || p.rate - withdrawal[i - 1].rate <= (p.now - withdrawal[i - 1].now) / 1000 / 30000 + 1e-12),
    'Withdrawal retains the five-minute full-range slew limit');
  assert.equal(completed.recovery.reference, 10);
  const q = completed.recovery.refinementQualification;
  assert.equal(q.direction, 'increase');
  assert.equal(q.requestedStepPpm, 100);
  assert.ok(Math.abs(q.baselineDeltaPpm - 100) < 1e-6);
  assert.equal(h.run('window.refinements.length'), 1);
  assert.equal(h.run('window.refinements[0].target'), .9998);
  h.playFor(1000, 40, 40);
  assert.equal(h.status().actual, .9998);
  h.playFor(150000, 40, 40);
  assert.equal(h.status().recovery.reference, 30, 'Promotion uses the configured target, not the latest reserve');
  h.playFor(HOUR, 400, 400);
  assert.equal(h.run('window.refinements.length'), 1, 'No second decision or immediate surplus release');
  assert.equal(h.status().recovery.lastSurplusRelease, null);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 200) < 1e-6,
    'Old two-day support cannot authorize a release from the new baseline');
});

test('builder growth refinement mirrors exact tiers and caps release at normal speed', async () => {
  for (const [remaining, step] of [[25, 0], [25.001, 25], [75, 25], [75.001, 50],
    [150, 50], [150.001, 100], [300, 100], [300.001, 200]]) {
    const h = await buildingHarness(remaining, -400);
    h.playFor(350000, 40, 40);
    const q = h.status().recovery.refinementQualification;
    assert.equal(q.requestedStepPpm, step, `Remaining ${remaining}`);
    assert.ok(Math.abs(h.status().recovery.baselinePpm - (-400 + step)) < 1e-6);
    assert.equal(q.applied, !!step);
    assert.equal(q.authorityLimited, false);
    assert.equal(q.normalSpeedLimited, false);
  }
  for (const initial of [-50, 0]) {
    const h = await buildingHarness(320, initial);
    h.playFor(350000, 40, 40);
    const q = h.status().recovery.refinementQualification;
    assert.ok(Math.abs(h.status().recovery.baselinePpm) < 1e-6);
    assert.equal(q.direction, 'increase');
    assert.equal(q.requestedStepPpm, 200);
    assert.ok(Math.abs(q.appliedStepPpm + initial) < 1e-6);
    assert.equal(q.authorityLimited, true);
    assert.equal(q.normalSpeedLimited, true);
    assert.equal(q.reason, initial < 0 ? 'applied' : 'normal-speed-limit');
    assert.equal(q.applied, initial < 0);
    assert.ok(h.status().target <= 1);
  }
});

test('builder handback rejects unqualified fresh evidence without delaying withdrawal', async () => {
  const faults = {
    unavailable: '{ available: false, supportedGap: true }',
    stale: '{ sampleMs: performance.now() - 285001 }',
    future: '{ sampleMs: performance.now() + 1 }',
    invalid: '{ nominalRate: NaN }',
    insufficient: '{ observedMinutes: 29 }',
    unstable: '{ remainingCorrectionPpm: 20 }',
    'non-depleting': '{}'
  };
  for (const remaining of [-320, 320]) for (const [fault, patch] of Object.entries(faults)) {
    const initial = remaining > 0 ? -300 : 0;
    const h = await buildingHarness(fault === 'non-depleting' ? 20 : remaining, initial);
    h.playFor(305000, 10, 10);
    h.run(`window.savedEstimate = reserveView.estimate;
      reserveView.estimate = () => ({ ...window.savedEstimate('amber'), ...${patch} });`);
    h.playFor(320000, 40, 40);
    assert.equal(h.status().recovery.building.active, false, fault);
    assert.ok(Math.abs(h.status().recovery.baselinePpm - initial) < 1e-6, fault);
    assert.equal(h.status().actual, 1 + initial / 1e6, fault);
    const q = h.status().recovery.refinementQualification;
    assert.equal(q.applied, false, fault);
    assert.equal(q.completionSource, 'building', fault);
    assert.equal(q.decisionSource, 'fresh', fault);
    assert.equal(q.reason, {
      unavailable: 'estimate-unavailable', stale: 'estimate-stale', future: 'estimate-future',
      invalid: 'estimate-invalid', insufficient: 'insufficient-settling-support',
      unstable: 'estimate-unstable', 'non-depleting': 'within-deadband-or-not-depleting'
    }[fault], fault);
  }
});

test('cancelled builds cannot refine despite mature evidence in either direction', async () => {
  for (const remaining of [-320, 180]) for (const command of ['reserveBuilding(false)', 'recovery(true, { refine: false })',
    'recovery(false)', 'correct(0)', 'normal()', 'disable()', 'station']) {
    const initial = remaining > 0 ? -300 : 0;
    const h = await buildingHarness(remaining, initial);
    h.playFor(305000, 10, 10);
    // These two commands deliberately require a settled applied rate; keep
    // their existing cancellation coverage at the full builder slowdown.
    if (!['recovery(true, { refine: false })', 'correct(0)'].includes(command)) {
      h.playFor(10000, 40, 40);
      assert.equal(h.status().recovery.building.phase, 'returning');
      assert.notEqual(h.status().target, 1 + initial / 1e6, 'A refinement destination is already pending');
    }
    if (command === 'station') h.run('streamRateControl.selectStation("https://example.test/another")');
    else h.run(`streamRateControl.${command}`);
    h.playFor(350000, 40, 40);
    if (command === 'station') assert.equal(h.status().recovery, null);
    else {
      assert.equal(h.status().recovery.building.active, false, command);
      assert.ok(Math.abs(h.status().recovery.baselinePpm - initial) < 1e-6, command);
      assert.equal(h.status().recovery.refinementQualification.applied, false, command);
    }
    assert.equal(h.run('streamRateControl.report().events.some(e => e.type === "reserve-baseline-refined")'), false, command);
  }
});

test('withdrawal discards invalidated decisions and cannot acquire a late refinement', async () => {
  for (const patch of ['{ available: false, supportedGap: true }', '{ nominalRate: NaN }',
    '{ sampleMs: performance.now() - 285001 }', '{ sampleMs: performance.now() + 1 }',
    '{ remainingCorrectionPpm: 180 }', '{ continuity: "new-section" }']) {
    const h = await buildingHarness(-320, 0);
    h.playFor(305000, 10, 10);
    h.playFor(10000, 40, 40);
    assert.equal(h.status().target, .9998);
    h.run(`window.savedEstimate = reserveView.estimate;
      reserveView.estimate = () => ({ ...window.savedEstimate('amber'), ...${patch} });`);
    h.playFor(10000, 40, 40);
    assert.equal(h.status().target, 1, patch);
    h.run('reserveView.estimate = window.savedEstimate');
    h.playFor(350000, 40, 40);
    assert.equal(h.status().actual, 1, patch);
    assert.equal(h.status().recovery.baselinePpm, 0, patch);
    assert.equal(h.run('streamRateControl.report().events.some(e => e.type === "reserve-baseline-refined")'), false, patch);
  }
  const h = await buildingHarness(-320, 0);
  h.playFor(305000, 10, 10);
  h.playFor(10000, 40, 40);
  assert.equal(h.status().target, .9998);
  h.playFor(70000, 7, 7);
  assert.equal(h.status().recovery.building.phase, 'building');
  assert.equal(h.status().recovery.baselinePpm, 0, 'Restarted building cannot commit the old proposal');
  h.playFor(350000, 40, 40);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 200) < 1e-6);
  assert.equal(h.run('streamRateControl.report().events.filter(e => e.type === "reserve-baseline-refined").length'), 1);
});

test('builder refinement shares cumulative learning and absolute headroom limits', async () => {
  for (const initial of [0, -460]) {
    const h = await buildingHarness(-1000, initial);
    for (const expected of initial === 0 ? [-200, -300, -300] : [-475, -475]) {
      h.playFor(31 * 60000, 10, 10);
      h.playFor(350000, 40, 40);
      assert.equal(h.status().recovery.building.active, false);
      assert.ok(Math.abs(h.status().recovery.baselinePpm - expected) < 1e-6);
      assert.equal(h.status().recovery.refinementQualification.completionSource, 'building');
      h.playFor(150000, 40, 40);
      assert.ok(Math.abs(h.status().actual - (1 + expected / 1e6)) < 1e-12);
    }
    assert.equal(h.status().recovery.refinementQualification.reason, 'authority-exhausted');
  }
  const h = await buildingHarness(-1000, 0);
  for (const expected of [-200, -300]) {
    h.playFor(31 * 60000, 10, 10); h.playFor(350000, 40, 40);
    assert.ok(Math.abs(h.status().recovery.baselinePpm - expected) < 1e-6);
    h.playFor(150000, 40, 40);
  }
  h.run(`window.nominalPpm = -120;
    window.originalEstimate = reserveView.estimate;
    reserveView.estimate = (...args) => ({ ...window.originalEstimate(...args),
      nominalRate: 1 + window.nominalPpm / 1e6,
      remainingCorrectionPpm: window.nominalPpm - streamRateControl.status().recovery.baselinePpm });`);
  h.playFor(31 * 60000, 10, 10); h.playFor(350000, 40, 40);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 200) < 1e-6);
  assert.equal(h.status().recovery.initialBaselinePpm, 0);
  h.playFor(150000, 40, 40);
  h.run('window.nominalPpm = -1000');
  h.playFor(31 * 60000, 10, 10); h.playFor(350000, 40, 40);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 300) < 1e-6,
    'Releasing slowdown cannot move the original learning floor');
  assert.equal(h.status().recovery.refinementQualification.authorityLimited, true);
});

test('gradual building is opt-in, ramps for five minutes and protects a thirty-second reference', async () => {
  const h = await surplusHarness(0, -250);
  h.playFor(31 * 60000, 16, 16);
  assert.equal(h.status().recovery.building.enabled, false);
  assert.ok(Math.abs(h.status().target - .99975) < 1e-12);
  assert.throws(() => h.run('streamRateControl.reserveBuilding(1)'), /true or false/);
  h.run('streamRateControl.reserveBuilding()');
  h.playFor(5000, 16, 16);
  const rampStart = h.status().actual;
  h.playFor(150000, 16, 16);
  assert.equal(h.status().recovery.building.active, true);
  assert.ok(Math.abs(h.status().actual - (rampStart - .005)) < 1e-12, JSON.stringify(h.status()));
  h.playFor(150000, 16, 16);
  assert.ok(Math.abs(h.status().actual - .98975) < 1e-12);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 250) < 1e-6);
  assert.equal(h.status().recovery.refinementQualification.applied, false);
  h.playFor(350000, 30, 30);
  assert.equal(h.status().recovery.building.active, false);
  assert.ok(Math.abs(h.status().actual - .99975) < 1e-12);
  assert.equal(h.status().recovery.reference, 30);
  assert.equal(h.status().recovery.acquiredReference, 10);
  h.playFor(60000, 20, 20);
  assert.equal(h.status().recovery.building.active, false);
  h.playFor(65000, 19.99, 19.99);
  assert.equal(h.status().recovery.building.active, true);
  const before = h.status().actual;
  h.run('streamRateControl.reserveBuilding(false)');
  assert.equal(h.status().actual, before);
  h.playFor(350000, 30, 30);
  assert.equal(h.status().recovery.building.enabled, false);
  assert.ok(Math.abs(h.status().actual - .99975) < 1e-12);
  h.run('streamRateControl.selectStation("https://example.test/another-station")');
  assert.equal(h.status().recovery, null);
});

test('gradual building validates settings atomically and retains configured defaults across toggles', async () => {
  const h = await surplusHarness(0, 0);
  h.run('streamRateControl.reserveBuilding()');
  assert.equal(h.status().recovery.building.targetSeconds, 30);
  assert.equal(h.status().recovery.building.emergencyBelowSeconds, 20);
  for (const args of ['true, null', 'true, []', 'true, "40"', 'false, {}', 'true, { target: 40 }',
    'true, { targetSeconds: 9.999, emergencyBelowSeconds: 5 }',
    'true, { targetSeconds: 60.001 }', 'true, { targetSeconds: "40" }',
    'true, { targetSeconds: NaN }', 'true, { targetSeconds: Infinity }',
    'true, { emergencyBelowSeconds: 4.999 }', 'true, { emergencyBelowSeconds: 28 }',
    'true, { emergencyBelowSeconds: 29 }', 'true, { emergencyBelowSeconds: null }',
    'true, { emergencyBelowSeconds: -Infinity }']) {
    const before = h.status(), events = h.run('JSON.stringify(streamRateControl.report().events)');
    assert.throws(() => h.run(`streamRateControl.reserveBuilding(${args})`), /options|target/);
    assert.deepEqual(h.status(), before, args);
    assert.equal(h.run('JSON.stringify(streamRateControl.report().events)'), events);
  }
  for (const [targetSeconds, emergencyBelowSeconds] of [[10, 5], [60, 57.999], [40.5, 25.25]]) {
    h.run(`streamRateControl.reserveBuilding(true, { targetSeconds: ${targetSeconds}, emergencyBelowSeconds: ${emergencyBelowSeconds} })`);
    assert.equal(h.status().recovery.building.targetSeconds, targetSeconds);
    assert.equal(h.status().recovery.building.emergencyBelowSeconds, emergencyBelowSeconds);
  }
  h.run('streamRateControl.reserveBuilding(true, { targetSeconds: 45 })');
  h.run('streamRateControl.reserveBuilding(true, { emergencyBelowSeconds: 26 })');
  h.run('streamRateControl.reserveBuilding(false)'); h.run('streamRateControl.reserveBuilding()');
  assert.equal(h.status().recovery.building.targetSeconds, 45);
  assert.equal(h.status().recovery.building.emergencyBelowSeconds, 26);
  assert.equal(h.players.length, 1);
});

test('gradual building refuses changed settings during recovery, unhealthy playback and active ramps', async () => {
  for (const kind of ['recovery', 'unhealthy', 'building']) {
    const h = await surplusHarness(0, 0);
    h.run('streamRateControl.reserveBuilding()');
    if (kind === 'building') h.playFor(150000, 10, 10);
    if (kind === 'recovery') {
      h.run('streamRateControl.reserveBuilding(false)'); h.playFor(310000, 7, 7);
      assert.equal(h.status().recovery.mode, 'recovery');
    }
    if (kind === 'unhealthy') h.aud.paused = true;
    const before = h.status();
    assert.throws(() => h.run('streamRateControl.reserveBuilding(true, { targetSeconds: 40 })'), /settled baseline/);
    assert.deepEqual(h.status(), before);
    if (kind === 'building') {
      h.run('streamRateControl.reserveBuilding(true, { targetSeconds: 30, emergencyBelowSeconds: 20 })');
      assert.equal(h.status().recovery.building.startedAt, before.recovery.building.startedAt);
      assert.equal(h.status().actual, before.actual);
      h.run('streamRateControl.reserveBuilding(false)');
      assert.equal(h.status().actual, before.actual, 'Disable still uses controlled handback');
    }
  }
});

test('gradual building retargets between episodes, maintains the configured band and preserves natural reserve', async () => {
  const h = await surplusHarness(0, 0);
  h.run('streamRateControl.reserveBuilding(true, { targetSeconds: 40, emergencyBelowSeconds: 25 })');
  h.playFor(305000, 10, 10);
  h.playFor(350000, 30, 30);
  assert.equal(h.status().recovery.building.active, true, 'The old 30s destination must not finish a 40s build');
  h.playFor(350000, 40, 40);
  assert.equal(h.status().recovery.building.active, false);
  assert.equal(h.status().actual, 1);
  assert.equal(h.status().recovery.reference, 40);
  assert.equal(h.status().recovery.low.reference, 40);
  assert.equal(h.status().recovery.entryThreshold, 38);
  assert.equal(h.status().recovery.completionThreshold, 40);
  const writes = h.writes.length, media = h.aud.currentTime;
  h.run('streamRateControl.reserveBuilding(true, { targetSeconds: 20, emergencyBelowSeconds: 12 })');
  assert.equal(h.writes.length, writes);
  assert.equal(h.aud.currentTime, media);
  assert.equal(h.status().recovery.reference, 20);
  assert.equal(h.status().recovery.low.reference, 20);
  assert.equal(h.status().recovery.acquiredReference, 10);
  h.playFor(35000, 40, 40);
  h.run('streamRateControl.reserveBuilding(true, { targetSeconds: 45, emergencyBelowSeconds: 25 })');
  assert.equal(h.status().recovery.reference, 20, 'Raising the target cannot grant an unearned reference');
  h.playFor(5000, 40, 40);
  assert.equal(h.status().recovery.building.active, true, 'Reconsider building even above the emergency threshold');
  h.playFor(350000, 45, 45);
  assert.equal(h.status().recovery.reference, 45);
  h.playFor(65000, 25, 25);
  assert.equal(h.status().recovery.building.active, false, 'Exactly the threshold is not an emergency');
  h.playFor(55000, 24.9, 24.9);
  assert.equal(h.status().recovery.building.active, false);
  h.playFor(15000, 24.9, 24.9);
  assert.equal(h.status().recovery.building.active, true);
  assert.equal(h.players.length, 1);
  assert.ok(h.writes.every(p => p.rate <= 1));

  const natural = harness({ balancePpm: 0 }); await natural.start();
  natural.run('streamRateControl.recovery(true, { refine: true })'); natural.playFor(70000, 50, 50);
  natural.run('streamRateControl.reserveBuilding(true, { targetSeconds: 40, emergencyBelowSeconds: 25 })');
  natural.playFor(35000, 50, 50);
  natural.run('streamRateControl.reserveBuilding(true, { targetSeconds: 20, emergencyBelowSeconds: 12 })');
  assert.equal(natural.status().recovery.reference, 50);
  assert.equal(natural.status().recovery.low.reference, 50);
  natural.run('streamRateControl.reserveBuilding(true, { targetSeconds: 60 })');
  natural.playFor(350000, 60, 60);
  await natural.stop();
  await natural.run('streamPlay("http://localhost/stream", "synthetic")'); natural.advance(1000);
  natural.playFor(70000, 55, 55);
  assert.equal(natural.status().recovery.reference, 60);
  natural.run('streamRateControl.reserveBuilding(true, { targetSeconds: 20 })');
  assert.equal(natural.status().recovery.reference, 55, 'Retain natural reserve reacquired beneath the old protected floor');
  assert.equal(natural.status().recovery.low.reference, 55);
  assert.equal(natural.status().recovery.acquiredReference, 50);
});

test('gradual building clears old threshold credit and continues beyond two hours with a high target', async () => {
  const h = await surplusHarness(0, 0);
  h.run('streamRateControl.reserveBuilding()'); h.playFor(35000, 30, 30);
  h.playFor(55000, 19, 19);
  assert.equal(h.status().recovery.building.active, false);
  h.run('streamRateControl.reserveBuilding(true, { emergencyBelowSeconds: 18 })');
  h.playFor(5000, 30, 30); // Reconsider the unchanged destination without building.
  h.playFor(55000, 17, 17);
  assert.equal(h.status().recovery.building.active, false);
  h.playFor(15000, 17, 17);
  assert.equal(h.status().recovery.building.active, true);
  h.playFor(350000, 30, 30);
  h.run('streamRateControl.reserveBuilding(true, { targetSeconds: 60 })');
  h.playFor(126 * 60000, 30, 30);
  assert.equal(h.status().recovery.building.enabled, true);
  assert.equal(h.status().recovery.building.active, true);
  assert.equal(h.status().actual, .99);
  h.playFor(350000, 60, 60);
  assert.equal(h.status().recovery.building.active, false);
  assert.equal(h.status().actual, 1);
  assert.equal(h.status().recovery.baselinePpm, 0);
});

test('gradual building caps extra slowdown relative to baseline and leaves natural bursts alone', async () => {
  for (const [remaining, baseline] of [[-260, 0], [-150, -400], [200, -200]]) {
    const h = await surplusHarness(remaining, baseline);
    h.run('streamRateControl.reserveBuilding()');
    h.playFor(305000, 16, 16);
    assert.equal(h.status().recovery.building.active, true, 'Early build needs no settling estimate');
    assert.ok(Math.abs((h.status().actual - 1) * 1e6 - (baseline - 10000)) < 1e-6);
    assert.ok(Math.abs(h.status().recovery.baselinePpm - baseline) < 1e-6);
    h.playFor(320000, 30, 30);
    assert.equal(h.status().recovery.building.active, false);
    assert.ok(Math.abs((h.status().actual - 1) * 1e6 - baseline) < 1e-6);
  }
  const h = await surplusHarness(0, -250);
  h.run('streamRateControl.reserveBuilding()'); h.playFor(40 * 60000, 30, 30);
  assert.equal(h.status().recovery.building.active, false);
  assert.equal(h.status().actual, .99975);
});

test('gradual building uses measured reserve through estimate failures and yields to manual opt-out', async () => {
  for (const fault of ['unavailable', 'stale', 'future', 'unstable', 'disable', 'refine-off', 'waiting']) {
    const h = await buildingHarness();
    h.playFor(150000, 10, 10);
    assert.equal(h.status().recovery.building.active, true);
    h.run("window.savedEstimate = reserveView.estimate");
    if (fault === 'unavailable') h.run('reserveView.estimate = () => ({ available: false })');
    if (fault === 'stale') h.run(`reserveView.estimate = () => ({ ...window.savedEstimate('amber'), sampleMs: performance.now() - 286000 })`);
    if (fault === 'future') h.run(`reserveView.estimate = () => ({ ...window.savedEstimate('amber'), sampleMs: performance.now() + 1 })`);
    if (fault === 'unstable') h.run(`reserveView.estimate = () => ({ ...window.savedEstimate('amber'), remainingCorrectionPpm: 80 })`);
    if (fault === 'disable') h.run('streamRateControl.reserveBuilding(false)');
    if (fault === 'refine-off') {
      h.playFor(155000, 10, 10); // Existing refinement controls require a settled rate.
      h.run('streamRateControl.recovery(true, { refine: false })');
    }
    if (fault === 'waiting') { h.aud.readyState = 2; h.event('waiting'); }
    const before = h.status().actual;
    h.playFor(5000, 10, 10);
    assert.ok(Math.abs(h.status().actual - before) <= 5 * .01 / 300 + 1e-12, fault);
    if (fault === 'waiting') {
      h.aud.readyState = 4;
      h.playFor(1000, 10, 10);
    }
    const cancelled = ['disable', 'refine-off'].includes(fault);
    h.playFor(310000, 10, 10);
    assert.equal(h.status().recovery.building.active, !cancelled, fault);
    if (!cancelled) {
      if (fault !== 'waiting') assert.equal(h.status().recovery.building.returnGainSeconds, 0, fault);
      h.playFor(10000, 30, 30);
      assert.equal(h.status().recovery.building.phase, 'returning', fault);
      h.playFor(305000, 30, 30);
    }
    assert.equal(h.status().recovery.building.active, false, fault);
    assert.equal(h.status().recovery.building.enabled, fault !== 'disable', fault);
    assert.ok(Math.abs(h.status().actual - .99975) < 1e-12, fault);
    assert.ok(Math.abs(h.status().recovery.baselinePpm + 250) < 1e-6);
  }
});

test('gradual building hands useful slowdown to recovery and cannot earn refinement', async () => {
  const h = await buildingHarness(-100, -200);
  h.playFor(150000, 10, 10);
  assert.equal(h.status().recovery.building.active, true);
  h.run('streamRateControl.reserveBuilding(false)');
  h.playFor(305000, 10, 7); // Low channel must survive every ramp write.
  assert.equal(h.status().recovery.mode, 'recovery');
  assert.equal(h.status().recovery.lastDecisionSource, 'low');
  assert.equal(h.status().recovery.building.phase, 'handover');
  assert.equal(h.status().recovery.refinementPending, false);
  const held = h.status().actual;
  assert.ok(held < .995);
  h.playFor(60000, 9, 9);
  assert.equal(h.status().actual, held);
  await h.stop();
  h.event('loadstart'); // Decoder reset can report several boundaries at 1x.
  await h.run('streamPlay("http://localhost/stream", "synthetic")'); h.advance(1000);
  h.playFor(70000, 9, 9);
  assert.equal(h.status().actual, held, 'Replacement must retain the stronger earned slowdown');
  h.playFor(40000, 30, 30);
  assert.equal(h.status().recovery.building.phase, 'returning');
  assert.ok(h.status().actual - held < .0002);
  h.playFor(305000, 30, 30);
  assert.equal(h.status().recovery.mode, 'baseline');
  assert.equal(h.status().recovery.refinementQualification.applied, false);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 200) < 1e-6);
  assert.equal(h.status().recovery.completionThreshold, 10);
  assert.equal(h.status().recovery.lastSurplusRelease, null);
  h.playFor(305000, 7, 7); h.playFor(160000, 10, 10);
  assert.equal(h.status().recovery.refinementQualification.reason, 'insufficient-settling-support');
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 200) < 1e-6);
});

test('gradual building handover increases insufficient slowdown without changing the baseline', async () => {
  const h = await buildingHarness();
  h.run('streamRateControl.reserveBuilding(false)');
  h.playFor(305000, 7, 7);
  assert.equal(h.status().recovery.building.phase, 'handover');
  h.playFor(20000, 7, 7);
  assert.ok(Math.abs(h.status().actual - .99945) < 1e-12);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 250) < 1e-6);
  assert.equal(h.status().recovery.refinementPending, false);
});

test('gradual building predicts withdrawal gain, turns early for small deficits and commits to return', async () => {
  for (const initial of [10, 29.9]) {
    const h = await buildingHarness(0, -250, initial);
    let reserve = initial, lowest = 1, turnaround = null, seconds = 0;
    while (h.status().recovery.building.active && seconds < 2600) {
      const rate = h.status().actual;
      lowest = Math.min(lowest, rate);
      reserve += .99975 - rate; // Independently specified arrival minus consumption.
      h.playFor(1000, reserve, reserve); seconds++;
      if (h.status().recovery.building.phase === 'returning' && turnaround === null) turnaround = reserve;
    }
    assert.equal(h.status().recovery.building.active, false);
    assert.ok(reserve >= 29.99 && reserve < 30.06, `${initial}: ${reserve}`);
    assert.ok(turnaround < 30);
    if (initial === 10) {
      assert.ok(Math.abs(seconds - 2300) < 15, seconds);
      assert.ok(Math.abs(turnaround - 28.5) < .06, turnaround);
      assert.equal(lowest, .98975);
    } else assert.ok(lowest > .997, lowest);
    assert.equal(h.status().actual, .99975);
  }
});

test('gradual building tolerates qualified variation and does not restart a committed return', async () => {
  const h = await buildingHarness(); h.playFor(305000, 10, 10);
  h.run(`window.savedEstimate = reserveView.estimate;
    reserveView.estimate = () => ({ ...window.savedEstimate('amber'), nominalRate: .99977, remainingCorrectionPpm: 20 })`);
  h.playFor(10000, 28.51, 28.51);
  assert.equal(h.status().recovery.building.phase, 'returning');
  h.playFor(5000, 29, 29);
  assert.equal(h.status().recovery.building.phase, 'returning');
  h.playFor(305000, 29, 29);
  assert.equal(h.status().actual, .99975);
  assert.equal(h.status().recovery.building.active, false);
  assert.equal(h.status().recovery.building.enabled, true);
});

test('gradual building bounds late callbacks and earns no slew credit through a stalled clock', async () => {
  const late = await buildingHarness(); late.playFor(150000, 10, 10);
  const before = late.status().actual;
  late.aud.currentTime += 60; late.advance(60000, true);
  assert.ok(Math.abs(late.status().actual - before) <= .01 / 300 + 1e-12);
  late.playFor(10000, 10, 10);
  const stopped = late.status().actual;
  late.advance(60000);
  assert.ok(Math.abs(late.status().actual - stopped) <= .01 / 300 + 1e-12, 'No ramp through a stalled programme clock');
});

test('aborted building remains enabled and retries only after fresh low-reserve qualification', async () => {
  const h = await buildingHarness(0, -250);
  const startedAt = h.status().recovery.building.startedAt;
  h.playFor(305000, 10, 10);
  h.run('streamRateControl.recovery(true, { refine: false })');
  h.playFor(5000, 10, 10);
  assert.equal(h.status().recovery.building.enabled, true);
  assert.equal(h.status().recovery.building.aborted, true);
  for (let seconds = 0; h.status().recovery.building.active && seconds < 330; seconds++) h.playFor(1000, 7, 7);
  assert.equal(h.status().recovery.building.active, false, JSON.stringify(h.status()));
  assert.equal(h.status().recovery.building.startedAt, startedAt);
  h.run('streamRateControl.recovery(true, { refine: true })');
  h.playFor(55000, 7, 7);
  assert.equal(h.status().recovery.building.active, false, 'Withdrawal cannot contribute retry credit');
  h.event('waiting');
  h.playFor(55000, 7, 7);
  assert.equal(h.status().recovery.building.active, false, 'Interruption clears pending retry credit');
  h.playFor(20000, 20, 20);
  assert.equal(h.status().recovery.building.active, false, 'Exactly at the threshold is not an emergency');
  h.playFor(55000, 7, 7);
  assert.equal(h.status().recovery.building.active, false);
  h.playFor(10000, 7, 7);
  assert.equal(h.status().recovery.building.active, true);
  assert.equal(h.status().recovery.building.aborted, false);
  assert.ok(h.status().recovery.building.startedAt > startedAt);
  assert.equal(h.status().recovery.building.baselineRate, .99975);
  const retryStartedAt = h.status().recovery.building.startedAt;
  h.event('waiting'); h.playFor(10000, 7, 7);
  h.run('streamRateControl.reserveBuilding()');
  assert.equal(h.status().recovery.building.startedAt, retryStartedAt);
  h.playFor(3 * HOUR, 7, 7);
  assert.equal(h.status().recovery.building.active, true, 'The retry also has no fixed expiry');
  assert.equal(h.status().recovery.building.enabled, true);
});

test('aborted high-target building stays available for a later drop and explicit disable cancels retry', async () => {
  for (const action of ['retry', 'disable', 'retarget']) {
    const h = await surplusHarness(0, -250);
    h.run('streamRateControl.reserveBuilding(true, { targetSeconds: 60, emergencyBelowSeconds: 40 })');
    h.playFor(305000, 50, 50);
    h.run('streamRateControl.recovery(true, { refine: false })');
    h.playFor(350000, 50, 50);
    assert.equal(h.status().recovery.building.active, false);
    assert.equal(h.status().recovery.building.enabled, true);
    h.run('streamRateControl.recovery(true, { refine: true })');
    h.playFor(20 * 60000, 50, 50);
    assert.equal(h.status().recovery.building.active, false);
    h.playFor(55000, 27, 27);
    assert.equal(h.status().recovery.building.active, false);
    if (action === 'retarget') {
      h.run('streamRateControl.reserveBuilding(true, { targetSeconds: 55 })');
      h.playFor(5000, 27, 27);
      assert.equal(h.status().recovery.building.active, false, 'Changing target cannot bypass fresh retry qualification');
      h.playFor(55000, 27, 27);
      assert.equal(h.status().recovery.building.active, false);
    }
    if (action === 'disable') {
      h.run('streamRateControl.reserveBuilding(false)');
      assert.equal(h.status().recovery.building.emergencyPending, null);
    }
    h.playFor(10000, 27, 27);
    assert.equal(h.status().recovery.building.active, action !== 'disable');
    assert.equal(h.status().recovery.building.enabled, action !== 'disable');
    assert.equal(h.status().recovery.building.targetSeconds, action === 'retarget' ? 55 : 60);
    assert.equal(h.status().recovery.building.emergencyBelowSeconds, 40);
    assert.equal(h.status().recovery.building.baselineRate, .99975);
  }
});

test('aborting for missing prerequisites preserves building enablement without accumulating retry credit', async () => {
  for (const command of ['recovery(true, { refine: false })', 'recovery(false)']) {
    const h = await buildingHarness();
    h.playFor(305000, 10, 10);
    h.run(`streamRateControl.${command}`);
    h.playFor(350000, 7, 7);
    assert.equal(h.status().recovery.building.enabled, true, command);
    assert.equal(h.status().recovery.building.active, false, command);
    h.playFor(300000, 7, 7);
    assert.equal(h.status().recovery.building.active, false, command);
    h.run('streamRateControl.recovery(true, { refine: true })');
    h.playFor(55000, 7, 7);
    assert.equal(h.status().recovery.building.active, false, command);
    h.playFor(20000, 7, 7);
    assert.equal(h.status().recovery.building.active, true, command);
  }
});

test('a sixty-second build completes beyond two hours after reconnection loses earlier progress', async () => {
  const h = await surplusHarness(-260, 0);
  h.run('streamRateControl.reserveBuilding(true, { targetSeconds: 60 })');
  let reserve = 10, seconds = 0, reconnected = false;
  h.playFor(5000, reserve, reserve);
  const startedAt = h.status().recovery.building.startedAt;
  while (h.status().recovery.building.active && seconds < 4 * 3600) {
    reserve += .99974 - h.status().actual;
    h.playFor(1000, reserve, reserve); seconds++;
    if (!reconnected && reserve >= 58) {
      reserve -= 33;
      await h.stop();
      await h.run('streamPlay("http://localhost/stream", "synthetic")');
      reconnected = true;
    }
    if (seconds === 7200) {
      assert.equal(h.status().recovery.building.enabled, true);
      assert.equal(h.status().recovery.building.active, true);
      assert.ok(h.status().actual < .995, 'Do not withdraw merely because two hours elapsed');
    }
  }
  assert.equal(reconnected, true);
  assert.ok(seconds > 7200 && seconds < 4 * 3600, seconds);
  assert.ok(reserve >= 59.99 && reserve < 61.6, reserve);
  assert.equal(h.status().recovery.building.active, false);
  assert.equal(h.status().recovery.building.startedAt, startedAt);
  assert.equal(h.status().recovery.refinementQualification.completionSource, 'building');
});

test('aborted builds withdraw to the live ordinary destination without refinement or premature retry', async () => {
  for (const transition of ['none', 'enter', 'complete']) {
    const h = await buildingHarness(0, -250);
    const startedAt = h.status().recovery.building.startedAt;
    const low = transition === 'complete' ? 7 : 10;
    h.playFor(350000, low, low);
    h.event('waiting'); h.playFor(10000, low, low);
    assert.equal(h.status().recovery.building.startedAt, startedAt, 'Resumption retains the attempt');
    const entryReserve = transition === 'enter' ? 7 : low;
    h.playFor(240000, entryReserve, entryReserve);
    assert.equal(h.status().recovery.building.enabled, true);
    h.run('streamRateControl.recovery(true, { refine: false })');
    h.playFor(6000, entryReserve, entryReserve);
    assert.equal(h.status().recovery.building.aborted, true);
    assert.equal(h.status().recovery.building.reachedTarget, false);
    assert.equal(h.status().recovery.building.enabled, true);
    assert.equal(h.status().recovery.building.reason, 'refinement-disabled');
    const destination = transition === 'complete' ? .99945 : .99975;
    assert.ok(Math.abs(h.status().target - destination) < 1e-12);
    const first = h.status().actual;
    const withdrawalStart = h.writes.length;
    assert.ok(first < .991, 'Aborting installs a destination without jumping the applied rate');
    if (transition === 'enter') h.playFor(310000, 7, 7);
    else if (transition === 'complete') h.playFor(310000, 10.25, 10.25);
    else h.playFor(310000, 10, 10);
    const expected = transition === 'enter' ? .9995 : .99975;
    assert.ok(Math.abs(h.status().actual - expected) < 1e-12, transition);
    assert.equal(h.status().recovery.building.active, false, transition);
    assert.equal(h.status().recovery.building.aborted, true);
    assert.ok(Math.abs(h.status().recovery.baselinePpm + 250) < 1e-6);
    assert.ok(h.writes.slice(withdrawalStart).every(write => write.rate <= .99975 + 1e-12), 'No detour through normal speed');
    let previousRate = first;
    for (const write of h.writes.slice(withdrawalStart)) {
      assert.ok(Math.abs(write.rate - previousRate) <= .01 / 300 + 1e-12, 'Withdrawal never jumps rates');
      previousRate = write.rate;
    }
    assert.equal(h.status().recovery.reference, 10);
    assert.equal(h.status().recovery.refinementQualification.applied, false);
    h.run('streamRateControl.recovery(true, { refine: true })');
    h.playFor(70000, 7, 7);
    assert.equal(h.status().recovery.building.active, true);
    assert.equal(h.status().recovery.building.aborted, false);
    assert.ok(h.status().recovery.building.startedAt > startedAt);
    assert.equal(h.run('streamRateControl.report().events.some(e => e.type === "reserve-baseline-refined")'), false);
  }
});

test('gradual building preserves the slew when recovery or rate control is disabled', async () => {
  for (const command of ['recovery(false)', 'normal()', 'disable()']) {
    const h = await buildingHarness(); h.playFor(305000, 10, 10);
    const before = h.status().actual;
    h.run(`streamRateControl.${command}`);
    assert.equal(h.status().actual, before, command);
    h.playFor(1000, 10, 10);
    assert.ok(h.status().actual - before <= .01 / 300 + 1e-12, command);
    h.playFor(320000, 10, 10);
    assert.equal(h.status().actual, command === 'recovery(false)' ? .99975 : 1, command);
    assert.equal(h.status().recovery.building.active, false, command);
  }
});

test('gradual building pauses withdrawal on low reserve and resumes same-station replacement safely', async () => {
  const h = await buildingHarness(); h.playFor(305000, 10, 10);
  h.run('streamRateControl.reserveBuilding(false)'); h.playFor(60000, 10, 10);
  h.playFor(10000, 7, 7);
  const held = h.status().actual; h.playFor(60000, 7, 7);
  assert.equal(h.status().actual, held);
  await h.stop();
  assert.equal(h.status().recovery.building.active, true);
  await h.run('streamPlay("http://localhost/stream", "synthetic")'); h.advance(1000);
  assert.equal(h.status().actual, held);
  h.playFor(310000, 10, 10);
  assert.equal(h.status().actual, .99975);
  assert.equal(h.status().recovery.building.active, false);
  assert.equal(h.status().recovery.building.enabled, false);
});

test('gradual building starts after fresh reference acquisition without balance evidence', async () => {
  const h = harness({ balancePpm: null }); await h.start();
  h.run('streamRateControl.recovery(true, { refine: true }); streamRateControl.reserveBuilding(true)');
  h.playFor(60000, 9, 8.5);
  assert.equal(h.status().recovery.building.active, false);
  h.playFor(15000, 9, 8.5);
  assert.equal(h.status().recovery.building.active, true);
  assert.ok(h.status().actual > .999, 'Early entry is a ramp, never a jump');
  h.playFor(305000, 9, 8.5);
  assert.equal(h.status().actual, .99);
  h.playFor(10000, 29.99, 29.99);
  assert.equal(h.status().recovery.building.phase, 'building', 'No estimate means no predicted gain');
  h.playFor(10000, 30, 30);
  assert.equal(h.status().recovery.building.phase, 'returning');
  h.playFor(350000, 31, 30.5);
  const r = h.status().recovery;
  assert.equal(r.reference, 30); assert.equal(r.low.reference, 30);
  assert.equal(r.acquiredReference, 9); assert.equal(r.low.acquiredReference, 8.5);
  assert.equal(r.entryThreshold, 28); assert.equal(r.completionThreshold, 30);
  assert.equal(r.baselinePpm, 0); assert.equal(r.refinementPending, false);
  assert.equal(r.lastSurplusRelease, null);
});

test('gradual building promotes only after post-return healthy low and current support', async () => {
  const h = await buildingHarness();
  h.playFor(305000, 10, 10);
  h.playFor(320000, 30, 30);
  assert.equal(h.status().recovery.building.active, false);
  assert.equal(h.status().recovery.reference, 10, 'Return itself earns no promotion credit');
  h.playFor(60000, 30, null);
  assert.equal(h.status().recovery.reference, 10, 'Missing low observations cannot promote');
  h.playFor(25000, 30, 29);
  assert.equal(h.status().recovery.reference, 10);
  h.event('waiting'); h.playFor(10000, 30, 29);
  assert.equal(h.status().recovery.reference, 10, 'Interruption resets persistence');
  h.playFor(35000, 30, 29);
  assert.equal(h.status().recovery.reference, 30);
});

test('gradual building skips natural reserve and preserves higher references across same-station retries', async () => {
  for (const natural of [30, 40]) {
    const h = harness(); await h.start();
    h.run('streamRateControl.recovery(true, { refine: true }); streamRateControl.reserveBuilding(true)');
    h.playFor(120000, natural, natural);
    assert.equal(h.status().recovery.building.active, false);
    assert.equal(h.status().actual, 1);
    assert.equal(h.status().recovery.reference, natural);
    await h.stop();
    await h.run('streamPlay("http://localhost/stream", "synthetic")'); h.advance(1000);
    h.playFor(60000, 2, 2);
    assert.equal(h.status().recovery.reference, natural);
    assert.equal(h.status().recovery.building.active, false, 'New decoder earns fresh observation and emergency persistence');
    h.playFor(15000, 2, 2);
    assert.equal(h.status().recovery.reference, natural);
    assert.equal(h.status().recovery.acquiredReference, natural);
    h.playFor(65000, 2, 2);
    assert.equal(h.status().recovery.building.active, true);
    assert.equal(h.status().recovery.reference, natural);
  }
});

test('gradual building emergency takes over ordinary recovery after one sustained low minute', async () => {
  const h = await buildingHarness(-100, -200);
  h.playFor(305000, 10, 10); h.playFor(400000, 30, 30);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 250) < 1e-6, 'The initial build earns one 50ppm refinement');
  assert.equal(h.status().recovery.reference, 30);
  h.playFor(305000, 27, 27);
  assert.equal(h.status().recovery.mode, 'recovery');
  assert.equal(h.status().recovery.building.active, false);
  assert.equal(h.status().recovery.refinementPending, true);
  h.playFor(150000, 27, 27);
  h.playFor(120000, 20, 20);
  assert.equal(h.status().recovery.building.active, false, 'Exactly twenty is not emergency entry');
  h.playFor(55000, 25, 19.9);
  assert.equal(h.status().recovery.building.active, false, 'Low channel needs a full minute');
  h.playFor(10000, 25, 20); // Clear an almost-qualified crossing.
  h.playFor(55000, 25, 19.9);
  assert.equal(h.status().recovery.building.active, false);
  const before = h.status().actual;
  h.playFor(15000, 25, 19.9);
  assert.equal(h.status().recovery.building.active, true);
  assert.ok(Math.abs(h.status().actual - before) <= 15 * .01 / 300 + 1e-12);
  assert.equal(h.status().recovery.refinementPending, false);
  h.playFor(305000, 25, 19.9);
  h.playFor(400000, 30, 30);
  assert.equal(h.status().recovery.mode, 'baseline');
  assert.equal(h.status().recovery.building.active, false);
  assert.equal(h.status().actual, .99975);
  assert.equal(h.status().recovery.refinementQualification.applied, false);
  assert.equal(h.status().recovery.lastSurplusRelease, null);
  h.playFor(55000, 19, 19);
  assert.equal(h.status().recovery.building.active, false, 'Successful emergency requires a new full low crossing');
  h.playFor(15000, 19, 19);
  assert.equal(h.status().recovery.building.active, true);
});

test('gradual building maintenance retains ordinary persistence and suppresses emergency retries after opt-out', async () => {
  const h = await buildingHarness();
  h.playFor(305000, 10, 10); h.playFor(400000, 30, 30);
  h.playFor(310000, 28, 28);
  assert.equal(h.status().recovery.mode, 'baseline', 'Exactly twenty-eight does not enter ordinary recovery');
  h.playFor(295000, 27.99, 27.99);
  assert.equal(h.status().recovery.mode, 'baseline');
  h.playFor(15000, 27.99, 27.99);
  assert.equal(h.status().recovery.mode, 'recovery');
  h.playFor(120000, 29.99, 29.99);
  assert.equal(h.status().recovery.mode, 'recovery');
  h.playFor(25000, 30, 30);
  assert.equal(h.status().recovery.mode, 'recovery');
  h.playFor(15000, 30, 30);
  assert.equal(h.status().recovery.mode, 'baseline');
  h.playFor(120000, 30, 30);
  h.run('streamRateControl.reserveBuilding(false)');
  h.playFor(600000, 2, 2);
  assert.equal(h.status().recovery.building.active, false);
  assert.equal(h.status().recovery.reference, 30, 'Opt-out keeps already-earned protection');
  assert.ok(h.status().actual >= .99925);
});

test('gradual building pauses withdrawal and resumes emergency building within the same attempt', async () => {
  const h = await buildingHarness();
  h.playFor(305000, 10, 10); h.playFor(400000, 30, 30);
  h.playFor(70000, 19, 19); h.playFor(305000, 19, 19);
  h.playFor(10000, 30, 30);
  assert.equal(h.status().recovery.building.phase, 'returning');
  h.playFor(60000, 30, 30);
  h.playFor(10000, 19, 19);
  const held = h.status().actual;
  const episode = h.status().recovery.building.startedAt;
  h.playFor(45000, 19, 19);
  assert.equal(h.status().actual, held);
  h.playFor(20000, 19, 19);
  assert.equal(h.status().recovery.building.phase, 'building');
  assert.ok(h.status().actual < held);
  assert.equal(h.status().recovery.building.startedAt, episode, 'Emergency resumption continues the same attempt');
  h.event('waiting');
  h.aud.readyState = 2;
  h.playFor(60000, 19, 19);
  const interrupted = h.status().actual;
  h.aud.readyState = 4; h.playFor(1000, 19, 19);
  assert.equal(h.status().actual, interrupted);
  h.playFor(15000, 19, 19);
  assert.equal(h.status().recovery.building.phase, 'building');
  assert.equal(h.status().recovery.building.startedAt, episode);
});

test('surplus release earns 48h support, respects graduated tiers and never speeds above normal', async () => {
  for (const [remaining, baseline, expected] of [
    [5, -400, 0], [5.01, -400, 25], [49.99, -400, 25], [80, -400, 25],
    [99.99, -400, 25], [100, -400, 50], [175, -400, 75], [200, -400, 100],
    [399.99, -400, 175], [400, -400, 200], [800, -400, 200], [400, -30, 30]
  ]) {
    const h = await surplusHarness(remaining, baseline);
    h.playFor(47 * HOUR, 350, 350);
    assert.equal(h.status().recovery.lastSurplusRelease, null);
    h.run('window.addEventListener("streamratecontrolrefined", () => window.surplusCheckpoint = true)');
    h.playFor(2 * HOUR, 350, 350);
    const r = h.status().recovery;
    assert.ok(Math.abs(r.baselinePpm - baseline - expected) < 1e-6, `${remaining}: ${r.baselinePpm}`);
    assert.equal(r.reference, 10); assert.equal(r.low.reference, 10);
    assert.ok(Math.abs(r.initialBaselinePpm - baseline) < 1e-6);
    assert.equal(r.enabled, true); assert.equal(r.refinementEnabled, true);
    assert.equal(h.run('!!window.surplusCheckpoint'), expected > 0);
    if (expected) {
      const decision = r.lastSurplusRelease;
      assert.ok(decision.supportedHours >= 42);
      assert.ok(decision.halfHours.every(hours => hours >= 20));
      assert.ok(Math.abs(decision.appliedStepPpm - expected) < 1e-6);
      const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
      assert.equal(report.events.filter(e => e.type === 'reserve-surplus-released').length, 1);
    } else assert.equal(r.surplus.reason, 'not-growing');
  }
});

test('surplus headroom is fresh Reserve low, retains earlier support and leaves recovery available', async () => {
  const h = await surplusHarness();
  h.playFor(49 * HOUR, 400, 300);
  assert.equal(h.status().recovery.lastSurplusRelease, null);
  assert.equal(h.status().recovery.surplus.reason, 'insufficient-headroom');
  h.playFor(HOUR, 400); // Current reserve cannot substitute for missing Reserve low.
  assert.equal(h.status().recovery.lastSurplusRelease, null);
  h.playFor(HOUR, 400, 301);
  assert.ok(h.status().recovery.lastSurplusRelease);
  h.playFor(46 * HOUR, 400, 301);
  assert.equal(h.run('streamRateControl.report().events.filter(e => e.type === "reserve-surplus-released").length'), 1);
  h.playFor(310000, 7.9, 7.9);
  assert.equal(h.status().recovery.mode, 'recovery');
  h.playFor(150000, 10, 10);
  assert.equal(h.status().recovery.mode, 'baseline');
  assert.equal(h.status().recovery.reference, 10);
});

test('surplus rejects held evidence, unsupported identities, missing half support and manual opt-out', async () => {
  for (const fault of ['held', 'gap', 'identity', 'permission', 'clock']) {
    const h = await surplusHarness();
    h.playFor(24 * HOUR, 350, 350);
    h.run('window.savedEstimate = reserveView.estimate; window.savedStamp = performance.now() - 180000');
    if (fault === 'held') h.run(`reserveView.estimate = () => ({ ...window.savedEstimate('amber'), sampleMs: window.savedStamp })`);
    if (fault === 'gap') h.run(`reserveView.estimate = () => ({ available: false, supportedGap: true,
      continuity: aud.currentSrc, source: 'amber', correctionBaseRate: streamRateControl.status().target, windowMinutes: 360 })`);
    if (fault === 'identity') h.run(`reserveView.estimate = () => ({ ...window.savedEstimate('amber'), windowMinutes: 240 })`);
    if (fault === 'permission') h.run('streamRateControl.recovery(true, { refine: false })');
    if (fault === 'clock') h.advance(6 * HOUR, true);
    else h.playFor(6 * HOUR, 350, 350);
    if (['gap', 'held'].includes(fault)) h.run('reserveView.estimate = window.savedEstimate');
    h.playFor(19 * HOUR, 350, 350);
    assert.equal(h.status().recovery.lastSurplusRelease, null, fault);
    if (['gap', 'held', 'clock'].includes(fault)) {
      assert.equal(h.status().recovery.surplus.reason, 'insufficient-support', fault);
    }
  }
});

test('a short interruption between surplus samples earns no bridged time but retains earlier evidence', async () => {
  const h = await surplusHarness();
  h.playFor(47 * HOUR, 350, 350);
  h.event('waiting');
  h.playFor(2 * HOUR, 350, 350);
  const decision = h.status().recovery.lastSurplusRelease;
  assert.ok(decision, JSON.stringify(h.status().recovery));
  assert.ok(decision.supportedHours < 48);
  assert.ok(decision.supportedHours > 47);
});

test('surplus uses time-weighted history, not the latest cycle phase, and accepts adequate gapped support', async () => {
  for (const scenario of ['cycle', 'small-gap', 'unbalanced-coverage', 'recovery-priority']) {
    const h = await surplusHarness();
    if (scenario === 'cycle') {
      h.run(`window.savedEstimate = reserveView.estimate;
        window.balanceStart = performance.now();
        reserveView.estimate = () => ({ ...window.savedEstimate('amber'), remainingCorrectionPpm:
          Math.sin((performance.now() - window.balanceStart) / 86400000 * Math.PI * 2) * 100 })`);
      h.playFor(49 * HOUR, 350, 350);
      assert.equal(h.status().recovery.lastSurplusRelease, null);
      assert.equal(h.status().recovery.surplus.reason, 'not-growing');
    } else if (scenario === 'recovery-priority') {
      // This fixture has already collected one minute before returning from
      // reference acquisition. Align current-guard qualification with the 48h check.
      h.playFor(47 * HOUR + 53 * 60000 + 55000, 350, 350);
      h.playFor(310000, 7.9, 350); // The immediate current-reserve guard takes precedence.
      assert.equal(h.status().recovery.mode, 'recovery');
      assert.equal(h.status().recovery.lastSurplusRelease, null);
    } else {
      h.playFor(6 * HOUR, 350, 350);
      h.run(`window.savedEstimate = reserveView.estimate;
        reserveView.estimate = () => ({ ...window.savedEstimate('amber'), available: false, supportedGap: true })`);
      h.playFor((scenario === 'small-gap' ? 3 : 5) * HOUR, 350, 350);
      h.run('reserveView.estimate = window.savedEstimate');
      h.playFor((scenario === 'small-gap' ? 40 : 38) * HOUR, 350, 350);
      const r = h.status().recovery;
      if (scenario === 'small-gap') {
        assert.ok(r.lastSurplusRelease);
        assert.ok(r.lastSurplusRelease.supportedHours < 45.1);
      } else {
        assert.equal(r.lastSurplusRelease, null);
        assert.equal(r.surplus.reason, 'insufficient-support');
        assert.ok(r.surplus.supportedHours >= 42);
        assert.ok(r.surplus.halfHours[0] < 20);
      }
    }
  }
});

test('seven-day surplus feedback releases patiently and resets support after every accepted baseline', async () => {
  const h = await surplusHarness(400);
  let reserve = 350;
  const releases = new Map();
  for (let hour = 0; hour < 7 * 24; hour++) {
    reserve += (h.status().recovery.baselinePpm * -1) * .0036;
    h.playFor(HOUR, reserve, reserve);
    const q = h.status().recovery.lastSurplusRelease;
    if (q) releases.set(q.ms, q);
  }
  assert.deepEqual([...releases.values()].map(q => q.requestedStepPpm), [200, 100, 50]);
  const decisions = [...releases.values()];
  for (let i = 1; i < decisions.length; i++) assert.ok(decisions[i].ms - decisions[i - 1].ms > 48 * HOUR);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 50) < 1e-6);
});

test('console averaging changes the shared window without changing playback or reserve ownership', async () => {
  const h = harness({ host: 'm.4st.uk' }); await h.start();
  h.run(`window.location = location; state.streamUrl = 'http://localhost/stream';
    document.getElementById = () => ({ hidden: true, value: '1',
    addEventListener() {}, querySelectorAll: () => [] });`);
  h.run(fs.readFileSync(new URL('../../stream-reserve.js', import.meta.url), 'utf8'));
  h.playFor(1200000, 10, 10);
  assert.equal(h.run('reserveView.averagingHours()'), 4);
  const before = h.status().recovery, writes = h.writes.length;
  const fit = JSON.parse(h.run('JSON.stringify(reserveView.estimate())'));
  assert.equal(fit.available, true, JSON.stringify(fit));
  assert.equal(fit.windowMinutes, 240);
  for (const hours of [6, 3, 2, 4]) {
    assert.equal(h.run(`reserveView.averagingHours(${hours})`), hours);
    const next = JSON.parse(h.run('JSON.stringify(reserveView.estimate())'));
    assert.equal(next.windowMinutes, hours * 60);
    assert.equal(next.continuity, fit.continuity);
    assert.equal(next.observedMinutes, fit.observedMinutes);
    assert.equal(next.nominalRate, fit.nominalRate);
  }
  for (const value of ['0', '5', 'Infinity', 'NaN', '"4"', 'null']) {
    assert.throws(() => h.run(`reserveView.averagingHours(${value})`), /2, 3, 4 or 6/);
    assert.equal(h.run('reserveView.averagingHours()'), 4);
  }
  assert.equal(h.writes.length, writes);
  assert.deepEqual(h.status().recovery, before);
});

test('only m/p/t/f automatically enable recovery and refinement; unsupported playback stays untouched', async () => {
  for (const host of ['m.4st.uk', 'p.4st.uk', 't.4st.uk', 'f.4st.uk', 'mixes.4st.uk', 'player.4st.uk', 'localhost', 'm.4st.uk.invalid', 'f.4st.uk.invalid']) {
    const h = harness({ host });
    h.document.hidden = true; // Timely background playback must qualify too.
    await h.run('streamPlay("http://localhost/stream", "synthetic")'); h.playFor(70000, 10);
    const automatic = ['m.4st.uk', 'p.4st.uk', 't.4st.uk', 'f.4st.uk'].includes(host);
    assert.equal(h.status().automatic, automatic, host);
    assert.equal(h.status().phase, automatic ? 'active' : 'off', host);
    assert.equal(h.aud.playbackRate, 1);
    if (automatic) {
      assert.equal(h.status().recovery.enabled, true);
      assert.equal(h.status().recovery.refinementEnabled, true);
      assert.equal(h.status().recovery.reference, 10);
      h.playFor(305000, 7); h.playFor(110000, 7); h.playFor(150000, 10.25);
      assert.equal(h.status().recovery.baselinePpm, 0); // Too short to establish settling.
    } else assert.equal(h.status().recovery, null);
  }
  for (const backend of ['webaudio', 'html5']) {
    const h = harness({ host: 'm.4st.uk', backend });
    await h.run('streamPlay("http://localhost/stream", "synthetic")'); h.playFor(70000, 10);
    assert.equal(h.status().recovery, null); assert.equal(h.aud.playbackRate, 1);
  }
});

test('automatic startup respects explicit disable and manual overrides across restarts and station changes', async () => {
  for (const command of ['disable()', 'normal()', 'recovery(false)', 'correct(-25)']) {
    const h = harness({ host: 'm.4st.uk' });
    await h.run('streamPlay("http://localhost/stream", "synthetic")'); h.playFor(70000, 10);
    h.run(`streamRateControl.${command}`); h.playFor(110000, 10);
    assert.equal(h.status().automatic, false, command);
    await h.stop(); await h.run('streamPlay("http://localhost/stream", "same")'); h.playFor(400000, 7);
    assert.equal(h.status().recovery.enabled, false, command);
    await h.stop(); await h.run('streamPlay("http://localhost/other", "other")'); h.playFor(400000, 7);
    assert.equal(h.status().phase, 'off', command); assert.equal(h.status().recovery, null, command);
  }
  const h = harness({ host: 'p.4st.uk' }); h.run('streamRateControl.disable()');
  await h.run('streamPlay("http://localhost/stream", "synthetic")'); h.playFor(70000, 10);
  assert.equal(h.status().phase, 'off');
});

test('obsolete commands are absent and normal returns smoothly without disarming', async () => {
  const h = harness();
  assert.equal(h.timers.size, 0); assert.equal(h.writes.length, 0);
  for (const command of ['halve', 'double', 'slower', 'faster', 'auto', 'rebuild', 'cancel']) {
    assert.equal(h.run(`typeof streamRateControl.${command}`), 'undefined', command);
  }
  await h.start();
  assert.equal(h.status().phase, 'active'); assert.equal(h.aud.preservesPitch, false);
  assert.throws(() => h.run('streamRateControl.arm()'));
  h.run('streamRateControl.correct(50)'); h.advance(11000);
  assert.equal(h.aud.playbackRate, 1.00005);
  h.run('streamRateControl.normal()'); assert.notEqual(h.aud.playbackRate, 1);
  h.advance(30000); assert.equal(h.aud.playbackRate, 1);
  assert.equal(h.status().phase, 'active');
  for (let i = 1; i < h.writes.length; i++) {
    const a = h.writes[i - 1], b = h.writes[i];
    if (b.now > a.now) assert(Math.abs(b.rate - a.rate) / (b.now - a.now) * 1e9 < 5);
  }
});

test('relative corrections start without a slot delay, refuse overlap and clamp the total', async () => {
  const h = harness();
  assert.throws(() => h.run('streamRateControl.correct(-200)'));
  await h.start();
  for (const value of ['NaN', 'Infinity', '"25"', 'undefined']) {
    assert.throws(() => h.run(`streamRateControl.correct(${value})`));
  }
  h.run('streamRateControl.correct(-200)');
  assert.equal(h.status().target, .9998);
  assert.throws(() => h.run('streamRateControl.correct(25)'), /ramp to finish/);
  h.advance(1000);
  assert(Math.abs(h.aud.playbackRate - .9999951) < 1e-12);
  h.advance(39000);
  assert(h.aud.playbackRate > .9998);
  assert.throws(() => h.run('streamRateControl.correct(25)'), /ramp to finish/);
  assert.equal(h.status().target, .9998);
  h.advance(1000); assert.equal(h.aud.playbackRate, .9998);
  h.advance(86400000);
  h.run('streamRateControl.correct(25)'); h.advance(6000);
  assert(Math.abs(h.aud.playbackRate - .999825) < 1e-12);
  assert.equal(h.run('streamRateControl.correct(-1000).limited'), true);
  h.advance(70000); assert.equal(h.aud.playbackRate, .9995);
  assert.equal(h.run('streamRateControl.correct(2000).limited'), true);
  h.advance(205000); assert.equal(h.aud.playbackRate, 1.0005);
  h.advance(600000); assert.equal(h.aud.playbackRate, 1.0005);
  h.event('waiting');
  assert.throws(() => h.run('streamRateControl.correct(25)'));
});

test('mid-session arming preserves the stream and permits an immediate correction', async () => {
  const h = harness();
  await h.run('streamPlay("http://localhost/stream", "synthetic")');
  h.advance(61000);
  const source = h.aud.src, writes = h.writes.length;
  assert.equal(h.status().phase, 'off');
  h.run('streamRateControl.arm()');
  assert.equal(h.status().phase, 'active');
  assert.equal(h.aud.src, source); assert.equal(h.aud.paused, false);
  assert.equal(h.aud.preservesPitch, false); assert.equal(h.writes.length, writes);
  assert.throws(() => h.run('streamRateControl.arm()'));
  h.run('streamRateControl.correct(-50)'); h.advance(1000);
  assert(h.aud.playbackRate < 1);
  h.advance(10000); assert.equal(h.aud.playbackRate, .99995);
  h.run('streamRateControl.disable()'); h.advance(12000);
  assert.equal(h.status().phase, 'off'); assert.equal(h.aud.playbackRate, 1);
  h.run('streamRateControl.arm()'); h.advance(1000);
  assert.equal(h.status().phase, 'active'); assert.equal(h.aud.src, source);
  h.aud.readyState = 2; h.event('waiting');
  assert.equal(h.status().phase, 'suspended');
  assert.equal(h.aud.playbackRate, 1);
  assert.throws(() => h.run('streamRateControl.correct(-50)'));
  h.advance(1000); assert.equal(h.status().phase, 'suspended');
  h.aud.readyState = 4; h.event('playing'); h.advance(1000);
  assert.equal(h.status().phase, 'active'); assert.equal(h.timers.size, 2);
  await h.stop(); assert.equal(h.aud.preservesPitch, false);
});

test('mid-session arming refuses unsafe states without changing playback', async () => {
  for (const mutation of ['aud.preservesPitch = true', 'aud.paused = true',
    'aud.readyState = 2', 'aud.seeking = true', 'aud.ended = true', 'aud.error = {}',
    'aud.srcObject = {}', 'aud.src = "http://localhost/file"',
    'aud.currentSrc = "blob:other"', 'streamPlayer.state = "stopped"',
    'streamPlayer.playbackMethod = "html5"', 'aud.playbackRate = .9999',
    'aud.defaultPlaybackRate = 1.0001']) {
    const h = harness(); await h.run('streamPlay("http://localhost/stream", "synthetic")');
    h.run(mutation); const writes = h.writes.length, source = h.aud.src;
    assert.throws(() => h.run('streamRateControl.arm()'), mutation);
    assert.equal(h.status().phase, 'off', mutation); assert.equal(h.timers.size, 1, mutation);
    assert.equal(h.writes.length, writes, mutation); assert.equal(h.aud.src, source, mutation);
  }
});

test('control report remains bounded and excludes station URLs', async () => {
  const h = harness(); await h.start();
  // Flood public commands, independently of how many ramp steps were needed.
  for (let i = 0; i < 600; i++) h.run('streamRateControl.correct(0)');
  const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
  assert.equal(report.events.length, 512); assert(report.discardedEvents > 0);
  assert(!JSON.stringify(report).includes('localhost'));
});

test('hidden manual ramps and release progress but late callbacks receive no catch-up credit', async () => {
  const h = harness(); await h.start(); h.run('streamRateControl.correct(-200)');
  h.document.hidden = true; h.advance(1000);
  assert(Math.abs(h.aud.playbackRate - .9999951) < 1e-10);
  assert.throws(() => h.run('streamRateControl.correct(50)'), /ramp to finish/);
  const old = h.aud.playbackRate;
  h.advance(300000, true);
  assert(Math.abs(h.aud.playbackRate - old + .0000049) < 1e-10);
  h.advance(41000); assert.equal(h.aud.playbackRate, .9998);
  h.run('streamRateControl.disable()'); h.advance(41000);
  assert.equal(h.aud.playbackRate, 1); assert.equal(h.status().phase, 'off');
});

test('smooth disable refuses further corrections and keeps startup pitch mode', async () => {
  const h = harness(); await h.start(); h.run('streamRateControl.correct(-50)'); h.advance(11000);
  h.run('streamRateControl.disable()');
  assert.equal(h.status().phase, 'releasing');
  assert.notEqual(h.aud.playbackRate, 1); assert.throws(() => h.run('streamRateControl.correct(50)'));
  h.advance(20000); assert.equal(h.status().phase, 'off'); assert.equal(h.aud.playbackRate, 1);
  assert.equal(h.aud.preservesPitch, false); assert.equal(h.timers.size, 1);
  await h.stop(); assert.equal(h.aud.preservesPitch, false);
  h.run('streamRateControl.arm()'); await h.stop(); assert.equal(h.status().phase, 'off');
});

test('same-station interruptions retain either correction; different stations never inherit it', async () => {
  for (const sign of [-1, 1]) {
    for (const event of ['pause', 'waiting', 'emptied', 'loadstart', 'seeking', 'ended', 'error']) {
      const h = harness(); await h.start();
      h.run(`globalThis.reserveView = { estimate: () => ({ available: true, nominalRate: ${1 + sign * .0002} }) };
        streamRateControl.compensate()`);
      h.advance(350000);
      const rate = h.aud.playbackRate;
      h.run('streamRateControl.correct(-50)');
      h.aud.readyState = 2; h.event(event);
      if (!['emptied', 'loadstart', 'error'].includes(event)) assert.equal(h.aud.playbackRate, rate, event);
      assert.equal(h.status().rememberedRate, rate, event);
      h.advance(600000);
      h.aud.readyState = 4;
      if (event === 'emptied' || event === 'loadstart') h.aud.src = h.aud.currentSrc = 'blob:replacement';
      h.event('playing'); h.advance(1000);
      assert.equal(h.aud.playbackRate, rate, event);
      h.advance(600000); assert.equal(h.aud.playbackRate, rate); // No unfinished ramp replay.
      await h.stop(); assert.equal(h.aud.playbackRate, 1);
      await h.run('streamPlay("http://localhost/stream", "same")'); h.advance(1000);
      assert.equal(h.aud.playbackRate, rate, 'same station restarts with its correction');
      await h.run('streamPlay("http://localhost/other", "other")'); h.advance(1000);
      assert.equal(h.aud.playbackRate, 1); assert.equal(h.status().phase, 'off');
      await h.run('streamPlay("http://localhost/stream", "back")'); h.advance(1000);
      assert.equal(h.aud.playbackRate, 1, 'no per-station preset cache');
      assert.equal(h.aud.preservesPitch, false);
    }
  }
});

test('capable browsers can control rate regardless of family or version', async () => {
  for (const browser of ['Firefox/145.0', 'Chrome/155.0', 'Chrome/157.0', 'Version/26.0 Safari/605.1.15', '']) {
    const h = harness({ browser }); await h.start();
    assert.equal(h.status().phase, 'active', browser);
    h.run('streamRateControl.correct(-50)'); h.advance(11000);
    assert.equal(h.aud.playbackRate, .99995, browser);
  }
});

test('missing capabilities refuse arming and unsupported backends never become active', async () => {
  for (const mutation of ['delete window.MediaSource', 'delete aud.preservesPitch']) {
    const h = harness(); h.run(mutation);
    assert.throws(() => h.run('streamRateControl.arm()'));
    assert.equal(h.status().phase, 'off'); assert.equal(h.writes.length, 0);
    assert.equal(h.timers.size, 0);
  }
  for (const backend of ['webaudio', 'html5']) {
    const h = harness({ backend }); await h.start();
    assert.equal(h.status().phase, 'suspended'); assert.equal(h.status().reason, 'unsupported-backend');
    assert.equal(h.aud.playbackRate, 1); assert.equal(h.aud.defaultPlaybackRate, 1);
    assert.throws(() => h.run('streamRateControl.correct(-50)'));
    await h.stop(); assert.equal(h.aud.preservesPitch, false);
  }
});

test('compensation immediately targets a bounded absolute rate, not accumulated nudges', async () => {
  const h = harness();
  assert.equal(h.run('streamRateControl.estimate().available'), false);
  assert.throws(() => h.run('streamRateControl.compensate()'));
  await h.start();
  h.run(`globalThis.basis = { available: true, nominalRate: .99973, baseRate: 1,
    segment: 2, epoch: 7, windowMinutes: 30, secondsPerHour: -.972, observedMinutes: 20 };
    globalThis.reserveView = { estimate: () => ({ ...basis }) };`);
  h.run('streamRateControl.compensate()');
  assert.throws(() => h.run('streamRateControl.compensate()'), /ramp to finish/);
  assert.equal(h.status().target, .99973);
  h.advance(1000); assert(h.aud.playbackRate < 1);
  h.advance(55000); assert.equal(h.status().target, .99973);
  assert.equal(h.aud.playbackRate, .99973);
  // Correct an already non-unit rate: an absolute +220ppm target must NOT be
  // interpreted as a +220ppm nudge from the existing -270ppm target.
  h.run('basis.baseRate = .99973; basis.nominalRate = 1.00022; streamRateControl.compensate()');
  h.advance(400000); assert.equal(h.aud.playbackRate, 1.00022);
  for (const [requested, bounded] of [[1.001, 1.0005], [.998, .9995]]) {
    h.run(`basis.baseRate = ${h.aud.playbackRate}; basis.nominalRate = ${requested}; streamRateControl.compensate()`);
    assert.equal(h.status().target, bounded);
    h.advance(500000); assert.equal(h.aud.playbackRate, bounded);
  }
  const writes = h.writes.filter(w => w.now > 1000);
  for (let i = 1; i < writes.length; i++) {
    if (writes[i].now > writes[i - 1].now) assert(Math.abs(writes[i].rate - writes[i - 1].rate)
      / (writes[i].now - writes[i - 1].now) * 1e9 < 5);
  }
});

test('compensation checks a fresh estimate at invocation and never queues an old fit', async () => {
  for (const invalidation of ['basis.available = false', 'basis.segment++', 'basis.epoch++', 'basis.baseRate = .9999']) {
    const h = harness(); await h.start();
    h.run(`globalThis.basis = { available: true, nominalRate: .9998, baseRate: 1, segment: 1, epoch: 1, windowMinutes: 30 };
      globalThis.reserveView = { estimate: () => ({ ...basis }) }; streamRateControl.compensate(); ${invalidation}`);
    // Once accepted, the ramp uses that fit; its own rate changes invalidate it.
    h.advance(41000);
    assert.equal(h.status().target, .9998); assert.equal(h.aud.playbackRate, .9998);
  }
  const h = harness(); await h.start();
  h.run(`globalThis.reserveView = { estimate: () => ({ available: false, reason: 'gathering' }) }`);
  h.run('streamRateControl.correct(-50)');
  assert.throws(() => h.run('streamRateControl.compensate()'), /gathering/);
  assert.equal(h.status().target, .99995); // failed request preserves prior ramp
  h.advance(11000);
  h.run(`reserveView.estimate = () => ({ available: true, nominalRate: .9998, baseRate: 1, segment: 1, epoch: 1, windowMinutes: 30 });
    streamRateControl.compensate()`);
  assert.throws(() => h.run('streamRateControl.correct(50)'), /ramp to finish/);
  h.document.hidden = true; h.advance(300000);
  assert.equal(h.aud.playbackRate, .9998);
});

test('both 500ppm extremes release smoothly, reverse fully and survive source replacement', async () => {
  for (const sign of [-1, 1]) {
    const h = harness(); await h.start();
    h.run(`globalThis.requested = ${1 + sign * .0005};
      globalThis.reserveView = { estimate: () => ({ available: true, nominalRate: requested,
        baseRate: aud.playbackRate, segment: 1, epoch: 1, windowMinutes: 30 }) };
      streamRateControl.compensate()`);
    h.advance(410000); assert.equal(h.aud.playbackRate, 1 + sign * .0005);
    h.run('streamRateControl.normal()');
    h.advance(100000); assert.notEqual(h.aud.playbackRate, 1);
    h.advance(3000); assert.equal(h.aud.playbackRate, 1);
    h.run('streamRateControl.compensate()'); h.advance(410000);
    assert.equal(h.aud.playbackRate, 1 + sign * .0005);
    h.run(`requested = ${1 - sign * .0005}; streamRateControl.compensate()`);
    h.advance(600000); assert.equal(h.aud.playbackRate, 1 - sign * .0005);
    for (let i = 1; i < h.writes.length; i++) {
      const a = h.writes[i - 1], b = h.writes[i];
      assert(Math.abs(b.rate - a.rate) / (b.now - a.now) * 1e9 < 5);
    }
    h.aud.readyState = 2; h.event('emptied');
    assert.equal(h.status().phase, 'suspended'); assert.equal(h.aud.playbackRate, 1);
    assert.equal(h.aud.defaultPlaybackRate, 1);
    h.aud.src = h.aud.currentSrc = 'blob:new-decoder'; h.aud.readyState = 4;
    h.advance(1000); assert.equal(h.aud.playbackRate, 1 - sign * .0005);
  }
});

test('interrupted ramps hold the applied rate, not their unfinished target; explicit clearing survives restart', async () => {
  for (const clear of ['normal', 'disable']) {
    const h = harness(); await h.start(); h.run('streamRateControl.correct(-50)'); h.advance(4000);
    const applied = h.aud.playbackRate;
    assert(applied < 1 && applied > .99995);
    h.aud.readyState = 2; h.event('waiting'); h.advance(900000);
    assert.equal(h.aud.playbackRate, applied);
    h.aud.readyState = 4; h.advance(601000);
    assert.equal(h.aud.playbackRate, applied);
    h.aud.readyState = 2; h.event('waiting');
    h.run(`streamRateControl.${clear}()`);
    assert.equal(h.status().rememberedRate, 1);
    await h.stop(); await h.run('streamPlay("http://localhost/stream", "same")');
    h.aud.readyState = 4; h.advance(601000);
    assert.equal(h.aud.playbackRate, 1);
  }
});

test('playlist identity survives endpoint/proxy changes; invalid backends retain but do not apply correction', async () => {
  const h = harness(); h.run('state.streamM3u = "http://localhost/station.pls"'); await h.start();
  h.run('streamRateControl.correct(-50)'); h.advance(320000);
  await h.run('streamPlay("http://other-proxy/?url=http%3A%2F%2Fother-endpoint%2Flive", "renamed")');
  h.advance(1000); assert.equal(h.aud.playbackRate, .99995);
  h.run('streamPlayer.playbackMethod = "webaudio"'); h.advance(1000);
  assert.equal(h.aud.playbackRate, 1); assert.equal(h.status().rememberedRate, .99995);
  h.advance(600000); assert.equal(h.aud.playbackRate, 1);
  h.run('streamPlayer.playbackMethod = "mediasource"'); h.advance(1000);
  assert.equal(h.aud.playbackRate, .99995);
  h.run('streamRateControl.selectStation("http://endpoint/live", "http://localhost/other.pls")');
  assert.equal(h.aud.playbackRate, 1); assert.equal(h.status().rememberedRate, 1);
  assert.equal(h.status().phase, 'off');
  // Without a playlist, changing only the proxy does not change the station.
  h.run('state.streamM3u = null'); await h.run('streamPlay("http://proxy/?url=http%3A%2F%2Fstation%2Flive", "direct")');
  h.run('streamRateControl.arm(); streamRateControl.correct(-50)'); h.advance(320000);
  await h.run('streamPlay("http://other-proxy/?url=http%3A%2F%2Fstation%2Flive", "direct")');
  h.advance(1000); assert.equal(h.aud.playbackRate, .99995);
});

test('shipped-actuator feedback protects two simulated days of synthetic depletion', async () => {
  const h = await recoveryHarness();
  let end = 18, minimum = 18, maximum = 18, reachedRecovery = 0, restoredBaseline = 0;
  h.aud.buffered = { length: 1, start: () => 0, end: () => end };
  for (let second = 1; second <= 48 * 3600; second++) {
    h.aud.currentTime += h.aud.playbackRate; end += .99965;
    const reserve = end - h.aud.currentTime;
    minimum = Math.min(minimum, reserve); maximum = Math.max(maximum, reserve);
    const before = h.aud.playbackRate; h.advance(1000);
    if (before !== .9995 && h.aud.playbackRate === .9995) reachedRecovery++;
    if (before !== .9998 && h.aud.playbackRate === .9998) restoredBaseline++;
  }
  // At -200 alone this source would consume all 18s before two days elapsed.
  assert(minimum > 15.94 && minimum < 15.97, minimum);
  assert(maximum < 18.03, maximum);
  assert.equal(reachedRecovery, 6); assert.equal(restoredBaseline, 6);
  assert(h.status().recovery.reference < 18 && h.status().recovery.reference > 17.99);
});

async function recoveryHarness(baseline = -200, options = {}) {
  const h = harness(options); await h.start();
  h.run(`streamRateControl.correct(${baseline})`); h.advance(100000);
  h.run('streamRateControl.recovery()'); return h;
}

test('recovery authority uses settled full balance, bounded independently of the learned baseline', async () => {
  for (const [balancePpm, baseline, expected] of [
    [-190, 0, -500], [-199.999, 0, -500], [-200, 0, -500], [-200.001, 0, -500.001],
    [-260, 0, -560], [-260, -100, -560], [-260, -200, -560],
    [-449.999, 0, -749.999], [-450, 0, -750], [-450.001, 0, -750], [-600, 0, -750]
  ]) {
    const h = await recoveryHarness(baseline, { balancePpm });
    h.run('streamRateControl.recovery(true, { refine: true })');
    h.playFor(31 * 60000, 10, 10);
    assert.equal(h.status().recovery.authority, null);
    h.playFor(300000, 7, 7);
    assert.equal(h.status().recovery.mode, 'baseline');
    h.playFor(5000, 7, 7);
    const r = h.status().recovery;
    assert.equal(r.mode, 'recovery');
    assert(Math.abs(r.baselinePpm - baseline) < 1e-6, 'Sizing cannot refine the baseline');
    assert(Math.abs(r.authority.targetPpm - expected) < 1e-6);
    assert.equal(r.authority.reason, 'qualified');
    assert.equal(r.authority.capped, balancePpm < -450);
    assert(Math.abs(h.status().target - (1 + expected / 1e6)) < 1e-12);
    h.playFor(160000, 7, 7);
    assert.equal(h.status().phase, 'active');
    assert(Math.abs(h.aud.playbackRate - (1 + expected / 1e6)) < 1e-12);
    const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
    const choice = report.events.find(e => e.type === 'reserve-recovery-authority');
    assert.equal(choice.targetPpm, r.authority.targetPpm);
    assert.equal(choice.reason, 'qualified');
  }
});

test('recovery authority falls back without delaying entry when evidence cannot size it', async () => {
  for (const [fault, reason] of [
    ['unavailable', 'estimate-unavailable'], ['early', 'insufficient-settling-support'],
    ['support', 'insufficient-settling-support'], ['held', 'insufficient-settling-support'],
    ['unstable', 'estimate-unstable'], ['stale', 'estimate-stale'],
    ['future', 'estimate-future'], ['invalid', 'estimate-invalid'], ['invalid-remaining', 'estimate-invalid'],
    ['invalid-time', 'estimate-invalid'], ['disabled', 'refinement-disabled'], ['fresh-boundary', 'qualified']
  ]) {
    const h = await recoveryHarness(0, { balancePpm: -260 });
    h.run(`{
      const provider = reserveView.estimate, held = performance.now();
      reserveView.estimate = (...args) => {
        const basis = { ...provider(...args) };
        switch (${JSON.stringify(fault)}) {
          case 'unavailable': basis.available = false; break;
          case 'support': basis.observedMinutes = 29.999; break;
          case 'held': basis.sampleMs = held; break;
          case 'unstable': basis.remainingCorrectionPpm += Math.floor(performance.now() / 60000) % 2 ? 51 : -51; break;
          case 'stale': basis.sampleMs = performance.now() - 285001; break;
          case 'fresh-boundary': basis.sampleMs = performance.now() - 285000; break;
          case 'future': basis.sampleMs = performance.now() + 1; break;
          case 'invalid': basis.nominalRate = NaN; break;
          case 'invalid-remaining': basis.remainingCorrectionPpm = NaN; break;
          case 'invalid-time': basis.sampleMs = NaN; break;
        }
        return basis;
      };
    }`);
    if (fault !== 'disabled') h.run('streamRateControl.recovery(true, { refine: true })');
    h.playFor(fault === 'early' ? 70000 : 31 * 60000, 10, 10);
    h.playFor(305000, 7, 7);
    assert.equal(h.status().recovery.mode, 'recovery', fault);
    assert.equal(h.status().recovery.authority.reason, reason, fault);
    const expected = fault === 'fresh-boundary' ? .99944 : .9995;
    assert(Math.abs(h.status().target - expected) < 1e-12, fault);
    assert.equal(h.status().recovery.baselinePpm, 0, fault);
  }
});

test('recovery retains episode authority through interrupted ramps and new decoders, then chooses afresh', async () => {
  const h = await recoveryHarness(0, { balancePpm: -600 });
  h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(31 * 60000, 10, 10);
  h.playFor(305000, 7, 7); h.playFor(40000, 7, 7);
  const interrupted = h.aud.playbackRate;
  assert(interrupted > .99925 && interrupted < 1);
  h.aud.readyState = 2; h.event('waiting'); h.advance(20000);
  assert.equal(h.status().phase, 'suspended');
  assert.equal(h.aud.playbackRate, interrupted);
  h.run(`{
    const provider = reserveView.estimate;
    reserveView.estimate = (...args) => ({ ...provider(...args), nominalRate: .99981,
      remainingCorrectionPpm: -190 - streamRateControl.status().recovery.baselinePpm });
  }`);
  h.aud.src = h.aud.currentSrc = 'blob:replacement'; h.event('emptied');
  assert.equal(h.aud.playbackRate, 1);
  h.aud.readyState = 4; h.playFor(1000, 7, 7);
  assert.equal(h.aud.playbackRate, interrupted, 'Resume the applied rate, not the unfinished target');
  h.playFor(200000, 7, 7);
  assert.equal(h.aud.playbackRate, .99925);
  assert.equal(h.status().recovery.authority.targetPpm, -750);
  h.aud.readyState = 2; h.event('waiting'); h.advance(20000);
  h.aud.readyState = 4; h.playFor(2000, 7, 7);
  assert.equal(h.aud.playbackRate, .99925);
  await h.stop(); await h.run('streamPlay("http://localhost/stream", "same")');
  h.playFor(70000, 7, 7);
  assert.equal(h.aud.playbackRate, .99925);
  assert.equal(h.status().recovery.authority.targetPpm, -750);
  h.playFor(35000, 10.25, 10.25); h.playFor(160000, 10.25, 10.25);
  assert.equal(h.status().recovery.mode, 'baseline');
  assert.equal(h.aud.playbackRate, 1);
  h.playFor(31 * 60000, 10, 10); h.playFor(305000, 7, 7);
  assert.equal(h.status().target, .9995);
  assert.equal(h.status().recovery.authority.reason, 'qualified');
  h.run('streamRateControl.selectStation("http://localhost/another")');
  assert.equal(h.status().recovery, null);
});

test('wider automatic recovery preserves manual limits and smooth normal or disabled release', async () => {
  for (const action of ['normal', 'disable', 'correct']) {
    const h = await recoveryHarness(0, { balancePpm: -600 });
    h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(31 * 60000, 10, 10);
    h.playFor(305000, 7, 7); h.playFor(160000, 7, 7);
    assert.equal(h.aud.playbackRate, .99925);
    const start = h.writes.length;
    h.run(action === 'correct' ? 'streamRateControl.correct(-1000)' : `streamRateControl.${action}()`);
    assert.equal(h.status().target, action === 'correct' ? .9995 : 1);
    assert.equal(h.aud.playbackRate, .99925, 'Release must not jump to the old legal range');
    h.playFor(160000, 10, 10);
    assert.equal(h.aud.playbackRate, action === 'correct' ? .9995 : 1);
    assert.equal(h.status().phase, action === 'disable' ? 'off' : 'active');
    for (let i = start; i < h.writes.length; i++) {
      assert(Math.abs(h.writes[i].rate - h.writes[i - 1].rate) <= 4.9e-6 + 1e-12);
    }
    assert.equal(h.aud.defaultPlaybackRate, 1); assert.equal(h.aud.preservesPitch, false);
    if (action === 'correct') {
      assert.throws(() => h.run('streamRateControl.recovery()'), /captured baseline/);
      h.run('streamRateControl.correct(2000)'); h.playFor(210000, 10);
      assert.equal(h.aud.playbackRate, 1.0005);
    }
  }
  for (const invalid of [.999249, 1.000501]) {
    const h = harness(); await h.start(); h.aud.playbackRate = invalid; h.advance(1000);
    assert.equal(h.status().phase, 'suspended'); assert.equal(h.aud.playbackRate, 1);
  }
});

test('hybrid recovery owns independent references and either channel can earn one entry', async () => {
  for (const entry of ['low', 'current-guard', 'both']) {
    const h = await recoveryHarness(0);
    h.playFor(70000, 12, 10);
    assert.equal(h.status().recovery.reference, 12);
    assert.equal(h.status().recovery.low.reference, 10);
    h.document.hidden = true;
    h.playFor(310000, 10, 8); // Both exact thresholds are strict.
    assert.equal(h.status().target, 1);
    const current = entry === 'low' ? 12 : 9;
    const low = entry === 'current-guard' ? 10 : 7;
    h.playFor(300000, current, low);
    assert.equal(h.status().target, 1);
    h.playFor(5000, current, low);
    assert.equal(h.status().target, .9995);
    const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
    const entries = report.events.filter(e => e.type === 'correct' && e.reserveMode === 'recovery');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].reserveSource, entry === 'current-guard' ? entry : 'low');
    assert.equal(h.status().recovery.lastDecisionSource, entries[0].reserveSource);
  }
  const h = await recoveryHarness(0); h.playFor(70000, 12, 10);
  h.playFor(200000, 12, 7); h.playFor(200000, 9, 10);
  assert.equal(h.status().recovery.mode, 'baseline', 'Two short intervals on different channels cannot be combined');
  h.playFor(105000, 9, 10);
  assert.equal(h.status().recovery.lastDecisionSource, 'current-guard');
});

test('late low acquisition earns no earlier credit and each burst contributes its minimum, not its last append', async () => {
  const h = await recoveryHarness(0); h.playFor(70000, 12);
  assert.equal(h.status().recovery.low.reference, null);
  h.playFor(60000, 12, 10);
  assert.equal(h.status().recovery.low.reference, null);
  h.playFor(10000, 12, 10);
  assert.equal(h.status().recovery.low.reference, 10);
  for (let i = 0; i < 62; i++) {
    h.append(7); h.playFor(1000, 12);
    h.append(11); h.playFor(4000, 12);
    if (i === 59) assert.equal(h.status().recovery.mode, 'baseline');
  }
  assert.equal(h.status().recovery.mode, 'recovery');
  assert.equal(h.status().recovery.lastDecisionSource, 'low');
});

test('hybrid completion cannot borrow current credit through a transient missing low', async () => {
  const h = await recoveryHarness(0, { balancePpm: -200 });
  h.run('streamRateControl.recovery(true, { refine: true })');
  h.playFor(70000, 12, 10);
  h.playFor(305000, 12.25, 7); h.playFor(2000000, 12.25, 7);
  assert.equal(h.status().recovery.mode, 'recovery'); // High current cannot override low.
  h.playFor(30000, 12.25); // First missing sample starts, rather than completes, fallback.
  assert.equal(h.status().recovery.mode, 'recovery');
  h.playFor(5000, 12.25, 9); // Returning usable low cancels fallback, even below its reference.
  h.playFor(30000, 12.25);
  assert.equal(h.status().recovery.mode, 'recovery');
  h.playFor(6000, 12.25);
  assert.equal(h.status().recovery.mode, 'baseline', JSON.stringify(h.status().recovery));
  assert.equal(h.status().recovery.lastDecisionSource, 'current-fallback');
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 100) < 1e-6);
  h.playFor(120000, 12, 10);
  const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
  assert.equal(report.events.filter(e => e.type === 'reserve-baseline-refined').length, 1);
  assert.equal(report.events.filter(e => e.type === 'correct' && e.reserveMode === 'baseline').length, 1);
});

test('low completion uses its own reference and reacquires full credit after interruption or replacement', async () => {
  for (const interruption of ['retry', 'replacement']) {
    const h = await recoveryHarness(0);
    h.playFor(70000, 12, 10); h.playFor(305000, 12, 7); h.playFor(110000, 12, 7);
    h.playFor(25000, 11, 10);
    assert.equal(h.status().recovery.mode, 'recovery');
    if (interruption === 'retry') h.run('streamRateControl.interrupt("retry")');
    else { h.aud.src = h.aud.currentSrc = 'blob:hybrid-replacement'; h.event('emptied'); }
    h.playFor(interruption === 'retry' ? 35000 : 90000, 11, 9);
    assert.equal(h.status().recovery.mode, 'recovery');
    assert.equal(h.status().recovery.low.reference, interruption === 'retry' ? 10 : 9);
    h.playFor(30000, 11, 10);
    assert.equal(h.status().recovery.mode, 'recovery');
    // A straddling minimum still contains the preceding 9s observation;
    // allow a clean sampling interval before the full 30s qualification.
    h.playFor(11000, 11, 10);
    assert.equal(h.status().recovery.mode, 'baseline', `${interruption}: ${JSON.stringify(h.status().recovery)}`);
    assert.equal(h.status().recovery.lastDecisionSource, 'low');
  }
});

test('missing, stale, repeated and wrong-source/rate lows cannot preserve entry credit or block the current guard', async () => {
  for (const invalid of ['missing', 'stale', 'repeated', 'source', 'rate', 'future']) {
    const h = await recoveryHarness(0); h.playFor(70000, 12, 10);
    h.playFor(200000, 12, 7);
    const old = h.run('performance.now()') - 1000;
    for (let i = 0; i < 65; i++) {
      const now = h.run('performance.now()');
      const overrides = invalid === 'stale' ? { ms: now - 20000 }
        : invalid === 'repeated' ? { ms: old }
          : invalid === 'source' ? { source: 'blob:obsolete' }
            : invalid === 'rate' ? { rate: .9998 } : { ms: now + 1000 };
      if (invalid !== 'missing') h.append(7, overrides);
      h.playFor(5000, 12);
    }
    assert.equal(h.status().recovery.mode, 'baseline', invalid);
    assert.equal(h.status().recovery.low.reference, 10, invalid);
    assert.equal(h.status().recovery.low.available, false, invalid);
    h.playFor(305000, 9);
    assert.equal(h.status().recovery.mode, 'recovery', invalid);
    assert.equal(h.status().recovery.lastDecisionSource, 'current-guard', invalid);
  }
});

async function provisionalHarness(baseline = 0, balancePpm = baseline - 200) {
  const h = await recoveryHarness(baseline, { balancePpm });
  h.run(`{
    const provider = reserveView.estimate;
    globalThis.provisionalInput = {};
    reserveView.estimate = (...args) => ({ ...provider(...args), ...provisionalInput });
  }`);
  h.run('streamRateControl.recovery(true, { refine: true })');
  h.playFor(66000, 10); h.playFor(305000, 7); h.playFor(2100000, 7);
  return h;
}

test('changing the averaging window discards old settling and provisional approval but not recovery', async () => {
  for (const unavailable of [false, true]) {
    const h = await provisionalHarness();
    assert.ok(h.status().recovery.provisionalQualification);
    const reference = h.status().recovery.reference;
    h.run(`provisionalInput = { windowMinutes: 240, available: ${!unavailable}, supportedGap: ${unavailable} }`);
    h.playFor(5000, 7);
    assert.equal(h.status().recovery.provisionalQualification, null);
    assert.equal(h.status().recovery.mode, 'recovery');
    assert.equal(h.status().recovery.reference, reference);
    h.playFor(35000, 10);
    const q = h.status().recovery.refinementQualification;
    assert.equal(q.applied, false);
    assert.equal(q.windowMinutes, 240);
    assert.equal(Math.round(h.status().recovery.baselinePpm), 0);
  }
});

test('opt-in reserve control acquires a median and uses patient absolute targets, never the estimator', async () => {
  const h = harness(); await h.start();
  h.playFor(120000, 1); assert.equal(h.status().recovery, null); assert.equal(h.aud.playbackRate, 1);
  h.run('streamRateControl.correct(-200)');
  assert.throws(() => h.run('streamRateControl.recovery()'), /settled baseline/);
  h.advance(41000);
  h.run('globalThis.reserveView = { estimate() { throw new Error("Estimator must not be used"); } }; streamRateControl.recovery()');
  h.playFor(10000, 30); h.playFor(55000, 10);
  assert.equal(h.status().recovery.reference, null);
  h.playFor(1000, 10); assert.equal(h.status().recovery.reference, 10);
  h.playFor(900000, 8); assert.equal(h.status().target, .9998); // Entry is strict.
  h.playFor(300000, 7.9); assert.equal(h.status().target, .9998);
  h.playFor(5000, 7.9); assert.equal(h.status().target, .9995);
  h.playFor(65000, 7.9); assert.equal(h.aud.playbackRate, .9995);
  h.playFor(30000, 10); assert.equal(h.status().target, .9995);
  h.playFor(5000, 10); assert.equal(h.status().target, .9998);
  h.playFor(65000, 10); assert.equal(h.aud.playbackRate, .9998);
  // Repeated episodes target -500 total rather than subtracting another 500.
  h.playFor(305000, 7.9); h.playFor(65000, 7.9);
  assert.equal(h.aud.playbackRate, .9995); assert.equal(h.status().recovery.reference, 10);
  const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
  assert.equal(report.events.filter(e => e.type === 'reserve-reference').length, 1);
});

test('completion uses settled remaining correction, exact graduated tiers and deadband, not absolute balance or recovery slope', async () => {
  for (const [deficit, step] of [[-30, 0], [0, 0], [24.999, 0], [25, 0], [25.001, 25],
    [74.999, 25], [75, 25], [75.001, 50], [100, 50], [149.999, 50], [150, 50], [150.001, 100], [200, 100],
    [299.999, 100], [300, 100], [300.001, 200], [310, 200], [340, 200], [null, 0]]) {
    const h = await recoveryHarness(-100, { balancePpm: deficit === null ? null : -100 - deficit });
    h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(66000, 10);
    h.playFor(305000, 7); h.playFor(110000, 7);
    assert.ok(Math.abs(h.status().recovery.baselinePpm + 100) < 1e-6);
    assert.equal(h.status().recovery.refinementQualification.reason, 'recovery-in-progress');
    h.playFor(1860000, 7); h.playFor(35000, 10.25);
    const completed = h.status().recovery;
    assert.equal(completed.mode, 'baseline');
    assert.ok(Math.abs(completed.baselinePpm + 100 + step) < 1e-6, `deficit ${deficit}`);
    assert.equal(completed.refinementQualification.applied, !!step);
    assert.equal(completed.refinementQualification.requestedStepPpm, step);
    h.playFor(150000, 10.25);
    const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
    assert.equal(report.events.filter(e => e.type === 'reserve-refinement-qualified').length, 1);
    assert.equal(report.events.filter(e => e.type === 'reserve-baseline-refined').length, step ? 1 : 0);
  }
});

test('settling requires thirty-minute support and at most 50ppm spread; early instability expires', async () => {
  for (const [minutes, spread, observed, expected] of [[28, 0, 45, 0], [31, 50, 30, 50],
    [31, 50.001, 45, 0], [31, 0, 29.999, 0], [31, 0, 30, 50]]) {
    const h = await recoveryHarness(0);
    h.run(`{
      const provider = reserveView.estimate;
      let continuity = 0; globalThis.beginSettling = () => continuity++;
      reserveView.estimate = (...args) => {
        const basis = { ...provider(...args), continuity };
        const variation = Math.floor(performance.now() / 60000) % 2 ? ${spread / 2} : ${-spread / 2};
        return { ...basis, observedMinutes: ${observed}, remainingCorrectionPpm: -120 + variation };
      };
    }`);
    h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(66000, 10);
    h.playFor(305000, 7); h.playFor(110000, 7);
    h.run('beginSettling()'); // Explicit new evidence context, not an ordinary rate ramp.
    h.playFor(minutes * 60000, 7); h.playFor(35000, 10);
    assert.ok(Math.abs(h.status().recovery.baselinePpm + expected) < 1e-6, `${minutes}/${spread}/${observed}`);
    assert.equal(h.status().recovery.mode, 'baseline');
  }
  const h = await recoveryHarness(0);
  h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(66000, 10);
  h.playFor(305000, 7); h.playFor(2000000, 7);
  h.run(`{
    const provider = reserveView.estimate, at = performance.now();
    reserveView.estimate = (...args) => ({ ...provider(...args),
      remainingCorrectionPpm: performance.now() - at < 60000 ? -800 : -100 });
  }`);
  h.playFor(2000000, 7); h.playFor(35000, 10);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 50) < 1e-6);
});

test('supported analysis gaps preserve settling; a recent provisional pass alone permits unavailable completion', async () => {
  for (const kind of ['supported', 'isolated-return', 'unknown', 'at-completion', 'held', 'repeated', 'expired']) {
    const h = await recoveryHarness(0, { balancePpm: -200 });
    h.run(`{
      const provider = reserveView.estimate;
      globalThis.gap = false; globalThis.heldSample = null;
      reserveView.estimate = (...args) => {
        const basis = { ...provider(...args), continuity: 1, section: gap ? 2 : 3 };
        if (heldSample !== null) basis.sampleMs = heldSample;
        return gap ? { ...basis, available: false, supportedGap: ${kind !== 'unknown'}, reason: 'Analysis gap' } : basis;
      };
    }`);
    h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(66000, 10);
    h.playFor(305000, 7); h.playFor(2400000, 7);
    if (kind === 'held') {
      h.run('heldSample = performance.now() - 180000'); h.playFor(180000, 7);
    } else if (kind === 'repeated') {
      for (let i = 0; i < 4; i++) {
        h.run('gap = true'); h.playFor(120000, 7);
        h.run('gap = false'); h.playFor(60000, 7);
      }
    } else {
      h.run('gap = true'); h.playFor(kind === 'expired' ? 1900000 : 180000, 7);
      if (kind !== 'at-completion') h.run('gap = false');
    }
    // A returned record earns no interval by itself. A real resumed analyser
    // must confirm fresh observations; let the supported fixture advance too.
    if (kind === 'supported') h.playFor(60000, 7);
    h.playFor(35000, 10);
    const q = h.status().recovery.refinementQualification;
    assert.equal(q.applied, ['supported', 'at-completion'].includes(kind), `${kind}: ${JSON.stringify(q)}`);
    if (kind === 'at-completion') assert.equal(q.decisionSource, 'provisional');
    if (kind === 'supported') {
      assert.equal(q.requestedStepPpm, 100);
      assert.ok(q.supportedGaps > 0);
      assert.ok(q.supportedMinutes >= 23 && q.envelopeMinutes >= 29);
      assert.ok(q.supportedMinutes < q.envelopeMinutes - 3);
    }
  }
});

test('elapsed support clips its boundary anchor with uneven advancing estimates across timing phases', async () => {
  let clipped = 0;
  // With 75-second advancing observations, the last confirmed interval ends
  // 65, 5, 20 or 35 seconds before completion. Do not extrapolate that tail.
  for (const [phase, supported, approved] of [[0, 28 + 55 / 60, false],
    [15000, 29 + 55 / 60, true], [30000, 29 + 40 / 60, true], [45000, 29 + 25 / 60, true]]) {
    const h = await recoveryHarness(0, { balancePpm: -200 });
    h.run(`{
      const provider = reserveView.estimate, origin = performance.now();
      reserveView.estimate = (...args) => ({ ...provider(...args),
        sampleMs: Math.floor(performance.now() / 75000) * 75000 - 180000,
        remainingCorrectionPpm: performance.now() - origin < 60000 ? -800 : -200 });
    }`);
    h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(66000, 10);
    h.playFor(305000, 7); h.playFor(1510000 + phase, 7); h.playFor(35000, 10);
    const q = h.status().recovery.refinementQualification;
    assert.equal(q.applied, approved, JSON.stringify(q));
    assert.equal(q.spreadPpm, 0, 'Out-of-window anchor cannot veto settled evidence');
    assert.ok(Math.abs(q.supportedMinutes - supported) < 1e-9);
    assert.equal(q.envelopeMinutes, q.supportedMinutes);
    if (approved && q.settlingMinutes < 29) clipped++;
  }
  assert.ok(clipped, 'At least one phase needs the preceding interval rather than the old record span');
});

test('real fast-growth analysis can refine builder handback but still declines unstable balance', async () => {
  for (const unstable of [false, true]) {
    const h = harness(); await h.start();
    h.run(`{
      const analysis = new ReserveAnalysis();
      let last = -Infinity;
      // Independent known-rate observations exercise the real analyser while
      // the fixture separately supplies reserve levels to trigger handback.
      reserveView.estimate = () => {
        const now = performance.now(), t = now / 1000;
        if (now - last >= 5000) {
          analysis.push({ ms: now, receiptMs: now, media: 100 + t * .99,
            reserve: 32 + t * .00968 + .1 * Math.sin(t / 13)
              + (${unstable} ? Math.max(0, t - 1500) * .0004 : 0),
            rate: -10000, context: 1 });
          last = now;
        }
        const fit = analysis.estimate(240, now);
        const baseline = 1 + streamRateControl.status().recovery.baselinePpm / 1e6;
        return { ...fit, source: 'amber', windowMinutes: 240, correctionBaseRate: baseline,
          remainingCorrectionPpm: (fit.nominalRate - baseline) * 1e6 };
      };
    }
    streamRateControl.recovery(true, { refine: true });
    streamRateControl.reserveBuilding(true, { targetSeconds: 40 });`);
    h.playFor(45 * 60000, 10, 10);
    assert.equal(h.status().recovery.building.phase, 'building');
    h.playFor(350000, 40, 40);
    const completed = h.status(), q = completed.recovery.refinementQualification;
    assert.equal(completed.recovery.building.active, false);
    assert.equal(q.completionSource, 'building');
    assert.equal(q.applied, !unstable, JSON.stringify(q));
    assert.ok(q.supportedMinutes >= 23 && q.envelopeMinutes >= 29);
    if (unstable) {
      assert.equal(q.reason, 'estimate-unstable');
      assert.equal(completed.recovery.baselinePpm, 0);
    } else {
      assert.equal(q.requestedStepPpm, 200);
      assert.ok(Math.abs(completed.recovery.baselinePpm + 200) < 1e-6);
      assert.equal(completed.actual, .9998);
    }
    assert.equal(h.run('streamRateControl.report().events.filter(e => e.type === "reserve-baseline-refined").length'), unstable ? 0 : 1);
  }
});

test('confirmed short omissions in a real analyser preserve completion-time refinement support', async () => {
  const h = await recoveryHarness(0);
  h.run(`{
    const analysis = new ReserveAnalysis();
    let last = -Infinity;
    reserveView.estimate = () => {
      const now = performance.now(), t = now / 1000;
      if (now - last >= 5000) {
        const dip = t >= 1000 && t % 120 < 30;
        // Independent unit-rate observations isolate analysis/qualification
        // from the actuator fixture's separately controlled reserve level.
        analysis.push({ ms: now, receiptMs: now, media: t,
          reserve: 30 - t * .00026 - (dip ? 2 : 0), rate: 0, context: 1 });
        last = now;
      }
      const fit = analysis.estimate(240, now);
      return { ...fit, source: 'amber', windowMinutes: 240, correctionBaseRate: 1,
        remainingCorrectionPpm: (fit.nominalRate - 1) * 1e6 };
    };
  }`);
  h.run('streamRateControl.recovery(true, { refine: true })');
  h.playFor(66000, 10); h.playFor(45 * 60000, 7); h.playFor(35000, 10.25);
  const q = h.status().recovery.refinementQualification;
  assert.equal(q.applied, true, JSON.stringify(q));
  assert.equal(q.requestedStepPpm, 100);
  assert.equal(q.decisionSource, 'fresh');
  assert.equal(q.supportedGaps, 0);
  assert.ok(q.supportedMinutes >= 23 && q.envelopeMinutes >= 29);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 100) < 1e-6);
});

test('supported duration excludes the entire unavailable interval on both sides of the 23-minute boundary', async () => {
  for (const [gapMinutes, approved] of [[5, true], [7, false]]) {
    const h = await provisionalHarness();
    h.run(`{
      const provider = reserveView.estimate;
      globalThis.supportMissing = false;
      reserveView.estimate = (...args) => ({ ...provider(...args),
        available: !supportMissing, supportedGap: supportMissing });
    }`);
    h.run('supportMissing = true'); h.playFor(gapMinutes * 60000, 7);
    h.run('supportMissing = false'); h.playFor(90000, 7); h.playFor(35000, 10);
    const q = h.status().recovery.refinementQualification;
    assert.equal(q.applied, approved, JSON.stringify(q));
    assert.equal(q.decisionSource, 'fresh', 'Available insufficient support cannot borrow a provisional pass');
    assert.ok(q.envelopeMinutes >= 29);
    assert.equal(q.supportedMinutes >= 23, approved);
    assert.ok(q.supportedMinutes <= 30 - gapMinutes);
  }
});

test('provisional qualification applies once at completion and preserves its original check time', async () => {
  const h = await provisionalHarness();
  const cached = h.status().recovery.provisionalQualification;
  assert.equal(cached.applied, false); assert.equal(cached.requestedStepPpm, 100);
  assert.equal(h.status().recovery.baselinePpm, 0);
  h.run('provisionalInput = { available: false, supportedGap: true }');
  h.playFor(35000, 10);
  const completed = h.status().recovery;
  const q = completed.refinementQualification;
  assert.equal(q.decisionSource, 'provisional'); assert.equal(q.ms, cached.ms);
  assert.ok(q.completionMs > q.ms && q.ageSeconds > cached.ageSeconds);
  assert.equal(q.provisionalAgeSeconds, (q.completionMs - q.ms) / 1000);
  assert.ok(Math.abs(completed.baselinePpm + 100) < 1e-6);
  assert.equal(completed.provisionalQualification, null);
  h.playFor(700000, 10);
  const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
  assert.equal(report.events.filter(e => e.type === 'reserve-baseline-refined').length, 1);
  assert.equal(report.events.filter(e => e.type === 'reserve-refinement-qualified').length, 1);
  assert.equal(report.events.find(e => e.type === 'reserve-refinement-qualified').ms, q.completionMs);
  assert.equal(report.events.find(e => e.type === 'reserve-refinement-qualified').qualificationMs, cached.ms);
  // A subsequent recovery cannot reuse the previous pass, even with a supported hole.
  h.playFor(305000, 7); h.playFor(35000, 10);
  assert.equal(h.status().recovery.refinementQualification.applied, false);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 100) < 1e-6);
});

test('provisional checks start five minutes after entry, renew only on schedule, and late ticks earn no backfill', async () => {
  const h = await recoveryHarness(0, { balancePpm: -200 });
  h.run('streamRateControl.recovery(true, { refine: true })');
  h.playFor(2100000, 10);
  assert.equal(h.status().recovery.provisionalQualification, null);
  h.playFor(305000, 7);
  const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
  const entry = report.events.findLast(e => e.type === 'correct' && e.reserveMode === 'recovery').ms;
  h.playFor(entry + 299000 - h.run('performance.now()'), 7);
  assert.equal(h.status().recovery.provisionalQualification, null);
  h.playFor(1000, 7);
  const first = h.status().recovery.provisionalQualification;
  assert.equal(first.ms, entry + 300000);
  h.playFor(299000, 7);
  assert.equal(h.status().recovery.provisionalQualification.ms, first.ms);
  h.playFor(1000, 7);
  assert.equal(h.status().recovery.provisionalQualification.ms, first.ms + 300000);
  h.advance(660000, true);
  assert.equal(h.status().recovery.provisionalQualification, null);
  assert.equal(h.status().recovery.baselinePpm, 0);
});

test('fresh completion decisions supersede provisional tiers and rejected evidence cannot revive through a gap', async () => {
  for (const input of [{ remainingCorrectionPpm: -149 }, { remainingCorrectionPpm: 0 },
    { observedMinutes: 29 }, { remainingCorrectionPpm: -400 }]) {
    const h = await provisionalHarness(0, -151);
    assert.equal(h.status().recovery.provisionalQualification.requestedStepPpm, 100);
    h.run(`provisionalInput = ${JSON.stringify(input)}`);
    h.playFor(35000, 10);
    const q = h.status().recovery.refinementQualification;
    assert.equal(q.decisionSource, 'fresh');
    assert.equal(q.applied, input.remainingCorrectionPpm === -149);
    if (q.applied) assert.equal(q.requestedStepPpm, 50);
  }
  const h = await provisionalHarness();
  h.run('provisionalInput = { remainingCorrectionPpm: 0 }'); h.playFor(5000, 7);
  assert.equal(h.status().recovery.provisionalQualification, null);
  h.run('provisionalInput = { available: false, supportedGap: true }'); h.playFor(35000, 10);
  assert.equal(h.status().recovery.refinementQualification.applied, false);
});

test('provisional expiry is inclusive at ten minutes and held samples or missing checks cannot renew it', async () => {
  for (const extra of [0, 5000]) {
    const h = await provisionalHarness();
    const cached = h.status().recovery.provisionalQualification;
    h.run('provisionalInput = { available: false, supportedGap: true }');
    const remaining = cached.ms + 600000 + extra - h.run('performance.now()');
    h.playFor(remaining - 35000, 7); h.playFor(35000, 10);
    const q = h.status().recovery.refinementQualification;
    assert.equal(q.applied, extra === 0, JSON.stringify(q));
    if (extra) assert.equal(q.provisionalReason, 'expired');
    else assert.equal(q.completionMs - q.ms, 600000);
  }
  const h = await provisionalHarness();
  const original = h.status().recovery.provisionalQualification;
  h.run(`provisionalInput = { sampleMs: ${original.sampleMs} }`);
  h.playFor(300000, 7);
  assert.equal(h.status().recovery.provisionalQualification.ms, original.ms);
  h.playFor(600000, 7);
  assert.equal(h.status().recovery.provisionalQualification, null);
});

test('provisional passes cannot cross evidence changes or explicit cancellation', async () => {
  for (const fault of ['continuity', 'source', 'correctionBaseRate', 'unknown', 'manual', 'opt-out', 'pause', 'stop']) {
    const h = await provisionalHarness();
    assert.ok(h.status().recovery.provisionalQualification);
    if (fault === 'manual') h.run('streamRateControl.correct(-25)');
    else if (fault === 'opt-out') h.run('streamRateControl.recovery(true, { refine: false })');
    else if (fault === 'stop') await h.stop();
    else if (fault === 'pause') {
      h.run('state.userPausedStream = true'); h.aud.paused = true; h.event('pause');
    } else {
      h.run(`provisionalInput = ${fault === 'unknown' ? '{ available: false, supportedGap: false }'
        : `{ ${fault}: ${fault === 'correctionBaseRate' ? '.9999' : '"changed"'} }`}`);
      h.playFor(5000, 7);
    }
    assert.equal(h.status().recovery.provisionalQualification, null, fault);
  }
});

test('provisional fallback respects the absolute recovery-headroom floor and near-balanced controls', async () => {
  const h = await provisionalHarness(-465);
  assert.equal(h.status().recovery.provisionalQualification.requestedStepPpm, 100);
  h.run('provisionalInput = { available: false, supportedGap: true }'); h.playFor(35000, 10);
  const q = h.status().recovery.refinementQualification;
  assert.equal(q.decisionSource, 'provisional'); assert.equal(q.authorityLimited, true);
  assert.ok(Math.abs(q.appliedStepPpm - 10) < 1e-6);
  for (const ppm of [0, -25, 20]) {
    const flat = await provisionalHarness(0, ppm);
    assert.equal(flat.status().recovery.provisionalQualification, null);
    flat.run('provisionalInput = { available: false, supportedGap: true }'); flat.playFor(35000, 10);
    assert.equal(flat.status().recovery.refinementQualification.applied, false);
  }
});

test('provisional fallback cannot exceed the session learning allowance', async () => {
  const h = await provisionalHarness(0, -1000);
  for (let cycle = 1; cycle <= 4; cycle++) {
    assert.ok(h.status().recovery.provisionalQualification);
    h.run('provisionalInput = { available: false, supportedGap: true }'); h.playFor(35000, 10);
    const completed = h.status().recovery;
    assert.equal(completed.refinementQualification.decisionSource, 'provisional');
    assert.equal(completed.refinementQualification.requestedStepPpm, 200);
    assert.ok(Math.abs(completed.baselinePpm + Math.min(300, cycle * 200)) < 1e-6);
    assert.equal(completed.refinementQualification.applied, cycle < 3);
    if (cycle >= 3) assert.equal(completed.refinementQualification.reason, 'authority-exhausted');
    h.run('provisionalInput = {}'); h.playFor(120000, 10);
    h.playFor(305000, 7); h.playFor(2100000, 7);
  }
});

test('unknown gaps and changed evidence continuity, source or baseline cannot borrow old settling credit', async () => {
  for (const fault of ['unavailable', 'continuity', 'source', 'correctionBaseRate']) {
    const h = await recoveryHarness(0);
    h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(66000, 10);
    h.playFor(305000, 7); h.playFor(2000000, 7);
    h.run(`{
      const provider = reserveView.estimate;
      reserveView.estimate = (...args) => {
        const basis = provider(...args);
        return ${fault === 'unavailable' ? '{ available: false, reason: "Missing fresh input" }'
          : `{ ...basis, ${fault}: basis.${fault} + 1 }`};
      };
    }`);
    h.playFor(35000, 10);
    const completed = h.status().recovery;
    assert.equal(completed.mode, 'baseline'); assert.equal(completed.baselinePpm, 0, fault);
    assert.equal(completed.refinementQualification.reason, fault === 'unavailable'
      ? 'estimate-unavailable' : 'insufficient-settling-support', fault);
    h.playFor(2000000, 10); // A consumed decision cannot be applied later.
    assert.equal(h.status().recovery.baselinePpm, 0, fault);
  }
});

test('graduated refinement applies only at completion and caps the session offset', async () => {
  const h = await recoveryHarness(0, { balancePpm: -1000 });
  h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(66000, 10);
  const refinements = new Set();
  for (const expected of [-200, -300, -300]) {
    const before = h.status().recovery.baselinePpm;
    h.playFor(31 * 60000, 10);
    h.playFor(305000, 7); h.playFor(160000, 7);
    assert.equal(h.aud.playbackRate, .99925);
    assert.equal(h.status().recovery.baselinePpm, before); // Never learn at entry.
    h.playFor(1860000, 7);
    h.playFor(30000, 10.25); assert.equal(h.status().recovery.baselinePpm, before);
    h.playFor(5000, 10.25);
    assert(Math.abs(h.status().recovery.baselinePpm - expected) < 1e-6);
    assert.equal(h.status().recovery.refinementQualification.requestedStepPpm, 200);
    assert.ok(Math.abs(h.status().recovery.refinementQualification.appliedStepPpm - (before - expected)) < 1e-6);
    h.playFor(160000, 10.25);
    assert(Math.abs(h.aud.playbackRate - (1 + expected / 1e6)) < 1e-12);
    assert.equal(h.status().recovery.reference, 10);
    const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
    report.events.filter(e => e.type === 'reserve-baseline-refined').forEach(e => refinements.add(e.sequence));
  }
  assert(Math.abs(h.status().recovery.learnedPpm + 300) < 1e-6);
  assert.equal(h.status().recovery.initialBaselinePpm, 0);
  assert.equal(refinements.size, 2);
  // A same-station restart retains accepted learning, not a new 300ppm budget.
  await h.stop(); await h.run('streamPlay("http://localhost/stream", "same")'); h.playFor(2000, 10);
  assert(Math.abs(h.status().recovery.learnedPpm + 300) < 1e-6);
  h.run('streamRateControl.selectStation("http://localhost/other")');
  assert.equal(h.status().recovery, null);
});

test('supported native interruptions retain settling but reacquire health and replacement reference before completion', async () => {
  for (const balancePpm of [-200, -15, 0, 15]) for (const supported of [true, false]) for (const resumed of [true, false]) {
    const h = await recoveryHarness(0, { balancePpm });
    h.run(`{
      const provider = reserveView.estimate;
      globalThis.missing = false;
      reserveView.estimate = (...args) => {
        const basis = { ...provider(...args), continuity: 1 };
        return missing ? { ...basis, available: false, supportedGap: ${supported} } : basis;
      };
    }`);
    h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(66000, 10);
    h.playFor(305000, 7); h.playFor(2400000, 7);
    h.playFor(20000, 10);
    h.run('missing = true'); h.event('waiting'); h.playFor(30000, null);
    h.aud.src = h.aud.currentSrc = 'blob:owned-replacement'; h.aud.currentTime = 0;
    h.event('emptied'); h.playFor(70000, 12); h.playFor(50000, 7);
    assert.equal(h.status().recovery.refinementPending, true);
    assert.equal(h.status().recovery.baselinePpm, 0);
    assert.equal(h.status().recovery.reference, 12, 'Replacement must earn its own reference');
    if (resumed) { h.run('missing = false'); h.playFor(60000, 7); }
    h.playFor(40000, 13);
    const q = h.status().recovery.refinementQualification;
    assert.equal(q.applied, supported && balancePpm === -200, JSON.stringify(q));
    if (supported && resumed) {
      assert.ok(q.supportedGaps > 0);
      assert.equal(q.requestedStepPpm, balancePpm === -200 ? 100 : 0);
    } else if (q.applied) assert.equal(q.decisionSource, 'provisional');
    else assert.equal(q.reason, resumed ? 'insufficient-settling-support' : 'estimate-unavailable');
    const baseline = h.status().recovery.baselinePpm;
    h.playFor(120000, 10);
    assert.equal(h.status().recovery.baselinePpm, baseline, 'One completion consumes the opportunity');
  }
});

test('same-recovery interruptions retain the opportunity but cannot manufacture settling or exit credit', async () => {
  for (const interruption of ['waiting', 'pause', 'restart', 'missing', 'frozen', 'late', 'retry', 'decoder', 'backward']) {
    const h = await recoveryHarness(0);
    h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(66000, 10);
    h.playFor(305000, 7); h.playFor(110000, 7);
    h.playFor(20000, 10); // Exit credit earned before interruption must not survive it.
    if (interruption === 'waiting') { h.event('waiting'); h.playFor(1000, 10); }
    if (interruption === 'pause') {
      h.aud.paused = true; h.event('pause'); h.advance(60000); h.aud.paused = false;
    }
    if (interruption === 'restart') {
      await h.stop();
      await h.run('streamPlay("http://localhost/stream", "synthetic")');
    }
    if (interruption === 'missing') h.playFor(5000, null);
    if (interruption === 'frozen') h.advance(10000);
    if (interruption === 'late') h.advance(20000, true);
    if (interruption === 'retry') h.run('streamRateControl.interrupt("retry")');
    if (interruption === 'decoder') {
      h.aud.src = h.aud.currentSrc = 'blob:replacement'; h.event('emptied');
    }
    if (interruption === 'backward') { h.aud.currentTime -= 60; h.playFor(5000, 10); }
    assert.equal(h.status().recovery.refinementPending, true, interruption);
    h.playFor(25000, 10);
    assert.equal(h.status().recovery.mode, 'recovery', interruption);
    assert.equal(h.status().recovery.baselinePpm, 0, interruption);
    h.playFor(150000, 10);
    assert.equal(h.status().recovery.baselinePpm, 0, interruption);
    assert.equal(h.status().recovery.refinementPending, false, interruption);
    assert.equal(h.status().recovery.refinementQualification.reason, 'insufficient-settling-support');
    // A later uninterrupted recovery can earn support; no deferred catch-up.
    h.playFor(305000, 7); h.playFor(2000000, 7); h.playFor(150000, 10);
    assert.ok(Math.abs(h.status().recovery.baselinePpm + 50) < 1e-6, interruption);
    const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
    assert.equal(report.events.filter(e => e.type === 'reserve-baseline-refined').length, 1, interruption);
  }
});

test('explicit cancellation and mid-cycle opt-in cannot earn a baseline refinement', async () => {
  for (const interruption of ['manual', 'opt-out', 'normal', 'disable', 'recovery-off', 'station']) {
    const h = await recoveryHarness(0);
    h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(66000, 10);
    h.playFor(305000, 7); h.playFor(110000, 7);
    assert.equal(h.status().recovery.refinementPending, true);
    if (interruption === 'manual') h.run('streamRateControl.correct(0)');
    if (interruption === 'opt-out') h.run('streamRateControl.recovery(true, { refine: false })');
    if (interruption === 'normal') h.run('streamRateControl.normal()');
    if (interruption === 'disable') h.run('streamRateControl.disable()');
    if (interruption === 'recovery-off') h.run('streamRateControl.recovery(false)');
    if (interruption === 'station') h.run('streamRateControl.selectStation("http://localhost/other")');
    h.playFor(150000, 10);
    if (interruption === 'station') assert.equal(h.status().recovery, null);
    else {
      assert.equal(h.status().recovery.refinementPending, false, interruption);
      assert.equal(h.status().recovery.baselinePpm, 0, interruption);
    }
  }
  const h = await recoveryHarness(0); h.playFor(66000, 10);
  h.playFor(305000, 7); h.playFor(110000, 7);
  h.run('streamRateControl.recovery(true, { refine: true })');
  h.playFor(150000, 10); assert.equal(h.status().recovery.baselinePpm, 0);
  h.playFor(305000, 7); h.playFor(2000000, 7); h.playFor(150000, 10);
  assert(Math.abs(h.status().recovery.baselinePpm + 50) < 1e-6);
});

test('refinement truncates at the absolute floor and never speeds up a baseline already below it', async () => {
  for (const baseline of [-460, -474, -480]) {
    const h = await recoveryHarness(baseline, { balancePpm: -1000 });
    h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(66000, 10);
    for (let i = 0; i < 2; i++) {
      h.playFor(31 * 60000, 10);
      h.playFor(305000, 7); h.playFor(2000000, 7); h.playFor(50000, 10);
      const expected = baseline < -475 ? baseline : -475;
      assert(Math.abs(h.status().recovery.baselinePpm - expected) < 1e-6);
      assert(Math.abs(h.status().target - (1 + expected / 1e6)) < 1e-12);
      assert.equal(h.status().recovery.refinementQualification.authorityLimited, true);
    }
  }
});

for (const deficit of [100, 200]) test(`refinement feedback progressively spaces recoveries and settles a synthetic ${deficit}ppm deficit`, async () => {
  const h = await recoveryHarness(0, { balancePpm: -deficit }); h.run('streamRateControl.recovery(true, { refine: true })');
  let end = 18, minimum = 18;
  const entries = [], learned = [];
  h.aud.buffered = { length: 1, start: () => 0, end: () => end };
  for (let second = 1; second <= 96 * 3600; second++) {
    h.aud.currentTime += h.aud.playbackRate; end += 1 - deficit / 1e6;
    minimum = Math.min(minimum, end - h.aud.currentTime);
    const before = h.status().recovery; h.advance(1000);
    const after = h.status().recovery;
    if (before.mode === 'baseline' && after.mode === 'recovery') entries.push(second);
    if (after.baselinePpm !== before.baselinePpm) learned.push(Math.round(after.baselinePpm));
  }
  assert(entries.length >= 3); // A tolerated 25ppm residual still needs occasional recovery.
  assert(entries[2] - entries[1] > entries[1] - entries[0]);
  assert(Math.abs(h.status().recovery.baselinePpm + deficit - 25) < 1e-6);
  assert.deepEqual(learned, deficit === 100 ? [-50, -75] : [-100, -150, -175]);
  assert(minimum > 15.9, minimum);
});

test('low reserves use absolute threshold floors and release to the captured nonstandard baseline', async () => {
  const h = await recoveryHarness(-125); h.playFor(66000, 6);
  assert.equal(h.status().recovery.reference, 6); assert.equal(h.status().recovery.entryThreshold, 5);
  assert.equal(h.status().recovery.completionThreshold, 10);
  h.playFor(900000, 5.25); assert.equal(h.status().target, .999875);
  h.playFor(305000, 4.7); h.playFor(80000, 4.7); assert.equal(h.aud.playbackRate, .9995);
  h.playFor(120000, 6); assert.equal(h.aud.playbackRate, .9995);
  h.playFor(35000, 10.25); h.playFor(80000, 10.25); assert.equal(h.aud.playbackRate, .999875);
});

test('tiny references retain measured values while both channels enforce threshold floors and persistence', async () => {
  for (const channel of ['low', 'current']) {
    const h = await recoveryHarness(0, { balancePpm: null });
    h.run('streamRateControl.recovery(true, { refine: true })');
    h.playFor(70000, .7259, channel === 'low' ? .5 : null);
    const r = h.status().recovery;
    assert.ok(Math.abs(r.reference - .7259) < 1e-9);
    assert.equal(r.entryThreshold, 5); assert.equal(r.completionThreshold, 10);
    if (channel === 'low') {
      assert.equal(r.low.reference, .5);
      assert.equal(r.low.entryThreshold, 5); assert.equal(r.low.completionThreshold, 10);
    }
    // Exact entry boundary cancels the credit accumulated after acquisition.
    h.playFor(310000, 5, channel === 'low' ? 5 : null);
    assert.equal(h.status().recovery.mode, 'baseline');
    h.playFor(200000, 4, channel === 'low' ? 4 : null);
    h.playFor(10000, 5, channel === 'low' ? 5 : null); // Includes a clean minimum interval.
    h.playFor(300000, 4, channel === 'low' ? 4 : null);
    assert.equal(h.status().recovery.mode, 'baseline');
    h.playFor(5000, 4, channel === 'low' ? 4 : null);
    assert.equal(h.status().recovery.mode, 'recovery');
    h.playFor(110000, 4, channel === 'low' ? 4 : null);
    h.playFor(120000, 9.75, channel === 'low' ? 9.75 : null);
    assert.equal(h.status().recovery.mode, 'recovery', 'Exceeding the tiny reference cannot release recovery');
    // Low tests the exact completion boundary; current has native floating-point subtraction.
    const end = channel === 'low' ? 10 : 10.25;
    h.playFor(25000, 10.25, channel === 'low' ? end : null);
    h.playFor(5000, 9.75, channel === 'low' ? 9.75 : null);
    h.playFor(30000, 10.25, channel === 'low' ? end : null);
    assert.equal(h.status().recovery.mode, 'recovery');
    h.playFor(10000, 10.25, channel === 'low' ? end : null); // Thirty seconds after the first clean low interval.
    assert.equal(h.status().recovery.mode, 'baseline');
    assert.equal(h.status().recovery.lastDecisionSource, channel === 'low' ? 'low' : 'current-fallback');
    assert.equal(h.status().recovery.baselinePpm, 0, 'Threshold floors do not grant refinement without evidence');
    assert.equal(h.status().recovery.refinementQualification.applied, false);
    const promoted = h.status().recovery;
    assert.equal(promoted.reference, 10);
    assert.ok(Math.abs(promoted.acquiredReference - .7259) < 1e-9);
    assert.equal(promoted.acquiredAt, r.acquiredAt);
    assert.equal(promoted.entryThreshold, 8);
    assert.equal(promoted.pendingSeconds, 0);
    if (channel === 'low') {
      assert.equal(promoted.low.reference, 10); assert.equal(promoted.low.acquiredReference, .5);
      assert.equal(promoted.low.entryThreshold, 8); assert.equal(promoted.low.pendingSeconds, 0);
    } else assert.equal(promoted.low.reference, null, 'Completion cannot manufacture an unacquired reference');
    h.playFor(110000, 10.25, channel === 'low' ? 10 : null);
    h.run('streamRateControl.interrupt("retry")');
    h.playFor(20000, 10.25, channel === 'low' ? 10 : null);
    assert.equal(h.status().recovery.reference, 10, 'Same-source interruption retains the promoted reference');
    h.playFor(310000, 8, channel === 'low' ? 8 : null);
    assert.equal(h.status().recovery.mode, 'baseline', 'Exactly 8s cannot start another recovery');
    h.playFor(300000, 7, channel === 'low' ? 7 : null);
    assert.equal(h.status().recovery.mode, 'baseline');
    h.playFor(5000, 7, channel === 'low' ? 7 : null);
    assert.equal(h.status().recovery.mode, 'recovery', 'The next cycle uses 8s rather than 5s');
    h.playFor(110000, 7, channel === 'low' ? 7 : null);
    h.playFor(45000, 10.25, channel === 'low' ? 10 : null);
    assert.equal(h.status().recovery.mode, 'baseline');
    const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
    const promotions = report.events.filter(e => e.type === 'reserve-reference-promoted');
    assert.equal(promotions.length, channel === 'low' ? 2 : 1, 'Only changed references emit promotions');
    assert.ok(promotions.every(e => e.reference === 10 && e.reason === 'recovery-completed'));
  }
});

test('completion rebases valid references independently and preserves missing or obsolete low references', async () => {
  for (const [current, low, replace, fallback] of [
    [6, 4, false], [12, 4, false], [6, 12, false], [6, null, false], [6, 4, true], [6, 4, false, true]
  ]) {
    const h = await recoveryHarness(0);
    h.playFor(70000, current, low);
    h.playFor(305000, 4, low === null ? null : 3);
    h.playFor(110000, 4, low === null ? null : 3);
    assert.equal(h.status().recovery.reference, current);
    assert.equal(h.status().recovery.low.reference, low);
    if (replace) {
      h.aud.src = h.aud.currentSrc = 'blob:rebase-replacement'; h.event('emptied');
      h.playFor(90000, current);
      assert.equal(h.status().recovery.low.reference, low);
    }
    const r = h.status().recovery;
    h.playFor(45000, Math.max(10.25, current), replace || fallback || low === null ? null : Math.max(10, low));
    assert.equal(h.status().recovery.mode, 'baseline');
    if (fallback) assert.equal(h.status().recovery.lastDecisionSource, 'current-fallback');
    assert.equal(h.status().recovery.reference, Math.max(10, current));
    assert.equal(h.status().recovery.acquiredReference, current);
    assert.equal(h.status().recovery.low.reference, low === null || replace ? low : Math.max(10, low));
    assert.equal(h.status().recovery.low.acquiredReference, low);
    assert.equal(h.status().recovery.acquiredAt, r.acquiredAt);
    const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
    const promotions = report.events.filter(e => e.type === 'reserve-reference-promoted');
    assert.equal(promotions.length, Number(current < 10) + Number(low !== null && low < 10 && !replace));
    if (replace) {
      h.playFor(110000, 10.25);
      h.playFor(70000, 10.25, 6);
      assert.equal(h.status().recovery.low.reference, 6, 'A new source acquires its own low reference afresh');
      assert.equal(h.status().recovery.low.acquiredReference, 6);
    }
  }
});

test('unknown readings, a frozen clock, late samples and retry cannot earn entry credit even while hidden', async () => {
  const h = await recoveryHarness(); h.document.hidden = true;
  h.advance(120000); assert.equal(h.status().recovery.reference, null);
  h.playFor(66000, 10); assert.equal(h.status().recovery.reference, 10);
  h.playFor(200000, 7); h.playFor(30000, null); h.playFor(200000, 7);
  assert.equal(h.status().target, .9998);
  h.advance(600000, true); h.playFor(200000, 7); assert.equal(h.status().target, .9998);
  h.run('streamRateControl.interrupt("retry")'); h.playFor(300000, 7);
  assert.equal(h.status().target, .9998);
  // First post-retry sample establishes progress; the next starts persistence.
  h.playFor(6000, 7); assert.equal(h.status().target, .9995);
});

test('hide/show retains healthy acquisition, entry and refinement; actual sample gaps reset qualification', async () => {
  const h = await recoveryHarness(0); h.run('streamRateControl.recovery(true, { refine: true })');
  h.playFor(35000, 10);
  h.document.hidden = true; h.document.dispatchEvent(new Event('visibilitychange'));
  h.playFor(35000, 10); assert.equal(h.status().recovery.reference, 10);
  h.playFor(200000, 7);
  h.document.hidden = false; h.document.dispatchEvent(new Event('visibilitychange'));
  h.playFor(110000, 7); assert.equal(h.status().target, .9995);
  h.playFor(2000000, 7);
  h.document.hidden = true; h.document.dispatchEvent(new Event('visibilitychange'));
  h.playFor(40000, 10.25);
  assert(Math.abs(h.status().recovery.baselinePpm + 50) < 1e-6);

  for (const hidden of [false, true]) for (const gap of [15000, 15001]) {
    const h = await recoveryHarness(0); h.document.hidden = hidden;
    h.playFor(70000, 10); h.playFor(200000, 7);
    const now = h.run('performance.now()');
    h.playFor((5000 + (h.status().recovery.acquiredAt - now) % 5000) % 5000, 7);
    h.aud.currentTime += gap / 1000;
    const end = h.aud.currentTime + 7;
    h.aud.buffered = { length: 1, start: () => 0, end: () => end };
    h.advance(gap, true);
    assert.equal(h.status().recovery.pendingSeconds === 0, gap > 15000, `${hidden}/${gap}`);
  }
});

test('fresh decoder startups replace reference in either direction; same-buffer interruptions and steps do not', async () => {
  const h = await recoveryHarness(0); h.playFor(66000, 10);
  for (const reserve of [32, 83, 6]) {
    const previousReference = h.status().recovery.reference;
    h.playFor(200000, h.status().recovery.entryThreshold - 1);
    h.aud.src = h.aud.currentSrc = `blob:new-${reserve}`; h.event('emptied');
    h.playFor(55000, reserve);
    assert.equal(h.status().recovery.reference, previousReference);
    assert.equal(h.status().recovery.reason, 'acquiring-reference');
    if (reserve === 32) {
      h.event('waiting'); h.playFor(25000, reserve);
      assert.equal(h.status().recovery.reference, previousReference);
      h.playFor(50000, reserve);
    } else h.playFor(20000, reserve);
    assert.equal(h.status().recovery.reference, reserve);
    assert.equal(h.status().recovery.entryThreshold, Math.max(5, reserve - 2, .75 * reserve));
    assert.equal(h.status().recovery.completionThreshold, Math.max(10, reserve));
    assert.equal(h.status().recovery.mode, 'baseline');
    assert.equal(h.status().recovery.pendingSeconds, 0);
    h.run('streamRateControl.interrupt("retry")'); h.event('waiting');
    h.playFor(120000, 100); // A seamless reconnect and upward step are not fresh buffering.
    assert.equal(h.status().recovery.reference, reserve);
    const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
    assert.equal(report.events.filter(e => e.type === 'reserve-reference').at(-1).previousReference, previousReference);
  }
});

test('fresh startup during recovery replaces its exit reference, retains refinement and earns new exit credit', async () => {
  for (const reserve of [6, 32]) {
    const h = await recoveryHarness(0);
    h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(66000, 10);
    h.playFor(305000, 7); h.playFor(110000, 7); h.playFor(20000, 10);
    h.aud.src = h.aud.currentSrc = 'blob:fresh-recovery'; h.event('emptied');
    h.playFor(55000, reserve);
    assert.equal(h.status().recovery.reference, 10);
    assert.equal(h.status().recovery.refinementPending, true);
    h.playFor(30000, reserve);
    assert.equal(h.status().recovery.reference, reserve);
    assert.equal(h.status().recovery.mode, 'recovery');
    assert.equal(h.status().recovery.baselinePpm, 0);
    const completionReserve = Math.max(10.25, reserve);
    if (reserve < 10) {
      h.playFor(40000, reserve);
      assert.equal(h.status().recovery.mode, 'recovery');
    }
    h.playFor(35000, completionReserve);
    assert.equal(h.status().recovery.mode, 'baseline');
    assert.equal(h.status().recovery.baselinePpm, 0); // Fresh source has not settled.
    h.playFor(150000, completionReserve);
    assert.equal(h.status().recovery.refinementPending, false);
    const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
    assert.equal(report.events.filter(e => e.type === 'reserve-baseline-refined').length, 0);
  }
});

test('same-station stops retain recovery ownership but reacquire reference; station changes discard both', async () => {
  const h = await recoveryHarness(); h.playFor(66000, 10); h.playFor(305000, 7);
  h.playFor(4000, 7); const interrupted = h.aud.playbackRate;
  assert(interrupted > .9995 && interrupted < .9998);
  h.aud.readyState = 2; h.event('waiting'); h.advance(300000);
  assert.equal(h.aud.playbackRate, interrupted); assert.equal(h.status().recovery.reference, 10);
  await h.stop(); await h.run('streamPlay("http://localhost/stream", "same station")');
  h.aud.readyState = 4; h.playFor(80000, 7);
  assert.equal(h.aud.playbackRate, .9995); assert.equal(h.status().recovery.reference, 10);
  h.playFor(55000, 7); assert.equal(h.status().recovery.reference, 7);
  h.playFor(100000, 7); assert.equal(h.aud.playbackRate, .9995);
  h.playFor(150000, 10.25); assert.equal(h.aud.playbackRate, .9998);
  h.run('streamRateControl.selectStation("http://localhost/different")');
  assert.equal(h.status().recovery, null); assert.equal(h.status().phase, 'off');
  assert.equal(harness().status().recovery, null);
});

test('an interrupted automatic return to a unit baseline retains actual rate rather than its unfinished target', async () => {
  const h = await recoveryHarness(0); h.playFor(66000, 10);
  h.playFor(305000, 7); h.playFor(104000, 7); assert.equal(h.aud.playbackRate, .9995);
  h.playFor(35000, 10); assert.equal(h.status().target, 1);
  h.playFor(4000, 10); const applied = h.aud.playbackRate;
  assert(applied > .9995 && applied < 1);
  h.aud.readyState = 2; h.event('waiting'); h.advance(300000);
  assert.equal(h.aud.playbackRate, applied); assert.equal(h.status().rememberedRate, applied);
  h.aud.readyState = 4; h.playFor(1000, 10); assert.equal(h.aud.playbackRate, applied);
  h.playFor(120000, 10); assert.equal(h.aud.playbackRate, 1);
  assert.equal(h.status().recovery.reference, 10);
});

test('manual ownership suspends recovery without recalibrating its reference', async () => {
  const h = await recoveryHarness(); h.playFor(66000, 10);
  h.run('streamRateControl.correct(25)'); h.playFor(6000, 50);
  assert.equal(h.status().recovery.enabled, false); assert.equal(h.status().recovery.reference, 10);
  assert.throws(() => h.run('streamRateControl.recovery()'), /captured baseline/);
  h.run('streamRateControl.correct(-25)'); h.playFor(6000, 50); h.run('streamRateControl.recovery()');
  h.playFor(120000, 50); assert.equal(h.status().recovery.reference, 10);
  h.run('streamRateControl.recovery(false)'); h.playFor(900000, 1);
  assert.equal(h.aud.playbackRate, .9998); assert.equal(h.status().recovery.reference, 10);
  h.run('streamRateControl.recovery(); streamRateControl.normal()');
  assert.equal(h.status().recovery.enabled, false);
  h.playFor(41000, 10); assert.equal(h.aud.playbackRate, 1);
  h.run('streamRateControl.correct(-200)'); h.playFor(41000, 10);
  h.run('streamRateControl.recovery(); streamRateControl.disable()');
  assert.equal(h.status().recovery.enabled, false);
});

test('startup HTTP failure selects the next proxy for the same upstream and retains station settings', async () => {
  const h = harness({ proxies: ['http://c2/', 'http://us/', 'http://home/'] });
  await h.run('setCurrentStream("http://c2/?url=http%3A%2F%2Fstation%2Flive", "Station", "http://station/list.pls"); streamPlay(state.streamUrl, state.streamDisplayText)');
  const oldFailure = h.run('streamHttpFailure');
  const response = await h.run('window.fetch')(h.players[0].url);
  assert.equal(response.status, 502, 'The real fetch wrapper must observe the failed playback response');
  // A duplicate library notification must not skip the next proxy.
  h.players[0].options.onError('HTTP error', { name: 'HTTP Response Error', message: '502 received from C2' });
  await h.flush();
  assert.deepEqual(h.players.map(p => p.url), [
    'http://c2/?url=http%3A%2F%2Fstation%2Flive&icy=1',
    'http://us/?url=http%3A%2F%2Fstation%2Flive&icy=1'
  ]);
  assert.deepEqual(h.players.map(p => p.options.bufferLength), [10, 10],
    'Proxy fallback before programme playback retains the initial readiness threshold');
  assert.equal(h.players[0].state, 'stopped');
  assert.equal(h.stored.get('streamUrl'), 'http://us/?url=http%3A%2F%2Fstation%2Flive');
  assert.equal(h.stored.get('streamDisplayText'), 'Station');
  assert.equal(h.stored.get('streamM3u'), 'http://station/list.pls');
  oldFailure(503, 1); await h.flush();
  assert.equal(h.players.length, 2, 'Late responses from the abandoned request must be ignored');
  // The recovery watchdog observes the native clock every 250ms, unlike the
  // actuator's one-second observation fixture above.
  for (let tick = 0; tick < 8; tick++) { h.aud.currentTime += .25; h.advance(250); }
  assert.equal(h.run('state.userPausedStream'), false);
  assert.equal(h.milestones.filter(e => e.phase === 'startup-proxy-resumed').length, 1);
  // Once programme audio has advanced, HTTP failures retain the same endpoint
  // and the established 2s first retry rather than falling through to home.
  h.run('streamHttpFailure(401, 1)'); await h.flush();
  h.advance(1999); assert.equal(h.players.length, 2);
  h.advance(1); assert.equal(h.players.length, 3);
  assert.equal(h.players[2].url, h.players[1].url);
  assert.equal(h.players[2].options.bufferLength, 2, 'Established playback earns a shorter replacement wait');
  assert.equal(h.milestones.find(e => e.phase === 'http-retry-scheduled').retryDelayMs, 2000);
  await h.run('streamPlay("http://station/other", "Other station")');
  assert.equal(h.players.at(-1).options.bufferLength, 10, 'A new station starts with ten seconds again');
});

test('startup HTTP fallback never loops, includes earlier proxies and does not mistake a placeholder for programme audio', async () => {
  const h = harness({ proxies: ['http://c2/', 'http://us/', 'http://us/', 'http://home/'] });
  await h.run('streamPlay("http://us/?url=http%3A%2F%2Fstation%2Flive", "Station")');
  h.aud.src = h.aud.currentSrc = 'data:audio/wav';
  h.players[0].options.onPlay(); h.playFor(2000, 1);
  h.run('streamHttpFailure(401, 1)'); await h.flush();
  assert.deepEqual(h.players.map(p => new URL(p.url).hostname), ['us', 'c2']);
  h.run('streamHttpFailure(502, 1)'); await h.flush();
  assert.deepEqual(h.players.map(p => new URL(p.url).hostname), ['us', 'c2', 'home']);
  h.run('streamHttpFailure(502, 1)'); await h.flush();
  assert.equal(h.players.length, 3);
  assert.equal(h.run('state.userPausedStream'), true);
  assert.equal(h.run('streamIsActive()'), false);
  assert.equal(h.milestones.findLast(e => e.phase === 'http-recovery-stopped').outcome, 'request-limit');
});

test('startup fallback shares the original 60s budget across HTTP requests, missing progress and teardown', async () => {
  for (const delay of ['response', 'buffering', 'teardown']) {
    const h = harness({ proxies: ['http://c2/', 'http://us/', 'http://home/'] });
    await h.run('streamPlay("http://c2/?url=http%3A%2F%2Fstation%2Flive", "Station")');
    h.advance(59000);
    let finish;
    if (delay === 'teardown') {
      const player = h.players[0], stop = player.stop.bind(player);
      player.stop = () => { stop(); return new Promise(resolve => {
        finish = () => { player.stop = stop; resolve(); };
      }); };
    }
    h.run('streamHttpFailure(502, 1)'); await h.flush();
    assert.equal(h.players.length, delay === 'teardown' ? 1 : 2);
    if (delay === 'buffering') h.players.at(-1).options.onPlay();
    h.advance(999); assert.equal(h.run('state.userPausedStream'), false);
    h.advance(1);
    assert.equal(h.run('state.userPausedStream'), true, delay);
    finish?.(); await h.flush();
    assert.equal(h.run('streamIsActive()'), false);
    assert.equal(h.players.length, delay === 'teardown' ? 1 : 2);
    assert.equal(h.milestones.findLast(e => e.phase === 'http-recovery-stopped').outcome, 'deadline');
  }
  const h = harness({ proxies: ['http://c2/', 'http://us/'] });
  await h.run('streamPlay("http://c2/?url=http%3A%2F%2Fstation%2Flive", "Station")');
  h.advance(60000); h.run('streamHttpFailure(502, 1)'); await h.flush();
  assert.equal(h.players.length, 1, 'A late first failure must not grant a fresh budget');
  assert.equal(h.run('state.userPausedStream'), true);
});

test('startup proxy fallback is cancelled by pause, station selection or page teardown during cleanup', async () => {
  for (const action of ['pause', 'station', 'unload']) {
    const h = harness({ proxies: ['http://c2/', 'http://us/'] });
    await h.run('streamPlay("http://c2/?url=http%3A%2F%2Fstation%2Flive", "Station")');
    let finish;
    const player = h.players[0], stop = player.stop.bind(player);
    player.stop = () => { stop(); return new Promise(resolve => { finish = resolve; }); };
    const lateFailure = h.run('streamHttpFailure');
    lateFailure(502, 1); await h.flush();
    let next;
    if (action === 'pause') h.run('state.userPausedStream = true; streamStop()');
    else if (action === 'station') next = h.run('streamPlay("http://other/live", "Next station")');
    else h.run('streamPageUnloading = true');
    // The extra streamStop is queued behind the already outstanding teardown.
    player.stop = stop;
    finish(); await h.flush(); await next;
    lateFailure(502, 1); await h.flush();
    assert.deepEqual(h.players.map(p => new URL(p.url).hostname), action === 'station' ? ['c2', 'other'] : ['c2']);
    assert.equal(h.milestones.some(e => e.phase === 'startup-proxy-start'), false);
    if (action === 'station') assert.equal(h.run('state.userPausedStream'), false);
  }
});

test('startup fallback leaves direct streams, unconfigured proxies and non-HTTP failures alone', async () => {
  for (const url of ['/relative-live', 'http://station/live', 'http://other/?url=http%3A%2F%2Fstation%2Flive']) {
    const h = harness({ proxies: ['http://c2/', 'http://us/', 'http://home/'] });
    await h.run(`streamPlay(${JSON.stringify(url)}, "Station")`);
    h.run('streamHttpFailure(502, 1)'); await h.flush();
    assert.equal(h.players.length, 1);
    assert.equal(h.run('state.userPausedStream'), true);
    assert.equal(h.milestones.findLast(e => e.phase === 'http-recovery-stopped').outcome, 'not-started');
  }
  const h = harness({ proxies: ['http://c2/', 'http://us/'] });
  await h.run('streamPlay("http://c2/?url=http%3A%2F%2Fstation%2Flive", "Station")');
  h.players[0].options.onError('Network fetch failed', new TypeError('fetch failed')); await h.flush();
  assert.equal(h.players.length, 1);
  assert.equal(h.run('state.userPausedStream'), false);
  h.players[0].options.onError('Autoplay refused', { name: 'NotAllowedError' }); await h.flush();
  assert.equal(h.players.length, 1);
  assert.equal(h.run('state.userPausedStream'), true);
});
