// Paste this whole file into the player's DevTools console, then run:
// await diagnosticCollector.start() // 12-hour reports, arrivals enabled
// This is a local endurance-test tool, not a script loaded by the app.
(() => {
  if (window.diagnosticCollector) throw new Error('Collector already installed; use diagnosticCollector.status() or .stop().');
  let directory = null;
  let timer = null;
  let busy = false;
  let starting = false, stopping = false;
  let idle = Promise.resolve(), finishWrite = null;
  let refinementReportPending = false;
  const refinementEvent = () => { refinementReportPending = true; };
  let intervalMs = 0;
  let nextDue = null;
  let lastFile = null;
  let lastSavedAt = null;
  let error = null;
  const page = location.origin + location.pathname;
  let study = null;
  let minute = null;
  let studyFile = null;
  let studyDue = 0;
  let studySavedThrough = -1;
  let studyLastFile = null;
  let studyLastSavedAt = null;
  let studyError = null;
  let collecting = false;
  let capturingArrivals = false;
  let previous = null;
  let source = null;
  let watchedPlayer = null;
  let playerId = 0;
  let decoderId = 0;
  let segment = 0;
  let appendLow = null;
  let refill = null;
  let appendSince = 0;
  const libraryEvents = ['retrying', 'retry', 'retrytimeout', 'streamstart', 'streamend',
    'playing', 'stopping', 'stopped', 'error', 'playbackerror', 'warn'];
  const mediaEvents = ['playing', 'waiting', 'stalled', 'pause', 'seeking', 'seeked',
    'emptied', 'loadedmetadata', 'error', 'ended', 'ratechange'];

  function stamp(at) {
    const pad = (value, length = 2) => String(value).padStart(length, '0');
    return `${pad(at.getFullYear() % 100)}${pad(at.getMonth() + 1)}${pad(at.getDate())}-` +
      `${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}-${pad(at.getMilliseconds(), 3)}`;
  }

  async function newFile(filename) {
    // Refuse existing names. Only a study handle created by this run is reused.
    try {
      await directory.getFileHandle(filename);
      throw new Error(`File already exists: ${filename}`);
    } catch (cause) {
      if (cause.name !== 'NotFoundError') throw cause;
    }
    return directory.getFileHandle(filename, { create: true });
  }

  async function writeJson(file, data, space) {
    const writable = await file.createWritable();
    try {
      await writable.write(JSON.stringify(data, null, space) + '\n');
      await writable.close();
    } catch (cause) {
      await writable.abort().catch(() => {});
      throw cause;
    }
  }

  async function checkDirectory() {
    if (!directory) throw new Error('Start the collector and choose a folder first.');
    if (await directory.queryPermission({ mode: 'readwrite' }) !== 'granted') {
      throw new Error('Folder permission lost; restore access before saving or stopping. Do not reload with an unsaved tail.');
    }
    if (location.origin + location.pathname !== page) {
      throw new Error('Page identity changed; refusing to save under the wrong site.');
    }
  }

  function position() {
    const media = aud.currentTime;
    const ranges = aud.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= media && media <= ranges.end(i)) {
        const end = ranges.end(i);
        return { media, end, reserve: end - media };
      }
    }
    return { media, end: null, reserve: null };
  }

  function mark(type, details = {}) {
    if (!collecting) return;
    segment++;
    appendLow = refill = null;
    appendSince = performance.now();
    if (minute.events.length < 120) {
      minute.events.push({ ms: performance.now(), type, segment, ...details,
        playback: { ...position(), rate: aud.playbackRate, readyState: aud.readyState,
          paused: aud.paused, hidden: document.hidden } });
    } else study.lostEvents++;
  }

  function appendEvent({ detail: observation }) {
    const now = performance.now();
    if (!collecting || !previous || typeof streamPlayer === 'undefined'
      || streamPlayer !== watchedPlayer || streamPlayer?.playbackMethod !== 'mediasource'
      || streamPlayer.state !== 'playing' || aud.srcObject || aud.paused || aud.ended || aud.seeking
      || aud.readyState < 3 || (typeof state !== 'undefined' && (!state.isStream || state.userPausedStream))
      || (playbackDiagnostics.attempt ?? null) !== previous.attempt
      || observation.source !== source || observation.source !== aud.currentSrc
      || observation.ms < appendSince || now - observation.ms > 15000
      || observation.rate !== aud.playbackRate) return;
    // Only a bounded numeric summary; never retain URLs or every append.
    const count = (appendLow?.count ?? 0) + 1;
    const completionMs = Math.max(appendLow?.completionMs ?? 0, observation.completionMs);
    if (!appendLow || observation.reserve < appendLow.reserve) {
      appendLow = { ms: observation.ms, media: observation.media, reserve: observation.reserve };
    }
    Object.assign(appendLow, { count, completionMs });
    // Older observers still supply amber. Rich coverage is disclosed separately.
    const point = [observation.ms, observation.media, observation.end,
      observation.completedMs, observation.completedMedia, observation.completedEnd];
    if (!point.every(Number.isFinite) || observation.end < observation.media
      || observation.completedMs < observation.ms || observation.completedMs > now
      || observation.completedMedia < observation.media
      || observation.completedEnd < observation.completedMedia
      || observation.completedEnd <= observation.end + 0.000001
      || Math.abs(observation.end - observation.media - observation.reserve) > 0.000001
      || Math.abs(observation.completedMs - observation.ms - observation.completionMs) > 0.001
      || refill && observation.ms < refill.last[3]) return;
    if (!refill) {
      refill = { count: 0, first: point, last: point, lowestPre: point,
        lowestPost: point, highestPost: point, endAdvanceSeconds: 0, largestGapMs: null };
    } else {
      refill.largestGapMs = Math.max(refill.largestGapMs ?? 0, point[0] - refill.last[0]);
      if (point[2] - point[1] < refill.lowestPre[2] - refill.lowestPre[1]) refill.lowestPre = point;
      if (point[5] - point[4] < refill.lowestPost[5] - refill.lowestPost[4]) refill.lowestPost = point;
      if (point[5] - point[4] > refill.highestPost[5] - refill.highestPost[4]) refill.highestPost = point;
    }
    refill.count++;
    refill.endAdvanceSeconds += point[5] - point[2];
    refill.last = point;
  }

  function mediaEvent(event) {
    mark(`media:${event.type}`);
  }

  function visibilityEvent() {
    mark('visibility-change');
  }

  function libraryEvent(event) {
    if (event.type !== 'warn') {
      mark(`library:${event.type}`, { player: playerId });
      return;
    }
    const messages = Array.isArray(event.detail) ? event.detail : [];
    let sync;
    if (messages.includes('Synchronized old and new request.')) sync = 'frames';
    if (messages.some(text => /^Synchronized old and new request with \d+(\.\d+)?% confidence\.$/.test(text))) sync = 'pcm';
    if (messages.includes('Unable to sync old and new request.')) sync = 'failed';
    if (sync) {
      // Retain categories, never arbitrary warnings, URLs or track metadata.
      const reason = messages.some(text => /^Buffer underrun after syncing for /.test(text)) ? 'reserve-exhausted'
        : messages.includes('Old and new request do not match.') ? 'no-match' : null;
      const details = { player: playerId, sync, reason };
      const later = messages.find(text => /^Later-frame CRC recovery skipped [1-9]\d{0,3} incoming frames\.$/.test(text));
      if (sync === 'frames' && later) {
        const skippedFrames = Number(later.match(/\d+/)[0]);
        if (skippedFrames <= 8192) Object.assign(details, { crcPath: 'later', skippedFrames });
      }
      if (sync === 'frames') {
        const overlap = messages.find(text => /^Found [1-9]\d* frames \((\d+\.\d{3}) seconds\) of overlapping audio data in new request\.$/.test(text));
        if (overlap) {
          const seconds = Number(overlap.match(/\((\d+\.\d{3}) seconds\)/)[1]);
          if (seconds > 0 && seconds <= 300) details.overlapSeconds = seconds;
        }
      }
      mark('library:sync', details);
    }
  }

  function watchPlayer(player) {
    if (player === watchedPlayer) return;
    if (watchedPlayer) libraryEvents.forEach(type => watchedPlayer.removeEventListener(type, libraryEvent));
    watchedPlayer = player;
    playerId++;
    if (watchedPlayer) libraryEvents.forEach(type => watchedPlayer.addEventListener(type, libraryEvent));
    mark('player-change', { player: playerId });
  }

  function sample() {
    const ms = performance.now();
    if (ms - minute.fromMs >= 60000) {
      minute.toMs = ms;
      if (study.minutes.length >= 60) {
        if (studySavedThrough >= study.minutes[study.minutes.length - 1].toMs) {
          study.minutes = [];
          study.part++;
          studyFile = null;
        } else {
          const discarded = study.minutes.shift();
          if (discarded.toMs > studySavedThrough) study.lostMinutes++;
          // A truncated retry packet must not erase earlier saved minutes.
          if (studyFile?.saved) {
            study.part++;
            studyFile = null;
          }
        }
      }
      study.minutes.push(minute);
      minute = { fromMs: ms, wallTime: new Date().toISOString(), samples: [], events: [] };
    }
    const player = typeof streamPlayer === 'undefined' ? null : streamPlayer;
    watchPlayer(player);
    const backend = player?.playbackMethod || null;
    if (!previous || backend !== previous.backend) mark('backend-change', { backend });
    const currentSource = aud.srcObject || aud.currentSrc || aud.src;
    if (source !== currentSource) {
      source = currentSource;
      decoderId++;
      mark('decoder-change', { decoder: decoderId });
    }
    const { media, end, reserve } = position();
    const rate = aud.playbackRate;
    if (previous) {
      const elapsed = ms - previous.ms;
      if (elapsed > 15000) mark('sample-gap', { elapsedMs: elapsed });
      if (Math.abs(Date.now() - previous.wall - elapsed) > 1000) mark('wall-clock-change');
      if (rate !== previous.rate) mark('rate-change', { rate });
      if (media < previous.media || media - previous.media > elapsed / 1000 * rate + 1) mark('media-clock-jump');
    }
    const eligible = player?.playbackMethod === 'mediasource' && player.state === 'playing'
      && !aud.paused && !aud.ended && !aud.seeking && aud.readyState >= 3 && end !== null
      && !String(aud.currentSrc).startsWith('data:')
      && (typeof state === 'undefined' || state.isStream && !state.userPausedStream);
    const attempt = playbackDiagnostics.attempt ?? null;
    if (previous && attempt !== previous.attempt) {
      mark('source-change', { attempt, source: playbackDiagnostics.report().current.requested });
    }
    const appended = eligible && appendLow && ms - appendLow.ms <= 15000 ? appendLow : null;
    // Keep the original columns in place. Amber has its own observation time;
    // pairing by sampling interval does not imply simultaneous measurement.
    minute.samples.push([ms, media, end, reserve,
      rate, segment, playerId, decoderId, eligible ? 1 : 0, attempt,
      aud.readyState, aud.paused ? 1 : 0, document.hidden ? 1 : 0,
      appended?.reserve ?? null, appended?.ms ?? null, appended?.media ?? null,
      appended?.count ?? 0, appended?.completionMs ?? null, appended ? appendSince : null,
      appended && refill ? { ...refill, missingCount: appended.count - refill.count } : null,
      capturingArrivals ? playbackDiagnostics.arrivals() : null]);
    appendLow = refill = null; // No held amber when the next interval contains no verified append.
    appendSince = ms;
    previous = { ms, media, rate, wall: Date.now(), attempt, backend };
  }

  async function saveStudy() {
    if (busy) throw new Error('A diagnostic save is already in progress.');
    if (!study) throw new Error('Start the collector first.');
    busy = true;
    idle = new Promise(resolve => { finishWrite = resolve; });
    try {
      await checkDirectory();
      if (!studyFile) {
        const filename = `RS-${study.stamp}-${study.site}-${study.sessionId}-${String(study.part).padStart(4, '0')}.json`;
        studyFile = { filename, handle: await newFile(filename) };
      }
      const generatedAt = new Date().toISOString();
      // Freeze the packet before asynchronous I/O; event listeners keep running.
      const packet = JSON.parse(JSON.stringify({ ...study, generatedAt,
        minutes: [...study.minutes, { ...minute, toMs: performance.now() }] }));
      const file = studyFile;
      await writeJson(file.handle, packet);
      file.saved = true;
      studySavedThrough = packet.minutes[packet.minutes.length - 1].toMs;
      studyLastFile = file.filename;
      studyLastSavedAt = generatedAt;
      studyError = null;
      return studyLastFile;
    } catch (cause) {
      studyError = cause.message;
      console.error('Rate study:', studyError);
      throw cause;
    } finally {
      studyDue = performance.now() + 60000;
      busy = false;
      finishWrite();
    }
  }

  async function saveNow() {
    if (!directory) throw new Error('Start the collector and choose a folder first.');
    if (busy) throw new Error('A diagnostic save is already in progress.');
    busy = true;
    idle = new Promise(resolve => { finishWrite = resolve; });
    try {
      await checkDirectory();
      const report = playbackDiagnostics.report();
      if (report.page !== page || location.origin + location.pathname !== page) {
        throw new Error('Page identity changed; refusing to save under the wrong site.');
      }
      const at = new Date(report.generatedAt);
      if (!Number.isFinite(at.getTime())) throw new Error('Invalid diagnostic timestamp.');
      const site = new URL(report.page).hostname.replace(/[^a-z0-9.-]/gi, '-');
      const filename = `MR-${stamp(at)}-${site}.txt`;
      await writeJson(await newFile(filename), report, 2);
      lastFile = filename;
      lastSavedAt = report.generatedAt;
      nextDue = Date.now() + intervalMs;
      error = null;
      console.info('Diagnostic saved:', filename);
      return filename;
    } catch (cause) {
      error = cause.message;
      console.error('Diagnostic collector:', error);
      throw cause;
    } finally {
      busy = false;
      finishWrite();
    }
  }

  async function save() {
    await idle;
    await saveNow();
    await saveStudy();
    return window.diagnosticCollector.status();
  }

  async function start({ hours = 12, arrivals = true } = {}) {
    if (starting || stopping || timer !== null || busy) throw new Error('Collector already starting or running.');
    if (!Number.isFinite(hours) || hours <= 0) throw new Error('hours must be a positive number.');
    if (!window.showDirectoryPicker || typeof playbackDiagnostics === 'undefined' || typeof playbackDiagnostics.report !== 'function'
      || typeof aud === 'undefined') {
      throw new Error('Requires a Chromium player page with diagnostics and directory access.');
    }
    if (arrivals && (typeof playbackDiagnostics.captureArrivals !== 'function'
      || typeof playbackDiagnostics.arrivals !== 'function')) {
      throw new Error('Arrival capture requires the locally prepared diagnostics build; do not replace a running collector.');
    }
    starting = true;
    try {
      // Must happen before any await: the picker needs a user gesture.
      directory = await window.showDirectoryPicker({ mode: 'readwrite', startIn: 'documents' });
      intervalMs = hours * 60 * 60 * 1000;
      await saveNow();
      const report = playbackDiagnostics.report();
      study = {
        schemaVersion: 4, kind: 'stream-rate-study', collectorVersion: 6, arrivalRequested: Boolean(arrivals),
        sessionId: crypto.randomUUID(), stamp: stamp(new Date()),
        site: new URL(page).hostname.replace(/[^a-z0-9.-]/gi, '-'), page,
        startedAt: new Date().toISOString(), timeOrigin: performance.timeOrigin,
        source: report.current.requested, userAgent: report.userAgent,
        assets: [...document.scripts].filter(script => /\/(core|player|stream-player|playback-diagnostics|icecast-metadata-player-[\w.-]+)\.js$/.test(new URL(script.src, location.href).pathname))
          .map(script => {
            const url = new URL(script.src, location.href);
            return { path: url.pathname, version: url.searchParams.get('v') };
          }),
        columns: ['ms', 'media', 'end', 'reserve', 'rate', 'segment', 'player', 'decoder', 'eligible', 'attempt', 'readyState', 'paused', 'hidden',
          'appendReserve', 'appendMs', 'appendMedia', 'appendCount', 'appendCompletionMs', 'appendSinceMs', 'refill', 'arrival'],
        refillColumns: ['ms', 'media', 'end', 'completedMs', 'completedMedia', 'completedEnd'],
        part: 0, lostMinutes: 0, lostEvents: 0, minutes: []
      };
      minute = { fromMs: performance.now(), wallTime: new Date().toISOString(), samples: [], events: [] };
      studyFile = null;
      studySavedThrough = -1;
      previous = source = null;
      playerId = decoderId = segment = 0;
      appendLow = refill = null;
      appendSince = performance.now();
      capturingArrivals = Boolean(arrivals);
      refinementReportPending = false;
      window.addEventListener('streamratecontrolrefined', refinementEvent);
      if (capturingArrivals) playbackDiagnostics.captureArrivals(true);
      collecting = true;
      aud.addEventListener('reserveappend', appendEvent);
      mediaEvents.forEach(type => aud.addEventListener(type, mediaEvent));
      document.addEventListener('visibilitychange', visibilityEvent);
      sample();
      await saveStudy();
      let diagnosticCheck = 0;
      timer = setInterval(async () => {
        try { sample(); } catch (cause) {
          studyError = cause.message;
          mark('sample-error');
        }
        const now = performance.now();
        if (busy || stopping) return;
        if (refinementReportPending && now >= diagnosticCheck) {
          diagnosticCheck = now + 60000;
          refinementReportPending = false;
          await save().catch(() => { refinementReportPending = true; });
          return;
        }
        if (now >= studyDue) await saveStudy().catch(() => {});
        if (collecting && !busy && !stopping && Date.now() >= nextDue && now >= diagnosticCheck) {
          diagnosticCheck = now + 60000;
          await saveNow().catch(() => {});
        }
      }, 5000);
      const started = window.diagnosticCollector.status();
      console.info('Collector running:', started);
      if (arrivals && (!started.arrivalProducers?.fetch || !started.arrivalProducers?.vendor)) {
        console.warn('Arrival capture is requested but a producer is missing. Preserve this status before changing playback.');
      }
      return started;
    } catch (cause) {
      collecting = false;
      window.removeEventListener('streamratecontrolrefined', refinementEvent);
      if (capturingArrivals) playbackDiagnostics.captureArrivals(false);
      capturingArrivals = false;
      aud.removeEventListener('reserveappend', appendEvent);
      appendLow = refill = null;
      mediaEvents.forEach(type => aud.removeEventListener(type, mediaEvent));
      document.removeEventListener('visibilitychange', visibilityEvent);
      watchPlayer(null);
      directory = null;
      error = cause.message;
      throw cause;
    } finally {
      starting = false;
    }
  }

  window.diagnosticCollector = {
    start,
    save,
    saveNow,
    saveStudy,
    async stop() {
      if (starting || stopping) throw new Error('Collector is already starting or stopping.');
      if (!collecting) return window.diagnosticCollector.status();
      stopping = true;
      try {
        // Keep sampling and retain ownership if the final save fails. Never
        // claim a completed stop when the unsaved tail is still only in memory.
        await save();
        clearInterval(timer);
        timer = null;
        nextDue = null;
        collecting = false;
        window.removeEventListener('streamratecontrolrefined', refinementEvent);
        if (capturingArrivals) playbackDiagnostics.captureArrivals(false);
        capturingArrivals = false;
        refinementReportPending = false;
        aud.removeEventListener('reserveappend', appendEvent);
        appendLow = refill = null;
        mediaEvents.forEach(type => aud.removeEventListener(type, mediaEvent));
        document.removeEventListener('visibilitychange', visibilityEvent);
        watchPlayer(null);
        directory = null;
      } finally {
        stopping = false;
      }
      return window.diagnosticCollector.status();
    },
    status() {
      return { page, running: timer !== null, busy, stopping, lastFile, lastSavedAt,
        options: { hours: intervalMs / 3600000, arrivals: capturingArrivals },
        arrivalProducers: capturingArrivals ? playbackDiagnostics.arrivals()?.producers : null,
        rateControl: typeof streamRateControl === 'undefined' ? null : streamRateControl.status(),
        refinementReportPending,
        nextDue: timer !== null ? new Date(nextDue).toISOString() : null, error,
        study: { lastFile: studyLastFile, lastSavedAt: studyLastSavedAt, error: studyError,
          retainedMinutes: study ? study.minutes.length + 1 : 0,
          lostMinutes: study?.lostMinutes ?? 0, lostEvents: study?.lostEvents ?? 0 } };
    }
  };
  console.info('Collector installed, not started. Run: await diagnosticCollector.start()\nDefaults: 12-hour reports and arrivals enabled. Override only if needed: start({ hours: 3, arrivals: false }).\nCheckpoint: await diagnosticCollector.save(). Finish and save: await diagnosticCollector.stop(). Neither command changes playback.');
})();
