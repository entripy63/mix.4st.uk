// Passive, fixed-lag reserve analysis. Observation and receipt clocks are ms;
// reserve/media are seconds. No playback, DOM, timers, storage or network access.
class ReserveAnalysis {
  static dipMs = 120000;
  // Dip + following flank + edge's right flank + quarantine radius.
  static confirmationMs = ReserveAnalysis.dipMs + 60000 + 60000 + 30000;
  static freshnessMs = ReserveAnalysis.confirmationMs + 15000;

  constructor() { this.maxMinutes = 240; this.reset(); }

  reset(retain = false, reason = 'reset') {
    this.pending = [];
    if (!retain) { this.clean = []; this.invalidation = reason; }
    this.rateChanges = [];
    this.last = null;
    if (!retain) this.continuity = (this.continuity ?? 0) + 1;
    this.section = (this.section ?? 0) + 1;
    this.retained = null;
    this.rateSection = 0;
    this.gap = false;
    this.firstMs = null;
    this.impulseAt = 0;
    this.detectAt = 0;
    this.publishAt = 0;
    this.edgeMs = null;
  }

  // The sampler owns admission/identity checks. Never integrate a clock through
  // an interruption, or publish its unconfirmed tail as retrospective evidence.
  interrupt(now, reason) {
    this.reset(true);
    this.prune(now);
    this.retained = { since: now, reason, section: this.section };
  }

  prune(now) {
    while (this.clean.length && this.clean[0].ms < now - this.maxMinutes * 60000) this.clean.shift();
  }

