import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../stream-player.js', import.meta.url), 'utf8');
const analysisSource = fs.readFileSync(new URL('../../reserve-analysis.js', import.meta.url), 'utf8');
const coreSource = fs.readFileSync(new URL('../../core.js', import.meta.url), 'utf8');
const liveSource = fs.readFileSync(new URL('../../livedata.js', import.meta.url), 'utf8');
function harness({ browser = 'Chrome/156.0', backend = 'mediasource', host = 'localhost', balancePpm = -100, proxies = [],
  buildingPreference = { enabled: false, targetSeconds: 30, emergencyBelowSeconds: 20 } } = {}) {
  let now = 0, serial = 0;
  const timers = new Map(), writes = [], players = [], milestones = [];
  const stored = new Map(), watchedRequests = new Map();
  // Existing recovery/refinement cases deliberately retain their original band
  // and opt-out. Default-startup cases below pass null to exercise fresh storage.
  if (buildingPreference !== null) stored.set('streamReserveBuilding', buildingPreference);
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
    storage: { getJSON: (key, fallback = null) => stored.get(key) ?? fallback,
      set: (key, value) => stored.set(key, value), remove: key => stored.delete(key) },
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
// Public-controller fixture: a stable nominal source, independently adjustable
// evidence and reserve levels. No controller internals are read or modified.
async function refinementHarness(remaining = -100, baseline = -100) {
  const h = harness({ balancePpm: baseline + remaining }); await h.start();
  h.run(`streamRateControl.correct(${baseline})`); h.playFor(120000, 10, 10);
  h.run(`window.refinementInput = {};
    window.refinementEvents = [];
    window.addEventListener('streamratecontrolrefined', () => window.refinementEvents.push(streamRateControl.status()));
    {
      const provider = reserveView.estimate;
      reserveView.estimate = (...args) => ({ ...provider(...args), ...window.refinementInput });
    }
    streamRateControl.recovery(true, { refine: true });`);
  return h;
}
function nextRefinement(h, reserve = 10) {
  const delay = h.status().recovery.refinement.nextCheckMs - h.run('performance.now()');
  h.playFor(Math.max(1000, delay), reserve, reserve);
  return h.status().recovery;
}

test('independent refinement uses strict bidirectional tiers and slews once per opportunity', async () => {
  for (const sign of [-1, 1]) for (const [magnitude, step] of [[25, 0], [25.001, 25],
    [75, 25], [75.001, 50], [150, 50], [150.001, 100], [300, 100], [300.001, 200]]) {
    const baseline = sign > 0 ? -400 : 0;
    const h = await refinementHarness(sign * magnitude, baseline);
    nextRefinement(h); // Fifteen minutes alone cannot qualify thirty-minute evidence.
    assert.ok(Math.abs(h.status().recovery.baselinePpm - baseline) < 1e-6);
    const r = nextRefinement(h), q = r.refinementQualification;
    assert.equal(q.decisionSource, 'scheduled');
    assert.equal(q.requestedStepPpm, step, `${sign * magnitude}: ${JSON.stringify(q)}`);
    assert.equal(q.policyStepPpm, step);
    assert.equal(q.rapid, magnitude > 75);
    assert.equal(r.refinement.rapid.changes, magnitude > 75 ? 1 : 0);
    assert.equal(r.refinement.rapid.closedReason, magnitude > 75 ? null : 'small-remainder');
    assert.equal(q.applied, !!step);
    assert.ok(Math.abs(r.baselinePpm - (baseline + sign * step)) < 1e-6);
    assert.equal(r.refinementPending, !!step);
    assert.equal(h.run('window.refinementEvents.length'), step ? 1 : 0);
    if (!step) continue;
    assert.equal(r.refinement.lastSettledMs, null, 'Acceptance is not settlement');
    const first = h.status().actual, start = h.writes.length;
    h.playFor(45000, 10, 10);
    let previous = first;
    for (const write of h.writes.slice(start)) {
      assert.ok(Math.abs(write.rate - previous) <= 4.9e-6 + 1e-12);
      previous = write.rate;
    }
    assert.equal(h.status().recovery.refinementPending, false);
    assert.ok(Math.abs(h.status().actual - (1 + (baseline + sign * step) / 1e6)) < 1e-12);
    assert.equal(h.run('window.refinementEvents.length'), 1);
  }
});

for (const sign of [-1, 1]) test(`rapid learning permits two graduated ${sign} changes, then caps patient changes`, async () => {
  const baseline = sign > 0 ? -400 : 0;
  const h = await refinementHarness(sign * 300, baseline);
  nextRefinement(h); nextRefinement(h);
  assert.ok(Math.abs(h.status().recovery.baselinePpm - baseline - sign * 100) < 1e-6);
  h.playFor(50000, 10, 10);
  const firstSettled = h.status().recovery.refinement.lastSettledMs;
  nextRefinement(h); nextRefinement(h);
  assert.equal(h.run('window.refinementEvents.length'), 1, 'Thirty minutes from command is too early');
  nextRefinement(h);
  let r = h.status().recovery;
  assert.ok(r.refinementQualification.ms - firstSettled >= 31 * 60000);
  assert.ok(Math.abs(r.baselinePpm - baseline - sign * 200) < 1e-6);
  assert.equal(r.refinement.rapid.changes, 2);
  assert.equal(r.refinement.rapid.closedReason, 'two-changes');
  h.playFor(50000, 10, 10);
  const secondSettled = h.status().recovery.refinement.lastSettledMs;
  while (h.status().recovery.refinement.nextCheckMs < secondSettled + 3 * HOUR) {
    nextRefinement(h);
    assert.equal(h.run('window.refinementEvents.length'), 2);
  }
  r = nextRefinement(h);
  assert.ok(Math.abs(r.baselinePpm - baseline - sign * 225) < 1e-6);
  assert.equal(r.refinementQualification.requestedStepPpm, 50);
  assert.equal(r.refinementQualification.policyStepPpm, 25);
  assert.equal(r.refinementQualification.policyLimited, true);
  assert.equal(r.refinementQualification.authorityLimited, false);
  assert.equal(r.refinementQualification.rapid, false);
  assert.equal(r.refinement.rapid.changes, 2);
});

test('rapid second change waits 31 minutes from settlement even when an interruption delays the ramp', async () => {
  for (const extraSecond of [0, 1]) {
    const h = await refinementHarness(-300, 0);
    nextRefinement(h); nextRefinement(h);
    const accepted = h.run('performance.now()');
    h.aud.readyState = 2;
    h.playFor(13 * 60000 + 28000 + extraSecond * 1000, 10, 10);
    h.aud.readyState = 4;
    h.playFor(40000, 10, 10);
    const settled = h.status().recovery.refinement.lastSettledMs;
    assert.equal(settled - accepted, 14 * 60000 + extraSecond * 1000);
    nextRefinement(h); nextRefinement(h); nextRefinement(h);
    const r = h.status().recovery;
    assert.equal(r.refinementQualification.ms - settled, 31 * 60000 - extraSecond * 1000);
    assert.equal(h.run('window.refinementEvents.length'), extraSecond ? 1 : 2);
    assert.equal(r.refinementQualification.applied, !extraSecond);
  }
});

test('rapid allowance expires at twelve elapsed hours even without qualifying evidence', async () => {
  for (const beforeDeadline of [true, false]) {
    const h = await refinementHarness(-300, 0);
    h.run('window.refinementInput = { observedMinutes: 29 }');
    h.playFor((beforeDeadline ? 11.5 : 11.75) * HOUR, 10, 10);
    assert.equal(h.status().recovery.refinement.rapid.closedReason, null);
    assert.equal(h.run('window.refinementEvents.length'), 0);
    h.run('window.refinementInput = {}');
    const r = nextRefinement(h), q = r.refinementQualification;
    assert.equal(q.rapid, beforeDeadline);
    assert.equal(q.policyStepPpm, beforeDeadline ? 100 : 25);
    assert.ok(Math.abs(r.baselinePpm + q.policyStepPpm) < 1e-6);
    assert.equal(r.refinement.rapid.closedReason, beforeDeadline ? null : 'elapsed-limit');
  }
});

test('only qualified small remainders and reversals permanently end rapid learning', async () => {
  for (const remaining of [-75, 100]) {
    const h = await refinementHarness(-300, 0);
    nextRefinement(h); nextRefinement(h); h.playFor(50000, 10, 10);
    h.run(`window.refinementInput = { observedMinutes: 29, remainingCorrectionPpm: ${remaining} }`);
    nextRefinement(h); nextRefinement(h);
    assert.equal(h.status().recovery.refinement.rapid.closedReason, null);
    assert.equal(h.run('window.refinementEvents.length'), 1);
    h.run('window.refinementInput.observedMinutes = 45');
    let r = nextRefinement(h);
    assert.equal(r.refinement.rapid.closedReason, remaining < 0 ? 'small-remainder' : 'qualified-reversal');
    assert.equal(h.run('window.refinementEvents.length'), 1);
    // Later large evidence cannot reopen the allowance.
    h.run('window.refinementInput.remainingCorrectionPpm = -300');
    h.playFor(HOUR, 10, 10);
    r = h.status().recovery;
    assert.equal(r.refinement.rapid.changes, 1);
    assert.equal(r.refinement.rapid.closedReason, remaining < 0 ? 'small-remainder' : 'qualified-reversal');
    assert.equal(h.run('window.refinementEvents.length'), 1);
  }
});

test('patient cap and authority clipping keep distinct diagnostics and use the actual residual', async () => {
  for (const [baseline, remaining, expected] of [[-465, -100, -475], [-10, 100, 0]]) {
    const h = await refinementHarness(remaining, baseline);
    h.run('window.refinementInput = { observedMinutes: 29 }');
    h.playFor(11.75 * HOUR, 10, 10);
    h.run('window.refinementInput = {}');
    const r = nextRefinement(h), q = r.refinementQualification;
    assert.equal(q.requestedStepPpm, 50);
    assert.equal(q.policyStepPpm, 25);
    assert.equal(q.policyLimited, true);
    assert.equal(q.authorityLimited, true);
    assert.equal(q.normalSpeedLimited, remaining > 0);
    assert.ok(Math.abs(q.appliedStepPpm - 10) < 1e-6);
    assert.ok(Math.abs(r.baselinePpm - expected) < 1e-6);
    assert.equal(r.refinement.rapid.changes, 0);
    h.playFor(15000, 10, 10);
    // The actual 10ppm move leaves 90ppm (3h), not the policy-sized 75ppm (4h).
    assert.equal(h.status().recovery.refinement.minimumWaitHours, 3);
    assert.equal(h.status().recovery.refinementPending, false);
  }
});

test('same-station interruptions, repeated enablement and rebuilding never renew rapid learning', async () => {
  const h = await refinementHarness(-300, 0);
  nextRefinement(h); nextRefinement(h); h.playFor(50000, 10, 10);
  const rapid = h.status().recovery.refinement.rapid;
  h.run('streamRateControl.recovery(true); streamRateControl.recovery(true, { refine: false }); streamRateControl.recovery(true, { refine: true })');
  assert.deepEqual(h.status().recovery.refinement.rapid, rapid);
  h.run('streamRateControl.recovery(false); streamRateControl.recovery(true, { refine: true })');
  assert.deepEqual(h.status().recovery.refinement.rapid, rapid);
  h.run('streamRateControl.reserveBuilding(true, { targetSeconds: 40, emergencyBelowSeconds: 25 })');
  h.playFor(70000, 10, 10);
  assert.equal(h.status().recovery.building.active, true);
  assert.deepEqual(h.status().recovery.refinement.rapid, rapid);
  await h.stop();
  h.advance(12 * HOUR);
  await h.run('streamPlay("http://localhost/stream", "same")');
  h.playFor(5000, 40, 40);
  assert.equal(h.status().recovery.refinement.rapid.startedAt, rapid.startedAt);
  assert.equal(h.status().recovery.refinement.rapid.changes, 1);
  assert.equal(h.status().recovery.refinement.rapid.closedReason, 'elapsed-limit');
  h.run('streamRateControl.selectStation("http://localhost/other")');
  assert.equal(h.status().recovery, null);
});

test('independent refinement freezes its post-step cooldown only at actual settlement', async () => {
  for (const [remaining, hours] of [[-100, 4], [-200, 3], [-50, 6], [-75, 4], [-150, 3]]) {
    const h = await refinementHarness(remaining, 0);
    nextRefinement(h); nextRefinement(h);
    assert.equal(h.status().recovery.refinement.lastSettledMs, null);
    h.playFor(50000, 10, 10);
    const f = h.status().recovery.refinement;
    assert.equal(f.minimumWaitHours, hours, `${remaining}: ${JSON.stringify(f)}`);
    const settled = f.lastSettledMs;
    nextRefinement(h);
    assert.equal(h.status().recovery.refinement.lastSettledMs, settled, 'Blocked checks do not renew cooldown');
    assert.equal(h.run('window.refinementEvents.length'), 1);
    // A larger later residual cannot shorten the frozen minimum.
    h.run('window.refinementInput.remainingCorrectionPpm = -1000');
    nextRefinement(h);
    assert.equal(h.status().recovery.refinement.minimumWaitHours, hours);
    assert.equal(h.status().recovery.refinement.lastSettledMs, settled);
    if (hours === 3) {
      h.run('window.refinementInput.remainingCorrectionPpm = -30');
      nextRefinement(h); nextRefinement(h); nextRefinement(h);
      const later = h.status().recovery.refinement;
      assert.equal(later.minimumWaitHours, 3);
      assert.equal(later.lastSettledMs, settled);
      const expected = 4 * 3600 - (h.run('performance.now()') - settled) / 1000;
      assert.ok(Math.abs(later.cooldownRemainingSeconds - expected) < 1e-6,
        'A smaller later residual lengthens the effective wait to four hours');
      h.run('window.refinementInput.remainingCorrectionPpm = 0');
      nextRefinement(h); nextRefinement(h);
      const zero = h.status().recovery;
      assert.equal(zero.refinementQualification.requestedStepPpm, 0);
      assert.equal(zero.refinement.lastSettledMs, settled);
      assert.ok(Math.abs(zero.refinement.cooldownRemainingSeconds - expected + 1800) < 1e-6,
        'Zero-step opportunities do not restart or lengthen the existing cooldown');
      assert.equal(h.run('window.refinementEvents.length'), 1);
    }
  }
});

test('independent refinement cooldown uses the residual after an authority-clipped step', async () => {
  for (const [baseline, remaining, applied, hours] of [[-465, -100, 10, 3], [-470, -50, 5, 4], [-465, -30, 10, 6]]) {
    const h = await refinementHarness(remaining, baseline);
    nextRefinement(h);
    const q = nextRefinement(h).refinementQualification;
    assert.equal(q.applied, true);
    assert.ok(Math.abs(q.appliedStepPpm - applied) < 1e-6);
    assert.equal(h.status().recovery.refinement.lastSettledMs, null);
    h.playFor(15000, 10, 10);
    assert.equal(h.status().recovery.refinement.minimumWaitHours, hours);
    assert.equal(h.status().recovery.refinementPending, false);
    assert.ok(Math.abs(h.status().recovery.baselinePpm + 475) < 1e-6);
  }
});

test('independent refinement rejects missing, held, future, stale, unstable and changed-identity support', async () => {
  const patches = ['{ available: false, supportedGap: true }', '{ sampleMs: -1 }',
    '{ sampleMs: performance.now() + 1 }', '{ sampleMs: performance.now() - 285001 }',
    '{ observedMinutes: 29.999 }', '{ continuity: "replacement" }', '{ remainingCorrectionPpm: 100 }'];
  for (const patch of patches) {
    const h = await refinementHarness(); nextRefinement(h);
    h.playFor(13 * 60000, 10, 10);
    h.run(`window.refinementInput = ${patch}`);
    nextRefinement(h);
    assert.equal(h.status().recovery.refinementQualification.applied, false, patch);
    assert.ok(Math.abs(h.status().recovery.baselinePpm + 100) < 1e-6, patch);
    assert.equal(h.status().recovery.refinement.lastSettledMs, null, patch);
    assert.equal(h.run('window.refinementEvents.length'), 0, patch);
    assert.equal(h.status().recovery.refinement.rapid.changes, 0, patch);
    assert.equal(h.status().recovery.refinement.rapid.closedReason, null, patch);
  }
});

test('independent refinement cannot apply during reserve entry, recovery, building or manual ownership', async () => {
  for (const owner of ['entry', 'recovery', 'building', 'manual']) {
    const h = await refinementHarness(); nextRefinement(h);
    if (owner === 'building') h.run('streamRateControl.reserveBuilding()');
    if (owner === 'manual') h.run('streamRateControl.correct(0)');
    if (owner === 'entry') {
      h.playFor(14 * 60000, 10, 10); nextRefinement(h, 7);
    } else nextRefinement(h, owner === 'recovery' ? 7 : 10);
    assert.ok(Math.abs(h.status().recovery.baselinePpm + 100) < 1e-6, owner);
    assert.equal(h.status().recovery.refinementQualification.applied, false, owner);
    assert.equal(h.run('window.refinementEvents.length'), 0, owner);
  }
});

test('independent refinement completion neither applies nor throws away valid short settling evidence', async () => {
  const h = await refinementHarness(-200, 0);
  h.playFor(70000, 10, 10);
  nextRefinement(h, 7);
  assert.equal(h.status().recovery.mode, 'recovery');
  h.playFor(12 * 60000, 7, 7);
  const decision = h.status().recovery.refinementQualification;
  h.playFor(150000, 10, 10);
  assert.equal(h.status().recovery.mode, 'baseline');
  assert.equal(h.status().recovery.baselinePpm, 0);
  assert.equal(h.status().recovery.refinementQualification.ms, decision.ms);
  assert.equal(h.run('window.refinementEvents.length'), 0);
  const r = nextRefinement(h);
  assert.equal(r.refinementQualification.applied, true, JSON.stringify(r.refinementQualification));
  assert.equal(r.refinementQualification.decisionSource, 'scheduled');
  assert.ok(r.refinementQualification.supportedMinutes >= 23);
  assert.ok(Math.abs(r.baselinePpm + 100) < 1e-6);
});

test('independent refinement respects session and absolute floors and the normal-speed ceiling', async () => {
  for (const [baseline, remaining, expected] of [[-465, -320, -475], [-490, -320, -490],
    [-50, 320, 0], [0, 320, 0]]) {
    const h = await refinementHarness(remaining, baseline);
    nextRefinement(h); nextRefinement(h);
    assert.ok(Math.abs(h.status().recovery.baselinePpm - expected) < 1e-6);
    assert.equal(h.status().recovery.refinementQualification.authorityLimited, true);
    assert.equal(h.status().recovery.refinement.rapid.changes, expected === baseline ? 0 : 1);
  }
  const h = await refinementHarness(-1000, 0);
  h.playFor(8 * HOUR, 10, 10);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 300) < 1e-6);
  assert.equal(h.status().recovery.refinementQualification.reason, 'authority-exhausted');
  assert.equal(h.run('window.refinementEvents.length'), 2);
  await h.stop(); await h.run('streamPlay("http://localhost/stream", "same")'); h.playFor(2000, 10);
  assert.ok(Math.abs(h.status().recovery.learnedPpm + 300) < 1e-6, 'Restart does not renew the session budget');
  h.run('streamRateControl.selectStation("http://localhost/other")');
  assert.equal(h.status().recovery, null);
});

