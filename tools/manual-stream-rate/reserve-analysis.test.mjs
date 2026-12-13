import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source = fs.readFileSync(new URL('../../reserve-analysis.js', import.meta.url), 'utf8');
const Analysis = vm.runInNewContext(source + '\nReserveAnalysis');
const point = (t, reserve, extra = {}) => ({ ms: t * 1000, receiptMs: (t + 4) * 1000,
  media: 100 + t * .9998, reserve, rate: -200, context: 'first', ...extra });
const close = (a, b, tolerance = 1e-7) => assert.ok(Math.abs(a - b) < tolerance, `${a} != ${b}`);

test('four-hour history follows a reversal without waiting for six-hour history to turn', () => {
  const recent = new Analysis(), longer = new Analysis();
  assert.equal(recent.maxMinutes, 240);
  longer.maxMinutes = 360;
  for (let t = 0; t <= 7 * 3600; t += 5) {
    const reserve = 32 - Math.min(t, 3 * 3600) * .0002 + Math.max(0, t - 3 * 3600) * .00005;
    for (const a of [recent, longer]) a.push(point(t, reserve, { media: 100 + t, rate: 0 }));
  }
  close((recent.estimate().nominalRate - 1) * 1e6, 50, 1e-5);
  assert.ok((longer.estimate().nominalRate - 1) * 1e6 < 0);
  recent.interrupt(7 * 3600000, 'retry');
  const expired = recent.estimate(undefined, 11 * 3600000 + 1);
  assert.equal(expired.available, false);
  assert.equal(expired.retainedHistory.samples, 0);
});

test('mature joint slopes survive unequal steps and known recovery and builder ramps, including a coincident step', () => {
  for (const slowdown of [.0005, .01]) for (const nominal of [-200, 0, 70]) for (const clockFactor of [1, 1.00018]) {
    const a = new Analysis();
    let media = 100, reserve = 30, rate = 1, continuity;
    for (let t = 0; t <= 6900; t += 5) {
      if (t) {
        media += 5 * rate * clockFactor;
        reserve += 5 * clockFactor * (1 + nominal / 1e6 - rate);
      }
      const next = t < 3600 ? 1 : t < 3900 ? 1 - slowdown * (t - 3600) / 300
        : t < 5400 ? 1 - slowdown : t < 5700 ? 1 - slowdown + (slowdown - .0001) * (t - 5400) / 300 : .9999;
      if (next !== rate) a.rateChange({ ms: t * 1000, media, rate: (next - 1) * 1e6 });
      rate = next;
      if (t === 1800) reserve += 1.7;
      if (t === 3605) reserve -= 2.3;
      if (t === 6100) reserve += .9;
      a.push(point(t, reserve, { media, rate: (rate - 1) * 1e6 }));
      const fit = a.estimate(360);
      if (t === 1500) continuity = fit.continuity;
      if (fit.available && t > 1500) {
        close((fit.nominalRate - 1) * 1e6, nominal, 1e-5);
        assert.equal(fit.continuity, continuity);
      }
      if ([2400, 4200, 5900, 6600].includes(t)) {
        assert.equal(fit.available, true, 'A supported boundary must not require another ten-minute fit');
        assert.ok(fit.observedMinutes > 25);
      }
    }
    assert.ok(a.estimate(360).sectionCount > 3);
  }
});

test('noisy fast reserve building retains estimates without hiding the underlying imbalance', () => {
  // A small smooth delivery oscillation changes the raw one-minute flank
  // medians enough to resemble steps while reserve grows at roughly .6s/min.
  for (const rate of [.99, .98974]) {
    const a = new Analysis();
    let section;
    for (let t = 0; t <= 3600; t += 5) {
      const noise = .1 * Math.sin(t / 13);
      const reserve = 32 + t * (.99974 - rate) + noise;
      a.push(point(t, reserve, { media: 100 + t * rate, rate: (rate - 1) * 1e6 }));
      const fit = a.estimate();
      if (t === 1200) section = fit.section;
      if (t >= 1200) {
        assert.equal(fit.available, true, `Known growth cannot withhold estimates at ${t}s`);
        assert.equal(fit.section, section, 'Smooth growth must not manufacture level boundaries');
      }
    }
    close((a.estimate().nominalRate - 1) * 1e6, -260, 10);
  }
});

