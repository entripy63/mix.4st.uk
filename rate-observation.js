// Sparse anonymous observations. Called by the existing reserve sampler; no
// timers, storage writes, playback writes or station identifiers. One in-memory retry.
const rateObservationReports = (() => {
  const HOUR = 3600000;
  let station = null, previous = null, activeMs = 0, firstSent = false;
  let lastSent = -Infinity, day = '', dailyCount = 0;
  let pending = null, inFlight = false;
  const outliers = { reserve: { since: null, reported: false }, imbalance: { since: null, reported: false } };

  async function send(report, retry, ms) {
    inFlight = true; lastSent = ms; dailyCount++;
    let temporary;
    try {
      const response = await fetch('/rate-observation.php', { method: 'POST', credentials: 'omit',
        referrerPolicy: 'no-referrer', headers: { 'Content-Type': 'application/json' },
        body: report.body, keepalive: true });
      temporary = response.status >= 500 && response.status <= 599;
    } catch { temporary = true; }
    finally {
      inFlight = false;
      // Cancellation must also survive a late response from an earlier station.
      if (pending === report) {
        if (!retry && temporary) report.failed = true;
        else pending = null;
      }
    }
  }

  function observe(selected, row, estimate) {
    try {
      if (location.protocol !== 'https:' || !location.hostname.endsWith('.4st.uk')) return;
      if (selected !== station) {
        station = selected; previous = null; activeMs = 0; firstSent = false;
        pending = null;
        for (const value of Object.values(outliers)) { value.since = null; value.reported = false; }
      }
      const elapsed = row && previous ? row.ms - previous.ms : 0;
      const progressing = row?.eligible && previous?.eligible && elapsed > 0 && elapsed <= 15000
        && row.media > previous.media && row.media - previous.media <= elapsed / 1000 * (1 + row.rate / 1e6) + 1;
      previous = row;
      if (selected && progressing) activeMs += elapsed;
      const today = new Date().toISOString().slice(0, 10);
      if (day !== today) { day = today; dailyCount = 0; }
      const enabled = storage.getBool('autoPlaybackReports', true);
      if (!enabled || pending && row?.ms - pending.ms > 2 * HOUR) pending = null;
      if (pending?.failed && selected && progressing && enabled && !inFlight
          && row.ms - pending.ms >= HOUR / 2 && dailyCount < 2) {
        void send(pending, true, row.ms);
      }
      const fresh = selected && progressing && estimate.available
        && [row.reserve, row.appendReserve, estimate.nominalRate,
          estimate.windowMinutes, estimate.observedMinutes].every(Number.isFinite);
      if (!fresh) {
        for (const value of Object.values(outliers)) value.since = null;
        return;
      }
      const imbalance = (estimate.nominalRate - 1) * 1e6;
      const high = { reserve: row.appendReserve > 200, imbalance: Math.abs(imbalance) > 100 };
      for (const [key, value] of Object.entries(outliers)) {
        if (!high[key]) { value.since = null; value.reported = false; }
        else value.since ??= row.ms;
      }
      if (activeMs < 12 * HOUR) return;
      const due = Object.values(outliers).some(value => !value.reported
        && value.since !== null && row.ms - value.since >= HOUR / 2);
      if (firstSent && !due || row.ms - lastSent < 12 * HOUR || pending || inFlight) return;
      if (dailyCount >= 2 || !enabled) return;
      const control = streamRateControl.status();
      const build = ['rate-observation', 'stream-player', 'stream-reserve', 'reserve-analysis'].map(name => {
        const src = document.querySelector(`script[src*="${name}.js?v="]`)?.src;
        const version = src && new URL(src, location.href).searchParams.get('v');
        return /^[a-f0-9]{1,64}$/.test(version || '') ? version : 'local';
      }).join('.');
      const round = value => Math.round(value * 10) / 10;
      const body = JSON.stringify({ schemaVersion: 1, reason: firstSent ? 'outlier' : 'baseline', build,
        playbackSeconds: Math.floor(activeMs / 1000), reserveLowSeconds: round(row.appendReserve),
        currentReserveSeconds: round(row.reserve), correctionPpm: Math.round(control.recovery?.baselinePpm
          ?? (control.actual - 1) * 1e6), actualCorrectionPpm: Math.round((control.actual - 1) * 1e6),
        rateImbalancePpm: Math.round(imbalance), recovery: control.recovery?.enabled ? control.recovery.mode : 'disabled',
        windowMinutes: estimate.windowMinutes, observedMinutes: Math.floor(estimate.observedMinutes) });
      // An attempted report consumes its budget even if delivery fails.
      firstSent = true;
      for (const [key, value] of Object.entries(outliers)) if (high[key]) value.reported = true;
      pending = { body, ms: row.ms, failed: false };
      void send(pending, false, row.ms);
    } catch { /* Reporting must never interrupt sampling or playback. */ }
  }
  return { observe };
})();