test('independent refinement waits six settled hours before reversing direction', async () => {
  const h = await refinementHarness(-200, 0);
  nextRefinement(h); nextRefinement(h); h.playFor(50000, 10, 10);
  const settled = h.status().recovery.refinement.lastSettledMs;
  h.run(`window.refinementInput = { nominalRate: 1, remainingCorrectionPpm: 100 };`);
  while (h.status().recovery.refinement.nextCheckMs < settled + 6 * HOUR) {
    nextRefinement(h);
    assert.equal(h.run('window.refinementEvents.length'), 1);
    assert.equal(h.status().recovery.refinement.lastSettledMs, settled);
  }
  nextRefinement(h);
  assert.equal(h.run('window.refinementEvents.length'), 2);
  assert.equal(h.status().recovery.refinementQualification.direction, 'increase');
});

test('independent refinement cycle guard uses closed hourly means and withdraws on changed evidence', async () => {
  const h = await refinementHarness(0, -200);
  h.run(`{
    const provider = reserveView.estimate;
    reserveView.estimate = (...args) => {
      const ppm = Math.floor(performance.now() / 3600000) % 2 ? -100 : 100;
      return { ...provider(...args), nominalRate: 1 + (-200 + ppm) / 1e6,
        remainingCorrectionPpm: ppm, ...window.refinementInput };
    };
  }
  streamRateControl.reserveBuilding();`);
  h.playFor(24.5 * HOUR, 10, 10);
  const guard = h.status().recovery.refinement.guard;
  assert.equal(guard.held, true, JSON.stringify(guard));
  assert.ok(guard.hours >= 20 && guard.hours <= 24);
  assert.ok(guard.supportedHours >= 20 && guard.quarterHours.every(hours => hours >= 4));
  assert.ok(guard.minimumPpm < -25 && guard.maximumPpm > 25 && Math.abs(guard.meanPpm) <= 50);
  assert.equal(h.run('window.refinementEvents.length'), 0);
  h.run('streamRateControl.reserveBuilding(false)'); h.playFor(350000, 30, 30);
  nextRefinement(h, 30);
  assert.equal(h.status().recovery.refinement.guard.held, true);
  assert.equal(h.status().recovery.refinementQualification.applied, false);
  h.run('window.refinementInput = { continuity: "new-analysis", available: false, supportedGap: false }');
  nextRefinement(h, 30);
  assert.equal(h.status().recovery.refinement.guard.held, false);
  assert.equal(h.status().recovery.refinementQualification.applied, false);
  assert.equal(h.run('window.refinementEvents.length'), 0);
});

