// stream-player.js - IcecastMetadataPlayer wrapper for stream playback
// Dependencies: core.js (aud, state), player.js (updatePlayPauseBtn, updateTimeDisplay)

// Wrap fetch so that live audio streams (no Content-Length) error on clean close
// instead of ending silently. This triggers IcecastMetadataPlayer's internal
// retry with seamless CRC32/PCM sync, surviving proxy timeouts (e.g. Cloud Run 60min).
const _originalFetch = window.fetch;
let _arrivalRequest = 0;
let streamHttpFailure = null;
let streamHeaderWait = null;
let streamRequestWait = null;
let streamRecoveryAllowed = null;
let streamHttpRecovering = false;
playbackDiagnostics.arrivalProducer?.('fetch', 1);
window.fetch = async function(...args) {
  const attempt = playbackDiagnostics.requestAttempt(args[0]);
  const requestUrl = args[0] instanceof Request ? args[0].url : String(args[0]);
  const directRequest = attempt !== undefined && typeof state !== 'undefined'
    && (state.streamRoute?.mode === 'direct' || state.streamRoute?.mode === 'ordered'
      && state.streamRoute.routes.some(route => route.mode === 'direct' && route.url === requestUrl));
  const requestSignal = args[1]?.signal ?? (args[0] instanceof Request ? args[0].signal : null);
  // Capture the owner at request start: a late response must not act on a
  // replacement decoder, even when it belongs to the same listening attempt.
  const httpFailure = streamHttpFailure;
  const requestWait = attempt !== undefined ? streamRequestWait : null;
  const recoveryAllowed = attempt !== undefined && attempt === playbackDiagnostics.attempt ? streamRecoveryAllowed : null;
  const checkRecovery = () => {
    if (requestSignal?.aborted || recoveryAllowed && !recoveryAllowed()) throw new DOMException('Recovery expired or cancelled', 'AbortError');
  };
  checkRecovery();
  if (requestWait) {
    await requestWait(requestSignal, attempt);
    checkRecovery();
  }
  const requestId = attempt === undefined ? undefined : playbackDiagnostics.connectionRequest?.(attempt, args[0]);
  const cancelled = () => playbackDiagnostics.connectionEvent?.(requestId, 'cancelled');
  if (requestId !== undefined) requestSignal?.addEventListener('abort', cancelled, { once: true });
  if (attempt !== undefined) playbackDiagnostics.milestone('fetch-start', { attempt });
  const controller = attempt !== undefined && streamHeaderWait ? new AbortController() : null;
  let finishHeaderWait;
  if (controller) {
    const signal = args[1]?.signal ?? (args[0] instanceof Request ? args[0].signal : null);
    args[1] = { ...args[1], signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal };
    finishHeaderWait = streamHeaderWait(controller, args[1].signal, attempt, requestId);
  }
  let response;
  try {
    response = await _originalFetch.apply(this, args);
  } catch (error) {
    requestSignal?.removeEventListener('abort', cancelled);
    playbackDiagnostics.connectionEvent?.(requestId, error?.name === 'AbortError' ? 'cancelled' : 'network-error');
    if (attempt !== undefined) playbackDiagnostics.milestone('fetch-error', { attempt });
    throw error;
  } finally {
    finishHeaderWait?.();
  }
  if (directRequest && response.url && new URL(response.url).protocol !== 'https:') {
    response.body?.cancel().catch(() => {});
    throw new TypeError('Direct stream redirected to a non-HTTPS URL');
  }
  playbackDiagnostics.connectionEvent?.(requestId, 'headers', { status: response.status });
  try { checkRecovery(); } catch (error) {
    playbackDiagnostics.connectionEvent?.(requestId, 'cancelled');
    response.body?.cancel().catch(() => {});
    throw error;
  }
  if (attempt !== undefined && response.status >= 400 && response.status <= 599) {
    playbackDiagnostics.connectionEvent?.(requestId, 'http-error');
    playbackDiagnostics.problem('http-error', {
      attempt, category: 'http', httpStatus: response.status,
      source: args[0] instanceof Request ? args[0].url : String(args[0])
    });
  }
  const contentType = response.headers.get('Content-Type') || '';
  const ct = contentType.split(';')[0].trim().toLowerCase();
  if (attempt !== undefined) playbackDiagnostics.milestone('fetch-headers', {
    attempt, httpStatus: response.status, mediaType: ct
  });
  if (attempt !== undefined && response.status >= 400 && response.status <= 599) httpFailure?.(response.status, attempt);
  // PLS/M3U playlists also use audio/* types, but their normal EOF must remain
  // readable by fetchPlaylist(), not become a synthetic stream failure.
  const isPlaylist = ct.includes('scpls') || ct.includes('mpegurl');
  const arrivalRequest = attempt !== undefined && ct.startsWith('audio/') && !isPlaylist ? requestId ?? ++_arrivalRequest : undefined;
  if (arrivalRequest !== undefined) playbackDiagnostics.arrival?.('headers', { request: arrivalRequest, attempt });
  let headers = response.headers;
  let body = response.body;
  const failOnClose = ct.startsWith('audio/') && !isPlaylist && !response.headers.get('Content-Length');
  if (ct.startsWith('audio/') && !isPlaylist) {
    // Preserve quoted parameter values (including semicolons). Only charset is
    // irrelevant to binary audio; the player requires quoted codec values.
    const normalized = contentType.match(/(?:[^;"]|"(?:\\.|[^"\\])*")+/g)
      .filter(part => !/^\s*charset\s*=/i.test(part))
      .map(part => part.replace(/^\s*codecs\s*=\s*(.+?)\s*$/i,
        (_, value) => ` codecs=${value.startsWith('"') ? value : `"${value}"`}`))
      .join(';');
    if (normalized !== contentType) {
      headers = new Headers(response.headers);
      headers.set('Content-Type', normalized);
    }
  }
  if (body && (failOnClose || attempt !== undefined)) {
    let firstByte = true;
    body = body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        // Error/playlist bodies retain ordinary fetch semantics for callers;
        // only successful programme audio can revive a pending decoder.
        if (response.ok && ct.startsWith('audio/') && !isPlaylist) checkRecovery();
        if (arrivalRequest !== undefined && chunk.byteLength) playbackDiagnostics.arrival?.('bytes', {
          request: arrivalRequest, attempt, count: chunk.byteLength
        });
        if (firstByte && chunk.byteLength) {
          firstByte = false;
          if (attempt !== undefined) playbackDiagnostics.milestone('fetch-first-byte', { attempt, httpStatus: response.status });
        }
        controller.enqueue(chunk);
      },
      // Finite responses and playlists must still finish normally.
      flush() {
        requestSignal?.removeEventListener('abort', cancelled);
        playbackDiagnostics.connectionEvent?.(requestId, 'eof');
        if (failOnClose) throw new Error('network error');
      },
    }));
  }
  if (headers !== response.headers || body !== response.body) {
    response = new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  // Numeric identity only; do not clone/tee/read ahead to observe arrival.
  if (arrivalRequest !== undefined) Object.defineProperty(response, Symbol.for('mix.streamArrivalRequest'), { value: arrivalRequest });
  return response;
};