test('retained history uses independent clocks and levels, not outage time or unconfirmed observations', () => {
  for (const nominal of [-200, -15, 0, 15]) {
    const a = new Analysis(), factor = 1.00014;
    for (let t = 0; t <= 3600; t += 5) a.push(point(t, 40 + t * factor * nominal / 1e6,
      { media: 100 + t * factor, rate: 0 }));
    const before = a.estimate(360);
    assert.equal(before.available, true);
    a.interrupt(3605000, 'buffer-reset');
    const missing = a.estimate(360, 3670000);
    assert.equal(missing.available, false); assert.equal(missing.supportedGap, true);
    assert.equal(missing.continuity, before.continuity);
    // A known write on a replacement clock must not integrate through the gap.
    a.rateChange({ ms: 3670000, media: 0, rate: -500 });
    let first;
    for (let t = 3680; t <= 4100; t += 5) {
      const elapsed = t - 3680;
      a.push(point(t, 18 + elapsed * factor * (nominal + 500) / 1e6,
        { media: 2 + elapsed * .9995 * factor, rate: -500, context: 'replacement' }));
      const fit = a.estimate(360);
      assert.equal(fit.continuity, before.continuity);
      if (!fit.available) assert.equal(fit.supportedGap, true);
      else {
        first ??= elapsed;
        close((fit.nominalRate - 1) * 1e6, nominal, 1e-5);
        close(fit.secondsPerHour, (nominal + 500) * factor * .0036, 1e-7);
        close(fit.mediaSecondsPerSecond, .9995 * factor, 1e-10);
        assert.ok(fit.observedMinutes < before.observedMinutes + elapsed / 60,
          'Do not count outage, quarantine or pending observations as fitted support');
      }
    }
    assert.ok(first >= 390 && first <= 420, `Fresh evidence gate returned after ${first}s`);
    assert.equal(a.estimate(360).sectionCount, 2);
    a.interrupt(4110000, 'retry');
    const expired = a.estimate(360, 4110000 + 7 * 3600000);
    assert.equal(expired.available, false); assert.equal(expired.supportedGap, false);
    assert.equal(expired.retainedHistory.samples, 0, 'History expires while no samples arrive');
  }
});

test('rate integration respects several writes between samples and older pre-append observation times', () => {
  const a = new Analysis(), truth = [];
  let media = 100, reserve = 40, rate = 1, available = 0;
  for (let t = 0; t <= 3000; t++) {
    if (t) { media += rate * 1.00014; reserve += (.9998 - rate) * 1.00014; }
    const next = t < 1200 ? 1 : t < 1300 ? 1 - .0005 * (t - 1200) / 100
      : t < 2000 ? .9995 : .9999;
    if (next !== rate) a.rateChange({ ms: t * 1000, media, rate: (next - 1) * 1e6 });
    rate = next;
    truth.push({ media, reserve, rate });
    if (t >= 5 && t % 5 === 0) {
      const observed = truth[t - 3];
      a.push(point(t - 3, observed.reserve, { receiptMs: t * 1000,
        media: observed.media, rate: (observed.rate - 1) * 1e6 }));
      const fit = a.estimate(360);
      if (fit.available) { available++; close(fit.nominalRate, .9998, 1e-10); }
    }
  }
  assert.ok(available > 300, 'Ramps must not restart mature history');
});