test('independent refinement cycle guard enforces hourly coverage, quarter coverage and mean boundaries', async () => {
  for (const [scenario, offset, amplitude, held, reason] of [
    ['full', 50, 100, true, 'balanced-enough'], ['full', 50.001, 100, false, 'mean-outside-allowance'],
    ['full', -50, 100, true, 'balanced-enough'], ['full', -50.001, 100, false, 'mean-outside-allowance'],
    ['full', 0, 25, false, 'no-bracket'], ['full', 0, 26, true, 'balanced-enough'],
    ['short-half', 0, 100, false, 'insufficient-support'],
    ['short-hour', 0, 100, false, 'insufficient-support'],
    ['admitted-hour', 0, 100, false, 'insufficient-support'],
    ['under-twenty', 0, 100, false, 'insufficient-support'],
    ['twenty-hours', 0, 100, true, 'balanced-enough'],
    ['short-quarter', 0, 100, false, 'insufficient-support']
  ]) {
    const h = await refinementHarness(0, -200);
    h.run(`{
      const provider = reserveView.estimate;
      reserveView.estimate = (...args) => {
        const hours = performance.now() / 3600000, minute = hours % 1 * 60;
        const ppm = ${offset} + (Math.floor(hours) % 2 ? -${amplitude} : ${amplitude});
        const firstEnd = { 'short-hour': 21, 'admitted-hour': 22, 'under-twenty': 25, 'twenty-hours': 26 }[${JSON.stringify(scenario)}];
        const available = ${JSON.stringify(scenario)} === 'short-half' ? minute >= 15
          : firstEnd ? minute < firstEnd || minute >= 31 && minute < (${JSON.stringify(scenario)} === 'admitted-hour'
            || ${JSON.stringify(scenario)} === 'short-hour' ? 56 : 57)
            : ${JSON.stringify(scenario)} === 'short-quarter' ? !(hours >= 6 && hours < 9) : true;
        return { ...provider(...args), nominalRate: 1 + (-200 + ppm) / 1e6,
          remainingCorrectionPpm: ppm, available, supportedGap: true };
      };
    }
    streamRateControl.reserveBuilding();`);
    h.playFor(23.75 * HOUR, 10, 10);
    assert.equal(h.status().recovery.refinement.guard.held, false, 'A complete day of age is mandatory');
    // At 25h the retained closed day excludes the partial startup hour.
    h.playFor(1.25 * HOUR, 10, 10);
    const g = h.status().recovery.refinement.guard;
    assert.equal(g.held, held, `${scenario}/${offset}/${amplitude}: ${JSON.stringify(g)}`);
    assert.equal(g.reason, reason, JSON.stringify(g));
    if (scenario === 'full') {
      assert.equal(g.hours, 24);
      assert.ok(Math.abs(g.supportedHours - 24) < 1e-9);
      assert.ok(Math.abs(g.meanPpm - offset) < 1e-6);
    } else if (scenario === 'short-quarter') {
      assert.ok(g.supportedHours >= 20);
      assert.ok(g.quarterHours.some(hours => hours < 4));
    } else if (['admitted-hour', 'under-twenty', 'twenty-hours'].includes(scenario)) {
      assert.equal(g.hours, 24);
      const expected = scenario === 'admitted-hour' ? 18 : scenario === 'under-twenty' ? 19.6 : 20;
      assert.ok(Math.abs(g.supportedHours - expected) < 1e-9, JSON.stringify(g));
    } else assert.equal(g.hours, 0, 'A deficient hour must not contribute partial credit');
    assert.equal(h.run('window.refinementEvents.length'), 0);
    if (scenario === 'full' && offset === 0 && amplitude === 26) {
      h.run(`{
        const provider = reserveView.estimate;
        reserveView.estimate = (...args) => ({ ...provider(...args), available: false, supportedGap: true });
      }`);
      h.playFor(6 * HOUR, 10, 10);
      assert.equal(h.status().recovery.refinement.guard.held, false);
      assert.ok(h.status().recovery.refinement.guard.supportedHours < 20);
      assert.equal(h.status().recovery.refinementQualification.applied, false);
      assert.equal(h.run('window.refinementEvents.length'), 0);
    }
  }
});

test('independent refinement patient surplus can bypass a cycle hold without a second writer', async () => {
  const h = await refinementHarness(10, -400);
  h.run(`{
    const provider = reserveView.estimate;
    reserveView.estimate = (...args) => {
      const ppm = 10 + (Math.floor(performance.now() / 3600000) % 2 ? -100 : 100)
        + (Math.floor(performance.now() / 60000) % 2 ? -40 : 40);
      const baseline = streamRateControl.status().recovery.baselinePpm;
      return { ...provider(...args), nominalRate: 1 + (-400 + ppm) / 1e6,
        remainingCorrectionPpm: -400 + ppm - baseline };
    };
  }`);
  h.playFor(47 * HOUR, 400, 400);
  assert.equal(h.status().recovery.refinement.guard.held, true);
  assert.equal(h.run('window.refinementEvents.length'), 0);
  h.playFor(1.5 * HOUR, 400, 400);
  const accepted = JSON.parse(h.run('JSON.stringify(window.refinementEvents)'));
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].recovery.refinement.guard.held, true);
  assert.equal(accepted[0].recovery.refinementQualification.decisionSource, 'patient-surplus');
  assert.equal(accepted[0].recovery.refinementQualification.requestedStepPpm, 25);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 375) < 1e-6);
  assert.ok(h.status().recovery.refinement.lastSettledMs > 0);
  assert.equal(h.status().recovery.refinement.guard.held, true, 'Known baseline changes retain the nominal day');
  assert.ok(Math.abs(h.status().recovery.refinement.guard.meanPpm + 15) < 1);
});