  static median(values) {
    const sorted = values.toSorted((a, b) => a - b), mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  static level(points) {
    // Known playback-rate changes must not resemble reserve steps or prevent
    // a real dip from returning. Keep raw reserve intact for callers.
    const median = ReserveAnalysis.median(points.map(p => p.normal));
    return { median, noise: 1.4826 * ReserveAnalysis.median(points.map(p => Math.abs(p.normal - median))) };
  }

  // Called synchronously at a known rate write, before the next observation.
  // Unknown rate changes still invalidate history in push(). Rates are ppm.
  rateChange(change) {
    const previous = this.rateChanges.at(-1) ?? this.last;
    if (!['ms', 'media', 'rate'].every(key => Number.isFinite(change[key])) || change.rate <= -1e6
      || previous && (change.ms < previous.ms || change.media < previous.media)) {
      this.reset(false, 'unaccounted-rate-clock'); return;
    }
    if (this.last) this.rateChanges.push({ ...change });
  }

  // Returns newly committed points, stamped at their observation time, never at
  // the later publication time. Missing input discards the unconfirmed tail.
  push(point) {
    if (point) this.prune(point.receiptMs);
    let previous = this.last;
    if (!point || !['ms', 'receiptMs', 'reserve', 'media', 'rate'].every(key => Number.isFinite(point[key]))
      || point.rate <= -1e6 || point.receiptMs < point.ms || point.receiptMs - point.ms > 15000) {
      this.reset(false, 'invalid-observation'); return [];
    }
    const changes = this.rateChanges.filter(c => c.ms <= point.ms);
    const knownRate = changes.at(-1)?.rate ?? previous?.rate;
    if (previous && (point.context !== previous.context || point.rate !== knownRate
      || point.receiptMs <= previous.receiptMs || point.receiptMs - previous.receiptMs > 15000
      || point.ms <= previous.ms || point.ms - previous.ms > 15000 || point.media <= previous.media
      || changes.some(c => c.media < previous.media || c.media > point.media))) {
      this.reset(false, 'clock-context-or-rate-discontinuity'); previous = null;
    }
    let unit = previous?.unit ?? 0, media = previous?.media ?? point.media;
    let rate = previous?.rate ?? point.rate;
    if (previous) {
      for (const change of changes) {
        unit += (change.media - media) / (1 + rate / 1e6);
        media = change.media; rate = change.rate;
      }
      unit += (point.media - media) / (1 + rate / 1e6);
      if (changes.length) this.rateSection++;
    }
    // Integrating d(media)/actualRate preserves the underlying clock imbalance.
    // Substituting wall time would incorrectly detrend that imbalance away.
    const anchor = previous?.anchor ?? point.media;
    point = { ...point, unit, anchor, normal: point.reserve + point.media - anchor - unit,
      rateSection: this.rateSection };
    this.rateChanges = this.rateChanges.filter(c => c.ms > point.ms);
    this.last = point;
    this.firstMs ??= point.ms;
    this.pending.push({ ...point, masked: false });
    const pending = this.pending;
    // First settle every possible <=120s negative excursion and its following
    // 60s flank. Later edge decisions must not see a dip we can still omit.
    while (this.impulseAt < pending.length && pending[this.impulseAt].ms + ReserveAnalysis.dipMs + 60000 <= point.ms) {
      const start = this.impulseAt++, centre = pending[start];
      const left = pending.filter(p => !p.omitted && p.ms >= centre.ms - 60000 && p.ms < centre.ms);
      if (left.length < 8 || centre.ms - left[0].ms < 45000) continue;
      const level = ReserveAnalysis.level(left), threshold = Math.max(.25, 4 * level.noise);
      if (centre.normal >= level.median - threshold) continue;
      // Do not retry from inside an unconfirmed dip and shorten its duration.
      if (left.at(-1).normal < level.median - threshold) continue;
      for (let j = start + 1; j < pending.length && pending[j].ms - centre.ms <= ReserveAnalysis.dipMs; j++) {
        const returned = pending[j];
        if (Math.abs(returned.normal - level.median) > Math.max(.1, 3 * level.noise)) continue;
        const right = pending.filter(p => p.ms >= returned.ms && p.ms < returned.ms + 60000);
        if (right.length < 8 || right.at(-1).ms - returned.ms < 45000) continue;
        const after = ReserveAnalysis.level(right), tolerance = Math.max(.1, 3 * Math.max(level.noise, after.noise));
        if (Math.abs(after.median - level.median) > tolerance
          || right.filter(p => Math.abs(p.normal - after.median) <= tolerance).length < .8 * right.length
          || pending.slice(start, j).some(p => p.normal > level.median + threshold)) continue;
        for (let k = start; k < j; k++) pending[k].omitted = true;
        this.impulseAt = j;
        break;
      }
    }
    // Each centre is examined once, only after every omission decision in its
    // full right neighbourhood is settled (including decisions finding no dip).
    while (this.detectAt < pending.length
      && pending[this.impulseAt]?.ms >= pending[this.detectAt].ms + 60000) {
      const centre = pending[this.detectAt++];
      if (centre.omitted) continue;
      const originalLeft = pending.filter(p => p.ms >= centre.ms - 60000 && p.ms < centre.ms);
      const originalRight = pending.filter(p => p.ms >= centre.ms && p.ms < centre.ms + 60000);
      const left = originalLeft.filter(p => !p.omitted), right = originalRight.filter(p => !p.omitted);
      const sparse = originalLeft.length < 8 || originalRight.length < 8 || centre.ms - originalLeft[0].ms < 45000
        || originalRight.at(-1).ms - centre.ms < 45000;
      if (sparse || left.length < 4 || right.length < 4) {
        // Neither missing nor omitted neighbours prove there is no edge. Reject
        // both neighbourhoods, but only missing original support clears history.
        if (centre.ms >= this.firstMs + 60000) {
          for (const p of pending) if (Math.abs(p.ms - centre.ms) <= 30000) {
            p.masked = true;
            p.unsupported = sparse || p.unsupported === true ? true : 'omission';
          }
        }
        continue;
      }
      const a = ReserveAnalysis.level(left), b = ReserveAnalysis.level(right);
      // Isolated observations do not establish a lasting level change. Retain
      // them as noise unless the confirmed negative-impulse rule omitted them.
      const edge = Math.abs(b.median - a.median) > Math.max(.25, 4 * Math.max(a.noise, b.noise));
      if (edge) {
        this.edgeMs = centre.ms;
        for (const p of pending) if (Math.abs(p.ms - centre.ms) <= 30000) p.masked = true;
      }
    }
    const output = [];
    // Nominal 270s receipt hold, plus an explicit dependency barrier: no centre
    // still able to quarantine this point may have an undecided omission flank.
    // Variable append ages/cadences may delay publication, never revise it.
    while (this.publishAt < pending.length && pending[this.publishAt].receiptMs + ReserveAnalysis.confirmationMs <= point.receiptMs) {
      if (pending[this.detectAt]?.ms <= pending[this.publishAt].ms + 30000) break;
      const p = pending[this.publishAt++];
      if (p.omitted) continue;
      if (p.masked || p.ms < this.firstMs + 60000) {
        if (!this.gap) this.section++;
        this.gap = true;
        if (p.unsupported === true && this.clean.length) { this.clean = []; this.continuity++; }
        if (p.unsupported === 'omission' && (!this.retained || this.retained.section < this.section)) {
          this.retained = { since: p.receiptMs, reason: 'omitted-neighbours', section: this.section };
        }
        continue;
      }
      this.gap = false;
      p.section = this.section;
      this.clean.push(p);
      output.push(p);
    }
    // Keep the detection neighbourhood and unpublished tail, not a second
    // multi-day history. Clean evidence is bounded by the largest trend window.
    let remove = 0;
    while (remove < Math.min(this.impulseAt, this.detectAt, this.publishAt)
      && pending[remove].ms < point.ms - 300000) remove++;
    if (remove) {
      pending.splice(0, remove); this.impulseAt -= remove; this.detectAt -= remove; this.publishAt -= remove;
    }
    return output;
  }

  estimate(minutes = this.maxMinutes, now = this.last?.receiptMs ?? this.retained?.since ?? 0) {
    this.prune(now);
    const retainedHistory = this.retained && { ...this.retained,
      ageSeconds: (now - this.retained.since) / 1000, samples: this.clean.length };
    const unavailable = (reason, supportedGap = false) => ({ available: false, reason,
      continuity: this.continuity, supportedGap, retainedHistory, invalidation: this.invalidation });
    const end = this.clean.at(-1);
    if (this.retained && (!this.last || end?.section < this.retained.section)) {
      return unavailable('Retained history; waiting for confirmed resumption.', !!end);
    }
    const unsupported = this.pending.filter(p => p.unsupported && (!end || p.ms > end.ms));
    if (unsupported.length) return unavailable('Unsupported discontinuity neighbourhood.',
      !!end && unsupported.every(p => p.unsupported === 'omission'));
    if (this.edgeMs !== null && (!end || this.edgeMs > end.ms)) {
      return unavailable('Discontinuity detected; confirming a new section.', !!end);
    }
    if (!this.last || !end) return unavailable('Waiting for confirmed observations (270s lookahead).');
    if (this.last.receiptMs - end.receiptMs > ReserveAnalysis.freshnessMs) {
      const published = this.pending[this.publishAt - 1];
      // A confirmed <=120s returning dip can omit the whole newest fit tail.
      // Fresh adjudication may bridge that tail, never missing or masked input.
      // Allow at most one dip plus the accepted 15s observation spacing; keep
      // sampleMs below stamped at the last point actually used by the fit.
      const tail = this.pending.slice(0, this.publishAt).filter(p => p.ms > end.ms);
      const bridged = tail.length && published.ms - end.ms <= ReserveAnalysis.dipMs + 15000
        && now - published.receiptMs <= ReserveAnalysis.freshnessMs
        && tail.every(p => p.omitted && !p.masked && !p.unsupported);
      if (!bridged) return unavailable('Latest confirmed observations are no longer updating.',
        !!published && (published.omitted || published.masked && !published.unsupported));
    }
    const points = this.clean.filter(p => p.ms >= end.ms - minutes * 60000);
    const groups = new Map();
    for (const p of points) {
      const key = `${p.section}:${p.rateSection}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(p);
    }
    let observedMinutes = 0, freshMinutes = 0, clockProgress = 0, clockSeconds = 0, xx = 0, xy = 0;
    for (const block of groups.values()) {
      const seconds = (block.at(-1).ms - block[0].ms) / 1000;
      observedMinutes += seconds / 60;
      if (this.retained && block[0].section >= this.retained.section) freshMinutes += seconds / 60;
      clockProgress += block.at(-1).unit - block[0].unit;
      clockSeconds += seconds;
      const mean = key => block.reduce((sum, p) => sum + p[key], 0) / block.length;
      const x = mean('unit'), y = mean('normal');
      // Free section offsets remove level changes without estimating step size.
      // Only variation within each section contributes slope leverage.
      for (const p of block) {
        xx += (p.unit - x) ** 2;
        xy += (p.unit - x) * (p.normal - y);
      }
    }
    if (this.retained && freshMinutes < 1) return unavailable('Retained history; confirming one fresh minute after resumption.', !!end);
    if (observedMinutes < 10 || points.length < 96) return unavailable(`Gathering supported sections: ${observedMinutes.toFixed(1)} of at least 10 minutes.`);
    if (!(xx > 0)) return unavailable('No usable advancing media clock.');
    const nominalRate = 1 + xy / xx, baseRate = 1 + this.last.rate / 1e6;
    if (!(nominalRate > 0) || !Number.isFinite(nominalRate)) return unavailable('No usable balance estimate.');
    const clockSpeed = clockProgress / clockSeconds;
    this.retained = null;
    return { available: true, observedMinutes, sampleMs: end.ms, section: this.section,
      continuity: this.continuity, sectionCount: groups.size, supportedGap: false, retainedHistory,
      invalidation: this.invalidation,
      baseRate, nominalRate, secondsPerHour: (nominalRate - baseRate) * clockSpeed * 3600,
      reserveSeconds: end.reserve, mediaSecondsPerSecond: clockSpeed * baseRate,
      delaySeconds: (this.last.receiptMs - end.ms) / 1000, sampleCount: points.length };
  }
}