let streamPlayer = null;
let streamGeneration = 0;
let streamRecoveryTimer = null;
let streamRecoveryEvents = null;
let streamStopping = Promise.resolve();
let streamPageUnloading = false;
// Test sites automatically start reserve recovery and bounded refinement.
// Other sites retain opt-in console control. See tools/manual-stream-rate/.
const streamRateControl = (() => {
  const LIMIT = 500 / 1e6;
  const RECOVERY_LIMIT = 750 / 1e6;
  const RECOVERY_MARGIN_PPM = 300;
  const SLEW = 4.9 / 1e6;
  const BUILD_LIMIT = 10000 / 1e6;
  const BUILD_SLEW = BUILD_LIMIT / 300;
  const HOUR = 3600000;
  const REFINEMENT_CHECK = 900000;
  const RAPID_REFINEMENT_WAIT = 31 * 60000;
  let phase = 'off', reason = null;
  let player = null, source = null, timer = null;
  let target = 1, lastTick = null;
  let station = null, rememberedRate = 1;
  let automatic = ['m.4st.uk', 'p.4st.uk', 't.4st.uk', 'f.4st.uk'].includes(new URL(location.href).hostname);
  const savedBuilding = storage.getJSON('streamReserveBuilding');
  let buildingPreference = savedBuilding && typeof savedBuilding.enabled === 'boolean' && validBuildingSettings(savedBuilding)
    ? { enabled: savedBuilding.enabled, targetSeconds: savedBuilding.targetSeconds, emergencyBelowSeconds: savedBuilding.emergencyBelowSeconds }
    : { enabled: true, targetSeconds: 60, emergencyBelowSeconds: 50 };
  // Reserve episodes own temporary slowdown; scheduled refinement alone learns
  // the baseline, using the same normalized evidence and the same actuator.
  let recovery = null;
  let sequence = 0;
  const events = [];

  function validBuildingSettings(settings) {
    return Number.isFinite(settings.targetSeconds) && settings.targetSeconds >= 10 && settings.targetSeconds <= 60
      && Number.isFinite(settings.emergencyBelowSeconds) && settings.emergencyBelowSeconds >= 5
      && settings.emergencyBelowSeconds < settings.targetSeconds - 2;
  }
  function entryThreshold(reference) {
    return reference === null ? null : Math.max(5, reference - 2, .75 * reference);
  }
  function completionThreshold(reference) {
    return reference === null ? null : Math.max(10, reference);
  }
  function writeRate(rate) {
    if (aud.playbackRate === rate) return;
    if (recovery && !recovery.building?.active) {
      recovery.appendLow = null; recovery.appendSince = performance.now();
      recovery.low.reserve = null; recovery.low.sampleMs = null;
    }
    aud.playbackRate = rate;
    if (typeof reserveView !== 'undefined') reserveView.rateChange?.();
  }
  function log(type, details = {}) {
    events.push({ sequence: ++sequence, ms: performance.now(), type,
      media: aud.currentTime, actual: aud.playbackRate, target, ...details });
    if (events.length > 512) events.shift();
  }
  function status() {
    return { phase, reason, automatic, actual: aud.playbackRate, defaultRate: aud.defaultPlaybackRate,
      target, rememberedRate, timeOrigin: performance.timeOrigin,
      preservesPitch: aud.preservesPitch, hidden: document.hidden,
      buildingPreference: { ...buildingPreference },
      recovery: recovery && { enabled: recovery.enabled, mode: recovery.mode,
        baselinePpm: (recovery.baseline - 1) * 1e6,
        initialBaselinePpm: (recovery.initialBaseline - 1) * 1e6,
        refinementEnabled: recovery.refine, refinementPending: !!recovery.refinement?.pending,
        refinement: recovery.refinement && {
          nextCheckMs: recovery.refinement.nextCheck,
          lastSettledMs: recovery.refinement.settledAt,
          minimumWaitHours: recovery.refinement.minimumWait / HOUR,
          cooldownRemainingSeconds: Math.max(0, (recovery.refinement.eligibleAt ?? 0) - performance.now()) / 1000,
          blockedReason: recovery.refinement.blockedReason,
          rapid: { ...recovery.refinement.rapid },
          guard: recovery.refinement.guard.qualification ?? null },
        authority: recovery.authority ?? null,
        building: recovery.building ? { ...recovery.building } : { enabled: false, active: false },
        surplus: recovery.surplus?.qualification ?? { reason: !recovery.enabled ? 'recovery-disabled'
          : !recovery.refine ? 'refinement-disabled' : 'collecting-support' },
        lastSurplusRelease: recovery.lastSurplusRelease ?? null,
        refinementQualification: recovery.qualification ?? null,
        learnedPpm: (recovery.baseline - recovery.initialBaseline) * 1e6,
        reference: recovery.reference,
        protectedReference: recovery.protectedReference ?? null,
        acquiredReference: recovery.acquiredReference ?? null,
        entryThreshold: entryThreshold(recovery.reference),
        completionThreshold: completionThreshold(recovery.reference),
        acquiredAt: recovery.acquiredAt, reason: recovery.reason,
        pendingSeconds: recovery.pending === null ? 0 : (performance.now() - recovery.pending) / 1000,
        currentReserve: recovery.reserve ?? null, lastDecisionSource: recovery.lastDecisionSource ?? null,
        low: { reference: recovery.low.reference,
          acquiredReference: recovery.low.acquiredReference ?? null,
          entryThreshold: entryThreshold(recovery.low.reference),
          completionThreshold: completionThreshold(recovery.low.reference),
          acquiredAt: recovery.low.acquiredAt, reason: recovery.low.reason,
          reserve: recovery.low.reserve ?? null,
          ageSeconds: recovery.low.sampleMs == null ? null : (performance.now() - recovery.low.sampleMs) / 1000,
          available: recovery.enabled && phase === 'active' && (aud.playbackRate === target || recovery.building?.active) && recovery.low.referenceSource === source
            && recovery.low.reserve !== null && performance.now() - recovery.low.sampleMs <= 15000,
          pendingSeconds: recovery.low.pending === null ? 0 : (performance.now() - recovery.low.pending) / 1000 } } };
  }
  function clearRecoverySamples(why) {
    recovery.healthySample = false;
    if (recovery.building) {
      recovery.building.emergencyPending = null;
      recovery.building.protectionPending = null;
    }
    for (const channel of [recovery, recovery.low]) {
      channel.candidates = []; channel.pending = null; channel.reason = why;
    }
    recovery.appendLow = null; recovery.appendSince = performance.now();
    recovery.low.reserve = null; recovery.low.sampleMs = null;
    if (recovery.surplus) recovery.surplus.gap = true;
    if (why !== 'rate-ramping') {
      recovery.estimateGap = true;
      recovery.refinement.guard.previous = null;
    }
  }
  function resetRecoveryObservation(why, retain = false) {
    if (!recovery) return;
    cancelBuilding(why);
    if (recovery.building) {
      recovery.building.criticalLow = null;
      recovery.building.criticalClock = null;
    }
    clearRecoverySamples(why); recovery.previous = null;
    recovery.lastSample = null; recovery.reason = why;
    if (!retain) { recovery.estimates = []; recovery.estimate = null; recovery.surplus = null; }
  }
  function observeReserveLow({ detail: observation }) {
    const now = performance.now();
    if (!recovery?.enabled || phase !== 'active' || !valid() || !healthy()
      || observation.source !== source
      || observation.rate !== aud.playbackRate || !Number.isFinite(observation.reserve) || observation.reserve < 0
      || !Number.isFinite(observation.ms) || observation.ms < recovery.appendSince || observation.ms > now
      || now - observation.ms > 15000 || observation.ms <= recovery.lastAppendMs) return;
    recovery.lastAppendMs = observation.ms;
    // Preserve a brief critical crossing until the next actuator tick, including
    // during an ordinary recovery ramp. Routine low sampling keeps its guards.
    if (recovery.building?.enabled && observation.reserve < 5) {
      recovery.building.criticalLow = { reserve: observation.reserve, ms: observation.ms };
    }
    if (aud.playbackRate !== target && !recovery.building?.active) return;
    if (!recovery.appendLow || observation.reserve < recovery.appendLow.reserve) {
      recovery.appendLow = { reserve: observation.reserve, ms: observation.ms };
    }
  }
  function qualifyReserve(channel, reserve, now, previousRate, measurement, allow = true) {
    if (reserve === null) {
      channel.candidates = []; channel.pending = null; channel.reason = 'reserve-unavailable'; return false;
    }
    if (channel.reference === null || channel.referenceSource !== source) {
      channel.reason = 'acquiring-reference';
      if (previousRate !== target && !recovery.building?.active) { channel.candidates = []; return false; }
      channel.candidates.push({ now, reserve });
      if (now - channel.candidates[0].now < 60000) return false;
      if (channel.candidates.length < 10) { channel.candidates = []; return false; }
      const values = channel.candidates.map(sample => sample.reserve).sort((a, b) => a - b);
      const mid = Math.floor(values.length / 2), previousReference = channel.reference;
      channel.reference = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
      // Keep natural reserve separate from the builder's adjustable floor.
      channel.naturalReference = recovery.protectedReference
        ? Math.max(channel.naturalReference ?? 0, channel.reference) : channel.reference;
      channel.acquiredReference = recovery.protectedReference ? channel.acquiredReference ?? channel.reference : channel.reference;
      if (recovery.protectedReference) channel.reference = Math.max(channel.reference, previousReference ?? 0, recovery.protectedReference);
      channel.referenceSource = source;
      channel.acquiredAt = now; channel.candidates = []; channel.pending = null; channel.reason = null;
      log(measurement === 'low' ? 'reserve-low-reference' : 'reserve-reference',
        { reference: channel.reference, previousReference, baseline: recovery.baseline });
      return false; // Each acquisition earns no retrospective entry or exit credit.
    }
    channel.reason = null;
    const qualifies = allow && (recovery.mode === 'baseline'
      ? reserve < entryThreshold(channel.reference)
      : reserve >= Math.max(completionThreshold(channel.reference), recovery.building?.active && !recovery.building.aborted ? recovery.building.targetSeconds : 0));
    if (!qualifies) { channel.pending = null; return false; }
    if (channel.pending === null) channel.pending = now;
    return now - channel.pending >= (recovery.mode === 'baseline' ? 300000 : 30000);
  }
  function observeRefinement(now) {
    if (!recovery.refine && !recovery.building?.enabled) return;
    const basis = typeof reserveView === 'undefined'
      ? { available: false, reason: 'Reserve estimator not loaded.' } : reserveView.estimate('amber');
    const previous = recovery.estimate;
    recovery.estimate = basis;
    if (basis.continuity === undefined || !basis.available && !basis.supportedGap
      || previous && ['continuity', 'source', 'correctionBaseRate', 'windowMinutes'].some(key => basis[key] !== previous[key])) {
      recovery.estimates = [];
      recovery.surplus = null;
    }
    const updates = recovery.estimates;
    // Keep one boundary anchor for clipped support only, not count or spread.
    while (updates.length > 1 && updates[1].ms < now - 1800000) updates.shift();
    if (!updates.length) recovery.estimateGap = false;
    if (evidenceFault(now, basis)) {
      if (updates.length) recovery.estimateGap = true;
      observeCycle(now, basis);
      return;
    }
    // A supported analysis hole retains records, never manufactures new ones.
    // Held estimates cannot earn repeated minute updates or fresh settling credit.
    if (!updates.length || now - updates.at(-1).ms >= 60000 && basis.sampleMs > updates.at(-1).sampleMs) {
      updates.push({ ms: now, sampleMs: basis.sampleMs, ppm: basis.remainingCorrectionPpm,
        supportedGap: !!recovery.estimateGap });
      recovery.estimateGap = false;
    }
    observeCycle(now, basis);
  }
  function evidenceFault(now, basis) {
    if (!basis?.available) return 'estimate-unavailable';
    if (!Number.isFinite(basis.nominalRate) || !Number.isFinite(basis.remainingCorrectionPpm)
      || !Number.isFinite(basis.sampleMs)) return 'estimate-invalid';
    if (basis.sampleMs > now) return 'estimate-future';
    if (now - basis.sampleMs > ReserveAnalysis.freshnessMs) return 'estimate-stale';
    return null;
  }
  function observeCycle(now, basis) {
    const f = recovery.refinement;
    let g = f.guard;
    const identity = [basis.continuity, basis.source, basis.windowMinutes];
    if (basis.continuity !== undefined && g.identity && identity.some((value, i) => value !== g.identity[i])) {
      if (g.qualification?.held) log('reserve-cycle-released', { reason: 'evidence-invalidated' });
      g = f.guard = { hours: [], since: now };
    }
    if (evidenceFault(now, basis) || basis.continuity === undefined) { g.previous = null; return; }
    g.identity = identity;
    if (g.lastRead != null && now - g.lastRead < 60000) return;
    g.lastRead = now;
    const previous = g.previous;
    const current = { ms: now, sampleMs: basis.sampleMs, ppm: (basis.nominalRate - 1) * 1e6 };
    g.previous = current;
    // No tail extrapolation, bridging gaps, or repeated credit for a held fit.
    if (!previous || now - previous.ms > 90000 || current.sampleMs <= previous.sampleMs) {
      if (previous && current.sampleMs <= previous.sampleMs) g.previous = null;
      return;
    }
    for (let start = previous.ms; start < now;) {
      const hour = Math.floor(start / HOUR) * HOUR;
      const half = start - hour < HOUR / 2 ? 0 : 1;
      const end = Math.min(now, hour + (half + 1) * HOUR / 2);
      if (g.hours.at(-1)?.ms !== hour) g.hours.push({ ms: hour, support: 0, integral: 0, halves: [0, 0] });
      const bucket = g.hours.at(-1), duration = end - start;
      const ppmAt = ms => previous.ppm + (current.ppm - previous.ppm) * (ms - previous.ms) / (now - previous.ms);
      bucket.support += duration; bucket.halves[half] += duration;
      bucket.integral += duration * (ppmAt(start) + ppmAt(end)) / 2;
      start = end;
    }
    while (g.hours.length && g.hours[0].ms < Math.floor(now / HOUR) * HOUR - 24 * HOUR) g.hours.shift();
  }
  function qualifyCycle(now) {
    const g = recovery.refinement.guard, end = Math.floor(now / HOUR) * HOUR;
    const hours = g.hours.filter(h => h.ms >= end - 24 * HOUR && h.ms < end
      && h.support >= .75 * HOUR && h.halves.every(ms => ms >= HOUR / 3));
    const quarters = [0, 0, 0, 0];
    let support = 0, integral = 0;
    const baselinePpm = (recovery.baseline - 1) * 1e6;
    const values = hours.map(h => {
      quarters[Math.floor((h.ms - end + 24 * HOUR) / (6 * HOUR))] += h.support;
      support += h.support; integral += h.integral;
      return h.integral / h.support - baselinePpm;
    });
    const round = ppm => Math.round(ppm * 1e6) / 1e6;
    const q = { held: false, ms: now, supportedHours: support / HOUR,
      quarterHours: quarters.map(ms => ms / HOUR), hours: hours.length,
      minimumPpm: values.length ? round(Math.min(...values)) : null,
      maximumPpm: values.length ? round(Math.max(...values)) : null,
      meanPpm: support ? round(integral / support - baselinePpm) : null,
      reason: 'insufficient-support' };
    if (now - g.since >= 24 * HOUR && support >= 20 * HOUR && quarters.every(ms => ms >= 4 * HOUR)) {
      q.reason = !(q.minimumPpm < -25 && q.maximumPpm > 25) ? 'no-bracket'
        : Math.abs(q.meanPpm) > 50 ? 'mean-outside-allowance' : 'balanced-enough';
      q.held = q.reason === 'balanced-enough';
    }
    if (q.held !== !!g.qualification?.held) log(q.held ? 'reserve-cycle-held' : 'reserve-cycle-released', q);
    g.qualification = q;
    return q;
  }
  function qualifyRefinement(now, bidirectional = false) {
    const basis = recovery.estimate, records = recovery.estimates;
    const updates = records.filter(p => p.ms >= now - 1800000);
    let supportedMs = 0, supportStart = null, supportEnd = null;
    for (let i = 1; i < records.length; i++) {
      const a = records[i - 1], b = records[i];
      if (b.supportedGap || b.ms - a.ms > 90000 || b.sampleMs <= a.sampleMs) continue;
      const start = Math.max(a.ms, now - 1800000), end = Math.min(b.ms, now);
      if (end <= start) continue;
      supportedMs += end - start; supportStart ??= start; supportEnd = end;
    }
    const result = { ms: now, source: 'amber', windowMinutes: basis?.windowMinutes, applied: false,
      requestedStepPpm: 0, appliedStepPpm: 0, baselinePpm: (recovery.baseline - 1) * 1e6 };
    const fault = evidenceFault(now, basis);
    if (fault) return { ...result, reason: fault, detail: basis?.reason };
    const values = [...updates.map(p => p.ppm), basis.remainingCorrectionPpm];
    Object.assign(result, { remainingCorrectionPpm: basis.remainingCorrectionPpm,
      nominalBalancePpm: (basis.nominalRate - 1) * 1e6, section: basis.section,
      segment: basis.segment, epoch: basis.epoch, continuity: basis.continuity,
      sections: basis.sectionCount, supportedGaps: updates.filter(p => p.supportedGap).length,
      observedMinutes: basis.observedMinutes,
      ageSeconds: (now - basis.sampleMs) / 1000, updates: updates.length,
      settlingMinutes: updates.length ? (now - updates[0].ms) / 60000 : 0,
      spreadPpm: Math.max(...values) - Math.min(...values) });
    result.supportedMinutes = supportedMs / 60000;
    result.envelopeMinutes = supportStart === null ? 0 : (supportEnd - supportStart) / 60000;
    if (basis.observedMinutes < 30 || result.supportedMinutes < 23 || result.envelopeMinutes < 29
      || !updates.length || now - updates.at(-1).ms > 90000
      || updates.some((p, i) => i && p.ms - updates[i - 1].ms > 90000 && !p.supportedGap)) {
      return { ...result, reason: 'insufficient-settling-support' };
    }
    if (result.spreadPpm > 50) return { ...result, reason: 'estimate-unstable' };
    // Rate-to-ppm conversion can move an exact tier by ~1e-10ppm. Round only
    // sub-microppm representation error, not meaningful measurement differences.
    const increasing = bidirectional && basis.remainingCorrectionPpm > 0;
    const deficit = Math.round((increasing ? basis.remainingCorrectionPpm : -basis.remainingCorrectionPpm) * 1e6) / 1e6;
    result.requestedStepPpm = deficit > 300 ? 200 : deficit > 150 ? 100 : deficit > 75 ? 50 : deficit > 25 ? 25 : 0;
    result.direction = result.requestedStepPpm ? increasing ? 'increase' : 'decrease' : null;
    return { ...result, reason: result.requestedStepPpm
      ? increasing ? 'settled-surplus' : 'settled-deficit' : 'within-deadband-or-not-depleting' };
  }
  function refinementWait(remainingPpm) {
    const magnitude = Math.round(Math.abs(remainingPpm) * 1e6) / 1e6;
    return (magnitude > 75 ? 3 : magnitude > 25 ? 4 : 6) * HOUR;
  }
  function applyRefinement(now, qualification) {
    const increasing = qualification.direction === 'increase';
    const policyStepPpm = qualification.rapid ? qualification.requestedStepPpm : Math.min(25, qualification.requestedStepPpm);
    Object.assign(qualification, { policyStepPpm, policyLimited: policyStepPpm < qualification.requestedStepPpm });
    const next = increasing ? Math.min(1, recovery.baseline + policyStepPpm / 1e6)
      : Math.max(recovery.initialBaseline - 300 / 1e6,
        1 - LIMIT + 25 / 1e6, recovery.baseline - policyStepPpm / 1e6);
    const refined = qualification.requestedStepPpm > 0
      && (increasing ? next > recovery.baseline + 1e-12 : next < recovery.baseline - 1e-12);
    if (refined) {
      const previousBaseline = recovery.baseline;
      recovery.baseline = next;
      recovery.surplus = null;
      qualification.baselineDeltaPpm = (next - previousBaseline) * 1e6;
      qualification.appliedStepPpm = Math.abs(qualification.baselineDeltaPpm);
      recovery.refinement.pending = { direction: qualification.direction,
        remainingPpm: qualification.remainingCorrectionPpm - qualification.baselineDeltaPpm };
      if (qualification.rapid) {
        const rapid = recovery.refinement.rapid;
        rapid.changes++;
        rapid.direction = qualification.direction;
        if (rapid.changes === 2) rapid.closedReason = 'two-changes';
      }
      recovery.estimates = []; recovery.estimate = null;
      qualifyCycle(now); // Nominal history survives, but diagnostics use the new baseline.
      log('reserve-baseline-refined', { previousBaseline, baseline: next,
        initialBaseline: recovery.initialBaseline, ...qualification,
        qualificationMs: qualification.ms, ms: now, applied: true, reason: 'applied' });
    }
    recovery.qualification = { ...qualification, applied: refined,
      resultingBaselinePpm: (recovery.baseline - 1) * 1e6,
      authorityLimited: policyStepPpm > qualification.appliedStepPpm + 1e-6,
      normalSpeedLimited: increasing && policyStepPpm > qualification.appliedStepPpm + 1e-6,
      ...(qualification.requestedStepPpm ? { reason: refined ? 'applied'
        : increasing ? 'normal-speed-limit' : 'authority-exhausted' } : {}) };
    log('reserve-refinement-qualified', { ...recovery.qualification, qualificationMs: qualification.ms, ms: now });
    if (refined) {
      if (qualification.decisionSource === 'patient-surplus') {
        recovery.lastSurplusRelease = { ...qualification, applied: true, reason: 'applied' };
        log('reserve-surplus-released', recovery.lastSurplusRelease);
      }
      apply({ targetRate: next, reserveMode: 'baseline', reason: 'scheduled-refinement' }, true);
      window.dispatchEvent(new Event('streamratecontrolrefined'));
    }
    return refined;
  }
  function sampleRefinement(now) {
    const f = recovery.refinement;
    const blocked = phase !== 'active' || !healthy() || !recovery.healthySample ? 'qualifying-playback'
      : recovery.building?.active ? 'building' : recovery.mode !== 'baseline' ? 'recovery'
        : aud.playbackRate !== recovery.baseline || target !== recovery.baseline ? 'rate-ramping'
          : recovery.pending !== null || recovery.low.pending !== null ? 'reserve-entry-pending' : null;
    if (f.pending && (!blocked || blocked === 'reserve-entry-pending')) {
      f.settledAt = now; f.minimumWait = refinementWait(f.pending.remainingPpm);
      f.direction = f.pending.direction; f.pending = null;
      // Retain the patient minimum even while rapid learning allows an earlier opportunity.
      f.eligibleAt = now + (!f.rapid.closedReason && now < f.rapid.startedAt + 12 * HOUR
        ? RAPID_REFINEMENT_WAIT : f.minimumWait);
    }
    if (now < f.nextCheck) return;
    f.nextCheck = now + REFINEMENT_CHECK;
    const guard = qualifyCycle(now);
    const ordinary = { ...qualifyRefinement(now, true), decisionSource: 'scheduled' };
    let reason = !recovery.refine ? 'refinement-disabled' : blocked;
    const rapid = f.rapid;
    if (!rapid.closedReason) {
      if (now - rapid.startedAt >= 12 * HOUR) rapid.closedReason = 'elapsed-limit';
      else if (!reason && ['settled-deficit', 'settled-surplus', 'within-deadband-or-not-depleting'].includes(ordinary.reason)) {
        if (Math.round(Math.abs(ordinary.remainingCorrectionPpm) * 1e6) / 1e6 <= 75) rapid.closedReason = 'small-remainder';
        else if (rapid.direction && ordinary.direction !== rapid.direction) rapid.closedReason = 'qualified-reversal';
      }
    }
    let decision = ordinary;
    if (!reason) {
      // Patient evidence retains its own hourly decision cadence and fresh
      // headroom checks, but never owns a second baseline writer.
      if (guard.held || !ordinary.requestedStepPpm) decision = sampleSurplus(now, true) ?? ordinary;
      if (guard.held && decision === ordinary) reason = 'cycle-held';
      decision = { ...decision, rapid: !rapid.closedReason && decision === ordinary && decision.requestedStepPpm > 0 };
      if (!reason && decision.requestedStepPpm && f.settledAt !== null) {
        f.eligibleAt = decision.rapid ? f.settledAt + RAPID_REFINEMENT_WAIT
          : f.settledAt + Math.max(f.minimumWait, refinementWait(decision.remainingCorrectionPpm));
        if (!decision.rapid && decision.direction !== f.direction) f.eligibleAt = Math.max(f.eligibleAt, f.settledAt + 6 * HOUR);
        if (now < f.eligibleAt) reason = decision.direction !== f.direction ? 'reversal-cooldown' : 'cooldown';
      }
    }
    f.blockedReason = reason ?? (decision.requestedStepPpm ? null : decision.reason);
    if (reason) {
      recovery.qualification = { ...ordinary, applied: false, reason };
      log('reserve-refinement-qualified', recovery.qualification);
    } else {
      applyRefinement(now, decision);
      f.blockedReason = recovery.qualification.applied ? null : recovery.qualification.reason;
    }
  }
  function buildingPhase(next, why) {
    const b = recovery.building;
    if (b.phase !== next || b.reason !== why) log('reserve-building-phase', { previousPhase: b.phase, phase: next, reason: why });
    b.phase = next; b.reason = why;
  }
  function cancelBuilding(why) {
    const b = recovery.building;
    if (!b?.active) return;
    b.returnRate = b.baselineRate;
    // End this attempt without changing the user's persistent opt-in.
    if (['disabled', 'manual-suspension',
      'manual-normal', 'manual-disable', 'manual-correction'].includes(why)) {
      Object.assign(b, { aborted: true, reachedTarget: false,
        protect: false, protectionPending: null, returnGainSeconds: 0 });
      buildingPhase('returning', why);
    }
    if (b.aborted) {
      b.targetRate = recovery.enabled && recovery.mode === 'recovery'
        ? 1 + recovery.authority.targetPpm / 1e6 : b.baselineRate;
      return;
    }
    b.targetRate = b.baselineRate;
    buildingPhase('returning', why);
  }
  function finishBuilding() {
    const b = recovery.building;
    b.active = false; b.targetRate = target;
    b.protect = b.enabled && b.reachedTarget;
    buildingPhase(b.enabled ? 'waiting' : 'suspended', b.reason);
    resetRecoveryObservation('building-handback', true);
    log('reserve-building-handed-back');
  }
  function startBuilding(now, why, nominalRate = null) {
    const b = recovery.building;
    if (!b.active) Object.assign(b, { baselineRate: recovery.baseline, startedAt: now });
    Object.assign(b, { active: true, aborted: false, earlyDone: true, reachedTarget: false,
      nominalRate, returnGainSeconds: 0, returnRate: b.baselineRate,
      targetRate: b.baselineRate - BUILD_LIMIT });
    // The displaced episode is finished, not hidden beneath the builder.
    recovery.mode = 'baseline';
    recovery.pending = recovery.low.pending = null;
    recovery.surplus = null;
    buildingPhase('building', why);
  }
  function sampleCriticalReserve(now) {
    const b = recovery?.building;
    if (!recovery?.enabled || !b?.enabled || b.active && b.aborted) return;
    const previous = b.criticalClock, low = b.criticalLow;
    b.criticalClock = { ms: now, media: aud.currentTime };
    b.criticalLow = null; // Each accepted low observation gets one opportunity.
    if (!previous || now <= previous.ms || now - previous.ms > 15000
      || aud.currentTime <= previous.media) return;
    let reserve = null, reserveSource = 'current';
    for (let i = 0; i < aud.buffered.length; i++) {
      if (aud.buffered.start(i) <= aud.currentTime && aud.currentTime <= aud.buffered.end(i)) {
        reserve = aud.buffered.end(i) - aud.currentTime; break;
      }
    }
    if (!Number.isFinite(reserve) || reserve < 0) return;
    if (reserve >= 5) {
      if (!low || now - low.ms > 15000) return;
      reserve = low.reserve; reserveSource = 'low';
    }
    if (b.active && b.phase === 'building') return;
    startBuilding(now, 'critical-reserve');
    log('reserve-building-critical', { reserve, reserveSource });
    apply({ targetRate: b.targetRate, reserveMode: 'building', reason: 'critical-reserve' }, true);
  }
  function sampleBuilding(now, reserve) {
    const b = recovery.building;
    if (!b) return;
    const low = reserve < entryThreshold(recovery.reference)
      || recovery.low.reserve !== null && recovery.low.reserve < entryThreshold(recovery.low.reference);
    const basis = recovery.estimate;
    const qualification = qualifyRefinement(now);
    const qualified = ['settled-deficit', 'within-deadband-or-not-depleting'].includes(qualification.reason)
      && Number.isFinite(basis?.nominalRate) && Number.isFinite(basis?.sampleMs)
      && Number.isFinite(basis?.remainingCorrectionPpm)
      && basis.sampleMs <= now && now - basis.sampleMs <= ReserveAnalysis.freshnessMs;
    const observedLow = recovery.low.reserve;
    const acquired = recovery.reference !== null && recovery.referenceSource === source;
    const emergency = reserve < b.emergencyBelowSeconds || observedLow !== null && observedLow < b.emergencyBelowSeconds;
    if (!b.enabled || !acquired || !emergency) b.emergencyPending = null;
    else b.emergencyPending ??= now;
    if (b.enabled && b.protect && !b.active) {
      if (recovery.mode === 'baseline' && aud.playbackRate === recovery.baseline
        && recovery.low.referenceSource === source
        && reserve >= b.targetSeconds - 2 && observedLow !== null && observedLow >= b.targetSeconds - 2) {
        b.protectionPending ??= now;
        if (now - b.protectionPending >= 30000) {
          recovery.protectedReference = b.targetSeconds;
          for (const [measurement, channel] of [['current', recovery], ['low', recovery.low]]) {
            const previousReference = channel.reference;
            channel.reference = Math.max(b.targetSeconds, channel.reference ?? 0);
            channel.pending = null;
            log('reserve-reference-promoted', { reserveSource: measurement, previousReference,
              reference: channel.reference, acquiredReference: channel.acquiredReference, reason: 'building-completed' });
          }
          b.protect = false;
        }
      } else b.protectionPending = null;
    }
    if (b.active) {
      // Interruptions retain ownership, but earn no ramp or persistence credit.
      if (!b.aborted && b.enabled && b.phase !== 'building' && (!b.reachedTarget
        || b.emergencyPending != null && now - b.emergencyPending >= 60000)) {
        startBuilding(now, 'healthy-resumption');
      }
      if (b.aborted) {
        // Aborts relinquish strong slowdown even below the reserve threshold.
        // Follow ordinary recovery's live destination without visiting baseline.
        b.targetRate = recovery.mode === 'recovery' ? 1 + recovery.authority.targetPpm / 1e6 : recovery.baseline;
        if (aud.playbackRate === b.targetRate) finishBuilding();
        return;
      }
      if (b.phase === 'returning') {
        // Low reserve pauses withdrawal immediately; persistence still owns entry.
        b.targetRate = low ? Math.min(aud.playbackRate, b.returnRate) : b.returnRate;
        if (!low && aud.playbackRate === b.returnRate) finishBuilding();
        return;
      }
      b.nominalRate = qualified ? basis.nominalRate : null;
      const returnRate = b.baselineRate;
      const seconds = Math.abs(returnRate - aud.playbackRate) / BUILD_SLEW;
      b.returnGainSeconds = qualified ? Math.max(0, seconds * (b.nominalRate - (aud.playbackRate + returnRate) / 2)) : 0;
      if (reserve + b.returnGainSeconds >= b.targetSeconds && (observedLow === null || observedLow >= b.targetSeconds - 2)) {
        b.reachedTarget = true;
        b.targetRate = low ? aud.playbackRate : b.returnRate;
        buildingPhase('returning', 'target-approach');
      }
      return;
    }
    let why = !b.enabled ? b.reason : null;
    if (b.enabled && acquired && reserve >= b.targetSeconds && (observedLow === null || observedLow >= b.targetSeconds)) {
      if (!b.earlyDone) b.protect = true;
      b.earlyDone = true; why ||= 'target-reached';
    }
    if (!acquired) why ||= 'acquiring-reference';
    if ((b.earlyDone || b.aborted) && (b.emergencyPending == null || now - b.emergencyPending < 60000)) why ||= 'within-band';
    if (why) { b.reason = why; return; }
    startBuilding(now, 'building', qualified ? basis.nominalRate : null);
  }
  function sampleSurplus(now, check = false) {
    if (!recovery.refine) return;
    const basis = recovery.estimate;
    const s = recovery.surplus ||= { records: [], nextSample: now,
      nextCheck: null, lastStamp: -Infinity, gap: true };
    if (recovery.mode !== 'baseline' || recovery.building?.active || recovery.baseline >= 1 || evidenceFault(now, basis)) {
      s.gap = true; s.qualification = { reason: 'baseline-or-estimate-unavailable' }; return;
    }
    while (s.records.length > 1 && s.records[1].ms <= now - 172800000) s.records.shift();
    if (now >= s.nextSample) {
      s.nextSample = now + 300000; // No catch-up support after delayed callbacks.
      if (basis.sampleMs <= s.lastStamp) {
        s.gap = true; s.qualification = { reason: 'estimate-held' }; return;
      }
      s.records.push({ ms: now, ppm: basis.remainingCorrectionPpm, gap: s.gap });
      s.lastStamp = basis.sampleMs; s.gap = false;
      s.nextCheck ??= now + 172800000;
    }
    if (!check || s.nextCheck === null || now < s.nextCheck) { s.qualification ??= { reason: 'collecting-support' }; return; }
    s.nextCheck = now + 3600000;
    const halves = [0, 0]; let weighted = 0;
    for (let i = 1; i < s.records.length; i++) {
      const a = s.records[i - 1], b = s.records[i];
      if (b.gap || b.ms - a.ms > 315000) continue;
      for (let half = 0; half < 2; half++) {
        const start = now - 172800000 + half * 86400000;
        const duration = Math.max(0, Math.min(b.ms, start + 86400000) - Math.max(a.ms, start));
        halves[half] += duration; weighted += duration * (a.ppm + b.ppm) / 2;
      }
    }
    const support = halves[0] + halves[1];
    const q = s.qualification = { ms: now, supportedHours: support / 3600000,
      halfHours: halves.map(ms => ms / 3600000), meanPpm: support ? weighted / support : null,
      source: basis.source, windowMinutes: basis.windowMinutes, continuity: basis.continuity,
      sampleMs: basis.sampleMs, lowReserve: recovery.low.reserve,
      lowAgeSeconds: recovery.low.sampleMs === null ? null : (now - recovery.low.sampleMs) / 1000,
      reason: 'insufficient-support', applied: false };
    if (support < 151200000 || halves.some(ms => ms < 72000000)) return;
    // Match refinement's conversion-roundoff convention at exact ppm tiers.
    const surplusPpm = Math.round(q.meanPpm * 1e6) / 1e6;
    q.reason = 'not-growing';
    if (!(surplusPpm > 5)) return;
    q.reason = 'insufficient-headroom';
    if (!(recovery.low.reserve > 300) || now - recovery.low.sampleMs > 15000) return;
    const requestedStepPpm = Math.min(200, Math.max(25, Math.floor(surplusPpm / 50) * 25));
    return Object.assign(q, { reason: 'patient-surplus', direction: 'increase', decisionSource: 'patient-surplus',
      requestedStepPpm, appliedStepPpm: 0, remainingCorrectionPpm: q.meanPpm });
  }
  function suspendRecovery(why) {
    if (!recovery) return;
    recovery.estimates = []; recovery.estimate = null;
    recovery.qualification = { direction: 'unknown', reason: why, applied: false };
    recovery.enabled = false; resetRecoveryObservation(why);
    if (recovery.building?.active && why === 'manual-suspension') target = recovery.building.baselineRate;
    log('reserve-suspended', { reason: why });
  }
  function sampleRecovery(now) {
    if (!recovery?.enabled) return;
    if (recovery.lastSample !== null && now - recovery.lastSample < 5000) return;
    recovery.lastSample = now;
    recovery.healthySample = false;
    const low = recovery.appendLow;
    recovery.appendLow = null; recovery.appendSince = now;
    const clock = aud.currentTime;
    let reserve = null;
    for (let i = 0; i < aud.buffered.length; i++) {
      if (aud.buffered.start(i) <= clock && clock <= aud.buffered.end(i)) {
        reserve = aud.buffered.end(i) - clock; break;
      }
    }
    recovery.reserve = reserve;
    if (!Number.isFinite(reserve) || !Number.isFinite(clock)) { resetRecoveryObservation('reserve-unavailable', true); return; }
    const previous = recovery.previous;
    recovery.previous = { now, clock, rate: aud.playbackRate };
    if (!previous || now - previous.now > 15000 || now <= previous.now || clock <= previous.clock) {
      cancelBuilding('qualifying-playback');
      clearRecoverySamples('qualifying-playback'); return;
    }
    observeRefinement(now);
    // Resume the current mode before qualifying a fresh decoder's reserve.
    const desired = recovery.mode === 'recovery' ? 1 + recovery.authority.targetPpm / 1e6
      : recovery.baseline;
    if (!recovery.building?.active && target !== desired) {
      clearRecoverySamples('rate-ramping');
      apply({ targetRate: desired, reserveMode: recovery.building?.active ? 'building' : recovery.mode }, true); return;
    }
    if (aud.playbackRate !== target && !recovery.building?.active
      && !(recovery.mode === 'recovery' && recovery.building?.enabled)) {
      clearRecoverySamples('rate-ramping'); return;
    }
    recovery.healthySample = true;
    recovery.low.reserve = low && now - low.ms <= 15000 ? low.reserve : null;
    recovery.low.sampleMs = recovery.low.reserve === null ? null : low.ms;
    const lowPass = qualifyReserve(recovery.low, recovery.low.reserve, now, previous.rate, 'low');
    const lowUsable = recovery.low.reserve !== null && recovery.low.referenceSource === source;
    // Current exit credit exists only throughout a continuous low-unavailable
    // interval. Returning low cancels it even when low itself is below reference.
    const currentPass = qualifyReserve(recovery, reserve, now, previous.rate, 'current',
      recovery.mode === 'baseline' || !lowUsable);
    const wasBuilding = recovery.building?.active;
    sampleBuilding(now, reserve);
    if (wasBuilding && !recovery.building.active) return; // Handback cleared reserve persistence.
    if (!lowPass && !currentPass || recovery.building?.active && !recovery.building.aborted) {
      const next = recovery.building?.active ? recovery.building.targetRate
        : recovery.mode === 'recovery' ? desired : recovery.baseline;
      if (next !== target) {
        apply({ targetRate: next, reserveMode: recovery.building?.active ? 'building' : recovery.mode,
          reason: recovery.building?.reason }, true);
      }
      sampleSurplus(now);
      return;
    }
    // Reserve recovery always wins, and its temporary slowdown earns no surplus support.
    if (recovery.surplus) recovery.surplus.gap = true;
    const reserveSource = lowPass ? 'low' : recovery.mode === 'baseline' ? 'current-guard' : 'current-fallback';
    const qualifiedSeconds = (now - (lowPass ? recovery.low.pending : recovery.pending)) / 1000;
    if (recovery.mode === 'baseline') {
      // Size this episode from full nominal balance, never baseline-relative
      // remaining correction. Sizing cannot delay entry or grant refinement.
      const qualification = qualifyRefinement(now), basis = recovery.estimate;
      const ageSeconds = Number.isFinite(basis?.sampleMs) ? (now - basis.sampleMs) / 1000 : null;
      let reason = qualification.reason;
      if (!recovery.refine) reason = 'refinement-disabled';
      else if (basis?.available && (!Number.isFinite(basis.nominalRate)
        || !Number.isFinite(basis.remainingCorrectionPpm) || ageSeconds === null)) reason = 'estimate-invalid';
      else if (['settled-deficit', 'within-deadband-or-not-depleting'].includes(reason)) {
        reason = ageSeconds < 0 ? 'estimate-future' : ageSeconds > ReserveAnalysis.freshnessMs / 1000 ? 'estimate-stale' : 'qualified';
      }
      const requestedPpm = reason === 'qualified' ? (basis.nominalRate - 1) * 1e6 - RECOVERY_MARGIN_PPM : -500;
      const targetPpm = Math.max(-RECOVERY_LIMIT * 1e6, Math.min(-LIMIT * 1e6, requestedPpm));
      recovery.authority = { targetPpm, requestedPpm, reason, ageSeconds,
        capped: requestedPpm < -RECOVERY_LIMIT * 1e6, qualification };
      log('reserve-recovery-authority', recovery.authority);
    }
    if (recovery.mode === 'recovery') {
      for (const [measurement, channel] of [['current', recovery], ['low', recovery.low]]) {
        if (channel.reference === null || channel.referenceSource !== source || channel.reference >= 10) continue;
        const previousReference = channel.reference;
        channel.reference = 10;
        log('reserve-reference-promoted', { reserveSource: measurement, previousReference,
          reference: channel.reference, acquiredReference: channel.acquiredReference, reason: 'recovery-completed' });
      }
    }
    recovery.mode = recovery.mode === 'baseline' ? 'recovery' : 'baseline';
    if (recovery.building?.active) {
      recovery.building.targetRate = recovery.mode === 'recovery' ? 1 + recovery.authority.targetPpm / 1e6 : recovery.baseline;
    }
    recovery.lastDecisionSource = reserveSource;
    recovery.pending = recovery.low.pending = null;
    apply({ targetRate: recovery.building?.active ? recovery.building.targetRate
      : recovery.mode === 'recovery' ? 1 + recovery.authority.targetPpm / 1e6 : recovery.baseline,
      reserveMode: recovery.building?.active ? 'building' : recovery.mode, reference: recovery.reference, reserve, reserveSource, qualifiedSeconds,
      lowReserve: recovery.low.reserve, lowReference: recovery.low.reference,
      lowAgeSeconds: recovery.low.sampleMs === null ? null : (now - recovery.low.sampleMs) / 1000 }, true);
  }
  function requireActive() {
    if (phase !== 'active') throw new Error('Rate control is not active; call arm() before startup or during healthy unit-rate MSE playback.');
    if (!valid()) { suspend('source-or-backend', true); throw new Error('Rate control is waiting for a supported source.'); }
  }
  function estimate() {
    return typeof reserveView === 'undefined' ? { available: false, reason: 'Reserve estimator not loaded.' }
      : reserveView.estimate();
  }
  function valid() {
    return player === streamPlayer && player?.playbackMethod === 'mediasource'
      && !aud.srcObject && aud.src === source && aud.currentSrc === source;
  }
  function invalidate(why) {
    if (why === 'station-change') recovery = null;
    else suspendRecovery(why);
    clearInterval(timer); timer = null;
    const wasEnabled = phase !== 'off';
    phase = 'off'; reason = why; target = rememberedRate = 1;
    // Only station changes or an explicit return to normal forget the correction.
    if (wasEnabled) {
      aud.defaultPlaybackRate = 1; writeRate(1);
      log('reset', { reason });
    }
    player = null; source = null;
  }
  function selectStation(url, playlist = null) {
    const selected = url === null ? null : new URL(playlist || unwrapProxiedUrl(url) || url, location.href).href;
    if (station !== null && station !== selected) {
      const armed = phase === 'armed';
      invalidate('station-change');
      if (armed) phase = 'armed'; // Explicitly armed for the next startup.
    }
    station = selected;
  }
  function validRate(rate) {
    // Wider recovery rates remain legal through interruption and release,
    // including after recovery has been explicitly disabled.
    const floor = recovery?.building?.active ? recovery.building.baselineRate - BUILD_LIMIT : 1 - RECOVERY_LIMIT;
    return Number.isFinite(rate) && rate >= floor - 1e-12 && rate <= 1 + LIMIT + 1e-12;
  }
  function healthy() {
    return streamPlayer?.state === 'playing' && streamPlayer.playbackMethod === 'mediasource'
      && !aud.srcObject && aud.src.startsWith('blob:') && aud.currentSrc === aud.src
      && !aud.paused && !aud.ended && !aud.seeking && !aud.error && aud.readyState >= 3
      && !aud.preservesPitch && aud.defaultPlaybackRate === 1
      && validRate(aud.playbackRate);
  }
  function suspend(why, resetRate = false) {
    resetRecoveryObservation(why, true);
    if (phase === 'off' || phase === 'armed') return;
    if (phase === 'releasing') { invalidate('disabled-during-interruption'); return; }
    target = rememberedRate;
    if (resetRate) { aud.defaultPlaybackRate = 1; writeRate(1); }
    if (phase !== 'suspended') {
      phase = 'suspended'; reason = why;
      log('suspend', { reason });
    }
  }
  function tick() {
    const now = performance.now(), elapsed = now - lastTick;
    lastTick = now;
    if (phase === 'starting' || phase === 'suspended') {
      if (!healthy()) {
        if (streamPlayer && streamPlayer.playbackMethod !== 'mediasource') suspend('unsupported-backend', true);
        return;
      }
      const resumed = phase === 'suspended' || rememberedRate !== 1;
      player = streamPlayer; source = aud.src;
      writeRate(rememberedRate);
      target = rememberedRate;
      phase = 'active'; reason = null;
      log(resumed ? 'resume' : 'active'); return;
    }
    if (!['active', 'releasing'].includes(phase)) return;
    if (!valid() || !healthy()) {
      const resetRate = !valid() || aud.preservesPitch || aud.defaultPlaybackRate !== 1
        || !validRate(aud.playbackRate) || !!aud.error;
      suspend('media-state-changed', resetRate); return;
    }
    if (phase === 'active') sampleCriticalReserve(now);
    const building = recovery?.building;
    if (building?.active) {
      if (building.lastClock === aud.currentTime) {
        resetRecoveryObservation('programme-clock-stalled', true);
        target = aud.playbackRate;
        return;
      }
      building.lastClock = aud.currentTime;
    }
    // Visibility is diagnostic context, not a control interlock. Late callbacks
    // get at most one second of slew credit; recovery separately rejects gaps.
    const step = (recovery?.building?.active ? BUILD_SLEW : SLEW) * Math.max(0, Math.min(1, elapsed / 1000));
    const next = aud.playbackRate + Math.max(-step, Math.min(step, target - aud.playbackRate));
    if (next !== aud.playbackRate) {
      writeRate(next);
      lastTick = performance.now(); // setter cost must not become extra slew credit
      log('rate');
    }
    rememberedRate = target === 1 && !recovery?.enabled ? 1 : aud.playbackRate;
    if (recovery?.building?.active && !recovery.enabled && aud.playbackRate === target) finishBuilding();
    if (phase === 'releasing' && aud.playbackRate === 1) {
      phase = 'off'; reason = 'released'; clearInterval(timer); timer = null;
      log('released');
    }
    if (phase === 'active') {
      if (automatic && !recovery) streamRateControl.recovery(true, { refine: true });
      sampleRecovery(now);
      if (recovery?.enabled) sampleRefinement(now);
    }
  }
  function apply(command, automated = false) {
    requireActive();
    if (!healthy()) throw new Error('Correction requires healthy native MSE playback.');
    if (!automated && aud.playbackRate !== target) throw new Error('A rate correction is still being applied; wait for the ramp to finish.');
    if (!automated) { automatic = false; suspendRecovery('manual-correction'); }
    const requested = command.targetRate ?? aud.playbackRate + command.deltaPpm / 1e6;
    const limit = automated && ['recovery', 'building'].includes(command.reserveMode) ? RECOVERY_LIMIT : LIMIT;
    const floor = automated && recovery?.building?.active ? recovery.building.baselineRate - BUILD_LIMIT : 1 - limit;
    target = Math.max(floor, Math.min(1 + LIMIT, requested));
    log('correct', { ...command, requestedRate: requested, limited: target !== requested });
    return { ...status(), limited: target !== requested };
  }
  // Listeners exist only for armed rate control and are removed on stop.
  function boundary(event) {
    suspend(`media:${event.type}`, ['emptied', 'loadstart', 'error'].includes(event.type));
  }
  const boundaries = ['emptied', 'loadstart', 'pause', 'ended', 'seeking', 'waiting', 'error'];
  function prepare() {
    if (automatic && phase === 'off' && window.MediaSource && 'preservesPitch' in aud
      && !aud.preservesPitch && aud.playbackRate === 1 && aud.defaultPlaybackRate === 1) {
      phase = 'armed'; reason = null; target = 1;
      log('arm', { automatic: true });
    }
    if (phase !== 'armed' && phase !== 'suspended') return;
    boundaries.forEach(type => aud.addEventListener(type, boundary));
    aud.addEventListener('reserveappend', observeReserveLow);
    phase = 'starting'; log('prepare');
  }
  function watch(nextPlayer) {
    if (phase !== 'starting' && phase !== 'suspended') return;
    clearInterval(timer);
    player = nextPlayer; lastTick = performance.now(); timer = setInterval(tick, 1000);
  }
  return {
    arm() {
      if (phase !== 'off' || aud.preservesPitch !== false
        || aud.playbackRate !== 1 || aud.defaultPlaybackRate !== 1) {
        throw new Error('Arming requires inactive rate control, pitch preservation off and unit playback rates.');
      }
      if (streamPlayer ? (streamPlayer.state !== 'playing' || streamPlayer.playbackMethod !== 'mediasource'
        || aud.paused || aud.ended || aud.seeking || aud.error || aud.readyState < 3
        || aud.srcObject || !aud.src.startsWith('blob:') || aud.currentSrc !== aud.src) : !aud.paused) {
        throw new Error('Arm while fully stopped or during healthy native MSE playback.');
      }
      // Require the media capabilities, not a particular browser/version.
      if (!window.MediaSource || !('preservesPitch' in aud)) throw new Error('Unsupported browser for rate control.');
      automatic = false;
      phase = 'armed'; reason = null; target = 1;
      log('arm');
      // Attach synchronously so an interruption immediately after arm() freezes
      // commands too; only a new startup needs to wait for its first tick.
      if (streamPlayer) { prepare(); watch(streamPlayer); tick(); }
      return status();
    },
    correct(ppm) {
      if (!Number.isFinite(ppm)) throw new Error('Choose a finite relative correction in ppm.');
      return apply({ deltaPpm: ppm });
    },
    recovery(enabled = true, { refine = recovery?.refine ?? false } = {}) {
      if (typeof enabled !== 'boolean') throw new Error('Choose true to enable reserve recovery or false to suspend it.');
      if (typeof refine !== 'boolean') throw new Error('Choose true or false for experimental baseline refinement.');
      if (!enabled) { automatic = false; suspendRecovery('manual-suspension'); return status(); }
      requireActive();
      if (!healthy() || aud.playbackRate !== target) {
        throw new Error('Reserve recovery requires healthy MSE playback at a settled baseline.');
      }
      if (recovery?.enabled) {
        recovery.refine = refine;
        if (!refine) {
          recovery.surplus = null;
          recovery.estimates = []; recovery.estimate = null;
          recovery.refinement.guard = { hours: [], since: performance.now() };
          recovery.qualification = { direction: 'unknown', reason: 'refinement-opt-out', applied: false };
        }
        return status();
      }
      if (recovery && aud.playbackRate !== recovery.baseline) {
        throw new Error('Return to the captured baseline before resuming reserve recovery; the reference is retained.');
      }
      if (aud.playbackRate <= 1 - LIMIT) throw new Error('The baseline leaves no reserve-recovery authority.');
      recovery ||= { initialBaseline: aud.playbackRate, baseline: aud.playbackRate,
        reference: null, acquiredAt: null,
        refinement: { nextCheck: performance.now() + REFINEMENT_CHECK,
          settledAt: null, minimumWait: 0, guard: { hours: [], since: performance.now() },
          rapid: { startedAt: performance.now(), changes: 0, direction: null, closedReason: null } },
        low: { reference: null, acquiredAt: null }, lastAppendMs: -Infinity };
      recovery.building ||= { active: false, phase: buildingPreference.enabled ? 'waiting' : 'suspended',
        reason: buildingPreference.enabled ? 'awaiting-qualified-playback' : 'disabled',
        reachedTarget: false, targetRate: recovery.baseline, ...buildingPreference };
      recovery.refine = refine;
      recovery.enabled = true; recovery.mode = 'baseline'; resetRecoveryObservation('acquiring-reference');
      if (recovery.reference !== null) recovery.reason = 'qualifying-playback';
      log('reserve-enabled', { baseline: recovery.baseline, reference: recovery.reference });
      return status();
    },
    reserveBuilding(enabled = true, options) {
      if (typeof enabled !== 'boolean') throw new Error('Choose true or false for gradual reserve building.');
      if (options !== undefined && (!enabled || !options || typeof options !== 'object' || Array.isArray(options)
        || Object.keys(options).some(key => !['targetSeconds', 'emergencyBelowSeconds'].includes(key)))) {
        throw new Error('Use targetSeconds and emergencyBelowSeconds options only when enabling reserve building.');
      }
      const settings = { targetSeconds: buildingPreference.targetSeconds,
        emergencyBelowSeconds: buildingPreference.emergencyBelowSeconds, ...options };
      if (!validBuildingSettings(settings)) {
        throw new Error('Choose a target from 10 to 60 seconds and an emergency threshold from 5 to strictly below target minus 2 seconds.');
      }
      const changed = settings.targetSeconds !== buildingPreference.targetSeconds
        || settings.emergencyBelowSeconds !== buildingPreference.emergencyBelowSeconds;
      if (changed && recovery && (recovery.building.active || recovery.mode !== 'baseline'
        || !aud.paused && (!healthy() || phase !== 'active'
          || aud.playbackRate !== recovery.baseline || target !== recovery.baseline))) {
        throw new Error('Change reserve-building settings only during healthy playback at the settled baseline, between recovery episodes.');
      }
      if (enabled && recovery?.building.active && !recovery.building.enabled) {
        throw new Error('Wait for controlled handback before re-enabling reserve building.');
      }
      buildingPreference = { enabled, ...settings };
      storage.set('streamReserveBuilding', buildingPreference);
      if (!recovery) {
        log('reserve-building-enabled', buildingPreference);
        return status();
      }
      if (changed) {
        if (settings.targetSeconds !== recovery.building.targetSeconds) {
          Object.assign(recovery.building, { earlyDone: false, protect: false, reachedTarget: false });
        }
        Object.assign(recovery.building, settings, { emergencyPending: null, protectionPending: null });
        if (recovery.protectedReference > settings.targetSeconds) {
          recovery.protectedReference = settings.targetSeconds;
          for (const channel of [recovery, recovery.low]) if (channel.reference !== null) {
            channel.reference = Math.max(settings.targetSeconds, channel.naturalReference ?? channel.acquiredReference);
          }
        }
        for (const channel of [recovery, recovery.low]) channel.pending = null;
        log('reserve-building-settings', settings);
      }
      recovery.building.enabled = enabled;
      if (!enabled) {
        recovery.building.emergencyPending = null;
        recovery.building.criticalLow = null;
        recovery.building.criticalClock = null;
      }
      if (!enabled && recovery.building.active) cancelBuilding('disabled');
      else if (!recovery.building.active) buildingPhase(enabled ? 'waiting' : 'suspended', enabled ? 'awaiting-qualified-playback' : 'disabled');
      log('reserve-building-enabled', { enabled, ...settings });
      return status();
    },
    estimate,
    compensate() {
      requireActive();
      const basis = estimate();
      if (!basis.available) throw new Error(basis.reason);
      return apply({ targetRate: basis.nominalRate,
        requestedRate: basis.nominalRate, basisSegment: basis.segment, basisEpoch: basis.epoch,
        basisRate: basis.baseRate, windowMinutes: basis.windowMinutes,
        secondsPerHour: basis.secondsPerHour, observedMinutes: basis.observedMinutes });
    },
    normal() {
      rememberedRate = 1;
      if (phase === 'suspended' || phase === 'starting') {
        target = 1; writeRate(1);
      } else { requireActive(); target = 1; }
      automatic = false;
      suspendRecovery('manual-normal');
      log('normal'); return status();
    },
    disable() {
      automatic = false;
      suspendRecovery('manual-disable');
      rememberedRate = 1;
      if (phase === 'armed') { phase = 'off'; reason = 'disarmed'; log('disarm'); }
      else if (phase === 'starting' || phase === 'suspended') invalidate('disabled-before-playback');
      else if (phase === 'active') {
        requireActive(); target = 1; phase = 'releasing'; log('disable');
      }
      return status();
    },
    status,
    report: () => ({ schema: 1, timeOrigin: performance.timeOrigin, status: status(),
      discardedEvents: sequence - events.length, events: events.map(event => ({ ...event })) }),
    // App lifecycle hooks, also used by arm() to attach without media writes.
    prepare,
    watch,
    selectStation,
    interrupt(why) {
      if (typeof reserveView !== 'undefined') reserveView.interrupt?.(why);
      resetRecoveryObservation(why, true);
    },
    stop(keepArmed = false) {
      // Stopping media detaches the actuator, not the station's correction.
      if (phase === 'armed' && keepArmed) return;
      if (phase === 'armed') invalidate('disarmed');
      else suspend('stop');
      clearInterval(timer); timer = null; player = null; source = null;
      if (phase !== 'off') { aud.defaultPlaybackRate = 1; writeRate(1); }
      boundaries.forEach(type => aud.removeEventListener(type, boundary));
      aud.removeEventListener('reserveappend', observeReserveLow);
    }
  };
})();
// Navigation closes the input too; that is not a playback failure to recover from.
window.addEventListener('beforeunload', () => { streamPageUnloading = true; });
window.addEventListener('pageshow', () => { streamPageUnloading = false; });
const mseRestarts = [];
const MSE_MAX_RESTARTS = 3;
const MSE_RESTART_WINDOW = 60000; // 1 minute