test('uneven observations preserve affine gain, confirmation delay and signed correction at a non-unit rate', () => {
  for (const ppm of [-180, -25, 0, 75, 1200]) {
    const a = new Analysis(); let last;
    for (let t = 0, i = 0; t <= 2400; t += [4, 7, 5][i++ % 3]) {
      const outputs = a.push(point(t, 31.7 + t * ppm / 1e6));
      for (const out of outputs) {
        close(out.reserve, 31.7 + out.ms / 1000 * ppm / 1e6);
        assert.ok((t + 4) * 1000 - out.receiptMs >= 270000); last = out;
      }
    }
    const fit = a.estimate(15);
    assert.equal(fit.available, true);
    close(fit.secondsPerHour, ppm * .0036);
    close((fit.nominalRate - fit.baseRate) * 1e6, ppm);
    assert.ok(fit.observedMinutes <= 15);
    assert.ok(last);
  }
});

test('lasting steps in either direction still split sections, never a step-derived slope', () => {
  for (const change of [t => t >= 1200 ? -3 : 0, t => t >= 1200 ? 4 : 0]) {
    const a = new Analysis(), outputs = [];
    let masked = false, beforeSection;
    for (let t = 0; t <= 2700; t += 5) {
      outputs.push(...a.push(point(t, 30 - t * .0001 + change(t))));
      const fit = a.estimate();
      if (fit.available) {
        close(fit.secondsPerHour, -.36);
        if (t < 1200) beforeSection = fit.section;
        if (t === 1700) assert.ok(fit.observedMinutes > 20, 'Keep mature evidence once the level boundary is confirmed');
      } else if (t > 1350 && t < 1900) masked = true;
    }
    assert.ok(masked);
    const fit = a.estimate();
    assert.equal(fit.available, true);
    assert.notEqual(fit.section, beforeSection);
    close(fit.secondsPerHour, -.36);
    // No accepted point around the edge and no fractional level invented across it.
    assert.ok(outputs.every(p => p.ms < 1170000 || p.ms > 1230000));
    for (const p of outputs) {
      const level = p.ms < 1200000 ? 0 : change(2400);
      close(p.reserve, 30 - p.ms / 1000 * .0001 + level);
    }
  }
});

test('insufficient history, missing/repeated input, gaps, clocks and context boundaries cannot lend old support', () => {
  for (const mutate of [p => null, p => ({ ...p, ms: p.ms - 5000 }),
    p => ({ ...p, receiptMs: p.ms + 15001 }), p => ({ ...p, media: 0 }),
    p => ({ ...p, context: 'retry' }), p => ({ ...p, rate: -225 }),
    p => ({ ...p, ms: p.ms + 20000, receiptMs: p.receiptMs + 20000 })]) {
    const a = new Analysis();
    for (let t = 0; t <= 1000; t += 5) a.push(point(t, 30 - t * .00018));
    assert.equal(a.estimate().available, true);
    a.push(mutate(point(1005, 29.8)));
    assert.equal(a.estimate().available, false);
    for (let t = 1030; t <= 1600; t += 5) a.push(point(t, 30 - t * .00018));
    assert.equal(a.estimate().available, false);
    for (let t = 1605; t <= 2000; t += 5) a.push(point(t, 30 - t * .00018));
    assert.equal(a.estimate().available, true);
    close(a.estimate().secondsPerHour, -.648);
  }
});

test('sparse legal-cadence observations cannot bypass an unsupported discontinuity gate', () => {
  const a = new Analysis(), out = [];
  for (let t = 0; t <= 1800; t += 10) out.push(...a.push(point(t, 30 + (t >= 900 ? -2 : 0))));
  assert.equal(a.estimate().available, false);
  assert.equal(out.length, 0);
  for (let t = 1805; t <= 2800; t += 5) a.push(point(t, 28 - (t - 1800) * .0001));
  assert.equal(a.estimate().available, true);
  close(a.estimate().secondsPerHour, -.36);
});