test('independent refinement high-headroom arbitration has one ordinary or patient writer', async () => {
  for (const ordinary of [false, true]) {
    const h = await refinementHarness(175, -400);
    h.run(`{
      const provider = reserveView.estimate, origin = performance.now();
      reserveView.estimate = (...args) => {
        const elapsed = performance.now() - origin;
        // Long support is positive but deliberately unsettled. Only the
        // ordinary control becomes stable in the final half hour.
        const remaining = ${ordinary} && elapsed >= 47.5 * 3600000 ? 175
          : 175 + (Math.floor(elapsed / 300000) % 2 ? 40 : -40);
        return { ...provider(...args), nominalRate: 1 + (-400 + remaining) / 1e6,
          remainingCorrectionPpm: remaining };
      };
    }`);
    h.playFor(48 * HOUR + 30 * 60000, 400, 400);
    assert.equal(h.run('window.refinementEvents.length'), 1, JSON.stringify(h.status().recovery));
    const q = h.status().recovery.refinementQualification;
    // The latest scheduled decision can already be cooldown-blocked; inspect
    // the public notification snapshot for the accepted owner and tier.
    const accepted = JSON.parse(h.run('JSON.stringify(window.refinementEvents[0].recovery.refinementQualification)'));
    assert.equal(accepted.decisionSource, ordinary ? 'scheduled' : 'patient-surplus');
    assert.equal(accepted.requestedStepPpm, ordinary ? 100 : 75);
    assert.equal(accepted.policyStepPpm, 25);
    assert.equal(accepted.policyLimited, true);
    assert.equal(accepted.authorityLimited, false);
    assert.equal(accepted.applied, true);
    assert.equal(q.applied, false, 'A later opportunity cannot reuse accepted evidence');
    assert.ok(Math.abs(h.status().recovery.baselinePpm + 375) < 1e-6);
  }
});

async function surplusHarness(remaining = 175, baseline = -400, refine = true) {
  const h = harness({ balancePpm: baseline + remaining }); await h.start();
  h.run(`streamRateControl.correct(${baseline})`);
  h.playFor(120000, 10, 10);
  h.run(`streamRateControl.recovery(true, { refine: ${refine} })`);
  h.playFor(70000, 10, 10); // Keep ordinary references at ten, not the later high reserve.
  return h;
}

async function patientHarness(remaining = 175, baseline = -400) {
  const h = await surplusHarness(remaining, baseline);
  h.run(`{
    const provider = reserveView.estimate;
    reserveView.estimate = (...args) => {
      const basis = provider(...args);
      const variation = Math.floor(performance.now() / 60000) % 2 ? 40 : -40;
      // Patient evidence may qualify despite an unstable short window. Keep
      // nominal and remaining values consistent as accepted baselines change.
      return { ...basis, nominalRate: basis.nominalRate + variation / 1e6,
        remainingCorrectionPpm: basis.remainingCorrectionPpm + variation };
    };
  }`);
  return h;
}

async function buildingHarness(remaining = 0, baseline = -250, reserve = 10) {
  const h = await surplusHarness(remaining, baseline);
  h.run(`window.builderWarming = true;
    {
      const provider = reserveView.estimate;
      reserveView.estimate = (...args) => ({ ...provider(...args), observedMinutes: window.builderWarming ? 29 : 45 });
    }`);
  h.playFor(31 * 60000, reserve, reserve);
  h.run('window.builderWarming = false; streamRateControl.reserveBuilding()');
  h.playFor(5000, reserve, reserve);
  return h;
}

test('successful early and emergency builds return to the unchanged baseline and promote after settling', async () => {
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
  assert.equal(h.status().target, 1, 'Completion returns to the accepted baseline');
  const withdrawalStart = h.writes.length;
  h.playFor(150000, 40, 40);
  assert.equal(h.status().recovery.baselinePpm, 0, 'The withdrawal ramp cannot apply learning');
  for (let i = 0; i < 180 && h.status().recovery.building.active; i++) h.playFor(1000, 40, 40);
  const completed = h.status();
  assert.equal(completed.recovery.building.active, false);
  assert.equal(completed.recovery.baselinePpm, 0);
  assert.equal(completed.target, 1);
  assert.equal(completed.actual, 1);
  assert.ok(h.writes.slice(withdrawalStart).every(p => p.rate <= 1));
  assert.equal(completed.recovery.reference, 10, 'Refinement cannot grant reserve-reference promotion');
  assert.equal(completed.recovery.refinementQualification.decisionSource, 'scheduled');
  assert.equal(h.run('window.refinements.length'), 0);
  h.playFor(1000, 40, 40);
  assert.equal(h.status().actual, 1, 'Handback needs no second correction ramp');
  h.playFor(150000, 40, 40);
  assert.equal(h.status().actual, 1);
  assert.equal(h.status().recovery.reference, 40);
  assert.equal(h.status().recovery.low.reference, 40);
  assert.equal(h.run('window.refinements.length'), 0);
  // Emergency building displaces ordinary recovery, rather than hiding an
  // episode that could resume after the builder hands back.
  h.playFor(31 * 60000, 15, 15);
  assert.equal(h.status().recovery.mode, 'baseline');
  assert.equal(h.status().recovery.building.active, true);
  assert.equal(h.status().recovery.building.baselineRate, 1);
  assert.equal(h.status().recovery.baselinePpm, 0);
  h.playFor(350000, 40, 40);
  assert.equal(h.status().recovery.baselinePpm, 0);
  assert.equal(h.status().recovery.mode, 'baseline');
  assert.equal(h.run('window.refinements.length'), 0);
  h.playFor(120000, 40, 40);
  assert.equal(h.run('window.refinements.length'), 0);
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
    assert.equal(h.run('streamRateControl.report().events.some(e => e.type === "reserve-baseline-refined")'), false, fault);
  }
});

