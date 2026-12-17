// Paste into a NEW m/p/t/f test tab, before or after starting playback.
// Then: await timingStartupWatch.start()  // choose diagnostics folder; 48-hour limit
// Optional: await timingStartupWatch.save(); await timingStartupWatch.stop()
// Status: timingStartupWatch.status(). Shorter runs: .start({ hours: 6 }) (1–48).
// Hourly JSON parts share a runId; keep every part. Each minute saves the current
// part, not the whole run. Late callbacks do not invent samples or empty parts.
// Save errors remain visible in status(); .save() retries retained unsaved data.
// If a previous part remains unsaved at the next rollover, capture stops rather
// than retaining unbounded data. Reload/closure discards any still-unsaved data.
// Passive only: no Worker commands, audio sample reads, playback changes or requests.
(() => {
  'use strict';
  if (!['m.4st.uk', 'p.4st.uk', 't.4st.uk', 'f.4st.uk'].includes(location.hostname)) {
    throw new Error('Use an m/p/t/f test tab.');
  }
  if (window.timingStartupWatch) throw new Error('Timing watcher already installed.');
  const finite = n => Number.isFinite(n) ? n : null;
  let active = false, starting = false, started = 0, duration = 0;
  let timer = null, worker = null, workerId = 0, lastTick = null;
  let capture = null, directory = null, prefix = null, part = null, sealedPart = null;
  let partNumber = 0, ended = null;
  let error = null, lastSavedAt = null, due = 0, previousSample = null;
  let writing = Promise.resolve();
  let pendingWrites = 0;

  function newPart(ms) {
    const hour = Math.floor((ms - started) / 3600000);
    const number = ++partNumber;
    return { hour, file: null,
      filename: `${prefix}-part-${String(number).padStart(3, '0')}.json`,
      report: { ...capture, part: number, firstMinute: hour * 60,
        partStartedAt: new Date().toISOString(), partStartMs: ms,
        samplingErrors: 0, minutes: [], finishedAt: null, stopReason: null } };
  }
  function finish(reason) {
    active = false; clearTimeout(timer);
    if (worker) worker.removeEventListener('message', observe);
    worker = null;
    if (ended === null) {
      ended = performance.now();
      part.report.finishedAt = new Date().toISOString(); part.report.stopReason = reason;
    }
  }
  function minute(ms) {
    if (Math.floor((ms - started) / 3600000) !== part.hour) {
      if (sealedPart) {
        error = 'Previous hourly part is still unsaved; capture stopped. Retry .save().';
        finish('unsaved hourly part');
        return null;
      }
      part.report.finishedAt = new Date().toISOString(); part.report.stopReason = 'hourly rollover';
      sealedPart = part; part = newPart(ms); due = 0;
    }
    const i = Math.floor((ms - started) / 60000);
    return part.report.minutes[i - part.report.firstMinute] ||= { minute: i, ticks: 0, results: 0, gaps: 0,
      gapSumMs: 0, maxGapMs: 0, under2Ms: 0, over100Ms: 0, over500Ms: 0,
      minSampleRate: null, maxSampleRate: null, longGaps: [], droppedLongGaps: 0,
      observations: [] };
  }
  function observe(event) {
    if (!active) return;
    const msg = event.data;
    if (!msg || (msg.type !== 'tick' && msg.type !== 'result')) return;
    const ms = performance.now();
    if (ms - started >= duration) return; // Timer, not a Worker callback, finishes saving.
    const m = minute(ms);
    if (!m) return;
    if (msg.type === 'tick') {
      m.ticks++;
      if (lastTick !== null) {
        const gap = ms - lastTick;
        m.gaps++; m.gapSumMs += gap; m.maxGapMs = Math.max(m.maxGapMs, gap);
        if (gap < 2) m.under2Ms++;
        if (gap > 100) {
          m.over100Ms++;
          if (m.longGaps.length < 32) m.longGaps.push({ ms, gapMs: gap, hidden: document.hidden, workerId });
          else m.droppedLongGaps++;
        }
        if (gap > 500) m.over500Ms++;
      }
      lastTick = ms;
    } else {
      m.results++;
      if (Number.isFinite(msg.sampleRate)) {
        m.minSampleRate = m.minSampleRate === null ? msg.sampleRate : Math.min(m.minSampleRate, msg.sampleRate);
        m.maxSampleRate = m.maxSampleRate === null ? msg.sampleRate : Math.max(m.maxSampleRate, msg.sampleRate);
      }
    }
  }
  function sample() {
    const ms = performance.now();
    const m = minute(ms);
    if (!m) return;
    const currentWorker = typeof tempoWorker === 'undefined' ? null : tempoWorker;
    if (currentWorker !== worker) {
      if (worker) worker.removeEventListener('message', observe);
      worker = currentWorker; lastTick = null;
      if (worker) { workerId++; worker.addEventListener('message', observe); }
    }
    const media = typeof aud === 'undefined' ? null : aud;
    const context = typeof audioCtx === 'undefined' ? null : audioCtx;
    const t = typeof tempo === 'undefined' ? null : tempo;
    let reserve = null;
    if (media) {
      const ranges = media.buffered;
      for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= media.currentTime && media.currentTime <= ranges.end(i)) {
          reserve = ranges.end(i) - media.currentTime; break;
        }
      }
    }
    // Scalars only. No analyser reads, correlation copies or diagnostic report calls.
    m.observations.push({ ms, wall: Date.now(),
      sampleGapMs: previousSample === null ? null : ms - previousSample,
      hidden: document.hidden, focused: document.hasFocus(),
      workerId: worker ? workerId : null,
      media: finite(media?.currentTime), context: finite(context?.currentTime),
      contextState: context?.state ?? null, contextSampleRate: finite(context?.sampleRate),
      paused: media?.paused ?? null, readyState: media?.readyState ?? null,
      playbackRate: finite(media?.playbackRate), reserve: finite(reserve),
      bpm: finite(t?.bpm), sampleRate: finite(t?.sampleRate),
      period: finite(t?.shsPeriod), periodicity: finite(t?.shsPer),
      maxLag: finite(t?.maxLag), correlationMaximum: finite(t?.lastCorrMax) });
    previousSample = ms;
  }
  function status() {
    return { active, starting, filename: part?.filename ?? null, lastSavedAt, error,
      runId: capture?.runId ?? null, part: partNumber,
      unsavedPart: sealedPart?.filename ?? null, pendingWrites,
      elapsedMinutes: capture ? ((ended ?? performance.now()) - started) / 60000 : 0,
      limitMinutes: duration / 60000, workerId: worker ? workerId : null,
      stopReason: part?.report.stopReason ?? null };
  }
  function save() {
    if (!part) return Promise.reject(new Error('Start the watcher first.'));
    const parts = [sealedPart, part].filter(Boolean);
    pendingWrites++;
    // A failed write must remain visible, but must not poison later manual retries.
    writing = writing.catch(() => {}).then(async () => {
      for (const p of parts) {
        let output;
        try {
          if (!p.file) {
            try {
              await directory.getFileHandle(p.filename);
              throw new Error('File exists; refusing to overwrite.');
            } catch (cause) { if (cause.name !== 'NotFoundError') throw cause; }
            p.file = await directory.getFileHandle(p.filename, { create: true });
          }
          const finished = p.report.finishedAt;
          const text = JSON.stringify(p.report) + '\n';
          output = await p.file.createWritable();
          await output.write(text); await output.close();
          // A save started before rollover may not contain the sealed tail.
          if (finished && sealedPart === p) sealedPart = null;
        } catch (cause) {
          if (output) await output.abort().catch(() => {});
          error = String(cause); throw cause;
        }
      }
      lastSavedAt = new Date().toISOString(); error = null;
      return status();
    }).finally(() => { pendingWrites--; });
    return writing;
  }
  async function stop(reason = 'manual') {
    if (!part) throw new Error('Start the watcher first.');
    finish(reason);
    return save();
  }
  function check() {
    if (!active) return;
    const ms = performance.now();
    if (ms - started >= duration) { stop('duration reached').catch(() => {}); return; }
    try { sample(); }
    catch (cause) { part.report.samplingErrors++; error = String(cause); }
    if (!active) return;
    if (ms >= due && !pendingWrites) {
      due = ms + 60000;
      save().catch(() => {});
    }
    timer = setTimeout(check, Math.min(5000, duration - (ms - started)));
  }
  window.timingStartupWatch = {
    status, save, stop,
    async start({ hours = 48 } = {}) {
      if (starting || capture) throw new Error('One capture per reload; inspect .status().');
      if (!Number.isFinite(hours) || hours < 1 || hours > 48) throw new Error('Choose 1–48 hours.');
      if (!window.showDirectoryPicker) throw new Error('Requires Chromium folder access.');
      starting = true;
      try {
        directory = await window.showDirectoryPicker({ mode: 'readwrite', startIn: 'documents' });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        started = performance.now(); duration = hours * 3600000;
        capture = { schema: 2, runId: crypto.randomUUID(), host: location.hostname, startedAt: new Date().toISOString(),
          timeOrigin: performance.timeOrigin, userAgent: navigator.userAgent, durationMs: duration,
          meaning: 'Observed main-thread delivery, not Worker send times. Five-second snapshots; no backfill. Hourly parts; minute numbers and ms are run-relative. Extra observation and saving can affect scheduling.' };
        prefix = `timing-startup-${location.hostname}-${stamp}-${capture.runId}`;
        part = newPart(started);
        sample(); await save();
        active = true; due = started + 60000;
        timer = setTimeout(check, 5000);
        return status();
      } catch (cause) {
        if (worker) worker.removeEventListener('message', observe);
        worker = null;
        error = String(cause);
        throw cause;
      } finally { starting = false; }
    }
  };
  console.info('Installed passive startup watcher. Start before Play: await timingStartupWatch.start()');
})();