test('omission-only uncertainty retains mature history without admitting the uncertain boundary', () => {
  // Reduced from the saved Monkey Radio cadence, with synthetic reserve dips.
  // At the centre, eleven original left neighbours become three after omission.
  // Regularizing these times to five seconds would miss the regression.
  const times = [-179, -171, -168, -165, -158, -155, -148, -145, -138, -131, -130, -121,
    -120, -114, -107, -103, -100, -94, -86, -81, -76, -71, -66, -61, -56, -54, -46,
    -41, -36, -32, -30, -21, -17, -14, -7, 0, 3, 9, 13, 19, 23, 28, 34, 38, 40, 49,
    54, 59, 61, 66, 73, 79, 84, 89, 95, 98, 104, 108, 112, 116, 124, 128, 133, 138,
    143, 150, 153, 156, 164, 169, 172, 176];
  const dips = new Map([[-138, -.49], [-131, -.96], [-130, -.6], [-121, -.38], [-120, -.7],
    [-107, -.35], [-54, -.75], [-30, -.58], [-21, -.28], [-17, -.71], [-14, -.67],
    [19, -.53], [23, -.97]]);
  const observations = times.map(t => [3600 + t, dips.get(t) ?? 0]);
  for (let t = 0; t <= 5400; t += 5) if (t < 3420 || t > 3780) observations.push([t, null]);
  observations.sort((a, b) => a[0] - b[0]);
  for (const ppm of [-180, -15, 0, 15]) for (const later of ['steady', 'sparse', 'context', 'overlap']) {
    const a = new Analysis(), published = [];
    let before, first, withheld = false;
    const input = later === 'overlap' ? observations.filter(([t]) => t < 3650 || t > 3990) : observations;
    if (later === 'overlap') {
      // Still within the legal <=15s cadence, but too sparse to prove continuity.
      // Its quarantine overlaps the omission-only neighbourhood.
      for (let t = 3650; t <= 3990; t += 10) input.push([t, null]);
      input.sort((a, b) => a[0] - b[0]);
    }
    for (const [t, noise] of input) {
      if (later === 'sparse' && t >= 3990 && t < 4290 && t % 10 !== 0) continue;
      const reserve = noise === null ? 32 + t * ppm / 1e6 : 32 + 3600 * ppm / 1e6 + noise;
      published.push(...a.push(point(t, reserve, { context: later === 'context' && t >= 3990 ? 'changed' : 'first' })));
      const fit = a.estimate(360);
      if (t === 3300) before = fit;
      if (t >= 3840 && t < 3990) {
        if (later !== 'overlap') assert.equal(fit.continuity, before.continuity, 'Rejected fresh evidence must not erase older support');
        if (!fit.available) withheld = true;
        else if (withheld && !first) {
          first = fit;
          const fresh = published.filter(p => p.section === fit.section);
          assert.ok(fresh.at(-1).ms - fresh[0].ms >= 60000, 'Wait for one fresh confirmed minute');
          assert.ok(fit.observedMinutes > 55, 'Return with mature support, not a cold ten-minute fit');
          assert.ok(fit.sectionCount > 1, 'Do not join levels across the uncertain boundary');
        }
      }
      if (t >= 3840 && t <= 3910) assert.equal(fit.available, false, 'Unreliable fresh evidence stays unavailable');
    }
    assert.ok(withheld, 'Exercise rejection of fresh evidence');
    if (later === 'overlap') assert.equal(first, undefined, 'Genuine overlapping sparsity must require a new fit');
    else assert.ok(first, 'Exercise confirmed resumption with retained history');
    assert.ok(published.every(p => Math.abs(p.ms / 1000 - 3600) > 30), 'Never publish the unsupported neighbourhood');
    const fit = a.estimate(360);
    assert.equal(fit.available, true);
    if (later === 'steady') {
      assert.equal(fit.continuity, before.continuity);
      assert.ok(fit.observedMinutes > 80);
      close((fit.nominalRate - fit.baseRate) * 1e6, ppm, 10);
    } else {
      assert.ok(fit.continuity > before.continuity, 'Later genuine invalidations must still discard history');
      assert.ok(fit.observedMinutes < 25);
      close((fit.nominalRate - fit.baseRate) * 1e6, ppm, 1e-4);
    }
  }
});

