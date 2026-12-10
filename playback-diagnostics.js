// Bounded playback flight recorder. Never records audio, metadata or raw errors.
// Load after core.js and before the player so faults are captured before recovery.
const playbackDiagnostics = (() => {
  const KEY = 'playbackDiagnostic';
  const MAX_BYTES = 131072;
  const RATE_EVENT_TAIL = 32;
  const MAX_AGE = 24 * 60 * 60 * 1000;
  const events = [];
  const actions = [];
  const transitions = [];
  const requests = new Map();
  let observedPlayer = null;
  let playerSequence = 0;
  let incidents = [];
  let startups = [];
  let generation = 0;
  let lastTick = 0;
  let lastTime = null;
  let progressAt = 0;
  let silentAt = null;
  let silenceEpisode = null;

  // Opt-in numeric pipeline evidence. Separate from the incident recorder:
  // high-frequency progress never persists storage or records audio/metadata.
  let arrivalState = null;
  let arrivalSources = new WeakMap();
  const arrivalProducers = { fetch: 0, vendor: 0 };
  function arrivalProducer(name, version) {
    if (name in arrivalProducers) arrivalProducers[name] = version;
  }
  function captureArrivals(enabled) {
    arrivalSources = new WeakMap();
    arrivalState = enabled ? { version: 1, sinceMs: performance.now(),
      requests: [], decoders: [], droppedRequests: 0, droppedDecoders: 0, nextDecoder: 0 } : null;
  }

  function arrival(stage, detail) {
    if (!arrivalState || !['headers', 'bytes', 'read-start', 'read-end', 'read-error',
      'frames', 'append-start', 'append-return'].includes(stage)) return;
    const ms = performance.now();
    const append = stage.startsWith('append-');
    let id = detail.request;
    if (append) {
      if (!arrivalSources.has(detail.source)) arrivalSources.set(detail.source, ++arrivalState.nextDecoder);
      id = arrivalSources.get(detail.source);
    }
    if (!Number.isInteger(id) || id < 1) return;
    const list = append ? arrivalState.decoders : arrivalState.requests;
    let lane = list.find(item => item.id === id);
    if (!lane) {
      if (list.length === 4) {
        list.shift();
        arrivalState[append ? 'droppedDecoders' : 'droppedRequests']++;
      }
      lane = { id, sinceMs: ms };
      list.push(lane);
    }
    if (detail.attempt !== undefined) lane.attempt = detail.attempt;
    if (stage === 'read-end' && detail.done) lane.endedMs = ms;
    if (stage === 'read-error') lane.failedMs = ms;
    let position;
    if (append) {
      const audio = detail.audio, media = audio.currentTime, ranges = audio.buffered;
      let end = null;
      for (let n = 0; n < ranges.length; n++) {
        if (ranges.start(n) <= media && media <= ranges.end(n)) { end = ranges.end(n); break; }
      }
      position = { ms, media, end, readyState: audio.readyState,
        updating: detail.buffer.updating };
      if (stage === 'append-return') {
        lane.verifiedReturns = (lane.verifiedReturns || 0) + (detail.verified ? 1 : 0);
        lane.failedReturns = (lane.failedReturns || 0) + (detail.failed ? 1 : 0);
      }
    }
    const progress = lane[stage] ||= { calls: 0, total: 0, firstMs: ms, lastMs: ms, largestGapMs: 0 };
    progress.largestGapMs = Math.max(progress.largestGapMs, ms - progress.lastMs);
    progress.lastMs = ms;
    progress.calls++;
    progress.total += detail.count || 0;
    if (position) progress.position = position;
  }

  function arrivalRead(reader, request) {
    if (!arrivalState || !Number.isInteger(request)) return reader.read();
    const capture = arrivalState;
    arrival('read-start', { request });
    return reader.read().then(result => {
      if (arrivalState === capture) arrival('read-end', { request, count: result.value?.byteLength || 0, done: result.done });
      return result;
    }, error => {
      if (arrivalState === capture) arrival('read-error', { request });
      throw error;
    });
  }

  function arrivals() {
    if (!arrivalState) return null;
    const { nextDecoder, ...snapshot } = arrivalState;
    return JSON.parse(JSON.stringify({ ...snapshot, producers: arrivalProducers }));
  }

  function safeUrl(value) {
    if (!value) return null;
    try {
      const url = new URL(value, location.href);
      if (!['http:', 'https:'].includes(url.protocol)) return { address: url.protocol };
      const result = { address: (url.origin + url.pathname).slice(0, 300) };
      // Preserve the useful upstream address, not the proxy's other parameters.
      const upstream = url.searchParams.get('url');
      if (upstream) {
        const inner = new URL(upstream, location.href);
        if (['http:', 'https:'].includes(inner.protocol)) {
          result.upstream = (inner.origin + inner.pathname).slice(0, 300);
        }
      }
      return result;
    } catch { return null; }
  }

  function snapshot() {
    const buffered = [];
    const ranges = aud.buffered;
    for (let i = Math.max(0, ranges.length - 3); i < ranges.length; i++) {
      buffered.push([ranges.start(i), ranges.end(i)]);
    }
    let inputRms = null;
    if (analyserNode?.getFloatTimeDomainData && audioCtx?.state === 'running') {
      const samples = new Float32Array(analyserNode.fftSize);
      analyserNode.getFloatTimeDomainData(samples);
      inputRms = Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
    }
    return {
      mode: state.isStream ? 'stream' : 'mix',
      requested: safeUrl(state.isStream ? state.streamUrl : aud.src),
      playlist: state.isStream ? safeUrl(state.streamM3u) : null,
      media: safeUrl(aud.currentSrc),
      decoderStream: Boolean(aud.srcObject),
      currentTime: aud.currentTime,
      duration: Number.isFinite(aud.duration) ? aud.duration : null,
      paused: aud.paused,
      userPaused: state.isStream ? Boolean(state.userPausedStream) : aud.paused,
      ended: aud.ended,
      seeking: aud.seeking,
      readyState: aud.readyState,
      networkState: aud.networkState,
      errorCode: aud.error?.code || null,
      libraryState: observedPlayer?.state || null,
      playbackMethod: observedPlayer?.playbackMethod || null,
      buffered,
      volume: volume.get(),
      muted: volume.isMuted(),
      elementMuted: aud.muted,
      elementVolume: aud.volume,
      gain: gainNode?.gain.value ?? null,
      declickGain: declickNode?.gain.value ?? null,
      contextState: audioCtx?.state || null,
      contextTime: audioCtx?.currentTime ?? null,
      inputRms,
      hidden: document.hidden,
      online: navigator.onLine
    };
  }

  function record(type) {
    const at = new Date().toISOString();
    const isSeek = type === 'seeking' || type === 'seeked';
    const previous = events[events.length - 1];
    if (isSeek && previous?.type === 'seek' && previous.attempt === generation &&
        Date.now() - Date.parse(previous.at) < 5000) {
      previous.count++;
      previous.lastAt = at;
      return;
    }
    const event = { at, type: isSeek ? 'seek' : type, attempt: generation, playback: snapshot() };
    if (isSeek) event.count = 1;
    events.push(event);
    if (events.length > 60) events.shift();
    const isTransition = ['play', 'playing', 'pause', 'waiting', 'stalled', 'ended', 'emptied', 'loadedmetadata', 'error'].includes(type);
    if (isTransition) {
      transition(`media:${type}`);
    }
    if (type === 'source-selected' || type.startsWith('control:')) {
      actions.push({ at, type, attempt: generation, source: event.playback.requested });
      // Keep the beginning of the recovery sequence as well as its latest steps.
      if (actions.length > 24) actions.splice(1, 1);
    }
    // Save actions as they happen rather than relying on pagehide during reload.
    // Media transitions already saved this event; periodic samples stay in memory.
    if (type !== 'sample' && !isTransition) persist();
  }

  function transition(type, details = {}) {
    transitions.push({
      at: new Date().toISOString(), type, attempt: generation,
      ...details, playback: snapshot()
    });
    if (transitions.length > 48) transitions.shift();
    persist();
  }

  function watchPlayer(player, attempt) {
    observedPlayer = player;
    const playerId = ++playerSequence;
    // Observe public events, including playbackerror which can bypass onError
    // during retries. Never call playback methods or retain raw event messages.
    ['loading', 'playing', 'retrying', 'switching', 'switch', 'stopping', 'stopped', 'retry', 'retrytimeout',
      'streamstart', 'streamend', 'play', 'stop', 'error', 'playbackerror', 'warn'].forEach(type => {
      player.addEventListener(type, event => {
        const details = { attempt, playerId, libraryState: player.state, playbackMethod: player.playbackMethod };
        if (type === 'warn') {
          const messages = Array.isArray(event.detail) ? event.detail : [];
          if (messages.some(message => /^Synchronized old and new request\.$/.test(message))) details.sync = 'frames';
          const pcm = messages.find(message => /^Synchronized old and new request with \d+(\.\d+)?% confidence\.$/.test(message));
          if (pcm) { details.sync = 'pcm'; details.confidence = Number(pcm.match(/\d+(\.\d+)?/)[0]); }
          if (messages.some(message => message === 'Unable to sync old and new request.')) details.sync = 'failed';
          const later = messages.find(message => /^Later-frame CRC recovery skipped [1-9]\d{0,3} incoming frames\.$/.test(message));
          if (details.sync === 'frames' && later) {
            const skippedFrames = Number(later.match(/\d+/)[0]);
            if (skippedFrames <= 8192) Object.assign(details, { crcPath: 'later', skippedFrames });
          }
        }
        // State events fire before the library's state getter is updated;
        // their event type identifies the target state, not playback.libraryState.
        transition(`library:${type}`, details);
      });
    });
  }

  function milestone(phase, { attempt = generation, httpStatus, mediaType, bufferSeconds, starvationMs,
    trigger, waitCount, waitingMs, windowMs, timeoutMs, retryCount, retryDelayMs, recoveryMs, episodeMs, remainingMs, outcome } = {}) {
    if (['fetch-start', 'fetch-error', 'fetch-headers', 'fetch-first-byte'].includes(phase)) {
      transition(phase, { attempt, httpStatus });
    }
    const recovery = {
      ...(['continuous', 'short-waits', 'repeated-waits', 'stalled-wait', 'header-timeout'].includes(trigger) ? { trigger } : {}),
      ...(Number.isFinite(waitCount) ? { waitCount: Math.round(waitCount) } : {}),
      ...(Number.isFinite(waitingMs) ? { waitingMs: Math.round(waitingMs) } : {}),
      ...(Number.isFinite(windowMs) ? { windowMs: Math.round(windowMs) } : {}),
      ...(Number.isFinite(timeoutMs) ? { timeoutMs: Math.round(timeoutMs) } : {}),
      ...(Number.isFinite(starvationMs) ? { starvationMs: Math.round(starvationMs) } : {}),
      ...(Number.isInteger(retryCount) ? { retryCount } : {}),
      ...(Number.isFinite(retryDelayMs) ? { retryDelayMs: Math.round(retryDelayMs) } : {}),
      ...(Number.isFinite(recoveryMs) ? { recoveryMs: Math.round(recoveryMs) } : {}),
      ...(Number.isFinite(episodeMs) ? { episodeMs: Math.round(episodeMs) } : {}),
      ...(Number.isFinite(remainingMs) ? { remainingMs: Math.round(remainingMs) } : {}),
      ...(['not-started', 'deadline', 'episode-deadline', 'request-limit', 'restart-failed'].includes(outcome) ? { outcome } : {})
    };
    if (['patience-restart', 'patience-resumed', 'patience-timeout',
      'startup-proxy-fallback', 'startup-proxy-start', 'startup-proxy-resumed',
      'http-proxy-fallback', 'http-proxy-start', 'reconnect-header-wait', 'reconnect-header-timeout',
      'http-retry-scheduled', 'http-retry-start', 'http-resumed', 'http-recovery-stopped'].includes(phase)) {
      transition(phase, { attempt, httpStatus, ...recovery,
        ...(Number.isFinite(bufferSeconds) ? { bufferSeconds: Math.round(bufferSeconds * 1000) / 1000 } : {})
      });
    }
    const startup = startups.find(item => item.attempt === attempt);
    // Retain the first occurrence, not one entry per audio chunk or retry.
    if (!startup || startup.clock === null || startup.milestones.some(item => item.phase === phase)) return;
    const item = {
      phase, at: new Date().toISOString(),
      elapsedMs: Math.max(0, Math.round(performance.now() - startup.clock))
    };
    if (httpStatus !== undefined) item.httpStatus = httpStatus;
    if (/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(mediaType)) item.mediaType = mediaType;
    if (Number.isFinite(bufferSeconds)) item.bufferSeconds = Math.round(bufferSeconds * 1000) / 1000;
    Object.assign(item, recovery);
    startup.milestones.push(item);
    persist();
    window.dispatchEvent(new CustomEvent('playbackdiagnosticschange'));
  }

  function report(attempt = null) {
    const previousCount = incidents.length;
    incidents = incidents.filter(item => Date.now() - Date.parse(item.firstError?.at || item.at) < MAX_AGE);
    if (previousCount && !incidents.length) clear();
    while (actions.length && Date.now() - Date.parse(actions[0].at) >= MAX_AGE) actions.shift();
    startups = startups.filter(item => Date.now() - Date.parse(item.at) < MAX_AGE);
    const saved = incidents.map(item => ({
      ...item, events: item.events.slice(), errors: item.errors.slice(), recovery: (item.recovery || []).slice(),
      ...(item.silenceEpisodes ? { silenceEpisodes: item.silenceEpisodes.map(episode => ({ ...episode })) } : {})
    }));
    const result = {
      schemaVersion: 1,
      attempt: generation,
      generatedAt: new Date().toISOString(),
      page: location.origin + location.pathname,
      userAgent: navigator.userAgent.slice(0, 500),
      assets: [...document.scripts].filter(script => /\/(core|player|stream-player|playback-diagnostics)\.js$/.test(new URL(script.src, location.href).pathname))
        .map(script => {
          const url = new URL(script.src, location.href);
          return { path: url.pathname.slice(0, 300), version: url.searchParams.get('v')?.slice(0, 100) || null };
        }),
      current: snapshot(),
      rateControl: typeof streamRateControl === 'undefined' ? null : streamRateControl.report(),
      // Retain the existing primary field for older report consumers.
      incident: saved.find(item => item.attempt === attempt) || saved[saved.length - 1] || null,
      incidents: saved,
      actions: actions.slice(),
      transitions: transitions.filter(item => Date.now() - Date.parse(item.at) < MAX_AGE),
      startups: startups.map(({ clock, ...item }) => ({ ...item, milestones: item.milestones.slice() })),
      playerResources: performance.getEntriesByType('resource')
        .filter(item => {
          const url = new URL(item.name, location.href);
          return url.origin === location.origin && /^\/vendor\/icecast-metadata-player-[\w.-]+\.js$/.test(url.pathname);
        }).slice(-12).map(item => ({
          path: new URL(item.name, location.href).pathname,
          at: new Date(performance.timeOrigin + item.startTime).toISOString(),
          durationMs: Math.round(item.duration), transferBytes: item.transferSize
        })),
      recent: events.filter(event => Date.now() - Date.parse(event.at) < MAX_AGE)
    };
    if (result.rateControl) {
      result.rateControl.controllerDiscardedEvents = result.rateControl.discardedEvents;
      result.rateControl.exportDiscardedEvents = 0;
      result.rateControl.protectedTailDiscardedEvents = 0;
    }
    const encoder = new TextEncoder();
    const byteLength = value => encoder.encode(JSON.stringify(value)).length;
    let bytes = byteLength(result);
    function removeEntry(list, index = 0, copies = 1) {
      const removed = list.splice(index, 1)[0];
      // The primary incident is also serialized under the legacy incident key.
      bytes -= copies * (byteLength(removed) + (list.length ? 1 : 0));
    }
    function trimRateEvent() {
      const rate = result.rateControl;
      const countersBefore = byteLength([rate.discardedEvents, rate.exportDiscardedEvents, rate.protectedTailDiscardedEvents]);
      if (rate.events.length <= RATE_EVENT_TAIL) rate.protectedTailDiscardedEvents++;
      // Only routine slew writes are disposable; unknown types remain decisions.
      const ramp = rate.events.findIndex(event => event.type === 'rate');
      removeEntry(rate.events, ramp < 0 ? 0 : ramp);
      rate.discardedEvents++; rate.exportDiscardedEvents++;
      bytes += byteLength([rate.discardedEvents, rate.exportDiscardedEvents, rate.protectedTailDiscardedEvents]) - countersBefore;
    }
    // Count UTF-8 bytes, not characters. Trim frozen event histories before the
    // recent timeline, protecting 32 rate-control events until last resort.
    // Prefer decisions over ramp writes, and newest events within each category.
    // Measure the report once, then account for removed entries and counter growth
    // instead of serializing the whole report again for each discarded event.
    while (bytes > MAX_BYTES) {
      if (result.rateControl?.events.length > RATE_EVENT_TAIL) {
        trimRateEvent();
        continue;
      }
      const longest = saved.reduce((a, b) => a.events.length > b.events.length ? a : b, saved[0]);
      if (longest?.events.length) removeEntry(longest.events, 0, longest === result.incident ? 2 : 1);
      else if (result.recent.length) removeEntry(result.recent);
      else if (result.transitions.length > 8) removeEntry(result.transitions);
      else if (saved.some(item => item.recovery.length > 8)) {
        const incident = saved.find(item => item.recovery.length > 8);
        removeEntry(incident.recovery, 0, incident === result.incident ? 2 : 1);
      }
      else {
        if (result.actions.length > 2) removeEntry(result.actions, 1);
        else if (saved.some(item => item.errors.length > 2)) {
          const incident = saved.find(item => item.errors.length > 2);
          removeEntry(incident.errors, 1, incident === result.incident ? 2 : 1);
        }
        else if (saved.some((item, index) => index > 0 && item !== result.incident)) {
          removeEntry(saved, saved.findIndex((item, index) => index > 0 && item !== result.incident));
        }
        else if (result.rateControl?.events.length) trimRateEvent();
        else break;
      }
    }
    return result;
  }

  function persist() {
    if (!incidents.length) return;
    try {
      const data = report();
      if (data.incident) sessionStorage.setItem(KEY, JSON.stringify(data));
    } catch { /* optional storage */ }
  }

  function problem(reason, { category = null, priority = 1, persistent = false, source = null,
    attempt = generation, httpStatus = null, errorName = null, silence = null } = {}) {
    const now = Date.now();
    const at = new Date().toISOString();
    const failure = {
      at, reason, category, httpStatus,
      errorName: errorName === null ? null : ['Error', 'TypeError', 'NotAllowedError', 'NotSupportedError',
        'AbortError', 'NetworkError', 'EncodingError', 'InvalidStateError', 'QuotaExceededError',
        'OperationError', 'SecurityError'].includes(errorName) ? errorName : 'OtherError'
    };
    let incident = incidents.find(item => item.attempt === attempt);
    if (!incident) {
      incident = {
        ...failure, priority, attempt,
        // A late callback may belong to the previous station, not current state.
        source: safeUrl(source),
        playback: snapshot(), events: JSON.parse(JSON.stringify(events.slice(-12))),
        recovery: transitions.filter(item => item.attempt === attempt).slice(-24),
        firstError: { ...failure, playback: snapshot() }, errors: []
      };
      incidents.push(incident);
      // An unrelated station must not overwrite the original failure.
      if (incidents.length > 6) incidents.splice(1, 1);
    } else if (priority > incident.priority) {
      Object.assign(incident, failure, {
        priority, playback: snapshot(),
        recovery: transitions.filter(item => item.attempt === attempt).slice(-24)
      });
    }
    if (silence) {
      incident.silenceEpisodes ||= [];
      if (!incident.silenceEpisodes.includes(silence)) {
        incident.silenceEpisodes.push(silence);
        if (incident.silenceEpisodes.length > 6) incident.silenceEpisodes.splice(1, 1);
      }
    }
    incident.lastAt = at;
    const matching = incident.errors.find(item => item.reason === reason && item.category === category &&
      item.httpStatus === httpStatus && item.errorName === failure.errorName);
    if (matching) { matching.count++; matching.lastAt = at; }
    else {
      incident.errors.push({ ...failure, count: 1, lastAt: at });
      if (incident.errors.length > 8) incident.errors.splice(1, 1);
    }
    // Count repeated errors, but don't synchronously rewrite storage on every retry.
    if (!matching || now - Date.parse(incident.savedAt || incident.at) >= 60000) {
      incident.savedAt = at;
      persist();
      window.dispatchEvent(new CustomEvent('playbackdiagnosticschange'));
    }
    if (persistent) {
      window.dispatchEvent(new CustomEvent('playbackpersistentproblem', { detail: { reason, attempt } }));
    }
  }

  function watchStream(url, attempt) {
    try {
      requests.set(new URL(url, location.href).href, attempt);
      if (requests.size > 6) requests.delete(requests.keys().next().value);
    } catch { /* Diagnostics must not change how malformed playback URLs fail. */ }
  }

  function requestAttempt(input) {
    try {
      return requests.get(new URL(input instanceof Request ? input.url : input, location.href).href);
    } catch { return undefined; }
  }

  function endSilence(recovered = false) {
    if (silenceEpisode) {
      silenceEpisode.outcome = recovered ? 'recovered' : 'observation-ended';
      if (recovered) {
        silenceEpisode.endedAt = silenceEpisode.lastObservedAt = new Date().toISOString();
        silenceEpisode.durationMs = Math.round(performance.now() - silentAt);
      }
      silenceEpisode = null;
      silentAt = null;
      persist();
    }
  }

  function resetProgress() {
    lastTime = null;
    progressAt = performance.now();
    endSilence();
  }

  function begin() {
    generation++;
    if (state.isStream) {
      startups.push({
        attempt: generation, at: new Date().toISOString(), clock: performance.now(),
        source: safeUrl(state.streamUrl), milestones: []
      });
      if (startups.length > 6) startups.splice(1, 1);
    }
    resetProgress();
    record('source-selected');
  }

  function clear() {
    incidents = [];
    startups = [];
    events.length = 0;
    actions.length = 0;
    transitions.length = 0;
    resetProgress();
    try { sessionStorage.removeItem(KEY); } catch { /* optional storage */ }
    window.dispatchEvent(new CustomEvent('playbackdiagnosticschange'));
  }

  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY));
    if (saved?.schemaVersion === 1 && saved.incident &&
        Date.now() - Date.parse(saved.incident.at) >= 0 &&
        Date.now() - Date.parse(saved.incident.at) < MAX_AGE) {
      incidents = saved.incidents || [{ ...saved.incident, attempt: 0, errors: [] }];
      // A reload cannot establish when an earlier silent episode actually ended.
      for (const incident of incidents) {
        for (const episode of incident.silenceEpisodes || []) {
          if (episode.outcome === 'ongoing') episode.outcome = 'observation-ended';
        }
      }
      startups = (saved.startups || []).slice(-6).map(item => ({ ...item, clock: null }));
      generation = Math.max(saved.attempt || 0, ...incidents.map(item => item.attempt));
      actions.push(...(saved.actions || []));
      transitions.push(...(saved.transitions || []).slice(-48));
      playerSequence = Math.max(0, ...transitions.map(item => item.playerId || 0));
      // Keep actions taken after the fault when the page is reloaded.
      events.push(...saved.recent.slice(-60));
    } else sessionStorage.removeItem(KEY);
  } catch { /* A blocked or corrupt session store must not affect playback. */ }

  ['play', 'playing', 'pause', 'waiting', 'stalled', 'ended', 'emptied',
    'loadedmetadata', 'seeking', 'seeked', 'error'].forEach(type => {
    aud.addEventListener(type, () => {
      if (type === 'error') problem('media-error');
      record(type);
      // The stream library loops a silent startup clip, emitting constant seeks.
      if (type === 'emptied' || type === 'pause') endSilence();
      if (type === 'seeking' && !state.isStream) resetProgress();
    }, true);
  });
  document.addEventListener('click', event => {
    const control = event.target.closest?.('#playPauseBtn, #muteBtn');
    if (control) record(`control:${control.id}`);
    else if (event.target.closest?.('#playHistory [title="Resume Now"]')) record('control:history-play');
    else if (event.target.closest?.('[onclick^="playLiveStream("]')) record('control:user-stream-play');
    else if (event.target.closest?.('[onclick^="playPresetStream("]')) record('control:preset-play');
  }, true);
  document.getElementById('volumeSlider').addEventListener('change', () => record('volume'));
  window.addEventListener('pagehide', () => { endSilence(); persist(); });

  setInterval(() => {
    if (incidents.length && incidents.every(item => Date.now() - Date.parse(item.firstError?.at || item.at) >= MAX_AGE)) clear();
    const now = performance.now();
    const expected = state.isStream
      ? !state.userPausedStream && streamIsActive()
      : !aud.paused && !aud.ended;
    const intentionalSeek = aud.seeking && !state.isStream;
    if (!expected || intentionalSeek || now - lastTick > 15000) resetProgress();
    lastTick = now;
    if (!expected || intentionalSeek) return;
    record('sample');
    const sample = events[events.length - 1].playback;
    const placeholder = state.isStream && sample.media?.address === 'data:';
    const advanced = !placeholder && lastTime !== null && Math.abs(sample.currentTime - lastTime) > 0.05;
    if (lastTime === null || advanced) progressAt = now;
    lastTime = sample.currentTime;
    if (now - progressAt >= 30000) problem('stalled-playback', { priority: 2, persistent: true });
    // Silence is only a suspicion: never restart or interrupt playback for it.
    if (advanced && sample.inputRms !== null && sample.inputRms < 0.00001 &&
        sample.volume > 0 && !sample.muted) {
      const at = new Date().toISOString();
      if (silentAt === null) {
        silentAt = now;
        silenceEpisode = { startedAt: at, lastObservedAt: at, durationMs: 0, endedAt: null, outcome: 'ongoing' };
      }
      silenceEpisode.lastObservedAt = at;
      silenceEpisode.durationMs = Math.round(now - silentAt);
      if (now - silentAt >= 60000) problem('silent-audio', { priority: 2, persistent: true, silence: silenceEpisode });
    } else endSilence(advanced && sample.inputRms !== null && sample.inputRms >= 0.00001 &&
      sample.volume > 0 && !sample.muted);
  }, 5000);

  return { begin, problem, report, clear, milestone, watchStream, watchPlayer, requestAttempt,
    captureArrivals, arrivalProducer, arrival, arrivalRead, arrivals,
    get attempt() { return generation; } };
})();
