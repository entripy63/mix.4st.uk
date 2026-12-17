// Native-buffer/rate history. No audio processing or playback writes.
// Reuses observations for the separate, best-effort sparse reporting path.
// Loaded before visualiser.js; sampling is independent of the selected mode.
const reserveView = (() => {
  const panel = document.getElementById('reserveView');
  const graph = document.getElementById('reserveGraph');
  const plotLeft = 32, plotRight = 44;
  const eventInfo = document.getElementById('reserveEventInfo');
  let inspectEvents = false, selectedEvents = [], eventAnchor = null;
  let inspectionFrame = null, plot = null;
  const cursorLine = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  cursorLine.setAttribute('class', 'reserve-cursor');
  function cancelInspection() {
    if (inspectionFrame !== null) cancelAnimationFrame(inspectionFrame);
    inspectionFrame = null;
  }
  function dismissEvents() {
    cancelInspection();
    inspectEvents = false; selectedEvents = []; eventAnchor = null;
    eventInfo.hidePopover();
    graph.removeAttribute('aria-describedby');
  }
  const historySelect = document.getElementById('reserveHistory');
  const scaleSelect = document.getElementById('reserveScale');
  const rateScaleSelect = document.getElementById('reserveRateScale');
  const topHalf = document.getElementById('reserveTopHalf');
  const backButton = document.getElementById('reserveBack');
  const forwardButton = document.getElementById('reserveForward');
  const latestButton = document.getElementById('reserveLatest');
  const DAY = 86400000;
  const clockFormat = new Intl.DateTimeFormat('en-GB', {
    day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', timeZoneName: 'short'
  });
  const rows = [], events = [];
  let waiting = null, hasPlayed = false, droppedThrough = null;
  let station = null, source = null, segment = 0, cursor = null, estimateEpoch = 0;
  let appendLow = null, appendSince = performance.now();
  let lastEstimate = null; // Display only; never supplied to estimate() or rate control.
  const analyses = { amber: new ReserveAnalysis() };
  const gaps = { amber: null };
  let analysisPlayer = null, recordedRate = aud.playbackRate;
  let reconnecting = null, resumption = null;
  function beginGap(name, reason, named = false, replacement = false) {
    resumption = null;
    const now = performance.now(), analysis = analyses[name];
    if (gaps[name] && !gaps[name].named && now - gaps[name].since > 120000) {
      analysis.reset(false, 'unclassified-gap-expired'); gaps[name] = null;
    }
    if (!gaps[name]) {
      const since = Math.min(now, (rows.at(-1)?.ms ?? now) + 5000);
      analysis.interrupt(since, reason);
      gaps[name] = { since, reason, named, readyAt: null, previous: null,
        allowSource: false, allowPlayer: false, automaticPause: false };
    }
    if (named) {
      if (gaps[name].priming) { analysis.interrupt(gaps[name].since, reason); gaps[name].priming = false; }
      Object.assign(gaps[name], { named, reason, readyAt: null, previous: null });
    }
    if (replacement) Object.assign(gaps[name], { allowSource: true,
      allowPlayer: gaps[name].allowPlayer || replacement === 'player', automaticPause: true });
  }
  function interruptAnalysis(reason = 'source-or-media-state') {
    if (reason === 'retry' && hasPlayed && currentStation() === station) {
      if (!reconnecting) {
        reconnecting = { type: 'reconnect', ms: performance.now(), wallMs: Date.now(),
          endMs: null, sync: null, waited: !!waiting };
        events.push(reconnecting);
      }
      reconnecting.sync = null;
      if (!gaps.amber && !state.userPausedStream && !aud.paused && !aud.seeking && !aud.srcObject
        && aud.readyState >= 3 && streamPlayer === analysisPlayer
        && streamPlayer?.playbackMethod === 'mediasource' && aud.currentSrc === source
        && aud.playbackRate === recordedRate && !reconnecting.waited
        && analyses.amber.last && performance.now() - analyses.amber.last.receiptMs <= 15000) {
        // Preserve the unpublished tail provisionally. Nothing can consume it
        // until exact frame sync and two genuinely fresh advancing observations.
        resumption = { event: reconnecting, last: resumption?.last ?? analyses.amber.last,
          player: streamPlayer, source, synced: false, played: false, points: [] };
        return;
      }
    }
    resumption = null;
    if (['retry', 'buffer-reset'].includes(reason) && hasPlayed && currentStation() === station
      && !state.userPausedStream && !aud.seeking && !aud.srcObject
      && (streamPlayer?.playbackMethod === 'mediasource'
        // A failed owned replacement can be replaced again before MSE exists.
        || reason === 'buffer-reset' && streamPlayer && !streamPlayer.playbackMethod
          && Object.values(gaps).some(gap => gap?.named && gap.automaticPause
            && (streamPlayer === analysisPlayer || gap.allowPlayer)))) {
      for (const name of Object.keys(analyses)) beginGap(name, reason, true, reason === 'buffer-reset' && 'player');
    } else {
      for (const [name, analysis] of Object.entries(analyses)) { analysis.reset(false, reason); gaps[name] = null; }
    }
    recordedRate = aud.playbackRate;
  }
  // Called from the owned library event boundary, not from saved diagnostics.
  function reconnect(type) {
    if (!reconnecting || currentStation() !== station) return;
    if (['playing', 'player stopped', 'backend changed', 'paused', 'seek', 'ended'].includes(type)) {
      Object.assign(reconnecting, { endMs: performance.now(), endWallMs: Date.now(), reason: type });
      reconnecting = null;
      if (resumption && type === 'playing') resumption.played = true;
      else if (resumption) beginGap('amber', 'retry', true);
    } else {
      reconnecting.sync = type;
      if (resumption && type === 'frames') resumption.synced = true;
      else if (resumption) beginGap('amber', 'retry', true);
    }
  }
  // The actuator supplies the exact media-clock position of its known writes;
  // asynchronously delivered native ratechange events cannot reconstruct ramps.
  function rateChange() {
    const change = { ms: performance.now(), media: aud.currentTime, rate: ppm(aud.playbackRate) };
    for (const analysis of Object.values(analyses)) analysis.rateChange(change);
    recordedRate = aud.playbackRate;
  }
  let viewEnd = null; // Null follows live sampling; a timestamp holds a historical window.
  let windowMs = Number(historySelect.value) * 3600000;

  const ppm = value => (value - 1) * 1e6;
  const signed = value => (value < -0.05 ? '−' : '+') + Math.abs(value).toFixed(1);
  function currentStation() {
    if (state.isStream && (state.streamM3u || state.streamUrl)) {
      const url = new URL(state.streamM3u || state.streamUrl, window.location.href);
      return state.streamM3u ? url.href : url.searchParams.get('url') || url.href;
    }
    return null;
  }
  // Keep only a bounded summary, not a per-packet history. The minimum prevents
  // later, fuller appends in a burst from overwriting its first low observation.
  aud.addEventListener('reserveappend', ({ detail: observation }) => {
    const now = performance.now();
    if (!state.isStream || aud.srcObject || streamPlayer?.playbackMethod !== 'mediasource'
      || aud.paused || aud.seeking || aud.ended || observation.source !== aud.currentSrc
      || observation.ms < appendSince || now - observation.ms > 15000
      || observation.rate !== aud.playbackRate) return;
    if (!appendLow) appendLow = { ...observation, count: 1 };
    else {
      const count = appendLow.count + 1;
      const completionMs = Math.max(appendLow.completionMs, observation.completionMs);
      if (observation.reserve < appendLow.reserve) appendLow = { ...observation };
      Object.assign(appendLow, { count, completionMs });
    }
  });

  function finishWait(reason, now = performance.now()) {
    if (!waiting) return;
    Object.assign(waiting, { endMs: now, endWallMs: Date.now(), reason });
    waiting = null;
  }
  function observeEvent(type) {
    // Initial loading and a newly selected station are not recovery failures.
    if (!hasPlayed || currentStation() !== station) return;
    if (['waiting', 'pause', 'seeking', 'emptied', 'error', 'ended', 'loadstart'].includes(type)) {
      if (type === 'waiting' && (reconnecting || resumption)) (reconnecting || resumption.event).waited = true;
      if (resumption) beginGap('amber', `media:${type}`, true);
    }
    const now = performance.now();
    const native = !aud.srcObject && !String(aud.currentSrc || aud.src).startsWith('data:')
      && streamPlayer?.playbackMethod === 'mediasource';
    if (type === 'waiting' && native && !waiting && !aud.paused && !aud.seeking && !state.userPausedStream) {
      waiting = { type: 'waiting', ms: now, wallMs: Date.now(), endMs: null };
      events.push(waiting);
    }
    if (type === 'emptied' && (native || rows.at(-1)?.rate != null)) {
      events.push({ type: 'reset', ms: now, wallMs: Date.now() });
    }
    if (type === 'pause' && !Object.values(gaps).some(gap => gap?.automaticPause)) reconnect('paused');
    if (type === 'seeking') reconnect('seek');
    if (type === 'ended') reconnect('ended');
    if (['playing', 'pause', 'seeking', 'ended', 'error'].includes(type)) finishWait(type, now);
  }

  function sample(interrupted = false) {
    const now = performance.now();
    const selected = currentStation();
    if (selected !== station) {
      rows.length = 0; cursor = null; source = null; segment++; appendLow = null; viewEnd = null;
      events.length = 0; waiting = null; reconnecting = null; hasPlayed = false; droppedThrough = null;
      station = selected;
      lastEstimate = null;
      interruptAnalysis();
    }
    let trend = null;
    if (station) {
      if (streamPlayer !== analysisPlayer) {
        if (!Object.values(gaps).some(gap => gap?.allowPlayer)) interruptAnalysis('unowned-player-change');
        analysisPlayer = streamPlayer;
        for (const gap of Object.values(gaps)) if (gap) gap.allowPlayer = false;
      }
      const media = aud.currentTime;
      const currentSource = aud.srcObject || aud.currentSrc || aud.src;
      const changedSource = currentSource !== source;
      if (changedSource) {
        if (source && !Object.values(gaps).some(gap => gap?.allowSource)) interruptAnalysis('unowned-source-change');
        source = currentSource; segment++; appendLow = null;
      }
      let reserve = null;
      const native = !aud.srcObject && String(currentSource).startsWith('blob:')
        && streamPlayer?.playbackMethod === 'mediasource';
      if (native && Number.isFinite(media)) {
        for (let i = 0; i < aud.buffered.length; i++) {
          if (aud.buffered.start(i) <= media && media <= aud.buffered.end(i)) {
            reserve = aud.buffered.end(i) - media;
            break;
          }
        }
      }
      const last = rows.at(-1);
      if (last && (now - last.ms > 15000 || media < last.media
          || media - last.media > (now - last.ms) / 1000 * aud.playbackRate + 1)) {
        if (now - last.ms <= 15000 && !changedSource
          && !Object.values(gaps).some(gap => gap?.allowSource)) interruptAnalysis('media-clock-jump');
        else for (const name of Object.keys(analyses)) if (!gaps[name]) beginGap(name, 'missing-input');
        segment++; appendLow = null; appendSince = now;
      }
      if (state.userPausedStream || aud.ended || aud.seeking || aud.srcObject || !Number.isFinite(media)
        || !Number.isFinite(aud.playbackRate) || aud.playbackRate !== recordedRate
        || streamPlayer?.playbackMethod && streamPlayer.playbackMethod !== 'mediasource'
        || aud.paused && !Object.values(gaps).some(gap => gap?.automaticPause)) interruptAnalysis();
      const running = native && !aud.paused && !aud.ended && !aud.seeking && !state.userPausedStream;
      const appended = running && !interrupted && appendLow && now - appendLow.ms <= 15000
        && (!last || now - last.ms <= 15000) ? appendLow : null;
      rows.push({ ms: now, wallMs: Date.now(), media, reserve, rate: native ? ppm(aud.playbackRate) : null,
        segment, running, estimateEpoch,
        appendReserve: appended?.reserve ?? null, appendCount: appended?.count ?? 0,
        appendAgeMs: appended ? now - appended.ms : null, appendMs: appended?.ms ?? null,
        appendMedia: appended?.media ?? null,
        appendCompletionMs: appended?.completionMs ?? null,
        eligible: running && !interrupted && aud.readyState >= 3 && streamPlayer.state === 'playing' });
      const row = rows.at(-1);
      if (resumption && (!running || interrupted || aud.readyState < 3
        || now - (resumption.points.at(-1) ?? resumption.last).receiptMs > 15000 || media <= resumption.last.media)) {
        beginGap('amber', 'retry', true);
      }
      for (const [name, analysis] of Object.entries(analyses)) {
        const valid = row.eligible && row.reserve > 0 && media > 0 && appended;
        if (gaps[name] && !gaps[name].named && now - gaps[name].since > 120000) {
          analysis.reset(false, 'unclassified-gap-expired'); gaps[name] = null;
        }
        if (!valid) {
          if (resumption) continue;
          if (running || gaps[name]?.automaticPause) beginGap(name, 'missing-input');
          if (gaps[name]) {
            if (gaps[name].priming) { analysis.interrupt(gaps[name].since, gaps[name].reason); gaps[name].priming = false; }
            gaps[name].readyAt = null; gaps[name].previous = null;
          }
          continue;
        }
        const point = {
          ms: appended.ms, receiptMs: now,
          reserve: appended.reserve, media: appended.media,
          rate: ppm(appended.rate), context: estimateEpoch
        };
        if (resumption) {
          if (!resumption.synced || !resumption.played || point.ms < resumption.event.endMs) continue;
          const previous = resumption.points.at(-1) ?? resumption.last;
          if (point.ms <= previous.ms || point.ms - previous.ms > 15000 || point.media <= previous.media) {
            beginGap(name, 'retry', true);
          } else {
            resumption.points.push(point);
            if (resumption.points.length < 2) continue;
            // No interpolation or extra support: the ordinary detector still
            // adjudicates real steps/dips across these original observations.
            for (const fresh of resumption.points) analysis.push(fresh);
            resumption = null;
            continue;
          }
        }
        const gap = gaps[name];
        if (gap) {
          const previous = gap.previous;
          gap.previous = point;
          if (!previous || point.media <= previous.media || point.ms <= previous.ms) {
            if (gap.priming) { analysis.interrupt(gap.since, gap.reason); gap.priming = false; }
            gap.readyAt = null; continue;
          }
          gap.readyAt ??= now;
          if (gap.named && now - gap.readyAt < 60000) {
            // Overlap admission with the analyser's startup exclusion. The gap
            // still owns readiness/replacement permissions and publishes nothing.
            if (analysis.clean.length) { analysis.push(point); gap.priming = true; }
            continue;
          }
          gaps[name] = null;
        }
        analysis.push(point);
      }
      // Fresh estimates remain baseline-relative during recovery. Unavailable
      // evidence still leaves a gap; remembered readouts never fill history.
      trend = estimate();
      rows.at(-1).correction = trend.available ? trend.remainingCorrectionPpm : null;
      rows.at(-1).imbalance = trend.available ? ppm(trend.nominalRate) : null;
      rows.at(-1).windowMinutes = trend.windowMinutes;
      // Explicit memory and age bounds, even under repeated media events.
      while (rows.length && (rows[0].ms < now - 7 * DAY || rows.length > 126000)) rows.shift();
      if (rows.at(-1).eligible && reserve !== null) hasPlayed = true;
      // An emptied source or temporary startup placeholder is not proof of a
      // backend switch: a wait may legitimately continue across buffer resets.
      if (!streamPlayer || ['stopping', 'stopped'].includes(streamPlayer.state)) {
        finishWait('player stopped', now); reconnect('player stopped');
      } else if (streamPlayer?.playbackMethod && streamPlayer.playbackMethod !== 'mediasource') {
        finishWait('backend changed', now); reconnect('backend changed');
      }
      const oldest = rows[0].ms;
      for (let i = events.length - 1; i >= 0; i--) {
        if (events[i] !== waiting && events[i] !== reconnecting && (events[i].endMs ?? events[i].ms) < oldest) events.splice(i, 1);
      }
      // Keep an ongoing interval even during an event storm. Disclose count loss
      // rather than silently presenting an incomplete event history as complete.
      while (events.length > 2000) {
        const [removed] = events.splice(events.findIndex(event => event !== waiting && event !== reconnecting), 1);
        droppedThrough = Math.max(droppedThrough ?? 0, removed.endMs ?? removed.ms);
      }
      if (droppedThrough < oldest) droppedThrough = null;
    }
    appendLow = null; // Never carry a remembered trough into a window without new appends.
    appendSince = now; // A late completion cannot import a pre-sample observation.
    if (typeof rateObservationReports !== 'undefined') {
      rateObservationReports.observe(station, rows.at(-1), trend);
    }
    render(trend);
  }

  function observationReason() {
    const last = rows.at(-1), now = performance.now();
    if (!last || !last.eligible || last.reserve === null || last.rate === null
      || now - last.ms > 15000 || last.estimateEpoch !== estimateEpoch
      || currentStation() !== station || (aud.srcObject || aud.currentSrc || aud.src) !== source
      || aud.paused || aud.ended || aud.seeking || state.userPausedStream || aud.readyState < 3
      || streamPlayer?.playbackMethod !== 'mediasource' || streamPlayer.state !== 'playing'
      || streamPlayer !== analysisPlayer || aud.playbackRate !== recordedRate) {
      return 'Waiting for fresh, uninterrupted MSE playback at a steady rate.';
    }
    if (last.appendReserve === null || last.appendAgeMs === null
      || now - last.ms + last.appendAgeMs > 15000 || !Number.isFinite(last.appendMedia)) {
      return 'Waiting for fresh pre-append observations.';
    }
    return null;
  }

  function averagingHours(hours) {
    if (hours === undefined) return analyses.amber.maxMinutes / 60;
    if (![2, 3, 4, 6].includes(hours)) throw new RangeError('Averaging must be 2, 3, 4 or 6 hours.');
    if (hours === averagingHours()) return hours;
    for (const analysis of Object.values(analyses)) {
      analysis.maxMinutes = hours * 60;
      analysis.prune(performance.now());
    }
    lastEstimate = null;
    render();
    return hours;
  }

  function estimate(estimateSource = 'amber') {
    if (estimateSource !== 'amber') throw new Error('Reserve low is the only estimate source.');
    const minutes = analyses[estimateSource].maxMinutes;
    if (resumption && (performance.now() - (resumption.points.at(-1) ?? resumption.last).receiptMs > 15000
      || streamPlayer !== resumption.player || aud.currentSrc !== resumption.source
      || currentStation() !== station || aud.paused || aud.seeking || aud.ended || aud.srcObject
      || state.userPausedStream || aud.readyState < 3 || aud.playbackRate !== recordedRate)) {
      beginGap(estimateSource, 'retry', true);
    }
    const reason = observationReason();
    if (reason && !resumption && !gaps[estimateSource] && currentStation() === station && hasPlayed
      && streamPlayer === analysisPlayer && aud.playbackRate === recordedRate && !aud.paused
      && !aud.ended && !aud.seeking && !state.userPausedStream && !aud.srcObject
      && streamPlayer?.playbackMethod === 'mediasource') beginGap(estimateSource, 'missing-input');
    const last = rows.at(-1);
    const analysis = analyses[estimateSource], gap = gaps[estimateSource];
    if (gap && !gap.named && performance.now() - gap.since > 120000) {
      analysis.reset(false, 'unclassified-gap-expired'); gaps[estimateSource] = null;
    }
    const result = analysis.estimate(minutes, performance.now());
    if (reason || gaps[estimateSource]) Object.assign(result, { available: false,
      reason: reason || 'Retained history; validating resumed playback.',
      supportedGap: !!gaps[estimateSource] && analysis.clean.length > 0,
      interruption: gaps[estimateSource] && { reason: gap.reason,
        ageSeconds: (performance.now() - gap.since) / 1000, resuming: gap.readyAt !== null } });
    if (resumption) Object.assign(result, { available: false, reason: 'Validating frame-matched reconnection.',
      supportedGap: analysis.clean.length > 0,
      interruption: { reason: 'retry', ageSeconds: (performance.now() - resumption.event.ms) / 1000,
        resuming: resumption.played && resumption.synced } });
    const recovery = typeof streamRateControl === 'undefined' ? null : streamRateControl.status().recovery;
    // The fit already accounts for actual rate history, including recovery ramps.
    // Keep the normal baseline and continuity metadata even through analysis gaps.
    result.correctionBaseRate = recovery?.enabled ? 1 + recovery.baselinePpm / 1e6 : aud.playbackRate;
    if (result.available) result.remainingCorrectionPpm = (result.nominalRate - result.correctionBaseRate) * 1e6;
    return { ...result, source: estimateSource, windowMinutes: minutes,
      segment: last?.segment, epoch: last?.estimateEpoch };
  }

  // First row at/after a time, or strictly after it for an upper bound.
  // Shared by visible-window selection and nearest-sample inspection.
  function rowBound(ms, upper = false) {
    let low = 0, high = rows.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (rows[mid].ms < ms || upper && rows[mid].ms === ms) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  function describeEvent(event, now = performance.now()) {
    const start = clockFormat.format(event.wallMs);
    if (event.type === 'reset') return `Buffer reset: ${start}`;
    const elapsed = (event.endMs ?? now) - event.ms;
    const duration = elapsed < 1000 ? `${Math.round(elapsed)}ms` : `${(elapsed / 1000).toFixed(1)}s`;
    const reason = { playing: 'resumed', pause: 'paused', seeking: 'seek' }[event.reason] || event.reason;
    if (event.type === 'reconnect') return `Reconnection: ${start} — ${event.endMs === null ? 'ongoing' : clockFormat.format(event.endWallMs)}`
      + ` (${duration}${reason ? ', ' + reason : ''}) · `
      + ({ frames: 'frame-matched', pcm: 'PCM sync', failed: 'sync failed', 'later frames': 'later-frame sync' }[event.sync] || 'sync unverified')
      + (event.waited ? ' · playback wait recorded' : ' · no playback wait recorded');
    return `Waiting: ${start} — ${event.endMs === null ? 'ongoing' : clockFormat.format(event.endWallMs)}`
      + ` (${duration}${reason ? ', ' + reason : ''})`;
  }

  function render(sampleTrend = null) {
    cancelInspection();
    if (currentStation() !== station) lastEstimate = null;
    if (panel.hidden) { plot = null; return; }
    const now = performance.now();
    // Retention and larger spans can move the earliest complete window forward.
    const earliestEnd = Math.min(now, (rows[0]?.ms ?? now) + windowMs);
    if (viewEnd !== null) {
      viewEnd = Math.max(earliestEnd, viewEnd);
      if (viewEnd >= now) viewEnd = null;
    }
    const to = viewEnd ?? now, from = to - windowMs;
    const start = rowBound(from), end = rowBound(to, true);
    backButton.disabled = to <= earliestEnd;
    forwardButton.disabled = latestButton.disabled = viewEnd === null;
    const last = rows.at(-1);
    const showRate = panel.querySelector('[data-reserve-trace="rate"]').checked;
    const showCorrection = panel.querySelector('[data-reserve-trace="correction"]').checked;
    const showImbalance = panel.querySelector('[data-reserve-trace="imbalance"]').checked;
    // Lay out once in CSS pixels. Reuse each row's column for all traces.
    const width = graph.clientWidth, right = width - plotRight, plotWidth = right - plotLeft;
    const x = ms => plotLeft + (ms - from) / windowMs * plotWidth;
    const columns = new Int32Array(end - start);
    let maxReserve = 0, maxRate = 0;
    for (let i = start; i < end; i++) {
      const row = rows[i];
      columns[i - start] = Math.floor(x(row.ms));
      maxReserve = Math.max(maxReserve, row.appendReserve ?? 0);
      maxRate = Math.max(maxRate, showRate ? Math.abs(row.rate ?? 0) : 0,
        showCorrection ? Math.abs(row.correction ?? 0) : 0,
        showImbalance ? Math.abs(row.imbalance ?? 0) : 0);
    }
    const scale = scaleSelect.value === 'auto' ? Math.max(6, Math.ceil(maxReserve / 6) * 6) : Number(scaleSelect.value);
    const minimum = topHalf.getAttribute('aria-pressed') === 'true' ? scale / 2 : 0;
    const recovery = typeof streamRateControl === 'undefined' ? null : streamRateControl.status().recovery;
    document.getElementById('reserveRecoveryStatus').textContent =
      `Recovery (${recovery?.enabled ? 'enabled' : 'disabled'}) · reference: `
      + (recovery?.reference == null ? '—' : recovery.reference.toFixed(3) + ' s')
      + ' · entryThreshold: '
      + (recovery?.entryThreshold == null ? '—' : recovery.entryThreshold.toFixed(3) + ' s');
    const recovering = recovery?.enabled && recovery.mode === 'recovery';
    // Unit-rate conversion can put an exact 300ppm boundary a few ulps above it.
    const rateScale = rateScaleSelect.value === 'auto'
      ? Math.min(900, Math.max(300, Math.ceil((maxRate - 1e-6) / 300) * 300))
      : Number(rateScaleSelect.value);
    document.getElementById('reserveNow').textContent = last?.reserve == null ? '—' : last.reserve.toFixed(3) + ' s';
    document.getElementById('reserveRateNow').textContent = last?.rate == null ? '—' : signed(last.rate) + ' ppm';
    const appendFresh = last?.running && last.appendReserve !== null && last.appendAgeMs !== null
      && now - last.ms + last.appendAgeMs <= 15000;
    document.getElementById('reserveAppendNow').textContent = appendFresh ? last.appendReserve.toFixed(3) + ' s' : '—';
    document.getElementById('reserveAppendStatus').textContent = appendFresh
      ? `Reserve low: minimum of ${last.appendCount} verified append observations since the preceding sample; `
        + `low observed ${((now - last.ms + last.appendAgeMs) / 1000).toFixed(1)}s ago. `
        + `Largest completion-callback interval ${(last.appendCompletionMs).toFixed(1)}ms.`
      : 'No fresh verified pre-append observation in the latest sampling window. Current reserve remains independent.';
    let message = !station ? 'Select a live stream to collect reserve history.'
      : last?.rate == null ? 'Native MSE reserve unavailable for this source/backend.'
      : !last.running ? 'Playback paused or interrupted; traces break here.' : '';
    if (last && now - last.ms > 15000) message = 'Latest observation is stale; no samples are backfilled.';
    if (viewEnd !== null) message = 'Viewing history · readouts stay live. ' + message;
    if (droppedThrough !== null && from <= droppedThrough) message += ' Older event markers omitted (count limit).';
    document.getElementById('reserveStatus').textContent = message.trim();
    const trend = sampleTrend ?? estimate();
    if (trend.available) lastEstimate = trend;
    const displayed = trend.available ? trend : lastEstimate;
    const stale = !trend.available && displayed !== null;
    const previous = stale ? ' (previous)' : '';
    const slope = document.getElementById('reserveSlope');
    const balance = document.getElementById('reserveBalance');
    slope.textContent = displayed
      ? `${displayed.secondsPerHour < 0 ? '−' : '+'}${Math.abs(displayed.secondsPerHour).toFixed(3)} s/h${previous}` : '—';
    balance.parentElement.title = recovering
      ? 'Remaining correction and its trace are relative to the normal baseline, not the temporary recovery rate; this is not a recovery instruction.' : '';
    balance.textContent = displayed
      ? signed(displayed.remainingCorrectionPpm) + ' ppm' + previous : '—';
    const staleDetail = stale
      ? `Previous estimate from ${((now - displayed.sampleMs) / 60000).toFixed(1)}m ago at element rate ${signed(ppm(displayed.baseRate))} ppm; not updating and not the current remaining correction.` : '';
    for (const value of [slope, balance]) {
      value.classList.toggle('reserve-estimate-stale', stale);
      value.title = staleDetail;
    }
    document.getElementById('reserveEstimateStatus').textContent = trend.available
      ? `${trend.observedMinutes.toFixed(1)}m supported across ${trend.sectionCount} sections · ${trend.sampleCount} observations · joint slope with separate section levels · confirmed through ${trend.delaySeconds.toFixed(0)}s ago. Balance target ${signed(ppm(trend.nominalRate))} ppm (${trend.nominalRate.toFixed(7)}× relative to 1×).`
        + (Math.abs(ppm(trend.nominalRate)) > 500 ? ' Outside trial limits; applying will clamp.' : '')
      : trend.reason + (stale ? ' ' + staleDetail : '');
    document.getElementById('reserveEstimateStatus').textContent =
      'Estimate source: Reserve low. '
      + document.getElementById('reserveEstimateStatus').textContent;
    if (recovering && displayed) {
      document.getElementById('reserveEstimateStatus').textContent +=
        ` Remaining correction ${signed(displayed.remainingCorrectionPpm)} ppm${previous}: balance only, relative to normal baseline ${signed(ppm(displayed.correctionBaseRate))} ppm; not a recovery instruction.`;
    }

    graph.setAttribute('viewBox', `0 0 ${width} 184`);
    const yr = value => 154 - (value - minimum) / (scale - minimum) * 130;
    const yp = value => 89 - value / rateScale * 65;
    const text = (xx, yy, label, anchor = 'start', className = '') =>
      `<text class="${className}" x="${xx}" y="${yy}" text-anchor="${anchor}">${label}</text>`;
    let svg = text(plotLeft, 14, 'Reserve low (s)', 'start', 'reserve-axis')
      + text(right, 14, 'Rate (ppm)', 'end', 'reserve-rate-axis');
    const visibleEvents = events.filter(event => event.ms <= to && (event.endMs ?? (event.type !== 'reset' ? now : event.ms)) >= from);
    // Only waits shade their duration. Reconnection starts share a single thin
    // line per screen column; retain every real interval for inspection.
    const bands = [], reconnectColumns = new Set(), resets = new Map();
    for (const event of visibleEvents) {
      const xx = Math.max(plotLeft, x(event.ms));
      if (event.type === 'reset') {
        const column = Math.round(xx);
        if (!resets.has(column)) resets.set(column, []);
        resets.get(column).push(event);
      } else if (event.type === 'reconnect') {
        reconnectColumns.add(Math.min(Math.floor(right) - 0.5, Math.floor(xx) + 0.5));
      } else {
        const minimumWidth = 2;
        const end = Math.min(right, Math.max(xx + minimumWidth, x(event.endMs ?? now)));
        const band = bands.at(-1);
        const left = Math.min(xx, right - minimumWidth);
        if (band && left <= band.end) band.end = Math.max(band.end, end);
        else bands.push({ left, end });
      }
    }
    for (const band of bands) svg += `<rect class="reserve-wait" x="${band.left}" y="24" width="${band.end - band.left}" height="130"/>`;
    for (const column of reconnectColumns) svg += `<path class="reserve-reconnect" role="img" aria-label="Reconnection (inspect for details)" d="M${column} 24V154"/>`;
    // One timeline and plot area; independent, colour-matched axes. Equal
    // heights of differently scaled traces do not imply equal quantities.
    for (let i = 0; i <= 6; i++) {
      const value = minimum + i * (scale - minimum) / 6, y = yr(value), rate = (i - 3) * (rateScale / 3);
      svg += `<path class="reserve-grid" d="M${plotLeft} ${y}H${right}"/>`
        + text(plotLeft - 7, y + 4, value, 'end', 'reserve-axis')
        + text(right + 7, y + 4, rate > 0 ? '+' + rate : rate, 'start', 'reserve-rate-axis');
    }
    // Keep daily cycles and the three-part short ranges on natural boundaries.
    const ticks = ({ 0.25: 3, 3: 3, 72: 3, 120: 5, 168: 7 })[windowMs / 3600000]
      ?? (plotWidth < 280 ? 2 : 4);
    for (let i = 0; i <= ticks; i++) {
      const ago = now - to + windowMs * (ticks - i) / ticks;
      const label = !ago ? 'Now' : ago >= DAY ? '−' + +(ago / DAY).toFixed(2) + 'd'
        : ago >= 3600000 ? '−' + +(ago / 3600000).toFixed(2) + 'h'
          : '−' + +(ago / 60000).toFixed(1) + 'm';
      svg += text(plotLeft + plotWidth * i / ticks, 176, label, i === 0 ? 'start' : i === ticks ? 'end' : 'middle');
    }
    // Preserve first/last and min/max in each screen column for EACH trace.
    // Keep discontinuity boundaries too: missing observations must not be joined.
    function path(key, y) {
      const points = [];
      const estimated = key === 'correction' || key === 'imbalance';
      let first = -1, last, min, max;
      const flush = () => {
        if (first < 0) return;
        const extrema = [first];
        if (min !== first) extrema.push(min);
        if (max !== first && max !== min) extrema.push(max);
        if (last !== first && last !== min && last !== max) extrema.push(last);
        points.push(...extrema.sort((a, b) => rows[a].ms - rows[b].ms));
        first = -1;
      };
      let previous = null;
      for (let i = start; i < end; i++) {
        const row = rows[i];
        // Keep out-of-scale points so clipping retains boundary crossings.
        if (row[key] == null || !row.running) {
          flush();
          if (previous) points.push(null);
          previous = null; continue;
        }
        if (previous && (row.segment !== previous.segment
          || row.ms - previous.ms > 15000
          || estimated && (row.estimateEpoch !== previous.estimateEpoch
            || row.windowMinutes !== previous.windowMinutes))) {
          flush(); points.push(null);
        }
        if (first >= 0 && columns[i - start] !== columns[first - start]) flush();
        if (first < 0) first = min = max = i;
        else {
          if (row[key] <= rows[min][key]) min = i;
          if (row[key] >= rows[max][key]) max = i;
        }
        last = i; previous = row;
      }
      flush();
      let move = true;
      return points.map(index => {
        if (index === null) { move = true; return ''; }
        const row = rows[index];
        const command = move ? 'M' : 'L'; move = false;
        return `${command}${x(row.ms).toFixed(2)} ${y(row[key]).toFixed(2)}`;
      }).join(' ');
    }
    svg += `<defs><clipPath id="reserveTraceClip"><rect x="${plotLeft}" y="24" width="${plotWidth}" height="130"/></clipPath></defs>`
      + `<g clip-path="url(#reserveTraceClip)">`;
    for (const [key, className, y] of [
      ['appendReserve', 'reserve-append', yr],
      ['rate', 'reserve-rate', yp],
      ['correction', 'reserve-correction', yp], ['imbalance', 'reserve-imbalance', yp]
    ]) {
      if (key === 'correction' ? showCorrection : panel.querySelector(`[data-reserve-trace="${key}"]`).checked) {
        svg += `<path class="${className}" d="${path(key, y)}"/>`;
      }
    }
    svg += '</g>';
    for (const [xx, group] of resets) {
      const label = group.length === 1 ? describeEvent(group[0]) : `${group.length} buffer resets (inspect for times)`;
      svg += `<path class="reserve-reset" role="img" aria-label="${label}" d="M${xx} 25l4 5-4 5-4-5Z"/>`;
    }
    graph.innerHTML = svg;
    graph.appendChild(cursorLine);
    plot = { from, span: windowMs, start, end, x, plotWidth, visibleEvents };
    updateInspection();
  }

  function updateInspection() {
    if (panel.hidden || !plot || currentStation() !== station) {
      cursorLine.setAttribute('visibility', 'hidden');
      dismissEvents(); return;
    }
    const { from, span, start, end, x, plotWidth, visibleEvents } = plot;
    const now = performance.now();
    const inspect = document.getElementById('reserveInspect');
    if (cursor !== null && start < end) {
      const time = from + cursor * span;
      const next = Math.max(start, Math.min(end - 1, rowBound(time)));
      let index = next > start && Math.abs(rows[next - 1].ms - time) < Math.abs(rows[next].ms - time)
        ? next - 1 : next;
      // Match the existing latest-observation tie break, including equal times.
      index = Math.min(end, rowBound(rows[index].ms, true)) - 1;
      const row = rows[index];
      const xx = x(row.ms);
      cursorLine.setAttribute('d', `M${xx} 24V154`);
      cursorLine.removeAttribute('visibility');
      inspect.textContent = `${clockFormat.format(row.wallMs)} · ${((now - row.ms) / 60000).toFixed(1)}m ago · `
        + (row.reserve == null ? 'reserve unavailable' : `${row.reserve.toFixed(3)}s`)
        + (row.appendReserve == null ? '' : ` · low ${row.appendReserve.toFixed(3)}s`)
        + (row.rate == null ? '' : ` · rate ${signed(row.rate)}ppm`)
        + (row.correction == null ? ' · correction unavailable'
          : ` · remaining ${signed(row.correction)}ppm (${row.windowMinutes / 60}h trend)`)
        + (row.imbalance == null ? ' · imbalance unavailable' : ` · imbalance ${signed(row.imbalance)}ppm`)
        + (!row.running ? ' · interrupted' : '');
      const nearby = visibleEvents.filter(event => {
        const end = event.endMs ?? (event.type !== 'reset' ? now : event.ms);
        return x(event.ms) <= x(time) + 6 && x(end) >= x(time) - 6;
      });
      const retainedEvents = new Set(events);
      selectedEvents = selectedEvents.filter(event => retainedEvents.has(event));
      // Only deliberate inspection selects events; redraws and quiet graph areas
      // retain both the selection and its screen anchor as Latest scrolls.
      if (inspectEvents && nearby.some(event => !selectedEvents.includes(event))) {
        selectedEvents = nearby; eventAnchor = cursor;
      }
      inspectEvents = false;
      if (selectedEvents.length) {
        eventInfo.textContent = selectedEvents.slice(0, 3).map(event => describeEvent(event, now)).join('\n')
          + (selectedEvents.length > 3 ? `\n${selectedEvents.length - 3} more events here; zoom in for detail.` : '');
        if (!eventInfo.matches(':popover-open')) eventInfo.showPopover();
        graph.setAttribute('aria-describedby', eventInfo.id);
        const rect = graph.getBoundingClientRect(), popup = eventInfo.getBoundingClientRect();
        eventInfo.style.left = Math.max(12, Math.min(rect.left + plotLeft + eventAnchor * plotWidth + 12, innerWidth - popup.width - 12)) + 'px';
        eventInfo.style.top = Math.max(12, Math.min(rect.top + 36, innerHeight - popup.height - 12)) + 'px';
      } else dismissEvents();
    } else {
      cursorLine.setAttribute('visibility', 'hidden');
      inspect.textContent = 'Hover, tap or use arrow keys to inspect.';
      dismissEvents();
    }
  }
  function show(visible) {
    if (!visible) dismissEvents();
    panel.hidden = !visible;
    document.getElementById('waveformContainer').hidden = visible;
    document.getElementById('waveformResizeHandle').hidden = visible;
    render();
  }
  function navigate(direction) {
    const now = performance.now();
    const end = (viewEnd ?? now) + direction * windowMs / 2;
    viewEnd = end >= now ? null : end;
    cursor = null;
    render();
  }
  backButton.addEventListener('click', () => navigate(-1));
  forwardButton.addEventListener('click', () => navigate(1));
  latestButton.addEventListener('click', () => { viewEnd = null; cursor = null; render(); });
  historySelect.addEventListener('change', () => {
    const nextWindowMs = Number(historySelect.value) * 3600000;
    // Preserve the historical centre; Latest remains anchored to now.
    if (viewEnd !== null) viewEnd += (nextWindowMs - windowMs) / 2;
    windowMs = nextWindowMs;
    cursor = null;
    render();
  });
  scaleSelect.addEventListener('change', () => render());
  rateScaleSelect.addEventListener('change', () => render());
  panel.querySelectorAll('[data-reserve-trace]').forEach(input => input.addEventListener('change', () => render()));
  topHalf.addEventListener('click', () => {
    const zoomed = topHalf.getAttribute('aria-pressed') !== 'true';
    topHalf.setAttribute('aria-pressed', String(zoomed));
    topHalf.classList.toggle('active', zoomed);
    topHalf.title = zoomed ? 'Show full reserve scale' : 'Show top half of reserve scale';
    render();
  });
  const inspect = event => {
    inspectEvents = true;
    const rect = graph.getBoundingClientRect();
    cursor = Math.max(0, Math.min(1, (event.clientX - rect.left - plotLeft) / (rect.width - plotLeft - plotRight)));
    if (event.type === 'pointermove') {
      if (inspectionFrame === null) inspectionFrame = requestAnimationFrame(() => {
        inspectionFrame = null;
        updateInspection();
      });
    } else {
      cancelInspection();
      updateInspection();
    }
  };
  graph.addEventListener('pointermove', inspect);
  graph.addEventListener('click', inspect);
  graph.addEventListener('pointerleave', event => {
    if (!eventInfo.contains(event.relatedTarget)) dismissEvents();
  });
  eventInfo.addEventListener('pointerleave', event => {
    if (!graph.contains(event.relatedTarget)) dismissEvents();
  });
  for (const element of [graph, eventInfo]) element.addEventListener('focusout', event => {
    if (!graph.contains(event.relatedTarget) && !eventInfo.contains(event.relatedTarget)) dismissEvents();
  });
  // Also dismiss when a periodic SVG redraw removed the hovered child.
  for (const type of ['pointerdown', 'pointermove']) document.addEventListener(type, event => {
    if (!graph.contains(event.target) && !eventInfo.contains(event.target)) dismissEvents();
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') dismissEvents();
  });
  window.addEventListener('resize', () => render());
  graph.addEventListener('keydown', event => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      inspectEvents = true;
      cursor = Math.max(0, Math.min(1, (cursor ?? 1) + (event.key === 'ArrowRight' ? 1 : -1) / 100));
      cancelInspection();
      updateInspection();
    }
  });
  // Capture short native waits between periodic observations without touching recovery.
  ['waiting', 'playing', 'pause', 'emptied'].forEach(type => aud.addEventListener(type, () => {
    observeEvent(type);
    if (hasPlayed && currentStation() === station && !state.userPausedStream && !aud.seeking
      && (streamPlayer === analysisPlayer || Object.values(gaps).some(gap => gap?.allowPlayer))
      && streamPlayer?.playbackMethod === 'mediasource'
      && (type === 'waiting' || type === 'emptied')) {
      for (const name of Object.keys(analyses)) beginGap(name, `media:${type}`, true, type === 'emptied' && 'source');
    } else if (type === 'pause' && !Object.values(gaps).some(gap => gap?.automaticPause)) interruptAnalysis();
    segment++; appendLow = null; appendSince = performance.now();
    sample(type !== 'playing');
  }));
  ['ratechange', 'seeking', 'seeked', 'loadstart', 'ended', 'error'].forEach(type =>
    aud.addEventListener(type, () => {
      if (type === 'ratechange' && aud.playbackRate === recordedRate) { render(); return; }
      // Loading a recognized replacement can itself restore the browser's
      // default rate before the actuator resumes. There is no live clock to
      // integrate here; re-anchor its first observations at the actual rate.
      if (type === 'ratechange' && aud.playbackRate === 1
        && Object.values(gaps).some(gap => gap?.automaticPause)
        && Object.values(analyses).every(analysis => !analysis.last)) { rateChange(); return; }
      const wasWaiting = waiting;
      observeEvent(type);
      if (['loadstart', 'error'].includes(type) && hasPlayed && currentStation() === station
        && !state.userPausedStream && !aud.seeking
        && (streamPlayer === analysisPlayer || Object.values(gaps).some(gap => gap?.allowPlayer))
        && (streamPlayer?.playbackMethod === 'mediasource'
          || !streamPlayer?.playbackMethod && Object.values(gaps).some(gap => gap?.automaticPause))) {
        for (const name of Object.keys(analyses)) beginGap(name, `media:${type}`, type === 'loadstart', type === 'loadstart' && 'source');
        appendLow = null; appendSince = performance.now(); return;
      }
      estimateEpoch++; appendLow = null; appendSince = performance.now(); interruptAnalysis(`media:${type}`);
      if (type === 'ratechange' || wasWaiting && !waiting) render();
    }));
  setInterval(sample, 5000);
  return { show, estimate, averagingHours, rateChange, interrupt: interruptAnalysis, reconnect };
})();