test('confirmed returning dips preserve mature affine history without inventing samples', () => {
  for (const rate of [-200, -10000]) for (const duration of [5, 15, 30, 70, 120]) for (const ppm of [-180, 0, 60]) {
    const a = new Analysis(), out = [];
    const slopePpm = ppm - 200 - rate;
    let section, continuity, bridged = false;
    for (let t = 0; t <= 3000; t += 5) {
      const dip = [1000, 1260, 1940].some(start => t >= start && t < start + duration);
      const points = a.push(point(t, 32 + t * slopePpm / 1e6 - (dip ? 2.1 : 0),
        { rate, media: 100 + t * (1 + rate / 1e6) }));
      out.push(...points);
      if (t === 990) { section = a.estimate().section; continuity = a.estimate().continuity; }
      if (t > 990) {
        const fit = a.estimate();
        assert.equal(fit.continuity, continuity, 'Confirmed omissions must retain earlier evidence');
        if (duration <= 30) assert.equal(fit.available, true, 'Short omissions retain continuous support');
        else if (!fit.available) assert.equal(fit.supportedGap, true);
        if (fit.available) {
          assert.ok(out.some(p => p.ms === fit.sampleMs), 'Freshness must not invent a fitted observation');
          if ((t + 4) * 1000 - (fit.sampleMs + 4000) > 285000) bridged = true;
          close(fit.secondsPerHour, slopePpm * .0036);
        }
      }
      for (const p of points) close(p.reserve, 32 + p.ms / 1000 * slopePpm / 1e6);
    }
    const fit = a.estimate(360);
    assert.equal(fit.available, true);
    if (duration <= 30) assert.equal(fit.section, section);
    close(fit.secondsPerHour, slopePpm * .0036);
    assert.ok(fit.observedMinutes > 30, 'Retain mature history across repeated confirmed dips');
    if (duration <= 30) assert.equal(new Set(out.map(p => p.section)).size, 1);
    if (duration === 30) assert.ok(bridged, 'Exercise the freshness bridge, not just an already-fresh fit');
  }
  // Beyond two minutes, do not treat the entire event as a returning impulse.
  // The lasting edges must still interrupt the fitted section.
  for (const rate of [-200, -10000]) {
    const a = new Analysis(), out = [];
    for (let t = 0; t <= 2000; t += 5) out.push(...a.push(point(t,
      32 + t * (-380 - rate) / 1e6 - (t >= 1000 && t < 1125 ? 2 : 0),
      { rate, media: 100 + t * (1 + rate / 1e6) })));
    assert.ok(new Set(out.map(p => p.section)).size > 1, 'A longer event must not bridge as one continuous section');
    assert.ok(out.some(p => p.ms >= 1000000 && p.ms < 1125000), 'Do not omit a longer event by restarting inside it');
  }
});

test('long-dip omission requires a supported stable return without an overshoot', () => {
  for (const rate of [-200, -10000]) for (const kind of ['false-return', 'incomplete', 'overshoot', 'positive', 'missing', 'context', 'rate']) {
    const a = new Analysis(), out = [];
    const slope = (-380 - rate) / 1e6;
    let continuity;
    for (let t = 0; t <= 2400; t += 5) {
      if (kind === 'missing' && t >= 1030 && t < 1055) continue;
      let delta = t >= 1000 && t < 1070 ? -2 : 0;
      if (kind === 'false-return' && t >= 1075 && t < 1230) delta = -2;
      if (kind === 'incomplete' && t >= 1070) delta = -1;
      if (kind === 'overshoot') delta = t === 1005 ? 1 : t >= 1000 && t < 1025 ? -2 : 0;
      if (kind === 'positive') delta = t >= 1000 && t < 1125 ? 2 : 0;
      out.push(...a.push(point(t, 32 + t * slope + delta, {
        context: kind === 'context' && t >= 1030 ? 'other' : 'first',
        media: 100 + t * (1 + rate / 1e6),
        rate: kind === 'rate' && t >= 1030 ? rate - 25 : rate
      })));
      if (t === 990) continuity = a.estimate().continuity;
    }
    if (['missing', 'context', 'rate'].includes(kind)) {
      assert.ok(a.estimate().continuity > continuity, 'A dip cannot bridge missing input or unowned changes');
    } else if (kind === 'incomplete') {
      assert.ok(new Set(out.map(p => p.section)).size > 1, 'A lasting loss still splits levels');
    } else {
      assert.ok(out.some(p => Math.abs(p.reserve - (32 + p.ms / 1000 * slope)) > .1),
        `${kind}: do not discard all non-returning observations as an impulse`);
    }
  }
});