async function streamPlay(url, displayText, resolved = false) {
  const route = validateStreamRoute(state.streamRoute, state.streamM3u);
  const stationSource = state.streamM3u;
  streamRateControl.selectStation(url, state.streamM3u);
  const attempt = playbackDiagnostics.attempt;
  playbackDiagnostics.milestone('stop-previous-start', { attempt });
  const stopping = streamStop(true);
  const generation = streamGeneration;
  await stopping;
  const ownsPlayback = () => generation === streamGeneration && !streamPageUnloading
    && state.isStream && !state.userPausedStream && attempt === playbackDiagnostics.attempt;
  if (!ownsPlayback()) return;
  playbackDiagnostics.milestone('stop-previous-end', { attempt });
  await loadProxyConfig();
  if (!ownsPlayback()) return;
  const snapshotKey = JSON.stringify([stationSource, route]);
  const configured = unwrapProxiedUrl(url) && getProxyUrls(unwrapProxiedUrl(url)).some(candidate => {
    const selected = new URL(url), proxy = new URL(candidate);
    return selected.origin === proxy.origin && selected.pathname === proxy.pathname;
  });
  let candidates = resolved ? streamRouteSnapshots.get(snapshotKey) : null;
  if (!candidates && (route || configured) && stationSource) {
    try {
      candidates = await resolveStreamCandidates(stationSource, route, ownsPlayback);
    } catch (error) {
      // A failed direct playlist refresh must not prevent a cached audio URL
      // from starting. It still has no permission to use generic proxies.
      if (route?.mode !== 'direct') throw error;
      candidates = await resolveStreamCandidates(stationSource, route, ownsPlayback, [{ url }]);
    }
    if (!ownsPlayback()) return;
    // An unavailable saved playlist falls back to its own URL in streamEntries.
    // Keep the known audio endpoint instead of treating that playlist as audio.
    if (!route && configured && stationSource !== unwrapProxiedUrl(url)
        && candidates.every(candidate => candidate.endpoint === stationSource)) {
      candidates = await resolveStreamCandidates(unwrapProxiedUrl(url), null, ownsPlayback,
        [{ url: unwrapProxiedUrl(url) }]);
    }
  }
  // A cached standalone URL has no implicit permission to use generic proxies.
  candidates = candidates || (configured ? await resolveStreamCandidates(unwrapProxiedUrl(url), null,
    ownsPlayback, [{ url: unwrapProxiedUrl(url) }]) : []);
  if (!ownsPlayback()) return;
  // A fresh resolution already tried the relay. Cached/history starts try it anew.
  const startUrl = route?.mode === 'ordered' && !resolved ? candidates[0]?.url || url
    : route?.mode === 'relay' && !resolved ? route.url
    : route?.mode === 'direct' ? url : getPlaybackProxyUrls(url)[0];
  if (route?.mode === 'direct') requireHttpsStreamUrl(startUrl);
  if (startUrl !== url) {
    url = startUrl;
    setCurrentStream(url, displayText, stationSource, route);
  }
  const onRelay = () => candidates.find(candidate => candidate.url === url)?.mode === 'relay'
    || route?.mode === 'relay' && url === route.url;
  if (route) playbackDiagnostics.milestone('route-selected', {
    attempt, routeType: candidates.find(candidate => candidate.url === url)?.mode
      || (onRelay() ? 'relay' : route.mode === 'direct' ? 'direct' : 'proxy')
  });
  let started = false, played = false, usedRestart = false, replacing = false;
  let handover = null;
  // Initial HTTP fallback shares the original startup's budget across proxies,
  // including teardown and buffering; established playback has its own episode.
  const startupAt = performance.now();
  let startupFallback = null;
  let httpRecovery = null;
  const httpRetryDelays = [2000, 5000, 10000, 20000, 20000];
  const remainingCandidates = () => orderStreamRecoveryCandidates(candidates, url);
  const headerTimeoutMs = () => {
    const snapshot = recoverySnapshot();
    const reserve = snapshot.programme && Number.isFinite(snapshot.clock) && Number.isFinite(snapshot.reserve)
      ? snapshot.reserve : null;
    return { bufferSeconds: reserve,
      timeoutMs: reserve === null ? 5000 : Math.max(5000, Math.min(10000, (reserve - 10) * 500)) };
  };
  const nextCandidate = recovery => {
    const home = recovery.candidates.find(candidate => candidate.home);
    const reserveHome = home && (recovery.count >= 4
      || performance.now() >= recovery.deadline - headerTimeoutMs().timeoutMs);
    const candidate = reserveHome ? home : recovery.candidates[0];
    if (candidate) {
      recovery.candidates.splice(recovery.candidates.indexOf(candidate), 1);
      if (candidate.home) recovery.candidates = recovery.candidates.filter(item => item.home);
      playbackDiagnostics.milestone('recovery-route-selected', {
        attempt, source: candidate.url, endpoint: candidate.endpoint, routeType: candidate.mode,
        proxy: candidate.proxy, reason: reserveHome ? 'reserved-home' : 'diversity-order',
        retryCount: recovery.count + 1
      });
    }
    return candidate?.url;
  };
  let starvationAt = null, healthyAt = null, replacementDeadline = null, interruptionAt = null;
  let lastClock = null, lastSource = null, lastTick = performance.now();
  let shortWaits = [], waitingAt = null, recoveryDetails = {};
  let episodeAt = null, playbackToast = null, libraryRecovery = false;
  const resetShortWaits = () => { shortWaits = []; waitingAt = null; };
  const episodeDetails = () => episodeAt === null ? {} : {
    episodeMs: performance.now() - episodeAt,
    remainingMs: Math.max(0, episodeAt + 120000 - performance.now())
  };
  const beginEpisode = (now = performance.now(), waiting = false) => {
    episodeAt ??= now;
    playbackDiagnostics.reconnectStart?.(attempt, waiting);
  };
  const recoveryPending = () => replacing || libraryRecovery || replacementDeadline !== null || httpRecovery && !httpRecovery.resumed;
  const allowRecovery = (required = recoveryPending()) => {
    if (!ownsPlayback()) return false;
    if (startupFallback && !played && performance.now() >= startupAt + 60000) {
      stopHttpRecovery('deadline', startupFallback.status); return false;
    }
    if (!required) return true;
    const now = performance.now();
    if (episodeAt !== null && now >= episodeAt + 120000) {
      if (httpRecovery) stopHttpRecovery('episode-deadline');
      else stopRecovery('patience-replacement-timeout', 'episode-deadline');
      return false;
    }
    if (httpRecovery && !httpRecovery.resumed && now >= httpRecovery.deadline) {
      stopHttpRecovery('deadline'); return false;
    }
    if (replacementDeadline !== null && now >= replacementDeadline) {
      stopRecovery('patience-replacement-timeout', 'deadline'); return false;
    }
    return true;
  };
  const recoverySnapshot = () => {
    const clock = aud.currentTime, source = aud.currentSrc;
    let reserve = 0;
    for (let i = 0; i < aud.buffered.length; i++) {
      if (aud.buffered.start(i) <= clock && clock <= aud.buffered.end(i)) {
        reserve = aud.buffered.end(i) - clock; break;
      }
    }
    const programme = !replacing && ['playing', 'retrying', 'switching'].includes(streamPlayer?.state)
      && streamPlayer.playbackMethod === 'mediasource' && source.startsWith('blob:')
      && source === aud.src && !aud.paused && !aud.seeking && !aud.error;
    return { clock, source, reserve, programme,
      eligible: programme && streamPlayer.state === 'playing' && (!handover || handover.ready) };
  };

  // Proxy-specific flags must not change station/relay URLs or signed queries.
  let icyUrl = streamRequestUrl(url, route);
  playbackDiagnostics.watchStream(icyUrl, attempt);

  const stopPlayback = () => {
    // Update intent before asynchronous teardown; an old completion must never
    // pause a different station selected while cleanup was pending.
    state.userPausedStream = true;
    streamStop();
    updatePlayPauseBtn(); updateTimeDisplay();
  };
  const startPlayer = (reconnecting = false) => {
    if (!allowRecovery()) return;
    lastClock = null;
    lastSource = null;
    healthyAt = starvationAt = null;
    started = false;
    resetShortWaits();
    playbackDiagnostics.milestone('player-start', { attempt });
    streamRateControl.prepare();
    playbackToast = streamStartupFeedback.show(reconnecting ? 'Reconnecting…' : 'Connecting to stream…');
    let playerStopped = false;
    const player = streamPlayer = new IcecastMetadataPlayer(icyUrl, {
      audioElement: aud,
      metadataTypes: ['icy'],
      // Only established programme playback earns the shorter replacement wait.
      // Startup proxy fallback still uses ten seconds; neither value caps reserve.
      bufferLength: played ? Math.min(STREAM_STARTUP_BUFFER_SECONDS, 2) : STREAM_STARTUP_BUFFER_SECONDS,
      enableLogging: true,
      onLoad: () => playbackDiagnostics.milestone('library-load', { attempt }),
      onStreamStart: () => playbackDiagnostics.milestone('stream-start', { attempt }),
      onStream: () => playbackDiagnostics.milestone('stream-audio', { attempt }),
      onBuffer: bufferSeconds => {
        playbackDiagnostics.milestone('buffering', { attempt, bufferSeconds });
        if (playerStopped || streamPlayer !== player || !ownsPlayback()) return;
        if (!allowRecovery()) return;
        streamStartupFeedback.update(playbackToast, 'Buffering…');
      },
      onRetry: () => {
        playbackDiagnostics.milestone('retry', { attempt });
        if (!playerStopped && streamPlayer === player && ownsPlayback()) {
          playbackDiagnostics.reconnectStart?.(attempt);
          if (episodeAt !== null && healthyAt === null) libraryRecovery = true;
          if (!allowRecovery()) return;
          streamRateControl.interrupt('retry');
          resetShortWaits();
          healthyAt = starvationAt = null;
        }
      },
      onMetadata: (metadata) => {
        if (playerStopped || streamPlayer !== player || !ownsPlayback()) return;
        document.dispatchEvent(new CustomEvent('streamMetadata', {
          detail: { metadata, displayText }
        }));
      },
      onPlay: () => {
        if (playerStopped || streamPlayer !== player || !ownsPlayback()) return;
        if (!allowRecovery()) return;
        // Library Playing can describe a placeholder, not advancing programme audio.
        playbackDiagnostics.milestone('playback-start', { attempt });
        updatePlayPauseBtn(); updateTimeDisplay();
      },
      onStop: () => {
        playerStopped = true;
        if (streamPlayer !== player || !ownsPlayback()) return;
        if (!replacing && !startupFallback && (!httpRecovery || httpRecovery.resumed)) {
          playbackDiagnostics.reconnectFinish?.('stopped', attempt);
          clearInterval(streamRecoveryTimer); streamRecoveryTimer = null;
          streamRecoveryEvents?.abort(); streamRecoveryEvents = null;
        }
        if (!replacing) streamStartupFeedback.clear(playbackToast);
        updatePlayPauseBtn(); updateTimeDisplay();
      },
      onError: (message, error) => {
        if (streamPageUnloading) return;
        try {
          const msg = String(message || '') + ' ' + String(error?.message || '');
          const isHttpError = error?.name === 'HTTP Response Error';
          const httpStatus = isHttpError ? Number(/^(\d{3}) received from /.exec(error.message)?.[1]) || undefined : undefined;
          const isNetworkError = /network|fetch|abort/i.test(msg);
          playbackDiagnostics.problem('stream-error', {
            category: isHttpError ? 'http' : isNetworkError ? 'network' : error?.name === 'NotAllowedError' ? 'autoplay' : 'decoder',
            priority: isNetworkError ? 0 : 1,
            attempt, errorName: error?.name || null, httpStatus,
            source: url
          });
          // Preserve old diagnostic evidence without changing the current owner.
          if (playerStopped || streamPlayer !== player || !ownsPlayback()) return;
          if (error?.name === 'NotAllowedError') {
            stopPlayback();
            return;
          }
          if (isHttpError || httpRecovery || startupFallback || (onRelay() || route?.mode === 'ordered') && isNetworkError) {
            recoverHttp(player, httpStatus);
            return;
          }
          // Outside a bounded HTTP episode, keep the library's network recovery.
          if (isNetworkError) return;
          // Non-network errors (e.g. MSE internal TypeError) — restart the stream
          const now = Date.now();
          mseRestarts.push(now);
          // Trim to recent window
          while (mseRestarts.length && mseRestarts[0] < now - MSE_RESTART_WINDOW) mseRestarts.shift();
          if (mseRestarts.length > MSE_MAX_RESTARTS) {
            playbackDiagnostics.problem('restart-limit', { priority: 2, persistent: true, source: url, attempt });
            console.error(`streamPlay: ${MSE_MAX_RESTARTS} restarts in ${MSE_RESTART_WINDOW / 1000}s, giving up:`, message, error);
            stopPlayback();
            return;
          }
          console.warn('streamPlay: non-network error, restarting stream:', message, error);
          if (played) beginEpisode();
          if (allowRecovery(true)) {
            replacementDeadline ??= performance.now() + 30000;
            replacePlayer(player, true);
          }
        } catch (handlerError) {
          console.error('streamPlay: onError handler failed:', handlerError);
        }
      },
    });
    player.addEventListener('playing', () => {
      if (!playerStopped && streamPlayer === player && ownsPlayback()) reserveView.reconnect?.('playing');
      // State events precede the getter update. The watchdog also requires
      // progressing native programme audio before completing this handover.
      if (handover?.player === player) handover.ready = true;
    });

    streamHttpFailure = (status, requestAttempt) => {
      if (requestAttempt === attempt && !playerStopped && streamPlayer === player && ownsPlayback()) recoverHttp(player, status);
    };
    streamRequestWait = async (signal, requestAttempt) => {
      // Cancelling an unfinished match can wake the library's retry loop before
      // switchEndpoint has replaced its abort controller. Do not connect using
      // that old controller and immediately spend another uncounted request.
      if (handover?.player === player && handover.switching) await handover.switching;
      const pending = httpRecovery;
      if (requestAttempt !== attempt || !pending?.retaining || pending.resumed) return;
      // The library reports the first body error, but subsequent failures while
      // retrying can go straight to another fetch. They spend the same budget.
      if (pending.nextAt === null && pending.requestStarted) await recoverHttp(player);
      if (!allowRecovery(true) || signal?.aborted) return;
      if (pending.nextAt === null) { pending.requestStarted = true; return; }
      // Let the library retry with its existing decoder, but do not issue the
      // request before the app's backoff. Stop/selection aborts this wait too.
      await new Promise(resolve => {
        const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve(); };
        const timer = setTimeout(finish, Math.max(0, pending.nextAt - performance.now()));
        signal?.addEventListener('abort', finish, { once: true });
        if (signal?.aborted) finish();
      });
      if (signal?.aborted || !ownsPlayback() || streamPlayer !== player || !allowRecovery(true)) return;
      if (httpRecovery === pending && pending.nextAt !== null) {
        pending.nextAt = null;
        pending.requestStarted = true;
        playbackDiagnostics.milestone('http-retry-start', {
          attempt, retryCount: pending.count, recoveryMs: performance.now() - pending.start, ...episodeDetails()
        });
      }
    };
    streamHeaderWait = (controller, signal, requestAttempt, requestId) => {
      if (requestAttempt !== attempt || !played && !startupFallback && !onRelay() && route?.mode !== 'ordered'
          || playerStopped || streamPlayer !== player || !ownsPlayback()
          || signal.aborted || !onRelay() && !(httpRecovery
            ? httpRecovery.candidates.length || candidates.find(candidate => candidate.url === url)?.home
            : remainingCandidates().length)) return;
      const { bufferSeconds, timeoutMs: allowance } = headerTimeoutMs();
      // Leave ten seconds for delivery/matching, then share the remainder
      // between two waits. Each request fixes its own bounded allowance.
      const recovery = played ? httpRecovery : startupFallback;
      const homePending = recovery?.candidates.some(candidate => candidate.home);
      const deadline = recovery ? recovery.deadline - (homePending ? allowance : 0) : Infinity;
      const timeoutMs = Math.max(0, Math.min(allowance, deadline - performance.now()));
      playbackDiagnostics.connectionEvent?.(requestId, 'timeout', { timeoutMs, bufferSeconds });
      playbackDiagnostics.milestone('reconnect-header-wait', { attempt, timeoutMs, bufferSeconds, ...episodeDetails() });
      const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); };
      const timer = setTimeout(() => {
        finish();
        if (playerStopped || streamPlayer !== player || !ownsPlayback() || signal.aborted || !allowRecovery(true)) return;
        playbackDiagnostics.milestone('reconnect-header-timeout', { attempt, timeoutMs, bufferSeconds, ...episodeDetails() });
        playbackDiagnostics.connectionEvent?.(requestId, 'header-timeout');
        // Endpoint switching must claim the old request before it is cancelled.
        // An AbortError escaping while still retrying terminates the library.
        // This controller belongs only to the old wait, even after the switch.
        recoverHttp(player, undefined, true).finally(() => {
          controller.abort(new DOMException('Reconnection response headers timed out', 'AbortError'));
        });
      }, timeoutMs);
      signal.addEventListener('abort', finish, { once: true });
      return finish;
    };
    streamRecoveryAllowed = (owner = player) => owner === player && !playerStopped && streamPlayer === player && allowRecovery();
    playbackDiagnostics.watchPlayer?.(streamPlayer, attempt, sync => {
      if (!playerStopped && streamPlayer === player && ownsPlayback()) reserveView.reconnect?.(sync);
    });
    streamRateControl.watch(streamPlayer);
    streamPlayer.play();
  };

  const stopRecovery = (reason, outcome) => {
    playbackDiagnostics.reconnectFinish?.('stopped', attempt);
    playbackDiagnostics.milestone('patience-timeout', { attempt, ...recoveryDetails, ...episodeDetails(), outcome });
    playbackDiagnostics.problem(reason, { attempt, priority: 2, persistent: true, source: url });
    stopPlayback();
  };
  const stopHttpRecovery = (outcome, httpStatus = httpRecovery?.status ?? startupFallback?.status) => {
    playbackDiagnostics.reconnectFinish?.('stopped', attempt);
    playbackDiagnostics.milestone('http-recovery-stopped', {
      attempt, httpStatus, retryCount: httpRecovery?.count ?? startupFallback?.count ?? 0,
      recoveryMs: httpRecovery ? performance.now() - httpRecovery.start
        : startupFallback ? performance.now() - startupAt : 0, ...episodeDetails(), outcome
    });
    playbackDiagnostics.problem('http-recovery-failed', {
      attempt, category: 'http', httpStatus, priority: 2, persistent: true, source: url
    });
    stopPlayback();
  };
  const recoverHttp = async (player, httpStatus, headerTimeout = false) => {
    if (replacing || !ownsPlayback() || streamPlayer !== player) return;
    // Fetch observes HTTP headers before the library reports the same error.
    // A retained retry must spend one allowance, not schedule twice.
    if (httpRecovery?.retaining && httpRecovery.nextAt !== null) return;
    const now = performance.now();
    if (!played) {
      if (!startupFallback && !onRelay() && route?.mode !== 'ordered' && !(httpStatus >= 400 && httpStatus <= 599)) {
        stopHttpRecovery('not-started', httpStatus); return;
      }
      if (!startupFallback) {
        const alternatives = remainingCandidates();
        if (!alternatives.length) { stopHttpRecovery('not-started', httpStatus); return; }
        startupFallback = { candidates: alternatives, count: 0, status: httpStatus, deadline: startupAt + 60000 };
      }
      startupFallback.status = httpStatus;
      if (!allowRecovery(true)) return;
      if (startupFallback.count >= 5) { stopHttpRecovery('request-limit', httpStatus); return; }
      const nextUrl = nextCandidate(startupFallback);
      if (!nextUrl) { stopHttpRecovery('request-limit', httpStatus); return; }
      startupFallback.count++;
      streamHttpRecovering = true;
      playbackDiagnostics.milestone('startup-proxy-fallback', {
        attempt, httpStatus, retryCount: startupFallback.count, remainingMs: startupAt + 60000 - now
      });
      replacePlayer(player, false, false, nextUrl);
      return;
    }
    beginEpisode(now);
    if (!allowRecovery(true)) return;
    if (!httpRecovery) {
      httpRecovery = { start: now, deadline: now + 60000, count: 0, nextAt: null, resumed: false,
        candidates: remainingCandidates() };
      // HTTP recovery supersedes the shorter patience replacement deadline;
      // both paths share the healthy-playback rearm, not stacked allowances.
      replacementDeadline = null;
      usedRestart = true;
    }
    if (httpStatus !== undefined) httpRecovery.status = httpStatus;
    httpRecovery.resumed = false;
    if (now >= httpRecovery.deadline) { stopHttpRecovery('deadline'); return; }
    if (httpRecovery.count === httpRetryDelays.length) { stopHttpRecovery('request-limit'); return; }
    const nextUrl = nextCandidate(httpRecovery);
    if (onRelay() && !nextUrl) { stopHttpRecovery('request-limit', httpStatus); return; }
    if (nextUrl) {
      httpRecovery.count++;
      httpRecovery.nextAt = null;
      httpRecovery.retaining = false;
      httpRecovery.requestStarted = false;
      streamHttpRecovering = true;
      playbackDiagnostics.milestone('http-proxy-fallback', {
        attempt, httpStatus, ...(headerTimeout ? { trigger: 'header-timeout' } : {}),
        retryCount: httpRecovery.count, recoveryMs: now - httpRecovery.start,
        ...episodeDetails()
      });
      return switchProxy(player, nextUrl);
    }
    const delay = httpRetryDelays[httpRecovery.count++];
    streamHttpRecovering = true;
    httpRecovery.nextAt = now + delay;
    playbackDiagnostics.milestone('http-retry-scheduled', {
      attempt, httpStatus, retryCount: httpRecovery.count, retryDelayMs: delay, recoveryMs: now - httpRecovery.start,
      ...episodeDetails()
    });
    if ((route?.mode === 'relay' || route?.mode === 'ordered' || handover) && recoverySnapshot().programme) {
      httpRecovery.retaining = true;
      handover = { player, ready: false };
      return;
    }
    // Abort the library's retry loop before it can make uncontrolled requests.
    // The existing watchdog owns the delay, cancellation and absolute deadline.
    replacePlayer(player, true, true);
  };
  const switchProxy = async (player, nextUrl) => {
    if (!ownsPlayback() || streamPlayer !== player || !allowRecovery(true)) return;
    if (player.playbackMethod !== 'mediasource' || typeof player.switchEndpoint !== 'function') {
      replacePlayer(player, true, false, nextUrl);
      return;
    }
    const pending = handover = { player, ready: false };
    healthyAt = starvationAt = null;
    resetShortWaits();
    streamRateControl.interrupt('retry');
    playbackToast = streamStartupFeedback.show('Reconnecting…');
    url = nextUrl;
    icyUrl = streamRequestUrl(url, route);
    setCurrentStream(url, displayText, stationSource, route);
    playbackDiagnostics.watchStream(icyUrl, attempt);
    playbackDiagnostics.milestone('http-proxy-start', { attempt, retryCount: httpRecovery.count });
    try {
      // This resolves when switching starts, not when matching has completed.
      // Retain the old decoder; the watchdog owns completion and all deadlines.
      pending.switching = player.switchEndpoint(icyUrl, {});
      await pending.switching;
    } catch (_) {
      if (handover === pending && ownsPlayback() && streamPlayer === player && allowRecovery(true)) {
        replacePlayer(player, true);
      }
    }
  };
  const replacePlayer = async (player, reconnecting = false, waitForHttp = false, replacementUrl = null) => {
    if (replacing || !ownsPlayback() || streamPlayer !== player) return;
    if (!allowRecovery(true)) return;
    replacing = true;
    handover = null;
    if (httpRecovery) httpRecovery.retaining = false;
    playbackToast = streamStartupFeedback.show('Reconnecting…');
    resetShortWaits();
    if (typeof reserveView !== 'undefined') reserveView.interrupt('buffer-reset');
    streamRateControl.stop(true);
    try {
      await detachStreamPlayer(player);
      if (streamPlayer === player && allowRecovery(true) && !waitForHttp) {
        if (replacementUrl) {
          url = replacementUrl;
          icyUrl = streamRequestUrl(url, route);
          setCurrentStream(url, displayText, stationSource, route);
          playbackDiagnostics.watchStream(icyUrl, attempt);
          playbackDiagnostics.milestone(played ? 'http-proxy-start' : 'startup-proxy-start', {
            attempt, retryCount: played ? httpRecovery.count : startupFallback.count
          });
        }
        startPlayer(reconnecting);
      }
    } catch (error) {
      if (ownsPlayback()) {
        if (httpRecovery || startupFallback) stopHttpRecovery('restart-failed');
        else stopRecovery('restart-failed');
      }
    } finally { replacing = false; }
  };

  const recoverStarvation = (now, reserve, details) => {
    recoveryDetails = details;
    beginEpisode(now);
    if (!allowRecovery(true)) return;
    if (usedRestart) { stopRecovery('patience-restart-exhausted'); return; }
    usedRestart = true;
    interruptionAt = starvationAt ?? waitingAt ?? now;
    replacementDeadline = now + 30000;
    playbackDiagnostics.milestone('patience-restart', {
      attempt, ...details, ...episodeDetails(), starvationMs: now - interruptionAt, bufferSeconds: reserve
    });
    replacePlayer(streamPlayer, true);
  };
  const checkShortWaits = (now, reserve) => {
    shortWaits = shortWaits.filter(wait => (wait.end ?? now) > now - 30000);
    if (waitingAt === null) return;
    for (const [windowMs, minimumCount, minimumMs, trigger] of [
      [15000, 6, 2000, 'short-waits'], [30000, 3, 5000, 'repeated-waits']
    ]) {
      if (trigger === 'short-waits' && reserve > 0.12) continue;
      const cutoff = now - windowMs;
      const waits = shortWaits.filter(wait => trigger !== 'short-waits' || wait.nearEmpty);
      const waitCount = waits.filter(wait => wait.start >= cutoff).length;
      const waitingMs = waits.reduce((total, wait) =>
        total + Math.max(0, (wait.end ?? now) - Math.max(wait.start, cutoff)), 0);
      if (waitCount >= minimumCount && waitingMs >= minimumMs) {
        recoverStarvation(now, reserve, { trigger, waitCount, waitingMs, windowMs });
        return;
      }
    }
  };
  // Native events retain sub-tick waits. Playing closes the measured wait but
  // only clock progress in the watchdog can establish healthy playback/rearm.
  streamRecoveryEvents = new AbortController();
  const recoveryEvent = event => {
    if (!allowRecovery()) return;
    const now = performance.now(), { eligible, programme, reserve } = recoverySnapshot();
    if (event.type === 'waiting' && programme && started) {
      beginEpisode(now, true);
      healthyAt = null;
      if (!eligible) libraryRecovery = true;
      playbackToast = streamStartupFeedback.show('Playback issues detected…');
      if (!allowRecovery()) return;
    }
    if (now - lastTick > 1500 || !eligible || !started ||
        ['pause', 'seeking', 'emptied'].includes(event.type)) {
      resetShortWaits();
      healthyAt = starvationAt = null;
      return;
    }
    if (event.type === 'waiting') {
      healthyAt = null;
      if (waitingAt === null) {
        waitingAt = now;
        shortWaits.push({ start: now, end: null, clock: aud.currentTime, nearEmpty: reserve <= 0.12 });
        // Overflow drops old evidence conservatively, never grows without bound.
        if (shortWaits.length > 64) shortWaits.shift();
      }
      checkShortWaits(now, reserve);
    } else if (event.type === 'playing' && waitingAt !== null) {
      shortWaits[shortWaits.length - 1].end = now;
      waitingAt = null;
    }
  };
  ['waiting', 'playing', 'play', 'pause', 'seeking', 'emptied'].forEach(type =>
    aud.addEventListener(type, recoveryEvent, { signal: streamRecoveryEvents.signal }));
  startPlayer();
  // Programme starvation, not silence, startup buffering or a library retry.
  // One forced restart; rearm only after a full minute of progressing playback.
  streamRecoveryTimer = setInterval(() => {
    if (!allowRecovery()) { starvationAt = healthyAt = null; return; }
    const now = performance.now(), elapsed = now - lastTick;
    lastTick = now;
    // A stalled body must also leave H time to connect during startup fallback.
    const pending = !played ? startupFallback : httpRecovery && !httpRecovery.resumed ? httpRecovery : null;
    if (pending && !replacing && pending.candidates.some(candidate => candidate.home)
        && now >= pending.deadline - headerTimeoutMs().timeoutMs) {
      recoverHttp(streamPlayer, undefined, true);
      return;
    }
    if (httpRecovery && !httpRecovery.resumed) {
      if (now >= httpRecovery.deadline) { stopHttpRecovery('deadline'); return; }
      if (!replacing && !httpRecovery.retaining && httpRecovery.nextAt !== null && now >= httpRecovery.nextAt) {
        httpRecovery.nextAt = null;
        playbackDiagnostics.milestone('http-retry-start', {
          attempt, retryCount: httpRecovery.count, recoveryMs: now - httpRecovery.start, ...episodeDetails()
        });
        startPlayer(true);
      }
    }
    const { clock, source, reserve, programme, eligible } = recoverySnapshot();
    const advanced = source === lastSource && lastClock !== null && clock - lastClock > 0.02
      && clock - lastClock <= elapsed / 1000 * 1.5 + 0.1
      // Progress before the Waiting event cannot disprove the new stall.
      && (waitingAt === null || clock - shortWaits[shortWaits.length - 1].clock > 0.02);
    if (source !== lastSource) resetShortWaits();
    lastClock = clock; lastSource = source;
    if (elapsed <= 1500 && advanced && programme && (!handover || handover.ready) && aud.readyState >= 3) {
      libraryRecovery = false;
      streamStartupFeedback.clear(playbackToast);
    }
    if (elapsed > 1500 || !eligible) {
      resetShortWaits();
      starvationAt = healthyAt = null;
      return;
    }
    if (advanced) {
      starvationAt = null;
      // Native Waiting is not proof of a stall when the programme clock moves.
      if (waitingAt !== null) {
        shortWaits[shortWaits.length - 1].end = now;
        waitingAt = null;
      }
      if (aud.readyState >= 3) {
        playbackDiagnostics.reconnectFinish?.('resumed', attempt);
        started = played = true;
        handover = null;
        if (startupFallback) {
          if (startupFallback.count) playbackDiagnostics.milestone('startup-proxy-resumed', {
            attempt, retryCount: startupFallback.count, recoveryMs: now - startupAt, bufferSeconds: reserve
          });
          startupFallback = null;
          streamHttpRecovering = false;
        }
        if (httpRecovery && !httpRecovery.resumed) {
          httpRecovery.resumed = true;
          streamHttpRecovering = false;
          playbackDiagnostics.milestone('http-resumed', {
            attempt, retryCount: httpRecovery.count, recoveryMs: now - httpRecovery.start, bufferSeconds: reserve,
            ...episodeDetails()
          });
        }
        if (replacementDeadline !== null) {
          playbackDiagnostics.milestone('patience-resumed', {
            attempt, ...recoveryDetails, ...episodeDetails(), starvationMs: now - interruptionAt, bufferSeconds: reserve
          });
          replacementDeadline = null;
        }
        if (healthyAt === null) healthyAt = now;
        if (now - healthyAt >= 60000) { usedRestart = false; httpRecovery = null; episodeAt = null; }
      } else healthyAt = null;
      return;
    }
    healthyAt = null;
    if (started && waitingAt !== null) {
      if (now - waitingAt >= 20000) {
        recoverStarvation(now, reserve, { trigger: 'stalled-wait', waitingMs: now - waitingAt });
        return;
      }
      checkShortWaits(now, reserve);
      if (replacing || !ownsPlayback()) return;
    }
    if (!started || reserve > 0.12) { starvationAt = null; return; }
    if (starvationAt === null) {
      starvationAt = now;
      beginEpisode(now);
      playbackToast = streamStartupFeedback.show('Playback issues detected…');
    }
    if (now - starvationAt >= 10000) {
      recoverStarvation(now, reserve, { trigger: 'continuous' });
    } else checkShortWaits(now, reserve);
  }, 250);
}