test('cancelled builds cannot refine despite mature evidence in either direction', async () => {
  for (const remaining of [-320, 180]) for (const command of ['reserveBuilding(false)',
    'recovery(false)', 'correct(0)', 'normal()', 'disable()', 'station']) {
    const initial = remaining > 0 ? -300 : 0;
    const h = await buildingHarness(remaining, initial);
    h.playFor(305000, 10, 10);
    // These two commands deliberately require a settled applied rate; keep
    // their existing cancellation coverage at the full builder slowdown.
    if (command !== 'correct(0)') {
      h.playFor(10000, 40, 40);
      assert.equal(h.status().recovery.building.phase, 'returning');
      assert.equal(h.status().target, 1 + initial / 1e6, 'Withdrawal uses the accepted baseline');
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
    assert.equal(h.status().target, 1);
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
  assert.equal(h.status().target, 1);
  h.playFor(70000, 7, 7);
  assert.equal(h.status().recovery.building.phase, 'building');
  assert.equal(h.status().recovery.baselinePpm, 0, 'Restarted building cannot commit the old proposal');
  h.playFor(350000, 40, 40);
  assert.equal(h.status().recovery.baselinePpm, 0);
  assert.equal(h.run('streamRateControl.report().events.filter(e => e.type === "reserve-baseline-refined").length'), 0);
});

test('an explicit gradual-building opt-out retains five-minute ramps and a custom thirty-second reference', async () => {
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
    if (kind === 'unhealthy') h.aud.readyState = 2;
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
    const cancelled = fault === 'disable';
    h.playFor(310000, 10, 10);
    assert.equal(h.status().recovery.building.active, !cancelled, fault);
    if (!cancelled) {
      if (!['waiting', 'refine-off'].includes(fault)) assert.equal(h.status().recovery.building.returnGainSeconds, 0, fault);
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

test('builder displaces an unfinished recovery ramp and hands back without hidden recovery resurrection', async () => {
  const h = await refinementHarness(-200, -200);
  h.playFor(70000, 10, 10);
  h.playFor(305000, 7, 7);
  assert.equal(h.status().recovery.mode, 'recovery');
  assert.ok(h.status().actual > h.status().target, 'Recovery is still ramping');
  const before = h.status().actual;
  h.run('streamRateControl.reserveBuilding()'); h.playFor(5000, 7, 7);
  assert.equal(h.status().recovery.building.active, true);
  assert.equal(h.status().recovery.mode, 'baseline');
  assert.ok(Math.abs(h.status().actual - before) <= 5 * .01 / 300 + 1e-12);
  h.playFor(305000, 7, 7); h.playFor(350000, 30, 30);
  assert.equal(h.status().recovery.building.active, false);
  assert.equal(h.status().recovery.mode, 'baseline');
  assert.ok(Math.abs(h.status().actual - .9998) < 1e-12);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 200) < 1e-6);
  assert.equal(h.run('window.refinementEvents.length'), 0);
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
  h.run('streamRateControl.recovery(false)');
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
    h.run('streamRateControl.recovery(false)');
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
  for (const command of ['correct(0)', 'recovery(false)']) {
    const h = await buildingHarness();
    h.playFor(305000, 10, 10);
    h.run(`streamRateControl.${command}`);
    h.playFor(350000, 7, 7);
    assert.equal(h.status().recovery.building.enabled, true, command);
    assert.equal(h.status().recovery.building.active, false, command);
    h.playFor(300000, 7, 7);
    assert.equal(h.status().recovery.building.active, false, command);
    if (command === 'correct(0)') {
      h.run(`streamRateControl.correct((1 + streamRateControl.status().recovery.baselinePpm / 1e6
        - streamRateControl.status().actual) * 1e6)`);
      h.playFor(2200000, 7, 7);
    }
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
  assert.equal(h.status().recovery.baselinePpm, 0);
  assert.equal(h.status().actual, 1);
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
    h.run('streamRateControl.reserveBuilding(false)');
    h.playFor(6000, entryReserve, entryReserve);
    assert.equal(h.status().recovery.building.aborted, true);
    assert.equal(h.status().recovery.building.reachedTarget, false);
    assert.equal(h.status().recovery.building.enabled, false);
    assert.equal(h.status().recovery.building.reason, 'disabled');
    const destination = .99975;
    assert.ok(Math.abs(h.status().target - destination) < 1e-12);
    const first = h.status().actual;
    const withdrawalStart = h.writes.length;
    assert.ok(first < .991, 'Aborting installs a destination without jumping the applied rate');
    if (transition === 'enter') h.playFor(620000, 7, 7);
    else if (transition === 'complete') h.playFor(310000, 10.25, 10.25);
    else h.playFor(310000, 10, 10);
    // Fresh nominal -250ppm support sizes ordinary recovery with its 300ppm
    // margin; successful builder handback itself still changes no baseline.
    const expected = transition === 'enter' ? .99945 : .99975;
    assert.ok(Math.abs(h.status().actual - expected) < 1e-12, `${transition}: ${JSON.stringify(h.status())}`);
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
    h.run('streamRateControl.reserveBuilding(true)');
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
  h.playFor(10000, 30, 30); h.playFor(60000, 30, 30);
  h.playFor(10000, 7, 7);
  const held = h.status().actual; h.playFor(30000, 7, 7);
  assert.equal(h.status().actual, held);
  await h.stop();
  assert.equal(h.status().recovery.building.active, true);
  await h.run('streamPlay("http://localhost/stream", "synthetic")'); h.advance(1000);
  assert.equal(h.status().actual, held);
  h.playFor(310000, 30, 30);
  assert.equal(h.status().actual, .99975);
  assert.equal(h.status().recovery.building.active, false);
  assert.equal(h.status().recovery.building.enabled, true);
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
  for (const natural of [30, 40]) for (const reserve of [2, 7]) {
    const h = harness(); await h.start();
    h.run('streamRateControl.recovery(true, { refine: true }); streamRateControl.reserveBuilding(true)');
    h.playFor(120000, natural, natural);
    assert.equal(h.status().recovery.building.active, false);
    assert.equal(h.status().actual, 1);
    assert.equal(h.status().recovery.reference, natural);
    await h.stop();
    await h.run('streamPlay("http://localhost/stream", "synthetic")'); h.advance(1000);
    h.playFor(3000, reserve, reserve);
    assert.equal(h.status().recovery.building.active, reserve < 5, 'Only critical reserve bypasses fresh qualification');
    h.playFor(57000, reserve, reserve);
    assert.equal(h.status().recovery.reference, natural);
    assert.equal(h.status().recovery.building.active, reserve < 5, 'Noncritical replacement retains emergency persistence');
    h.playFor(15000, reserve, reserve);
    assert.equal(h.status().recovery.reference, natural);
    assert.equal(h.status().recovery.acquiredReference, natural);
    h.playFor(65000, reserve, reserve);
    assert.equal(h.status().recovery.building.active, true);
    assert.equal(h.status().recovery.reference, natural);
  }
});

test('gradual building emergency takes over ordinary recovery after one sustained low minute', async () => {
  const h = await buildingHarness(-100, -200);
  h.playFor(305000, 10, 10); h.playFor(400000, 30, 30);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 200) < 1e-6, 'The initial build does not refine');
  assert.equal(h.status().recovery.reference, 30);
  h.playFor(305000, 27, 27);
  assert.equal(h.status().recovery.mode, 'recovery');
  assert.equal(h.status().recovery.building.active, false);
  assert.equal(h.status().recovery.refinementPending, false);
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
  assert.equal(h.status().actual, .9998);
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

test('surplus release earns 48h support, caps graduated requests and never speeds above normal', async () => {
  for (const [remaining, baseline, requested] of [
    [5, -400, 0], [5.01, -400, 25], [49.99, -400, 25], [80, -400, 25],
    [99.99, -400, 25], [100, -400, 50], [175, -400, 75], [200, -400, 100],
    [399.99, -400, 175], [400, -400, 200], [800, -400, 200], [400, -10, 200]
  ]) {
    const expected = Math.min(25, requested, -baseline);
    const h = await patientHarness(remaining, baseline);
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
      assert.equal(decision.requestedStepPpm, requested);
      assert.equal(decision.policyStepPpm, 25);
      assert.equal(decision.policyLimited, requested > 25);
      assert.ok(decision.supportedHours >= 42);
      assert.ok(decision.halfHours.every(hours => hours >= 20));
      assert.ok(Math.abs(decision.appliedStepPpm - expected) < 1e-6);
      const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
      assert.equal(report.events.filter(e => e.type === 'reserve-surplus-released').length, 1);
    } else assert.equal(r.surplus.reason, 'not-growing');
  }
});

test('surplus headroom is fresh Reserve low, retains earlier support and leaves recovery available', async () => {
  const h = await patientHarness();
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
    const h = await patientHarness();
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
  const h = await patientHarness();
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
    const h = await patientHarness();
    if (scenario === 'cycle') {
      h.run(`window.savedEstimate = reserveView.estimate;
        window.balanceStart = performance.now();
        reserveView.estimate = () => {
          const ppm = Math.sin((performance.now() - window.balanceStart) / 86400000 * Math.PI * 2) * 100
            + (Math.floor(performance.now() / 60000) % 2 ? 40 : -40);
          return { ...window.savedEstimate('amber'), remainingCorrectionPpm: ppm,
            nominalRate: 1 + (-400 + ppm) / 1e6 };
        }`);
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
  const h = await patientHarness(400);
  let reserve = 350;
  const releases = new Map();
  for (let hour = 0; hour < 7 * 24; hour++) {
    reserve += (h.status().recovery.baselinePpm * -1) * .0036;
    h.playFor(HOUR, reserve, reserve);
    const q = h.status().recovery.lastSurplusRelease;
    if (q) releases.set(q.ms, q);
  }
  assert.deepEqual([...releases.values()].map(q => q.requestedStepPpm), [200, 175, 175]);
  assert.deepEqual([...releases.values()].map(q => Math.round(q.appliedStepPpm)), [25, 25, 25]);
  const decisions = [...releases.values()];
  for (let i = 1; i < decisions.length; i++) assert.ok(decisions[i].ms - decisions[i - 1].ms > 48 * HOUR);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 325) < 1e-6);
});

test('console averaging changes the shared window without changing playback or reserve ownership', async () => {
  const h = harness({ host: 'm.4st.uk' }); await h.start();
  h.run(`window.location = location; state.streamUrl = 'http://localhost/stream';
    document.createElementNS = () => ({ setAttribute() {} });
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

test('building preferences can be configured idle, validate atomically and survive a new controller', () => {
  const h = harness({ buildingPreference: null });
  assert.deepEqual(h.status().buildingPreference, { enabled: true, targetSeconds: 60, emergencyBelowSeconds: 50 });
  assert.equal(h.status().recovery, null);
  h.run('streamRateControl.reserveBuilding(true, { emergencyBelowSeconds: 40 })');
  h.run('streamRateControl.reserveBuilding(false)');
  const before = h.status(), saved = JSON.stringify(h.stored.get('streamReserveBuilding'));
  for (const args of ['true, { targetSeconds: 42 }', 'true, { emergencyBelowSeconds: 58 }',
    'true, { targetSeconds: Infinity }', 'true, { other: 1 }', 'false, {}']) {
    assert.throws(() => h.run(`streamRateControl.reserveBuilding(${args})`), /options|target/);
    assert.deepEqual(h.status(), before);
    assert.equal(JSON.stringify(h.stored.get('streamReserveBuilding')), saved);
  }
  const restored = harness({ buildingPreference: h.stored.get('streamReserveBuilding') });
  assert.deepEqual(restored.status().buildingPreference, { enabled: false, targetSeconds: 60, emergencyBelowSeconds: 40 });
  restored.run('streamRateControl.reserveBuilding()');
  assert.equal(restored.status().buildingPreference.enabled, true);
  assert.equal(restored.status().phase, 'off');
  assert.equal(h.writes.length + restored.writes.length, 0);
  assert.equal(h.players.length + restored.players.length, 0);
  assert.equal(h.timers.size + restored.timers.size, 0);
  for (const buildingPreference of [{ enabled: 'true', targetSeconds: 60, emergencyBelowSeconds: 50 },
    { enabled: false, targetSeconds: 61, emergencyBelowSeconds: 50 }, [], 'bad storage']) {
    assert.deepEqual(harness({ buildingPreference }).status().buildingPreference,
      { enabled: true, targetSeconds: 60, emergencyBelowSeconds: 50 });
  }
});

test('fresh automatic playback builds to sixty seconds while preferences survive idle and station changes', async () => {
  for (const host of ['m.4st.uk', 'p.4st.uk', 't.4st.uk', 'f.4st.uk']) {
    const h = harness({ host, buildingPreference: null, balancePpm: 0 });
    await h.run('streamPlay("http://localhost/stream", "synthetic")');
    h.playFor(50000, 40, 40);
    assert.equal(h.status().recovery.building.active, false);
    assert.equal(h.status().actual, 1);
    h.playFor(20000, 40, 40);
    assert.equal(h.status().recovery.building.active, true);
    assert.equal(h.status().recovery.building.targetSeconds, 60);
    assert.equal(h.status().recovery.building.emergencyBelowSeconds, 50);
    h.playFor(300000, 40, 40);
    assert.equal(h.status().actual, .99);
    h.playFor(400000, 60, 60);
    assert.equal(h.status().recovery.building.active, false);
    assert.equal(h.status().actual, 1);
    assert.equal(h.status().recovery.reference, 60);
    await h.stop();
    const writes = h.writes.length;
    h.advance(300000);
    assert.equal(h.writes.length, writes);
    h.run('streamRateControl.reserveBuilding(true, { emergencyBelowSeconds: 40 })');
    assert.equal(h.writes.length, writes, 'Paused configuration cannot actuate playback');
    h.run('streamRateControl.reserveBuilding(false)');
    await h.run('streamPlay("http://localhost/other", "different station")'); h.playFor(70000, 10, 10);
    assert.equal(h.status().recovery.building.enabled, false);
    assert.equal(h.status().recovery.building.active, false);
    assert.equal(h.status().recovery.acquiredReference, 10);
    assert.equal(h.status().recovery.baselinePpm, 0);
    assert.equal(h.status().buildingPreference.targetSeconds, 60);
    assert.equal(h.status().buildingPreference.emergencyBelowSeconds, 40);
  }
});

test('critical reserve starts building on the next tick without reference or estimate qualification', async () => {
  for (const measurement of ['current', 'low']) {
    const h = harness({ host: 'm.4st.uk', buildingPreference: null, balancePpm: null });
    await h.run('streamPlay("http://localhost/stream", "synthetic")');
    h.playFor(5000, 5, 5);
    assert.equal(h.status().recovery.building.active, false, 'Equality is not critical');
    assert.equal(h.status().recovery.reference, null);
    const before = h.status().actual;
    // A brief append low must survive replenishment before the next tick.
    if (measurement === 'low') h.append(4.999);
    h.playFor(1000, measurement === 'current' ? 4.999 : 12, 5);
    const started = h.status();
    assert.equal(started.recovery.building.active, true, measurement);
    assert.equal(started.recovery.building.reason, 'critical-reserve');
    assert.equal(started.recovery.reference, null, 'Urgency cannot manufacture a reference');
    assert.equal(started.target, .99);
    assert.ok(Math.abs(before - started.actual - .01 / 300) < 1e-12, 'Only one bounded slew step');
    assert.equal(h.run('streamRateControl.report().events.find(e => e.type === "reserve-building-critical").reserveSource'), measurement);
    const attempt = started.recovery.building.startedAt;
    h.playFor(310000, 4.999, 4.999);
    assert.equal(h.status().actual, .99);
    assert.equal(h.status().recovery.mode, 'baseline');
    assert.equal(h.status().recovery.building.startedAt, attempt);
    assert.equal(h.run('streamRateControl.report().events.filter(e => e.type === "reserve-building-critical").length'), 1);
    h.playFor(400000, 60, 60);
    assert.equal(h.status().recovery.building.active, false);
    assert.equal(h.status().actual, 1);
    assert.equal(h.status().recovery.reference, 60);
    assert.equal(h.status().recovery.protectedReference, 60);
    assert.equal(h.status().recovery.baselinePpm, 0);
    assert.equal(h.players.length, 1);
    h.playFor(10000, 60, 60);
    assert.equal(h.status().recovery.building.active, false, 'Consumed low cannot restart a completed attempt');
  }
});

test('critical reserve displaces a recovery ramp and reverses withdrawal without restarting an attempt', async () => {
  const h = harness({ host: 'm.4st.uk', balancePpm: null,
    buildingPreference: { enabled: false, targetSeconds: 60, emergencyBelowSeconds: 50 } });
  await h.run('streamPlay("http://localhost/stream", "synthetic")');
  h.playFor(70000, 60, 60); h.playFor(310000, 55, 55);
  assert.equal(h.status().recovery.mode, 'recovery');
  assert.notEqual(h.status().actual, h.status().target);
  h.run('streamRateControl.reserveBuilding(true)');
  h.playFor(2000, 55, 55);
  const before = h.status().actual;
  h.append(4.99); h.playFor(1000, 55, 55);
  assert.equal(h.status().target, .99);
  assert.equal(h.status().recovery.mode, 'baseline');
  assert.ok(Math.abs(before - h.status().actual - .01 / 300) < 1e-12);
  const attempt = h.status().recovery.building.startedAt;
  h.playFor(310000, 55, 55); h.playFor(60000, 60, 60);
  assert.equal(h.status().recovery.building.phase, 'returning');
  const withdrawing = h.status().actual;
  h.playFor(1000, 4.99, 4.99);
  assert.equal(h.status().recovery.building.phase, 'building');
  assert.equal(h.status().recovery.building.startedAt, attempt);
  assert.equal(h.status().target, .99);
  assert.ok(h.status().actual < withdrawing, 'No further speed-up before urgent reversal');
  h.run('streamRateControl.reserveBuilding(false)');
  const optedOut = h.status().actual;
  h.playFor(10000, 4.99, 4.99);
  assert.equal(h.status().recovery.building.aborted, true);
  assert.ok(h.status().actual > optedOut, 'Explicit abort retains its controlled handback');
});

test('critical reserve rejects invalid, consumed and interrupted observations and requires a moving clock', async () => {
  for (const fault of ['source', 'rate', 'stale', 'future', 'negative', 'invalid', 'duplicate',
    'waiting', 'paused', 'stalled', 'missing', 'disable', 'recovery-off', 'normal', 'manual', 'backend', 'pitch', 'late']) {
    const h = harness({ host: 'm.4st.uk', buildingPreference: null });
    await h.run('streamPlay("http://localhost/stream", "synthetic")'); h.playFor(5000, 60, 60);
    const now = h.run('performance.now()');
    const overrides = { source: { source: 'abandoned' }, rate: { rate: .999 }, stale: { ms: now - 16000 },
      future: { ms: now + 1 }, negative: { reserve: -1 }, invalid: { reserve: NaN } };
    if (fault === 'duplicate') h.append(8);
    h.append(4.99, overrides[fault]);
    if (fault === 'waiting') h.event('waiting');
    if (fault === 'paused') h.aud.paused = true;
    if (fault === 'pitch') h.aud.preservesPitch = true;
    if (fault === 'disable') h.run('streamRateControl.reserveBuilding(false)');
    if (fault === 'recovery-off') h.run('streamRateControl.recovery(false)');
    if (fault === 'normal') h.run('streamRateControl.normal()');
    if (fault === 'manual') h.run('streamRateControl.correct(-50)');
    if (fault === 'backend') h.players[0].playbackMethod = 'webaudio';
    if (fault === 'stalled') h.advance(1000);
    else if (fault === 'late') { h.aud.currentTime += 20; h.advance(20000, true); }
    else h.playFor(1000, fault === 'missing' ? null : 60);
    assert.equal(h.status().recovery.building.active, false, fault);
    h.aud.paused = false; h.aud.preservesPitch = false;
    h.playFor(3000, 60, 60);
    assert.equal(h.status().recovery.building.active, false, `${fault}: rejected low cannot reappear later`);
  }
  const h = harness({ host: 'm.4st.uk', buildingPreference: null });
  await h.run('streamPlay("http://localhost/stream", "synthetic")'); h.playFor(5000, 60, 60);
  h.append(4.99);
  await h.stop(); await h.run('streamPlay("http://localhost/other", "other")'); h.playFor(5000, 60, 60);
  assert.equal(h.status().recovery.building.active, false, 'Station change cannot carry a critical crossing');
  h.playFor(1000, 4.99, 4.99);
  const before = h.status().actual;
  h.aud.currentTime += 20; h.advance(20000, true);
  assert.ok(Math.abs(h.status().actual - before) <= .01 / 300 + 1e-12, 'Late callback gets at most one slew step');
});

test('configured forty and default fifty thresholds require a fresh healthy minute before replacing recovery', async () => {
  for (const threshold of [40, 50]) {
    const h = harness({ host: 'm.4st.uk', buildingPreference: null, balancePpm: 0 });
    if (threshold === 40) h.run('streamRateControl.reserveBuilding(true, { emergencyBelowSeconds: 40 })');
    await h.run('streamPlay("http://localhost/stream", "synthetic")'); h.playFor(70000, 65, 65);
    assert.equal(h.status().recovery.building.active, false); // Natural burst needs no early build.
    h.playFor(320000, 56, 56);
    assert.equal(h.status().recovery.mode, 'recovery');
    h.playFor(65000, threshold, threshold);
    assert.equal(h.status().recovery.building.active, false);
    h.playFor(55000, threshold - .001, threshold - .001);
    assert.equal(h.status().recovery.building.active, false);
    h.event('waiting'); h.playFor(55000, threshold - .001, threshold - .001);
    assert.equal(h.status().recovery.building.active, false, 'Interruption cannot supply persistence credit');
    h.playFor(15000, threshold - .001, threshold - .001);
    assert.equal(h.status().recovery.building.active, true);
    assert.equal(h.status().recovery.mode, 'baseline');
    const actual = h.status().actual;
    h.run('streamRateControl.reserveBuilding(false)');
    assert.equal(h.status().actual, actual);
    h.playFor(400000, 65, 65);
    assert.equal(h.status().recovery.building.active, false);
    assert.equal(h.status().buildingPreference.enabled, false);
  }
});

test('only m/p/t/f automatically enable recovery and refinement; unsupported playback stays untouched', async () => {
  for (const host of ['m.4st.uk', 'p.4st.uk', 't.4st.uk', 'f.4st.uk', 'mixes.4st.uk', 'player.4st.uk', 'localhost', 'm.4st.uk.invalid', 'f.4st.uk.invalid']) {
    const h = harness({ host, buildingPreference: null });
    h.document.hidden = true; // Timely background playback must qualify too.
    await h.run('streamPlay("http://localhost/stream", "synthetic")'); h.playFor(50000, 10);
    const automatic = ['m.4st.uk', 'p.4st.uk', 't.4st.uk', 'f.4st.uk'].includes(host);
    assert.equal(h.status().automatic, automatic, host);
    assert.equal(h.status().phase, automatic ? 'active' : 'off', host);
    assert.equal(h.aud.playbackRate, 1);
    if (automatic) {
      assert.equal(h.status().recovery.enabled, true);
      assert.equal(h.status().recovery.refinementEnabled, true);
      assert.equal(h.status().recovery.building.enabled, true);
      h.playFor(305000, 7); h.playFor(110000, 7); h.playFor(150000, 10.25);
      assert.equal(h.status().recovery.baselinePpm, 0); // Too short to establish settling.
    } else assert.equal(h.status().recovery, null);
  }
  for (const backend of ['webaudio', 'html5']) {
    const h = harness({ host: 'm.4st.uk', backend, buildingPreference: null });
    await h.run('streamPlay("http://localhost/stream", "synthetic")'); h.playFor(70000, 10);
    assert.equal(h.status().recovery, null); assert.equal(h.aud.playbackRate, 1);
  }
});

test('automatic startup respects explicit disable and manual overrides across restarts and station changes', async () => {
  for (const command of ['disable()', 'normal()', 'recovery(false)', 'correct(-25)']) {
    const h = harness({ host: 'm.4st.uk', buildingPreference: null });
    await h.run('streamPlay("http://localhost/stream", "synthetic")'); h.playFor(50000, 10);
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
    // Earn the final five minutes under pending low-reserve entry so the
    // independent thirty-minute opportunity cannot adjust this sizing fixture.
    h.playFor(25 * 60000, 10, 10);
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
      const provider = reserveView.estimate;
      reserveView.estimate = (...args) => {
        const basis = { ...provider(...args) };
        switch (${JSON.stringify(fault)}) {
          case 'unavailable': basis.available = false; break;
          case 'support': basis.observedMinutes = 29.999; break;
          case 'held': basis.sampleMs = Math.floor(performance.now() / 240000) * 240000; break;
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
    h.playFor(fault === 'early' ? 70000 : 25 * 60000, 10, 10);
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
  h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(25 * 60000, 10, 10);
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
    h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(25 * 60000, 10, 10);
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
  assert.equal(h.status().recovery.baselinePpm, 0, 'Completion does not learn');
  h.playFor(120000, 12, 10);
  const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
  assert.equal(report.events.filter(e => e.type === 'reserve-baseline-refined').length, 0);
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

test('changing the averaging window discards old settling but not recovery', async () => {
  for (const unavailable of [false, true]) {
    const h = await refinementHarness(-200, 0);
    h.playFor(70000, 10, 10); nextRefinement(h, 7);
    const reference = h.status().recovery.reference;
    h.run(`window.refinementInput = { windowMinutes: 240, available: ${!unavailable}, supportedGap: ${unavailable} }`);
    h.playFor(5000, 7);
    assert.equal(h.status().recovery.mode, 'recovery');
    assert.equal(h.status().recovery.reference, reference);
    h.playFor(150000, 10); nextRefinement(h);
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

test('settling requires thirty-minute support and at most 50ppm spread; early instability expires', async () => {
  for (const [spread, observed, expected] of [[50, 30, 50],
    [50.001, 45, 0], [0, 29.999, 0], [0, 30, 50]]) {
    const h = await refinementHarness(-120, 0);
    h.run(`{
      const provider = reserveView.estimate;
      reserveView.estimate = (...args) => {
        const basis = provider(...args);
        const variation = Math.floor(performance.now() / 60000) % 2 ? ${spread / 2} : ${-spread / 2};
        return { ...basis, observedMinutes: ${observed}, remainingCorrectionPpm: -120 + variation };
      };
    }`);
    nextRefinement(h); assert.equal(h.status().recovery.baselinePpm, 0);
    nextRefinement(h);
    assert.ok(Math.abs(h.status().recovery.baselinePpm + expected) < 1e-6, `${spread}/${observed}`);
    assert.equal(h.status().recovery.mode, 'baseline');
  }
  const h = await refinementHarness(-100, 0);
  h.run(`{
    const provider = reserveView.estimate, at = performance.now();
    reserveView.estimate = (...args) => ({ ...provider(...args),
      remainingCorrectionPpm: performance.now() - at < 60000 ? -800 : -100 });
  }`);
  nextRefinement(h); nextRefinement(h);
  assert.equal(h.status().recovery.refinementQualification.reason, 'estimate-unstable');
  nextRefinement(h);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 50) < 1e-6);
});

test('scheduled refinement preserves supported gaps but cannot borrow missing or held evidence', async () => {
  for (const kind of ['supported', 'isolated-return', 'unknown', 'at-completion', 'held', 'repeated', 'expired']) {
    const h = await refinementHarness(-200, 0);
    h.run(`{
      const provider = reserveView.estimate;
      globalThis.gap = false; globalThis.heldSample = null;
      reserveView.estimate = (...args) => {
        const basis = { ...provider(...args), continuity: 1, section: gap ? 2 : 3 };
        if (heldSample !== null) basis.sampleMs = heldSample;
        return gap ? { ...basis, available: false, supportedGap: ${kind !== 'unknown'}, reason: 'Analysis gap' } : basis;
      };
    }`);
    h.run('window.refinementInput = { observedMinutes: 29 }');
    nextRefinement(h); nextRefinement(h);
    h.run('window.refinementInput = {}');
    if (kind === 'held') {
      h.run('heldSample = performance.now() - 180000');
    } else if (kind === 'repeated') {
      for (let i = 0; i < 4; i++) {
        h.run('gap = true'); h.playFor(120000, 10, 10);
        h.run('gap = false'); h.playFor(60000, 10, 10);
      }
    } else {
      h.run('gap = true');
      if (kind === 'expired') { nextRefinement(h); nextRefinement(h); }
      else h.playFor(kind === 'isolated-return' ? 895000 : 180000, 10, 10);
      if (kind !== 'at-completion') h.run('gap = false');
    }
    nextRefinement(h);
    const q = h.status().recovery.refinementQualification;
    assert.equal(q.applied, kind === 'supported', `${kind}: ${JSON.stringify(q)}`);
    assert.equal(q.decisionSource, 'scheduled');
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
  // Quantized advancing observations leave an unconfirmed tail. The boundary
  // anchor may supply clipped support, but neither tail nor old ppm is borrowed.
  for (const phase of [0, 15000, 30000, 45000]) {
    const h = await refinementHarness(-200, 0);
    h.run(`{
      const provider = reserveView.estimate, origin = performance.now();
      reserveView.estimate = (...args) => ({ ...provider(...args),
        observedMinutes: window.evidenceReady ? 45 : 29,
        sampleMs: Math.floor((performance.now() + ${phase}) / 75000) * 75000 - ${phase} - 180000,
        remainingCorrectionPpm: performance.now() - origin < 900000 ? -800 : -200 });
    }`);
    nextRefinement(h); nextRefinement(h);
    h.run('window.evidenceReady = true');
    const q = nextRefinement(h).refinementQualification;
    assert.equal(q.applied, q.envelopeMinutes >= 29, JSON.stringify(q));
    assert.equal(q.decisionSource, 'scheduled');
    assert.equal(q.spreadPpm, 0, 'Out-of-window anchor cannot veto settled evidence');
    assert.ok(q.supportedMinutes >= 28.5 && q.supportedMinutes < 30);
    assert.equal(q.envelopeMinutes, q.supportedMinutes);
    if (q.applied && q.supportedMinutes > q.settlingMinutes) clipped++;
  }
  assert.ok(clipped, 'At least one phase needs the preceding interval rather than the old record span');
});

test('real fast-growth evidence survives builder handback for an independent scheduled decision', async () => {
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
    const completed = h.status();
    assert.equal(completed.recovery.building.active, false);
    assert.equal(completed.recovery.baselinePpm, 0);
    assert.equal(completed.actual, 1);
    const q = nextRefinement(h, 40).refinementQualification;
    assert.equal(q.decisionSource, 'scheduled');
    assert.equal(q.applied, !unstable, JSON.stringify(q));
    assert.ok(q.supportedMinutes >= 23 && q.envelopeMinutes >= 29);
    if (unstable) {
      assert.equal(q.reason, 'estimate-unstable');
      assert.equal(h.status().recovery.baselinePpm, 0);
    } else {
      assert.equal(q.requestedStepPpm, 200);
      assert.ok(Math.abs(h.status().recovery.baselinePpm + 200) < 1e-6);
      assert.equal(h.status().target, .9998);
    }
    assert.equal(h.run('streamRateControl.report().events.filter(e => e.type === "reserve-baseline-refined").length'), unstable ? 0 : 1);
  }
});

test('confirmed short omissions in a real analyser preserve scheduled refinement support', async () => {
  const h = await recoveryHarness(0);
  h.run(`{
    const analysis = new ReserveAnalysis();
    let last = -Infinity;
    reserveView.estimate = () => {
      const now = performance.now(), t = now / 1000;
      if (now - last >= 5000) {
        const dip = t >= 1000 && t % 300 >= 100 && t % 300 < 125;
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
  h.playFor(120000, 10.25);
  assert.equal(h.status().recovery.baselinePpm, 0);
  const q = nextRefinement(h, 10.25).refinementQualification;
  assert.equal(q.applied, true, JSON.stringify(q));
  assert.equal(q.requestedStepPpm, 100);
  assert.equal(q.decisionSource, 'scheduled');
  assert.ok(q.supportedGaps > 0);
  assert.ok(q.supportedMinutes >= 23 && q.envelopeMinutes >= 29);
  assert.ok(Math.abs(h.status().recovery.baselinePpm + 100) < 1e-6);
});

test('supported duration excludes the entire unavailable interval on both sides of the 23-minute boundary', async () => {
  for (const [gapMinutes, approved] of [[5, true], [7, false]]) {
    const h = await refinementHarness(-200, 0);
    h.run('window.refinementInput = { observedMinutes: 29 }');
    nextRefinement(h); nextRefinement(h);
    h.run('window.refinementInput = { available: false, supportedGap: true }');
    h.playFor(gapMinutes * 60000, 10, 10);
    h.run('window.refinementInput = {}'); nextRefinement(h);
    const q = h.status().recovery.refinementQualification;
    assert.equal(q.applied, approved, JSON.stringify(q));
    assert.equal(q.decisionSource, 'scheduled');
    assert.ok(q.envelopeMinutes >= 29);
    assert.equal(q.supportedMinutes >= 23, approved);
    assert.ok(q.supportedMinutes <= 30 - gapMinutes);
  }
});

test('independent refinement checks every fifteen minutes without backlog after a late callback', async () => {
  const h = await refinementHarness(-200, 0);
  const first = h.status().recovery.refinement.nextCheckMs;
  h.playFor(first - h.run('performance.now()') - 1000, 10, 10);
  assert.equal(h.status().recovery.refinementQualification, null);
  h.playFor(1000, 10, 10);
  assert.equal(h.status().recovery.refinementQualification.ms, first);
  assert.equal(h.status().recovery.refinement.nextCheckMs, first + 900000);
  h.aud.currentTime += 2700;
  h.advance(2700000, true);
  const now = h.run('performance.now()');
  const r = h.status().recovery;
  assert.equal(r.refinementQualification.ms, now);
  assert.equal(r.refinement.nextCheckMs, now + 900000);
  assert.equal(r.refinement.lastSettledMs, null);
  assert.equal(r.baselinePpm, 0);
  assert.equal(h.run('window.refinementEvents.length'), 0);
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
    h.playFor(120000, 10); nextRefinement(h);
    const completed = h.status().recovery;
    assert.equal(completed.mode, 'baseline'); assert.equal(completed.baselinePpm, 0, fault);
    assert.equal(completed.refinementQualification.reason, fault === 'unavailable'
      ? 'estimate-unavailable' : 'insufficient-settling-support', fault);
    assert.equal(h.status().recovery.baselinePpm, 0, fault);
  }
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
    assert.equal(h.status().recovery.refinementPending, false);
    assert.equal(h.status().recovery.baselinePpm, 0);
    assert.equal(h.status().recovery.reference, 12, 'Replacement must earn its own reference');
    if (resumed) { h.run('missing = false'); h.playFor(60000, 7); }
    h.playFor(40000, 13);
    assert.equal(h.status().recovery.baselinePpm, 0, 'Completion cannot apply cached evidence');
    h.playFor(120000, 13);
    const q = nextRefinement(h, 13).refinementQualification;
    assert.equal(q.applied, supported && resumed && balancePpm === -200, JSON.stringify(q));
    if (supported && resumed) {
      assert.ok(q.supportedGaps > 0);
      assert.equal(q.requestedStepPpm, balancePpm === -200 ? 100 : 0);
    } else assert.equal(q.reason, resumed ? 'insufficient-settling-support' : 'estimate-unavailable');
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
    assert.equal(h.status().recovery.refinementPending, false, interruption);
    h.playFor(25000, 10);
    assert.equal(h.status().recovery.mode, 'recovery', interruption);
    assert.equal(h.status().recovery.baselinePpm, 0, interruption);
    h.playFor(150000, 10);
    assert.equal(h.status().recovery.baselinePpm, 0, interruption);
    assert.equal(h.status().recovery.refinementPending, false, interruption);
    assert.equal(h.run('streamRateControl.report().events.some(e => e.type === "reserve-baseline-refined")'), false);
    // A later uninterrupted recovery can earn support; no deferred catch-up.
    h.playFor(305000, 7); h.playFor(2000000, 7); h.playFor(150000, 10);
    nextRefinement(h);
    assert.ok(Math.abs(h.status().recovery.baselinePpm + 50) < 1e-6, interruption);
    const report = JSON.parse(h.run('JSON.stringify(streamRateControl.report())'));
    assert.equal(report.events.filter(e => e.type === 'reserve-baseline-refined').length, 1, interruption);
  }
});

test('explicit cancellation cannot earn refinement; mid-recovery opt-in waits for an independent check', async () => {
  for (const interruption of ['manual', 'opt-out', 'normal', 'disable', 'recovery-off', 'station']) {
    const h = await recoveryHarness(0);
    h.run('streamRateControl.recovery(true, { refine: true })'); h.playFor(66000, 10);
    h.playFor(305000, 7); h.playFor(110000, 7);
    assert.equal(h.status().recovery.refinementPending, false);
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
  nextRefinement(h);
  assert(Math.abs(h.status().recovery.baselinePpm + 50) < 1e-6);
});

for (const deficit of [100, 200]) test(`independent refinement settles a synthetic ${deficit}ppm deficit before ordinary recovery`, async () => {
  const h = await recoveryHarness(0, { balancePpm: -deficit }); h.run('streamRateControl.recovery(true, { refine: true })');
  let end = 18, minimum = 18;
  const entries = [], learned = []; let firstLearned = null;
  h.aud.buffered = { length: 1, start: () => 0, end: () => end };
  for (let second = 1; second <= 96 * 3600; second++) {
    h.aud.currentTime += h.aud.playbackRate; end += 1 - deficit / 1e6;
    minimum = Math.min(minimum, end - h.aud.currentTime);
    const before = h.status().recovery; h.advance(1000);
    const after = h.status().recovery;
    if (before.mode === 'baseline' && after.mode === 'recovery') entries.push(second);
    if (after.baselinePpm !== before.baselinePpm) { firstLearned ??= second; learned.push(Math.round(after.baselinePpm)); }
  }
  assert(entries.length >= 3); // A tolerated 25ppm residual still needs occasional recovery.
  assert.ok(firstLearned < entries[0], 'Refinement does not require a completed recovery');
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
  assert.equal(h.status().recovery.baselinePpm, 0, 'Hidden completion is not a refinement opportunity');
  h.playFor(120000, 10.25); nextRefinement(h, 10.25);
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
    assert.equal(h.status().recovery.refinementPending, false);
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
  // Isolate recovery from playlist discovery, as in the browser recovery fixture.
  await h.run(`fetchPlaylist = async () => [{ url: 'http://station/live' }];
    setCurrentStream('http://c2/?url=http%3A%2F%2Fstation%2Flive', 'Station', 'http://station/list.pls');
    streamPlay(state.streamUrl, state.streamDisplayText);`);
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
  // Established recovery immediately tries an available alternative. The mock
  // player lacks switchEndpoint(), so this uses the replacement-player fallback.
  h.run('streamHttpFailure(401, 1)'); await h.flush();
  assert.equal(h.players.length, 3);
  assert.equal(h.players[2].url, h.players[0].url, 'Recovery from US tries C2 before home');
  assert.equal(h.players[2].options.bufferLength, 2, 'Established playback earns a shorter replacement wait');
  assert.equal(h.milestones.some(e => e.phase === 'http-retry-scheduled'), false);
  assert.equal(h.milestones.find(e => e.phase === 'http-proxy-fallback').retryCount, 1);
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