test('an omission bridge expires with its confirmed evidence and never advances the fitted timestamp', () => {
  const a = new Analysis();
  let bridge;
  for (let t = 0; t <= 1400; t += 5) {
    a.push(point(t, 32 - t * .00018 - (t >= 1000 && t < 1030 ? 2 : 0)));
    const fit = a.estimate();
    if (fit.available && (t + 4) * 1000 - (fit.sampleMs + 4000) > 285000) {
      // With fixed five-second input and four-second receipt age, the newest
      // adjudicated point is exactly 270 seconds behind the current input.
      bridge = { fit, confirmedReceipt: (t - 270 + 4) * 1000 };
      break;
    }
  }
  assert.ok(bridge, 'Reach a real confirmed omission beyond ordinary fit freshness');
  const boundary = a.estimate(240, bridge.confirmedReceipt + 285000);
  assert.equal(boundary.available, true);
  assert.equal(boundary.sampleMs, bridge.fit.sampleMs);
  const expired = a.estimate(240, bridge.confirmedReceipt + 285001);
  assert.equal(expired.available, false, 'Stopped observations cannot keep an omitted tail fresh');
  assert.equal(expired.reason, 'Latest confirmed observations are no longer updating.');
});

test('unequal flank noise does not restart an established estimate for a small excursion in either direction', () => {
  for (const ppm of [-180, 0]) for (const sign of [-1, 1]) for (const noiseStart of [1140, 1205]) {
    const a = new Analysis(), sections = new Set();
    let originalSection;
    for (let t = 0; t <= 2400; t += 5) {
      // One flank has MAD 0.1s; the mostly quiet pooled peers have MAD zero.
      // A 0.4s excursion is ordinary relative to that noisy flank, but exceeds
      // the pooled-only 0.25s floor. Check noise on either side of either sign.
      const noise = t >= noiseStart && t < noiseStart + 60
        ? [0, .1, -.1, 0, .1, -.1][(t - noiseStart) / 5 % 6] : 0;
      const out = a.push(point(t, 32 + t * ppm / 1e6 + noise + (t === 1200 ? sign * .4 : 0)));
      for (const p of out) sections.add(p.section);
      if (t === 990) originalSection = a.estimate().section;
      if (t === 1500) {
        assert.equal(a.estimate(360).available, true, 'An established estimate must not restart');
      }
    }
    assert.deepEqual([...sections], [originalSection]);
    const fit = a.estimate(360);
    assert.ok(fit.observedMinutes > 33.5);
    // The joint fit uses the middle observations too. These few bounded noisy
    // samples must perturb the known underlying slope by less than 1ppm.
    close(fit.secondsPerHour / .0036, ppm, 1);
  }
});

test('isolated excursions retain sections while lasting changes in noisy flanks still split', () => {
  // The old isolated-excursion allowance was 4 × 1.4826 × 0.1 = 0.59304s.
  // Neither side of that obsolete threshold establishes a lasting level change.
  for (const change of [.55, .65, -2, 2]) {
    const a = new Analysis();
    let originalSection;
    for (let t = 0; t <= 2400; t += 5) {
      const noise = t >= 1140 && t < 1200 ? [0, .1, -.1, 0, .1, -.1][(t - 1140) / 5 % 6] : 0;
      const delta = Math.abs(change) === 2 ? (t >= 1200 ? change : 0) : (t === 1200 ? change : 0);
      a.push(point(t, 32 + noise + delta));
      if (t === 990) originalSection = a.estimate().section;
    }
    const fit = a.estimate(360);
    assert.equal(fit.available, true);
    assert.equal(fit.section === originalSection, Math.abs(change) < 2);
    close(fit.secondsPerHour / .0036, 0, 1);
  }
});