async function streamStop(keepArmed = false) {
  playbackDiagnostics.reconnectFinish?.('user-cancelled');
  streamGeneration++;
  streamHttpFailure = null;
  streamHeaderWait = null;
  streamRequestWait = null;
  streamRecoveryAllowed = null;
  streamHttpRecovering = false;
  clearInterval(streamRecoveryTimer); streamRecoveryTimer = null;
  streamRecoveryEvents?.abort(); streamRecoveryEvents = null;
  streamStartupFeedback.clear();
  streamRateControl.stop(keepArmed);
  const player = streamPlayer;
  streamPlayer = null;
  await detachStreamPlayer(player);
}

function detachStreamPlayer(player) {
  // Old cleanup must finish before any new player can own the shared element.
  const stopping = streamStopping.then(async () => {
    if (!player) return;
    try { await player.stop(); } catch (_) { /* abort expected */ }
    await player.detachAudioElement();
  });
  streamStopping = stopping.catch(() => {});
  return stopping;
}

function streamIsActive() {
  // Pending owned recovery is still cancellable with Pause, even while its
  // decoder is detached between HTTP attempts. Terminal stops clear this flag.
  return streamPlayer !== null && (streamHttpRecovering && !state.userPausedStream
    || !['stopping', 'stopped'].includes(streamPlayer.state));
}