test('bounded phase noise preserves a patient estimate, which can lag a recent direction change', () => {
  for (const recentPpm of [-180, 0, 80]) {
    const a = new Analysis(), sections = new Set();
    let established;
    for (let t = 0; t <= 9000; t += 5) {
      // Quiet phases dominate; excursions of either sign reach 1s peak-to-peak.
      // Changing width and unequal positive/negative residence exercise endpoint
      // bias rather than guaranteeing exact cancellation by construction.
      const amplitude = .2 + .3 * Math.min(t / 3600, 1);
      const noise = [0, 0, 1, 0, 0, -1, -1, 0, 0, 0, 0, 0][t / 5 % 12] * amplitude;
      const reserve = 32 - Math.min(t, 7200) * .00018 + Math.max(0, t - 7200) * recentPpm / 1e6;
      for (const p of a.push(point(t, reserve + noise))) sections.add(p.section);
      if (t === 990) established = a.estimate(360).section;
      if (t >= 3600 && t <= 7200 && t % 60 === 0) {
        const fit = a.estimate(360);
        assert.equal(fit.available, true, 'Noise must not restart a supported section');
        assert.ok(Math.abs(fit.secondsPerHour / .0036 + 180) < 25, 'Known falling slope within the practical error target');
      }
    }
    assert.deepEqual([...sections], [established]);
    assert.ok(a.estimate(360).secondsPerHour < 0, 'Patient historical estimate still contains the old decline');
    // This is a long-history average, not proof of instantaneous direction.
    // Completion-time controller tests qualify its settling separately.
  }
});

for (const duration of [25, 70, 115]) test(`publication is causal under changing append ages and a ${duration}s return`, () => {
  const short = new Analysis(), lasting = new Analysis();
  const earlyShort = [], earlyLasting = [], allShort = [], snapshots = [];
  for (let receipt = 0; receipt <= 2000; receipt += 5) {
    // Monotonic observation clock with continuously varying <=15s append age.
    // The longest dip leaves one variable observation interval inside 120s.
    const age = 7 + 6 * Math.sin(receipt / 100), t = receipt - age;
    const base = point(t, 31 - t * .0002, { receiptMs: receipt * 1000 });
    for (const [a, ends] of [[short, true], [lasting, false]]) {
      const dip = t >= 1000 && (!ends || t < 1000 + duration);
      const out = a.push({ ...base, reserve: base.reserve - (dip ? 3 : 0) });
      for (const p of out) {
        assert.ok(p.ms < (receipt - 270) * 1000);
        if (ends) {
          close(p.reserve, 31 - p.ms / 1000 * .0002);
          allShort.push(p); snapshots.push({ ...p });
        }
      }
      if (t < 1000 + duration) (ends ? earlyShort : earlyLasting).push(...out);
    }
  }
  assert.deepEqual(earlyShort, earlyLasting); // Same available past, different future.
  assert.deepEqual(allShort.map(p => ({ ...p })), snapshots, 'Later confirmation cannot rewrite published observations');
  if (duration === 25) assert.equal(new Set(allShort.map(p => p.section)).size, 1);
  close(short.estimate(360).secondsPerHour, -.72);
  assert.equal(lasting.estimate().available, true);
  if (duration === 25) assert.notEqual(short.estimate().section, lasting.estimate().section);
});

test('a flat noisy level followed by a step does not manufacture depletion; storage remains bounded', () => {
  const a = new Analysis();
  for (let t = 0; t <= 25000; t += 5) {
    a.push(point(t, 30 + (t >= 1200 ? -2 : 0) + .03 * Math.sin(t / 20)));
    const fit = a.estimate(360);
    if (fit.available && fit.observedMinutes >= 30) {
      // The patient estimate stays near the independently known zero slope.
      // Short noisy sections alone do not guarantee ±25ppm accuracy.
      assert.ok(Math.abs(fit.secondsPerHour / .0036) < 25);
    }
  }
  assert.ok(a.pending.length <= 61); // Five minutes at the five-second cadence.
  assert.ok(a.clean.length <= 2881);
});
