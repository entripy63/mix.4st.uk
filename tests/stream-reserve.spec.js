import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';

// Isolated observable UI contract using the shipped panel and script. The
// native-media fixture has disconnected ranges so choosing the last end fails.
test.beforeEach(async ({ page }) => {
  const html = await fs.readFile('player.html', 'utf8');
  await page.setContent(html.match(/<meta name="viewport"[^>]*>/)[0]
    + html.match(/<section id="reserveView"[\s\S]*?<\/section>/)[0]
    + '<div id="waveformContainer"></div><div id="waveformResizeHandle"></div>');
  await page.addStyleTag({ path: 'common.css' });
  await page.addStyleTag({ path: 'player.css' });
  await page.clock.install();
  await page.evaluate(() => {
    window.state = { isStream: true, streamUrl: 'https://example.invalid/radio' };
    window.fixture = { time: 100, ranges: [[90, 102.375], [110, 140]], rate: 0.99985,
      target: 0.9997, paused: false, source: 'blob:first', backend: 'mediasource', phase: 'active' };
    window.aud = new EventTarget();
    aud.readyState = 4;
    for (const [property, field] of Object.entries({ currentTime: 'time', playbackRate: 'rate',
      paused: 'paused', currentSrc: 'source', src: 'source' })) {
      Object.defineProperty(aud, property, { configurable: true, get: () => fixture[field] });
    }
    Object.defineProperty(aud, 'buffered', { get: () => ({ length: fixture.ranges.length,
      start: i => fixture.ranges[i][0], end: i => fixture.ranges[i][1] }) });
    window.streamPlayer = { state: 'playing', get playbackMethod() { return fixture.backend; } };
    window.streamRateControl = { status: () => ({ phase: fixture.phase, target: fixture.target, recovery: fixture.recovery }) };
    // Legacy geometry/clock models supply the same value at a verified append.
    // Tests with independent append measurements disable this producer.
    fixture.autoAppends = true;
    setInterval(() => {
      if (!fixture.autoAppends) return;
      const range = fixture.ranges.find(([start, end]) => start <= fixture.time && fixture.time <= end);
      if (range) aud.dispatchEvent(new CustomEvent('reserveappend', { detail: {
        source: fixture.source, ms: performance.now(), media: fixture.time,
        rate: fixture.rate, reserve: range[1] - fixture.time, completionMs: 1
      } }));
    }, 5000);
  });
  await page.addScriptTag({ path: 'reserve-analysis.js' });
  await page.addScriptTag({ path: 'stream-reserve.js' });
  await page.evaluate(() => reserveView.show(true));
  // Geometry fixtures use a fixed 12s range; the app itself now defaults to Auto.
  await page.selectOption('#reserveScale', '12');
});

test('passive rate reporting receives the existing sample and shared estimate without changing playback', async ({ page }) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.evaluate(() => {
    window.rateObservationReports = { observe(station, row, estimate) { fixture.report = { station, row, estimate }; } };
    Object.defineProperty(fixture, 'time', { get: () => 100 + performance.now() / 1000 * fixture.rate });
    Object.defineProperty(fixture, 'ranges', { get: () => [[0, fixture.time + 23]] });
  });
  await page.clock.runFor(990000);
  const reported = await page.evaluate(() => fixture.report);
  expect(reported.station).toBe('https://example.invalid/radio');
  expect(reported.row.reserve).toBeCloseTo(23, 6);
  expect(reported.row.appendReserve).toBeCloseTo(23, 6);
  expect(reported.estimate.available, reported.estimate.reason).toBe(true);
  expect(reported.estimate).toEqual(await page.evaluate(() => reserveView.estimate()));
  expect(await page.evaluate(() => ({ rate: aud.playbackRate, paused: aud.paused })))
    .toEqual({ rate: .99985, paused: false });
  await page.evaluate(() => { state.isStream = false; });
  await page.clock.runFor(5000);
  expect((await page.evaluate(() => fixture.report)).station).toBe(null);
  expect((await page.evaluate(() => fixture.report)).estimate).toBe(null);
});

test('terminal player stop closes Waiting instead of accumulating stopped time', async ({ page }) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.clock.runFor(5000);
  await page.evaluate(() => { aud.readyState = 2; aud.dispatchEvent(new Event('waiting')); });
  await page.clock.runFor(30000);
  await page.evaluate(() => { streamPlayer.state = 'stopped'; fixture.paused = true; });
  await page.clock.runFor(5000);
  await page.locator('#reserveGraph').focus();
  await page.keyboard.press('ArrowRight');
  const ended = await page.locator('#reserveEventInfo').innerText();
  expect(ended).toContain('player stopped');
  expect(ended).not.toContain('ongoing');
  await page.clock.runFor(60000);
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveEventInfo')).toHaveText(ended);
});

test('native waits span resets, retain their first start and expose true durations without altering playback', async ({ page }) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.clock.runFor(5000);
  await page.selectOption('#reserveHistory', '0.25');
  await page.clock.setSystemTime(new Date('2026-11-15T02:58:26Z'));
  await page.evaluate(() => { aud.readyState = 2; aud.dispatchEvent(new Event('waiting')); });
  await page.clock.runFor(30000);
  await page.evaluate(() => aud.dispatchEvent(new Event('waiting'))); // Does not restart the interval.
  await page.locator('#reserveGraph').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveEventInfo')).toBeVisible();
  await expect(page.locator('#reserveEventInfo')).toContainText('ongoing (30.0s)');
  await page.clock.runFor(88000);
  await page.evaluate(() => {
    fixture.source = 'data:audio/wav;base64,placeholder'; fixture.backend = null;
    fixture.time = 0; fixture.ranges = [[0, 2.375]];
    aud.dispatchEvent(new Event('emptied'));
  });
  await expect(page.locator('.reserve-reset')).toHaveCount(1);
  await page.clock.runFor(18152);
  await page.evaluate(() => {
    fixture.source = 'blob:replacement'; fixture.backend = 'mediasource';
    aud.readyState = 4; aud.dispatchEvent(new Event('playing'));
  });
  await expect(page.locator('.reserve-wait')).toHaveCount(1);
  await page.locator('#reserveGraph').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveEventInfo')).toContainText('136.2s, resumed');
  await expect(page.locator('#reserveEventInfo')).not.toContainText('ongoing');
  const reset = await page.locator('.reserve-reset').boundingBox();
  await page.mouse.click(reset.x + reset.width / 2, reset.y + reset.height / 2);
  await expect(page.locator('#reserveEventInfo')).toContainText('Buffer reset:');
  await expect(page.locator('#reserveEventInfo')).toContainText('Waiting:');
  await expect(page.locator('#reserveInspect')).not.toContainText('Waiting:');
  expect(await page.evaluate(() => ({ rate: aud.playbackRate, paused: aud.paused, media: aud.currentTime })))
    .toEqual({ rate: .99985, paused: false, media: 0 });

  // A reset without waiting must not invent a second interval. A real 18ms
  // wait remains inspectable even though its screen width is subpixel.
  await page.clock.runFor(30000);
  await page.evaluate(() => aud.dispatchEvent(new Event('emptied')));
  await expect(page.locator('.reserve-wait')).toHaveCount(1);
  await page.clock.runFor(30000);
  await page.evaluate(() => aud.dispatchEvent(new Event('waiting')));
  await page.clock.runFor(18);
  await page.evaluate(() => aud.dispatchEvent(new Event('playing')));
  await page.locator('#reserveGraph').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveEventInfo')).toContainText('18ms, resumed');
  await expect(page.locator('.reserve-wait')).toHaveCount(2);
  expect(Number(await page.locator('.reserve-wait').last().getAttribute('width'))).toBeGreaterThanOrEqual(2);
});

test('markers exclude initial loading, paused waits, seeks and other stations, and distinguish cancellation from recovery', async ({ page }) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.evaluate(() => {
    aud.readyState = 0;
    aud.dispatchEvent(new Event('emptied')); aud.dispatchEvent(new Event('waiting'));
  });
  await page.clock.runFor(5000);
  await expect(page.locator('.reserve-wait, .reserve-reset')).toHaveCount(0);
  await page.evaluate(() => { aud.readyState = 4; aud.dispatchEvent(new Event('playing')); });
  for (const [type, expected] of [['pause', 'paused'], ['seeking', 'seek'], ['error', 'error'], ['ended', 'ended']]) {
    await page.evaluate(() => { fixture.paused = false; aud.dispatchEvent(new Event('waiting')); });
    await page.clock.runFor(1234);
    await page.evaluate(type => {
      if (type === 'pause') fixture.paused = true;
      aud.dispatchEvent(new Event(type));
    }, type);
    await page.locator('#reserveGraph').focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#reserveEventInfo')).toContainText(`1.2s, ${expected}`);
    await expect(page.locator('#reserveEventInfo')).not.toContainText('ongoing');
    await page.evaluate(() => {
      fixture.paused = true; aud.dispatchEvent(new Event('waiting'));
      aud.seeking = true; fixture.paused = false; aud.dispatchEvent(new Event('waiting')); aud.seeking = false;
    });
    // Give subsequent intervals separate screen columns for unambiguous inspection.
    await page.clock.runFor(360000);
  }
  await page.evaluate(() => {
    state.streamUrl = 'https://example.invalid/new-station';
    aud.readyState = 0; aud.dispatchEvent(new Event('emptied')); aud.dispatchEvent(new Event('waiting'));
  });
  await expect(page.locator('.reserve-wait, .reserve-reset')).toHaveCount(0);
  await page.evaluate(() => { aud.readyState = 4; aud.dispatchEvent(new Event('playing')); });
  await page.evaluate(() => aud.dispatchEvent(new Event('waiting')));
  await page.clock.runFor(2500);
  await page.evaluate(() => { fixture.backend = 'webaudio'; });
  await page.clock.runFor(5000);
  await page.locator('#reserveGraph').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveEventInfo')).toContainText('backend changed');
  await expect(page.locator('#reserveEventInfo')).not.toContainText('ongoing');
});

test('event history clips, navigates, groups crowded resets and bounds retention with disclosed omissions', async ({ page }) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.clock.runFor(5000);
  await page.evaluate(() => { reserveView.show(false); aud.dispatchEvent(new Event('waiting')); });
  await page.clock.runFor(1200000); // A wait longer than the selected 15-minute view.
  await page.evaluate(() => reserveView.show(true));
  await page.selectOption('#reserveHistory', '0.25');
  expect(Number(await page.locator('.reserve-wait').getAttribute('x'))).toBe(32);
  await page.evaluate(() => { reserveView.show(false); aud.dispatchEvent(new Event('playing')); });
  await page.clock.runFor(3600000);
  await page.evaluate(() => reserveView.show(true));
  await expect(page.locator('.reserve-wait')).toHaveCount(0);
  await page.selectOption('#reserveHistory', '1');
  await page.getByRole('button', { name: 'Earlier history' }).click();
  await expect(page.locator('.reserve-wait')).toHaveCount(1);
  const held = await page.locator('.reserve-wait').getAttribute('width');
  await page.clock.runFor(5000);
  expect(await page.locator('.reserve-wait').getAttribute('width')).toBe(held);
  await page.getByRole('button', { name: 'Latest', exact: true }).click();
  await page.evaluate(() => {
    reserveView.show(false);
    aud.dispatchEvent(new Event('waiting'));
    for (let i = 0; i < 2001; i++) aud.dispatchEvent(new Event('emptied'));
    reserveView.show(true);
  });
  await expect(page.locator('#reserveStatus')).toContainText('Older event markers omitted (count limit)');
  await expect(page.locator('.reserve-reset')).toHaveCount(1);
  await expect(page.locator('.reserve-reset')).toHaveAttribute('aria-label', '1999 buffer resets (inspect for times)');
  await page.locator('#reserveGraph').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveEventInfo')).toContainText('1997 more events here');
  await expect(page.locator('#reserveEventInfo')).toContainText('ongoing');
  await page.evaluate(() => aud.dispatchEvent(new Event('playing')));
  await page.clock.fastForward(168 * 3600000 + 5000);
  await expect(page.locator('.reserve-wait, .reserve-reset')).toHaveCount(0);
  await expect(page.locator('#reserveStatus')).not.toContainText('omitted');
});

test('pre-append window lows remain passive, fresh and separate from current reserve', async ({ page }) => {
  await page.evaluate(() => { fixture.autoAppends = false; });
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.clock.runFor(5000);
  await expect(page.locator('#reserveAppendNow')).toHaveText('—');
  await page.evaluate(() => {
    window.observeAppend = (reserve, overrides = {}) => aud.dispatchEvent(new CustomEvent('reserveappend', { detail: {
      source: fixture.source, ms: performance.now(), completedMs: performance.now() + 2,
      media: fixture.time, rate: fixture.rate, reserve, completionMs: 2, ...overrides
    } }));
    observeAppend(1.25); observeAppend(2.2); observeAppend(1.8);
  });
  await page.clock.runFor(5000);
  await expect(page.locator('#reserveAppendNow')).toHaveText('1.250 s');
  await expect(page.locator('#reserveNow')).toHaveText('2.375 s');
  await expect(page.locator('#reserveAppendStatus')).toContainText('3 verified append observations');
  await page.locator('#reserveGraph').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveInspect')).toContainText('low 1.250s');
  await expect(page.locator('#reserveInspect')).not.toContainText('appends');
  await page.evaluate(() => observeAppend(1.4));
  await page.clock.runFor(5000);
  expect(await page.locator('.reserve-append').getAttribute('d')).toContain('L');
  const previousWindowMs = await page.evaluate(() => performance.now());
  await page.clock.runFor(5000);
  await expect(page.locator('#reserveAppendNow')).toHaveText('—'); // No held value without new appends.
  await expect(page.locator('#reserveNow')).toHaveText('2.375 s');
  // A delayed completion of an append begun in the previous window is not new data.
  await page.clock.runFor(25); // Completion need not arrive immediately after sampling.
  await page.evaluate(ms => observeAppend(.4, { ms }), previousWindowMs);
  await page.clock.runFor(5000);
  await expect(page.locator('#reserveAppendNow')).toHaveText('—');

  await page.evaluate(() => {
    observeAppend(.8);
    aud.dispatchEvent(new Event('seeking'));
    observeAppend(.7, { ms: performance.now() - 1 }); // Completion from before the boundary.
    observeAppend(.6, { source: 'blob:old-decoder' });
    observeAppend(.5, { ms: performance.now() - 20000 });
  });
  await page.clock.runFor(5000);
  await expect(page.locator('#reserveAppendNow')).toHaveText('—');
  await page.evaluate(() => { observeAppend(.9); fixture.source = 'blob:replacement'; });
  await page.clock.runFor(5000);
  await expect(page.locator('#reserveAppendNow')).toHaveText('—');
  await page.evaluate(() => observeAppend(1.6));
  await page.clock.runFor(5000);
  await expect(page.locator('#reserveAppendNow')).toHaveText('1.600 s');
  await page.evaluate(() => { fixture.paused = true; aud.dispatchEvent(new Event('pause')); observeAppend(.3); });
  await expect(page.locator('#reserveAppendNow')).toHaveText('—');
  await page.evaluate(() => { fixture.paused = false; fixture.backend = 'webaudio'; observeAppend(.2); });
  await page.clock.runFor(5000);
  await expect(page.locator('#reserveAppendNow')).toHaveText('—');
});

test('reserve traces retain crossings when fixed scales clip excursions', async ({ page }) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.selectOption('#reserveHistory', '0.25');
  await page.evaluate(() => { fixture.ranges = [[90, 131]]; });
  await page.clock.runFor(5000); // Establish this station/source before observing an append.
  await page.evaluate(() => {
    fixture.autoAppends = false;
    aud.dispatchEvent(new CustomEvent('reserveappend', { detail: {
      reserve: 30.2, ms: performance.now(), source: fixture.source,
      rate: fixture.rate, completionMs: 1
    } }));
  });
  await page.clock.runFor(5000);
  await expect(page.locator('#reserveNow')).toHaveText('31.000 s');
  await expect(page.locator('#reserveAppendNow')).toHaveText('30.200 s');
  // Off-screen vertices remain available for clipping, never flattened to the edge.
  await expect(page.locator('.reserve-append')).toHaveAttribute('d', / -[\d.]+/);
  await expect(page.locator('.reserve-rate')).not.toHaveAttribute('d', /^\s*$/);
  await expect(page.locator('#reserveStatus')).toHaveText('');
  await page.selectOption('#reserveScale', '36');
  await expect(page.locator('.reserve-append')).not.toHaveAttribute('d', /^\s*$/);
  await page.selectOption('#reserveScale', '12');
  await page.evaluate(() => { fixture.autoAppends = true; });
  for (const reserve of [11, 12, 31, 11, 10]) {
    await page.evaluate(value => { fixture.ranges = [[90, 100 + value]]; }, reserve);
    await page.clock.runFor(5000);
  }
  const trace = await page.locator('.reserve-append').getAttribute('d');
  expect(trace.match(/M/g)).toHaveLength(1);
  expect(trace.match(/L/g)).toHaveLength(5); // Includes 12s and retains both crossings of the upper edge.
  await page.selectOption('#reserveScale', '36');
  expect((await page.locator('.reserve-append').getAttribute('d')).match(/M/g)).toHaveLength(1);
});

test('Top half magnifies Reserve low without changing rates, data, or event visibility', async ({ page }) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.selectOption('#reserveHistory', '0.25'); // Keep exact-edge samples in separate display columns.
  await page.evaluate(() => { fixture.ranges = [[90, 131]]; });
  await page.clock.runFor(5000);
  await page.evaluate(() => { fixture.autoAppends = false; aud.dispatchEvent(new CustomEvent('reserveappend', { detail: {
    reserve: 30.2, ms: performance.now(), source: fixture.source, rate: fixture.rate, completionMs: 1
  } })); });
  await page.clock.runFor(5000);
  await page.selectOption('#reserveScale', '36');
  const rate = await page.locator('.reserve-rate').getAttribute('d');
  const toggle = page.getByRole('button', { name: 'Top half of reserve scale', exact: true });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(toggle).toHaveAttribute('title', 'Show top half of reserve scale');
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(toggle).toHaveClass(/active/);
  await expect(toggle).toHaveAttribute('title', 'Show full reserve scale');
  await expect(page.locator('#reserveGraph text.reserve-axis')).toHaveText(['Reserve low (s)', '18', '21', '24', '27', '30', '33', '36']);
  // Independently map 30.2s onto the 130px-high 18–36s plot.
  await expect(page.locator('.reserve-append')).toHaveAttribute('d', / 65\.89(?: |$)/);
  await expect(page.locator('.reserve-rate')).toHaveAttribute('d', rate);
  await page.evaluate(() => { fixture.autoAppends = true; });
  for (const reserve of [18, 17, 19, 36, 37, 20]) {
    await page.evaluate(value => { fixture.ranges = [[90, 100 + value]]; }, reserve);
    await page.clock.runFor(5000);
  }
  await page.evaluate(() => { fixture.autoAppends = false; aud.dispatchEvent(new CustomEvent('reserveappend', { detail: {
    reserve: 17.5, ms: performance.now(), source: fixture.source, rate: fixture.rate, completionMs: 1
  } })); });
  await page.clock.runFor(5000);
  await expect(page.locator('#reserveAppendNow')).toHaveText('17.500 s');
  const amber = await page.locator('.reserve-append').getAttribute('d');
  expect(amber).toContain(' 157.61');
  const trace = amber;
  expect(trace.match(/M/g)).toHaveLength(1); // Scale crossings clip, rather than breaking real continuity.
  expect(trace).toContain(' 154.00'); // Exactly 18s remains visible.
  expect(trace).toContain(' 24.00'); // Exactly 36s remains visible.
  await expect(page.locator('#reserveStatus')).toHaveText('');
  await page.locator('#reserveGraph').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveInspect')).toContainText('20.000s');
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(toggle).not.toHaveClass(/active/);
  await expect(toggle).toHaveAttribute('title', 'Show top half of reserve scale');
  expect((await page.locator('.reserve-append').getAttribute('d')).match(/M/g)).toHaveLength(1);
  await expect(page.locator('#reserveStatus')).not.toContainText('clipped below');
  await page.selectOption('#reserveScale', 'auto');
  await toggle.click();
  await expect(page.locator('#reserveGraph text.reserve-axis')).toHaveText(['Reserve low (s)', '21', '24.5', '28', '31.5', '35', '38.5', '42']);
  await page.evaluate(() => { aud.dispatchEvent(new Event('waiting')); aud.dispatchEvent(new Event('emptied')); });
  await expect(page.locator('.reserve-wait')).toHaveCount(1);
  await expect(page.locator('.reserve-reset')).toHaveCount(1);
  expect(await page.evaluate(() => ({ rate: aud.playbackRate, target: streamRateControl.status().target })))
    .toEqual({ rate: .99985, target: .9997 });
});

test('rendered reserve crossings reach both crop edges without drawing outside the plot', async ({ page }) => {
  await page.evaluate(() => { fixture.autoAppends = false; });
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.selectOption('#reserveScale', '36');
  await page.getByRole('button', { name: 'Top half of reserve scale', exact: true }).click();
  for (const reserve of [3, 30, 40, 3, 3, 30]) {
    await page.evaluate(value => {
      fixture.ranges = [[90, 100 + value]];
      aud.dispatchEvent(new CustomEvent('reserveappend', { detail: {
        reserve: value - 0.5, ms: performance.now(), source: fixture.source,
        rate: fixture.rate, completionMs: 1
      } }));
    }, reserve);
    await page.clock.runFor(5000);
  }
  // Rasterise the exported trace geometry with its actual SVG clipping. Checking
  // only vertices would miss both a missing crossing and an ineffective crop.
  const pixels = await page.locator('#reserveGraph').evaluate(async graph => {
    const svg = graph.cloneNode(true);
    const originals = [graph, ...graph.querySelectorAll('*')];
    const copies = [svg, ...svg.querySelectorAll('*')];
    originals.forEach((node, i) => {
      const style = getComputedStyle(node);
      for (const property of ['fill', 'stroke', 'stroke-width']) {
        copies[i].style.setProperty(property, style.getPropertyValue(property));
      }
    });
    for (const node of svg.querySelectorAll('text, path')) {
      if (!node.matches('.reserve-append')) node.remove();
    }
    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    svg.setAttribute('width', graph.viewBox.baseVal.width);
    svg.setAttribute('height', '184');
    const image = new Image();
    const loaded = new Promise((resolve, reject) => { image.onload = resolve; image.onerror = reject; });
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.outerHTML);
    await loaded;
    const canvas = document.createElement('canvas');
    canvas.width = graph.viewBox.baseVal.width; canvas.height = 184;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const counts = { top: 0, bottom: 0, outside: 0 };
    for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
      if (!data[(y * canvas.width + x) * 4 + 3]) continue;
      if (y === 24) counts.top++;
      if (y === 153) counts.bottom++;
      if (y < 24 || y >= 154) counts.outside++;
    }
    return counts;
  });
  expect(pixels.top).toBeGreaterThan(0);
  expect(pixels.bottom).toBeGreaterThan(0);
  expect(pixels.outside).toBe(0);
});

test('contiguous reserve and low/high scales remain truthful without a trial target trace', async ({ page }) => {
  // A target beyond the plotted ±300ppm range must not create a trace/control
  // or expand the scale: only actual rate, correction and imbalance are plotted.
  await page.evaluate(() => { fixture.target = .9995; });
  await page.clock.runFor(5000);
  await expect(page.getByRole('checkbox')).toHaveCount(4);
  await expect(page.getByRole('checkbox', { name: 'Rate imbalance', exact: true })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: /Trial target/ })).toHaveCount(0);
  await expect(page.locator('.reserve-target')).toHaveCount(0);
  await expect(page.locator('#reserveNow')).toHaveText('2.375 s');
  await expect(page.locator('#reserveRateNow')).toHaveText('−150.0 ppm');
  await expect(page.locator('#reserveScale')).toHaveValue('12');
  await expect(page.locator('#reserveScale option')).toHaveText(['0–3s', '0–6s', '0–9s', '0–12s', '0–24s', '0–36s', '0–48s', 'Auto']);
  for (const [scale, labels] of [
    ['12', ['0', '2', '4', '6', '8', '10', '12']],
    ['3', ['0', '0.5', '1', '1.5', '2', '2.5', '3']],
    ['6', ['0', '1', '2', '3', '4', '5', '6']],
    ['9', ['0', '1.5', '3', '4.5', '6', '7.5', '9']],
    ['48', ['0', '8', '16', '24', '32', '40', '48']],
    ['24', ['0', '4', '8', '12', '16', '20', '24']],
    ['36', ['0', '6', '12', '18', '24', '30', '36']]
  ]) {
    await page.selectOption('#reserveScale', scale);
    await expect(page.locator('#reserveGraph text.reserve-axis')).toHaveText(['Reserve low (s)', ...labels]);
  }
  await page.selectOption('#reserveScale', '24');
  await page.getByRole('button', { name: 'Top half of reserve scale', exact: true }).click();
  await expect(page.locator('#reserveGraph text.reserve-axis')).toHaveText(['Reserve low (s)', '12', '14', '16', '18', '20', '22', '24']);
  await page.getByRole('button', { name: 'Top half of reserve scale', exact: true }).click();
  await expect(page.locator('#reserveGraph text.reserve-rate-axis')).toHaveText(['Rate (ppm)', '-300', '-200', '-100', '0', '+100', '+200', '+300']);
  await page.locator('#reserveGraph').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('#reserveInspect')).not.toContainText('ppm target');
  await page.evaluate(() => { fixture.ranges = [[90, 137]]; });
  await page.clock.runFor(5000);
  await expect(page.locator('#reserveStatus')).toHaveText('');
  await page.selectOption('#reserveScale', 'auto');
  await expect(page.locator('#reserveStatus')).not.toContainText('clipped');
  await expect(page.locator('#reserveGraph text.reserve-axis')).toHaveText(['Reserve low (s)', '0', '7', '14', '21', '28', '35', '42']);
  await page.evaluate(() => { fixture.ranges = [[110, 140]]; });
  await page.clock.runFor(5000);
  await expect(page.locator('#reserveNow')).toHaveText('—');
  await expect(page.locator('#reserveRateNow')).toHaveText('−150.0 ppm');
  await page.evaluate(() => { fixture.phase = 'off'; fixture.rate = 1.0006; });
  await page.clock.runFor(5000);
  await expect(page.locator('#reserveRateNow')).toHaveText('+600.0 ppm');
  await expect(page.locator('#reserveGraph')).toContainText('600');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveInspect')).not.toContainText('ppm target');
});

for (const direction of [1, -1]) test(`ppm scale caps ${direction > 0 ? 'positive' : 'negative'} outliers and ignores hidden traces`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 900, height: 520 });
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.selectOption('#reserveHistory', '0.25');
  await page.evaluate(direction => {
    fixture.rate = .9994;
    Object.defineProperty(fixture, 'time', { get: () => 100 + performance.now() / 1000 * .9994 });
    Object.defineProperty(fixture, 'ranges', { get: () => [[0, 200 + performance.now() / 1000 * (.9994 + direction * .0528)]] });
  }, direction);
  await page.clock.runFor(955000); // Ten clean minutes after startup exclusion and the 270s hold.
  const estimate = await page.evaluate(() => reserveView.estimate());
  expect((estimate.nominalRate - estimate.baseRate) * 1e6).toBeCloseTo(direction * 52800, 4);
  const axis = page.locator('.reserve-rate-axis');
  await expect(axis).toHaveText(['Rate (ppm)', '-900', '-600', '-300', '0', '+300', '+600', '+900']);
  await expect(page.locator('#reserveStatus')).toHaveText('');
  await page.locator('#reserveGraph').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveInspect')).toContainText(`remaining ${direction > 0 ? '+' : '−'}52800.0ppm`);
  const correction = page.getByRole('checkbox', { name: 'Remaining correction', exact: true });
  const rate = page.getByRole('checkbox', { name: 'Element rate', exact: true });
  const imbalance = page.getByRole('checkbox', { name: 'Rate imbalance', exact: true });
  if (direction === 1 && testInfo.project.name === 'chromium') {
    await page.screenshot({ path: '.amp/in/artifacts/ppm-scale-capped.png' });
  }
  await correction.uncheck();
  await expect(axis).toHaveText(['Rate (ppm)', '-900', '-600', '-300', '0', '+300', '+600', '+900']);
  await imbalance.uncheck();
  await expect(axis).toHaveText(['Rate (ppm)', '-600', '-400', '-200', '0', '+200', '+400', '+600']);
  await expect(page.locator('#reserveStatus')).not.toContainText('Ppm trace clipped');
  expect(await page.evaluate(() => reserveView.estimate())).toEqual(estimate);
  if (direction === 1 && testInfo.project.name === 'chromium') {
    await page.screenshot({ path: '.amp/in/artifacts/ppm-scale-element-only.png' });
  }
  await rate.uncheck();
  await expect(axis).toHaveText(['Rate (ppm)', '-300', '-200', '-100', '0', '+100', '+200', '+300']);
  await imbalance.check();
  await expect(axis).toHaveText(['Rate (ppm)', '-900', '-600', '-300', '0', '+300', '+600', '+900']);
  await imbalance.uncheck();
  if (direction === 1 && testInfo.project.name === 'chromium') {
    await page.screenshot({ path: '.amp/in/artifacts/ppm-scale-both-hidden.png' });
  }
  await correction.check();
  await expect(axis).toHaveText(['Rate (ppm)', '-900', '-600', '-300', '0', '+300', '+600', '+900']);
  await correction.uncheck();
  // Exercise the element-rate trace independently: it too must be capped and ignored when hidden.
  await page.evaluate(() => { fixture.rate = 1.0528; });
  await page.clock.runFor(5000);
  await rate.check();
  await expect(axis).toHaveText(['Rate (ppm)', '-900', '-600', '-300', '0', '+300', '+600', '+900']);
  await expect(page.locator('#reserveRateNow')).toHaveText('+52800.0 ppm');
  await rate.uncheck();
  await expect(axis).toHaveText(['Rate (ppm)', '-300', '-200', '-100', '0', '+100', '+200', '+300']);
});

test('cursor inspection stays aligned with the displayed frame between samples', async ({ page }) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.clock.runFor(5000); // Admit the source before collecting append lows.
  await page.evaluate(() => { fixture.ranges = [[90, 107]]; });
  await page.clock.runFor(5000);
  await page.evaluate(() => { fixture.ranges = [[90, 104]]; });
  await page.clock.runFor(5000);
  const trace = await page.locator('.reserve-append').getAttribute('d');
  const firstX = Number(trace.match(/M([\d.]+)/)[1]);
  const graph = await page.locator('#reserveGraph').boundingBox();
  // The graph has not redrawn. Re-anchoring its times to now during hover
  // would incorrectly select the newer 4s observation instead of this 7s one.
  await page.clock.runFor(2500);
  // Preserve the subpixel coordinate: these five-second observations are less
  // than one CSS pixel apart at the fixture's default graph width.
  await page.locator('#reserveGraph').dispatchEvent('pointermove', {
    clientX: graph.x + firstX, clientY: graph.y + 75
  });
  await page.clock.runFor(20);
  await expect(page.locator('#reserveInspect')).toContainText('low 7.000s');
  await expect(page.locator('.reserve-append')).toHaveAttribute('d', trace);
  await expect(page.locator('#reserveNow')).toHaveText('4.000 s');
  expect(await page.evaluate(() => ({ rate: aud.playbackRate, paused: aud.paused })))
    .toEqual({ rate: .99985, paused: false });
  await page.clock.runFor(2500); // A periodic redraw refreshes the inspection too.
  await expect(page.locator('#reserveInspect')).toContainText('low 4.000s');
});

test('screen-column reduction preserves independent extrema and breaks within a column', async ({ page }) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.evaluate(() => { fixture.rate = 1; });
  await page.clock.runFor(5000);
  for (const [reserve, rate] of [[6, 0], [2, 300], [10, -150], [5, 50], [9, -200], [3, 100], [7, 75]]) {
    await page.evaluate(({ reserve, rate }) => {
      fixture.ranges = [[90, 100 + reserve]]; fixture.rate = 1 + rate / 1e6;
    }, { reserve, rate });
    await page.clock.runFor(5000);
  }
  await page.clock.runFor(1000);
  await page.selectOption('#reserveHistory', '168'); // All observations share a screen column.
  const reserves = await page.locator('.reserve-append').getAttribute('d');
  const rates = await page.locator('.reserve-rate').getAttribute('d');
  const ys = path => [...path.matchAll(/[ML][\d.]+ ([\d.-]+)/g)].map(match => Number(match[1]));
  expect(ys(reserves)).toEqual([6, 2, 10, 7].map(value => Number((154 - value / 12 * 130).toFixed(2))));
  expect(ys(rates)).toEqual([0, 300, -200, 75].map(value => Number((89 - value / 300 * 65).toFixed(2))));
  await page.evaluate(() => { fixture.paused = true; aud.dispatchEvent(new Event('pause')); });
  await page.evaluate(() => { fixture.paused = false; aud.dispatchEvent(new Event('playing')); });
  for (const reserve of [4, 11]) {
    await page.evaluate(reserve => { fixture.ranges = [[90, 100 + reserve]]; }, reserve);
    await page.clock.runFor(5000);
  }
  await page.clock.runFor(1000);
  await page.selectOption('#reserveScale', '12');
  const interrupted = await page.locator('.reserve-append').getAttribute('d');
  expect(interrupted.match(/M/g)).toHaveLength(2);
  expect(ys(interrupted)).toEqual([6, 2, 10, 7, 4, 11].map(value => Number((154 - value / 12 * 130).toFixed(2))));
});

test('event popup supports hover and keyboard without growing the cursor readout or app', async ({ page }) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.clock.runFor(5000);
  await page.evaluate(() => {
    const following = document.createElement('div');
    following.id = 'following-content'; following.textContent = 'Following app content';
    document.getElementById('reserveView').after(following);
  });
  await page.evaluate(() => aud.dispatchEvent(new Event('waiting')));
  await page.clock.runFor(7);
  await page.evaluate(() => aud.dispatchEvent(new Event('emptied')));
  await page.clock.runFor(14);
  await page.evaluate(() => aud.dispatchEvent(new Event('playing')));
  const popup = page.locator('#reserveEventInfo');
  for (const width of [720, 360]) {
    await page.setViewportSize({ width, height: 800 });
    const before = await page.locator('#following-content').boundingBox();
    await page.locator('#reserveGraph').focus();
    await page.keyboard.press('ArrowRight');
    await expect(popup).toBeVisible();
    await expect(popup).toContainText('21ms, resumed');
    await expect(popup).toContainText('Buffer reset:');
    await expect(page.locator('#reserveInspect')).not.toContainText('Waiting:');
    expect((await page.locator('#following-content').boundingBox()).y).toBe(before.y);
    const bounds = await popup.boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(800);
    await page.keyboard.press('Tab');
    await expect(popup).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(popup).toBeHidden();
    await page.clock.runFor(5000);
    await expect(popup).toBeHidden(); // Sampling must not undo dismissal.
    const reset = await page.locator('.reserve-reset').boundingBox();
    await page.mouse.move(reset.x + reset.width / 2, reset.y + reset.height / 2);
    await page.clock.runFor(20); // Pointer inspection is coalesced to the next frame.
    await expect(popup).toBeVisible();
    await page.mouse.move(1, 1);
    await expect(popup).toBeHidden();
    await page.mouse.click(reset.x + reset.width / 2, reset.y + reset.height / 2);
    await expect(popup).toBeVisible();
    await page.locator('#following-content').click();
    await expect(popup).toBeHidden();
    // A queued hover must not undo dismissal before its animation frame runs.
    await page.evaluate(({ x, y }) => {
      document.getElementById('reserveGraph').dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    }, { x: reset.x + reset.width / 2, y: reset.y + reset.height / 2 });
    await page.clock.runFor(20);
    await expect(popup).toBeHidden();
  }
});

test('event selection stays latched across Latest scrolling and quiet data, and switches only on inspection', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 800 });
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.clock.runFor(5000);
  await page.selectOption('#reserveHistory', '0.25');
  await page.evaluate(() => aud.dispatchEvent(new Event('waiting')));
  await page.clock.runFor(21);
  await page.evaluate(() => {
    aud.dispatchEvent(new Event('playing'));
    aud.dispatchEvent(new Event('emptied'));
  });
  const popup = page.locator('#reserveEventInfo');
  // Readiness and coordinates must come from the same SVG layout read in WebKit.
  let marker;
  await expect.poll(async () => {
    marker = await page.locator('.reserve-reset').evaluate(element => element.getBoundingClientRect().toJSON());
    return marker.width > 0 && marker.height > 0;
  }).toBe(true);
  await page.mouse.move(marker.x + marker.width / 2, marker.y + marker.height / 2);
  await page.clock.runFor(20);
  await expect(popup).toContainText('21ms, resumed');
  const original = await popup.textContent(), position = await popup.boundingBox();
  await page.clock.runFor(120000); // The marker moves well beyond its six-pixel hover tolerance.
  await expect(popup).toHaveText(original);
  expect(await popup.boundingBox()).toEqual(position);
  const graph = await page.locator('#reserveGraph').boundingBox();
  await page.mouse.move(graph.x + 32 + (graph.width - 76) / 3, graph.y + 12);
  await page.clock.runFor(20);
  await expect(popup).toHaveText(original);
  expect(await popup.boundingBox()).toEqual(position);
  await page.evaluate(() => aud.dispatchEvent(new Event('waiting')));
  await expect(popup).toHaveText(original); // A new event cannot silently replace the selected one.
  const wait = await page.locator('.reserve-wait').last().boundingBox();
  await page.mouse.move(wait.x + wait.width / 2, graph.y + 27);
  await page.clock.runFor(20);
  await expect(popup).toContainText('ongoing');
  await expect(popup).not.toContainText('21ms');
  await page.clock.runFor(10000);
  // The five-second sampling cadence need not align with the wait's start.
  const elapsed = Number((await popup.textContent()).match(/ongoing \(([\d.]+)s\)/)[1]);
  expect(elapsed).toBeGreaterThanOrEqual(5);
  expect(elapsed).toBeLessThanOrEqual(10);
  await page.evaluate(() => aud.dispatchEvent(new Event('playing')));
  await expect(popup).toContainText('10.0s, resumed'); // Selected events still update as they finish.
  const bounds = await popup.boundingBox();
  await page.mouse.move(bounds.x + 15, bounds.y + 15);
  await expect(popup).toBeVisible();
  await page.clock.runFor(5000);
  await expect(popup).toBeVisible();
  await page.keyboard.press('Escape');
  await page.clock.runFor(5000);
  await expect(popup).toBeHidden();
  const completedWait = await page.locator('.reserve-wait').last().boundingBox();
  await page.mouse.move(completedWait.x + completedWait.width / 2, graph.y + 27);
  await page.clock.runFor(20);
  await expect(popup).toBeVisible();
  await page.evaluate(() => { state.streamUrl = 'https://example.invalid/another'; });
  await page.clock.runFor(5000);
  await expect(popup).toBeHidden();
});

test('History axis uses natural divisions for daily and three-part ranges at wide and narrow widths', async ({ page }, testInfo) => {
  const labels = page.locator('#reserveGraph text[y="176"]');
  const ranges = [
    ['0.25', ['−15m', '−10m', '−5m', 'Now']],
    ['3', ['−3h', '−2h', '−1h', 'Now']],
    ['72', ['−3d', '−2d', '−1d', 'Now']],
    ['120', ['−5d', '−4d', '−3d', '−2d', '−1d', 'Now']],
    ['168', ['−7d', '−6d', '−5d', '−4d', '−3d', '−2d', '−1d', 'Now']]
  ];
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.clock.runFor(5000);
  for (const width of [600, 320]) {
    await page.setViewportSize({ width, height: 650 });
    // Exercise wider Linux font metrics as well as the runner's default font.
    if (width === 320) await page.addStyleTag({ content: '#reserveGraph text { font-family: "DejaVu Sans", sans-serif; }' });
    for (const [hours, expected] of ranges) {
      await page.selectOption('#reserveHistory', hours);
      await expect(labels).toHaveText(expected);
      const boxes = await labels.evaluateAll(nodes => nodes.map(node => {
        const r = node.getBoundingClientRect(); return { left: r.left, right: r.right };
      }));
      for (let i = 1; i < boxes.length; i++) expect(boxes[i].left).toBeGreaterThan(boxes[i - 1].right);
      if (testInfo.project.name === 'chromium' && (width === 600 || hours === '168')) {
        await page.locator('#reserveGraph').screenshot({ path: `.amp/in/artifacts/reserve-history-${hours}-${width}.png` });
      }
    }
    await page.selectOption('#reserveHistory', '6');
    await expect(labels).toHaveText(width === 600
      ? ['−6h', '−4.5h', '−3h', '−1.5h', 'Now'] : ['−6h', '−3h', 'Now']);
  }
});

test('compact controls, accessible info and shared-axis inspection work at narrow widths', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 384, height: 800 });
  await page.evaluate(() => {
    const frame = document.createElement('div'); frame.id = 'statusFrame'; frame.style.padding = '12px';
    document.body.append(frame); frame.append(document.getElementById('reserveView'));
  }); // Keep the panel 360px wide, with a capture margin for glyph overhang.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.clock.runFor(15000);
  await expect(page.locator('#reserveStatus')).toHaveText('');
  await expect(page.locator('#reserveAppendNow')).toHaveText('2.375 s');
  const initialGraph = await page.locator('#reserveGraph').boundingBox();
  const panelHeight = (await page.locator('#reserveView').boundingBox()).height;
  if (testInfo.project.name === 'chromium') {
    await page.locator('#statusFrame').screenshot({ path: '.amp/in/artifacts/reserve-clipping-removed-quiet.png' });
  }
  await page.evaluate(() => { fixture.ranges = [[90, 137]]; fixture.rate = .9995; });
  await page.selectOption('#reserveRateScale', '300');
  await page.clock.runFor(5000);
  await page.getByRole('button', { name: 'Top half of reserve scale', exact: true }).click();
  // Both reserve crop edges and the ppm crop must stay quiet without moving
  // the graph or resizing its containing column.
  for (const reserve of [9, 4.729]) {
    await page.evaluate(value => { fixture.ranges = [[90, 100 + value]]; }, reserve);
    await page.clock.runFor(5000);
  }
  await expect(page.locator('#reserveStatus')).toHaveText('');
  expect((await page.locator('#reserveGraph').boundingBox()).y).toBe(initialGraph.y);
  expect((await page.locator('#reserveView').boundingBox()).height).toBe(panelHeight);
  if (testInfo.project.name === 'chromium') {
    await page.locator('#statusFrame').screenshot({ path: '.amp/in/artifacts/reserve-clipping-removed-restricted.png' });
  }
  await page.getByRole('button', { name: 'Top half of reserve scale', exact: true }).click();
  await page.locator('#reserveInfoButton').click();
  await expect(page.locator('#reserveInfo')).toContainText('5s sampling · 7d local history');
  if (testInfo.project.name === 'chromium') {
    await page.screenshot({ path: '.amp/in/artifacts/reserve-status-info.png' });
  }
  await page.keyboard.press('Escape');
  for (const [hours, start, midpoint] of [
    ['2', '−2h', '−1h'], ['3', '−3h', '−2h'], ['12', '−12h', '−6h'],
    ['24', '−1d', '−12h'], ['48', '−2d', '−1d'], ['72', '−3d', '−2d'],
    ['120', '−5d', '−4d'], ['168', '−7d', '−6d']
  ]) {
    await page.selectOption('#reserveHistory', hours);
    await expect(page.locator('#reserveGraph')).toContainText(start);
    await expect(page.locator('#reserveGraph')).toContainText(midpoint);
    await expect(page.getByRole('combobox', { name: 'Trend window' })).toHaveCount(0);
  }
  await page.evaluate(() => {
    fixture.rate = 1;
    Object.defineProperty(fixture, 'time', { get: () => 100 + performance.now() / 1000 });
    Object.defineProperty(fixture, 'ranges', { get: () => [[0, 102 + performance.now() / 1000 * 1.01]] });
  });
  await page.selectOption('#reserveHistory', '0.25');
  await page.clock.runFor(905000);
  const info = page.locator('#reserveInfo');
  await expect(info).toBeHidden();
  await page.getByRole('button', { name: 'Reserve information', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(info).toBeVisible();
  await expect(info).toContainText('Negative ppm slows playback');
  await expect(info).toContainText('one normalized slope with separate levels for supported sections');
  await expect(info).toContainText('every fifteen minutes, independently of recovery and rebuilding');
  await expect(info).toContainText('reversing direction always requires six hours');
  await expect(info).not.toContainText('cached for at most ten minutes');
  const recoveryDetails = info.locator('#reserveRecoveryStatus');
  await expect(recoveryDetails).toHaveText('Recovery (disabled) · reference: — · entryThreshold: —');
  await page.evaluate(() => { fixture.recovery = { enabled: true, reference: 32.175, entryThreshold: 30.175 }; });
  await page.clock.runFor(5000);
  await expect(recoveryDetails).toHaveText('Recovery (enabled) · reference: 32.175 s · entryThreshold: 30.175 s');
  if (testInfo.project.name === 'chromium') {
    await page.screenshot({ path: '.amp/in/artifacts/reserve-info-thresholds.png' });
  }
  await page.evaluate(() => { fixture.recovery = { enabled: true, reference: 7.5, entryThreshold: 5.625 }; });
  await page.clock.runFor(5000);
  await expect(recoveryDetails).toHaveText('Recovery (enabled) · reference: 7.500 s · entryThreshold: 5.625 s');
  await page.evaluate(() => { fixture.recovery = { enabled: false, reference: null, entryThreshold: null }; });
  await page.clock.runFor(5000);
  await expect(recoveryDetails).toHaveText('Recovery (disabled) · reference: — · entryThreshold: —');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(info).toBeHidden();
  await page.locator('#reserveInfoButton').click();
  await page.keyboard.press('Escape');
  await expect(info).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const graph = await page.locator('#reserveGraph').boundingBox();
  // A quarter of the 15-minute plot is 675s ago. Independently model the
  // reserve there, allowing half the five-second sample spacing (0.025s).
  const seconds = await page.evaluate(() => performance.now() / 1000);
  await page.mouse.click(graph.x + 32 + (graph.width - 76) / 4, graph.y + 70);
  const inspected = Number((await page.locator('#reserveInspect').textContent()).match(/· ([\d.]+)s/)[1]);
  expect(Math.abs(inspected - (2 + (seconds - 675) * .01))).toBeLessThan(.026);
  await expect(page.locator('#reserveInspect')).toContainText('rate +0.0ppm');
  await expect(page.locator('#reserveInspect')).not.toContainText('ppm target');
  const latest = Number.parseFloat(await page.locator('#reserveNow').textContent());
  expect(Math.abs(latest - (2 + seconds * .01))).toBeLessThan(.051);
});

test('history navigation holds the selected interval while collection and live estimates continue', async ({ page }) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await expect(page.getByRole('button', { name: 'Earlier history' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Latest', exact: true })).toBeDisabled();
  await page.evaluate(() => {
    reserveView.show(false);
    fixture.rate = 1;
    Object.defineProperty(fixture, 'time', { get: () => 100 + performance.now() / 1000 });
    Object.defineProperty(fixture, 'ranges', { get: () => [[0, 102 + performance.now() / 1000 * 1.001]] });
  });
  await page.clock.runFor(7200000);
  await page.evaluate(() => reserveView.show(true));
  await page.selectOption('#reserveHistory', '0.25');
  const seconds = await page.evaluate(() => performance.now() / 1000);
  const trend = await page.evaluate(() => reserveView.estimate());
  expect(trend.available).toBe(true);
  const back = page.getByRole('button', { name: 'Earlier history' });
  const forward = page.getByRole('button', { name: 'Later history' });
  const latest = page.getByRole('button', { name: 'Latest', exact: true });
  await back.focus();
  await page.keyboard.press('Enter'); // Keyboard-operable, half a 15-minute span.
  await expect(page.locator('#reserveStatus')).toContainText('Viewing history');
  await expect(page.locator('#reserveGraph')).not.toContainText('Now');
  await expect(page.locator('#reserveGraph')).toContainText('−7.5m');
  expect(await page.evaluate(() => reserveView.estimate())).toEqual(trend);
  await page.locator('#reserveGraph').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveInspect')).toContainText('7.5m ago');
  const inspected = Number((await page.locator('#reserveInspect').textContent()).match(/· ([\d.]+)s/)[1]);
  expect(Math.abs(inspected - (2 + (seconds - 450) * .001))).toBeLessThan(.006);
  const held = await page.locator('.reserve-append').getAttribute('d');
  const live = Number.parseFloat(await page.locator('#reserveNow').textContent());
  await page.clock.runFor(120000);
  expect(await page.locator('.reserve-append').getAttribute('d')).toBe(held);
  expect(Number.parseFloat(await page.locator('#reserveNow').textContent())).toBeCloseTo(live + .12, 3);
  await expect(page.locator('#reserveInspect')).toContainText('9.5m ago');
  await forward.click();
  await expect(page.locator('#reserveGraph')).toContainText('−2m');
  await forward.click(); // Reaching the live edge resumes following, not another frozen window.
  await expect(latest).toBeDisabled();
  await expect(page.locator('#reserveGraph')).toContainText('Now');
  await back.click();
  await latest.click();
  await expect(forward).toBeDisabled();
  await expect(page.locator('#reserveStatus')).not.toContainText('Viewing history');
  await page.clock.runFor(5000);
  await page.locator('#reserveGraph').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveInspect')).toContainText('0.0m ago');
  expect(await page.evaluate(() => ({ rate: aud.playbackRate, paused: aud.paused })))
    .toEqual({ rate: 1, paused: false });
});

test('historical zoom preserves the centre, except when constrained by retained data or now', async ({ page }) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.evaluate(() => {
    reserveView.show(false);
    fixture.rate = 1;
    Object.defineProperty(fixture, 'time', { get: () => 100 + performance.now() / 1000 });
    Object.defineProperty(fixture, 'ranges', { get: () => [[0, 102 + performance.now() / 1000 * 1.001]] });
  });
  await page.clock.runFor(7200000);
  await page.evaluate(() => reserveView.show(true));
  await page.selectOption('#reserveHistory', '1');
  const back = page.getByRole('button', { name: 'Earlier history' });
  const latest = page.getByRole('button', { name: 'Latest', exact: true });
  await expect(latest).toBeDisabled(); // Changing Latest's range must still end at now.
  await expect(page.locator('#reserveGraph')).toContainText('Now');
  await back.click(); // 90–30 minutes ago, centre 60 minutes ago.
  const seconds = await page.evaluate(() => performance.now() / 1000);
  const trend = await page.evaluate(() => reserveView.estimate());
  for (const span of ['0.25', '1', '0.25']) {
    await page.selectOption('#reserveHistory', span);
    const graph = await page.locator('#reserveGraph').boundingBox();
    await page.mouse.click(graph.x + 32 + (graph.width - 76) / 2, graph.y + 70);
    await expect(page.locator('#reserveInspect')).toContainText('60.0m ago');
    const value = Number((await page.locator('#reserveInspect').textContent()).match(/· ([\d.]+)s/)[1]);
    expect(Math.abs(value - (2 + (seconds - 3600) * .001))).toBeLessThan(.006);
    await expect(latest).toBeEnabled();
    expect(await page.evaluate(() => reserveView.estimate())).toEqual(trend);
  }
  // Fine navigation now moves by 7.5m, then zooming out preserves that NEW centre.
  await back.click();
  await page.selectOption('#reserveHistory', '1');
  let graph = await page.locator('#reserveGraph').boundingBox();
  await page.mouse.click(graph.x + 32 + (graph.width - 76) / 2, graph.y + 70);
  await expect(page.locator('#reserveInspect')).toContainText('67.5m ago');
  await latest.click();
  await page.selectOption('#reserveHistory', '0.25');
  let moves = 0;
  while (await back.isEnabled() && moves < 16) { await back.click(); moves++; }
  await expect(back).toBeDisabled();
  await page.selectOption('#reserveHistory', '1'); // At the oldest edge, shift right rather than lose old data.
  await expect(back).toBeDisabled();
  await expect(latest).toBeEnabled();
  graph = await page.locator('#reserveGraph').boundingBox();
  await page.mouse.click(graph.x + 32, graph.y + 70);
  await expect(page.locator('#reserveInspect')).toContainText('119.9m ago');
  await page.selectOption('#reserveHistory', '0.25');
  await latest.click();
  await back.click(); // Centre is 15m ago; widening to 1h would extend into the future.
  await page.selectOption('#reserveHistory', '1');
  await expect(latest).toBeDisabled();
  await expect(page.locator('#reserveGraph')).toContainText('Now');
  await page.selectOption('#reserveHistory', '0.25');
  await expect(latest).toBeDisabled(); // Once back at Latest, zoom follows now again.
  expect(await page.evaluate(() => ({ rate: aud.playbackRate, paused: aud.paused })))
    .toEqual({ rate: 1, paused: false });
});

test('history browsing respects oldest data, larger spans, station resets and retention expiry', async ({ page }) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.evaluate(() => reserveView.show(false));
  await page.clock.runFor(3600000);
  await page.evaluate(() => reserveView.show(true));
  await page.selectOption('#reserveHistory', '0.25');
  const back = page.getByRole('button', { name: 'Earlier history' });
  const latest = page.getByRole('button', { name: 'Latest', exact: true });
  let moves = 0;
  while (await back.isEnabled() && moves < 10) { await back.click(); moves++; }
  expect(moves).toBe(6); // Five half-spans plus the partial final step to the first sample.
  await expect(back).toBeDisabled();
  await expect(latest).toBeEnabled();
  const graph = await page.locator('#reserveGraph').boundingBox();
  await page.mouse.click(graph.x + 32, graph.y + 70);
  await expect(page.locator('#reserveInspect')).toContainText('59.9m ago');
  await expect(page.locator('#reserveInspect')).toContainText('2.375s');
  await page.selectOption('#reserveHistory', '72'); // All retained history fits: return to Latest.
  await expect(latest).toBeDisabled();
  await expect(back).toBeDisabled();
  await page.selectOption('#reserveHistory', '0.25');
  await back.click();
  await page.evaluate(() => { state.streamUrl = 'https://example.invalid/new-station'; });
  await page.clock.runFor(5000);
  await expect(latest).toBeDisabled();
  await expect(back).toBeDisabled();
  await page.evaluate(() => reserveView.show(false));
  await page.clock.runFor(1800000);
  await page.evaluate(() => reserveView.show(true));
  await back.click();
  await expect(latest).toBeEnabled();
  await page.clock.fastForward(168 * 3600000 + 5000);
  await expect(latest).toBeDisabled(); // Expired data cannot leave a stranded historical viewport.
  await expect(back).toBeDisabled();
  await expect(page.locator('#reserveGraph')).toContainText('Now');
});

test.describe('local cursor clock times', () => {
  test.use({ timezoneId: 'Europe/London' });
  for (const [utc, before, after] of [
    ['2026-11-14T23:59:55Z', '14 Nov, 23:59:55 GMT', '15 Nov, 00:00:10 GMT'],
    ['2026-07-14T22:59:55Z', '14 Jul, 23:59:55 BST', '15 Jul, 00:00:10 BST']
  ]) test(`retains observation dates across midnight and later clock changes (${utc})`, async ({ page }) => {
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await page.clock.setSystemTime(new Date(utc));
    await page.evaluate(() => aud.dispatchEvent(new Event('playing')));
    await page.clock.runFor(15000);
    await page.evaluate(() => aud.dispatchEvent(new Event('playing')));
    await page.locator('#reserveGraph').focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#reserveInspect')).toContainText(after);
    await expect(page.locator('#reserveInspect')).toContainText('0.0m ago');
    let graph = await page.locator('#reserveGraph').boundingBox();
    await page.mouse.click(graph.x + 32, graph.y + 70);
    await expect(page.locator('#reserveInspect')).toContainText(before);
    await expect(page.locator('#reserveInspect')).toContainText('0.3m ago');
    // A wall-clock correction must not relabel observations already collected.
    await page.clock.setSystemTime(new Date('2026-12-20T12:00:00Z'));
    await page.evaluate(() => reserveView.show(true));
    await expect(page.locator('#reserveInspect')).toContainText(before);
    await expect(page.locator('#reserveInspect')).toContainText('0.3m ago');
    await page.clock.fastForward(48 * 3600000);
    await page.selectOption('#reserveHistory', '72');
    graph = await page.locator('#reserveGraph').boundingBox();
    await page.mouse.click(graph.x + 32, graph.y + 70);
    await expect(page.locator('#reserveInspect')).toContainText(before);
    await expect(page.locator('#reserveInspect')).toContainText('2880.3m ago');
  });
});

test('collects offscreen, breaks late observations and resets on station change', async ({ page }) => {
  await page.evaluate(() => reserveView.show(false));
  await page.clock.runFor(15000);
  await page.evaluate(() => reserveView.show(true));
  const before = await page.locator('.reserve-append').getAttribute('d');
  expect(before).toContain('L');
  await page.evaluate(() => { state.streamUrl = 'https://proxy.invalid/?url=https%3A%2F%2Fexample.invalid%2Fradio'; });
  await page.clock.runFor(5000);
  expect(await page.locator('.reserve-append').getAttribute('d')).toContain('L');
  await page.clock.fastForward(60000);
  await page.clock.runFor(5000); // The gap drops the old append; require a genuinely new one.
  const after = await page.locator('.reserve-append').getAttribute('d');
  expect(after.match(/M/g)).toHaveLength(2);
  await page.evaluate(() => { state.streamUrl = 'https://example.invalid/other'; fixture.ranges = [[90, 101]]; });
  await page.clock.runFor(5000);
  await expect(page.locator('#reserveNow')).toHaveText('1.000 s');
  expect(await page.locator('.reserve-append').getAttribute('d')).not.toContain('L');
});

test('seven-day history retains old observations without changing the four-hour estimate', async ({ page }) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.evaluate(() => {
    reserveView.show(false); fixture.ranges = [[90, 137]];
    aud.dispatchEvent(new Event('playing'));
  });
  await page.clock.runFor(5000); // Capture a verified 37s low before changing the model.
  await page.evaluate(() => { fixture.ranges = [[90, 106]]; });
  await page.clock.fastForward(48 * 3600000 - 5000);
  await page.evaluate(() => reserveView.show(true));
  await page.selectOption('#reserveScale', '12');
  await page.selectOption('#reserveHistory', '24');
  await expect(page.locator('.reserve-append')).not.toHaveAttribute('d', / -[\d.]+/);
  for (const hours of ['48', '72']) {
    await page.selectOption('#reserveHistory', hours);
    await expect(page.locator('.reserve-append')).toHaveAttribute('d', / -[\d.]+/);
  }
  await page.clock.fastForward(72 * 3600000);
  await expect(page.locator('.reserve-append')).not.toHaveAttribute('d', / -[\d.]+/);
  for (const hours of ['120', '168']) {
    await page.selectOption('#reserveHistory', hours);
    await expect(page.locator('.reserve-append')).toHaveAttribute('d', / -[\d.]+/);
  }
  await page.clock.fastForward(48 * 3600000);
  await expect(page.locator('.reserve-append')).toHaveAttribute('d', / -[\d.]+/);
  // The last interval before 168h remains available; the next sample expires it.
  await page.clock.runFor(5000);
  await expect(page.locator('.reserve-append')).not.toHaveAttribute('d', / -[\d.]+/);
  await expect(page.locator('#reserveNow')).toHaveText('6.000 s');
  expect((await page.evaluate(() => reserveView.estimate())).windowMinutes).toBe(240);
  await expect(page.locator('#reserveStatus')).toHaveText('');
  expect(await page.evaluate(() => ({ rate: aud.playbackRate, paused: aud.paused })))
    .toEqual({ rate: .99985, paused: false });
});

test('pause, replacement and unsupported backend cannot appear as continuous MSE history', async ({ page }) => {
  await page.clock.runFor(10000);
  await page.evaluate(() => { fixture.paused = true; aud.dispatchEvent(new Event('pause')); });
  await expect(page.locator('#reserveStatus')).toContainText('paused or interrupted');
  await page.clock.runFor(5000);
  await page.evaluate(() => { fixture.paused = false; fixture.source = 'blob:replacement'; });
  await page.clock.runFor(10000);
  expect((await page.locator('.reserve-append').getAttribute('d')).match(/M/g)).toHaveLength(2);
  await page.evaluate(() => { fixture.backend = 'webaudio'; });
  await page.clock.runFor(5000);
  await expect(page.locator('#reserveNow')).toHaveText('—');
  await expect(page.locator('#reserveRateNow')).toHaveText('—');
  await expect(page.locator('#reserveStatus')).toContainText('unavailable');
});

test('steady deficit/gain estimates use the current non-unit rate, not a unit-rate correction', async ({ page }) => {
  test.setTimeout(60000); // Four simulated settling periods execute every sample and append.
  await page.evaluate(() => {
    // Independent supply/consumption model: expected loss is .432s/h and the
    // balancing rate is .99973, not .99988 or 1.00012.
    Object.defineProperty(fixture, 'time', { get: () => 100 + performance.now() / 1000 * .99985 });
    Object.defineProperty(fixture, 'ranges', { get: () => [[0, 110 + performance.now() / 1000 * .99973]] });
  });
  await page.clock.runFor(600000);
  await expect(page.locator('#reserveSlope')).toHaveText('—');
  await page.clock.runFor(355000);
  await expect(page.locator('#reserveSlope')).toHaveText('−0.432 s/h');
  await expect(page.locator('#reserveBalance')).toHaveText('−120.0 ppm');
  await expect(page.locator('#reserveEstimateStatus')).toContainText('Balance target −270.0 ppm');
  const deficit = await page.evaluate(() => reserveView.estimate());
  expect(deficit.nominalRate).toBeCloseTo(.99973, 9);
  expect(deficit.delaySeconds).toBeGreaterThanOrEqual(270);
  await page.evaluate(() => {
    state.streamUrl = 'https://example.invalid/gaining'; fixture.rate = 1.0001;
    Object.defineProperty(fixture, 'time', { configurable: true, get: () => 100 + performance.now() / 1000 * 1.0001 });
    Object.defineProperty(fixture, 'ranges', { configurable: true, get: () => [[0, 110 + performance.now() / 1000 * 1.00027]] });
  });
  await page.clock.runFor(955000);
  await expect(page.locator('#reserveSlope')).toHaveText('+0.612 s/h');
  await expect(page.locator('#reserveBalance')).toHaveText('+170.0 ppm');
  await expect(page.locator('#reserveEstimateStatus')).toContainText('Balance target +270.0 ppm');
  for (const [supply, correction, balance] of [
    [.9998, '+0.0 ppm', '−200.0 ppm'],
    [.9997822, '−17.8 ppm', '−217.8 ppm']
  ]) {
    await page.evaluate(supply => {
      state.streamUrl = 'https://example.invalid/compensated-' + supply;
      fixture.rate = .9998;
      Object.defineProperty(fixture, 'time', { configurable: true, get: () => 100 + performance.now() / 1000 * .9998 });
      Object.defineProperty(fixture, 'ranges', { configurable: true, get: () => [[0, 110 + performance.now() / 1000 * supply]] });
    }, supply);
    await page.clock.runFor(955000);
    await expect(page.locator('#reserveBalance')).toHaveText(correction);
    await expect(page.locator('#reserveEstimateStatus')).toContainText('Balance target ' + balance);
    expect((await page.evaluate(() => reserveView.estimate())).nominalRate).toBeCloseTo(supply, 9);
  }
});

test('Reserve low is the only plotted and estimated reserve, with no current-reserve fallback', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1100, height: 1000 });
  await page.evaluate(() => {
    const frame = document.createElement('div'); frame.id = 'reserveLowFrame'; frame.style.padding = '12px';
    const panel = document.getElementById('reserveView'); panel.before(frame); frame.append(panel);
  });
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.selectOption('#reserveHistory', '1');
  await page.evaluate(() => {
    fixture.autoAppends = false;
    fixture.appends = true;
    fixture.recovery = { enabled: true, mode: 'baseline', baselinePpm: -150, reference: 10 };
    Object.defineProperty(fixture, 'time', { get: () => 100 + performance.now() / 1000 * .99985 });
    Object.defineProperty(fixture, 'ranges', { get: () => [[0, 110 + performance.now() / 1000 * .99973]] });
    setInterval(() => {
      if (!fixture.appends) return;
      // Increasing observation age exposes pairing amber with the wrong media clock.
      const ms = performance.now() - Math.min(4000, performance.now() / 300);
      aud.dispatchEvent(new CustomEvent('reserveappend', { detail: {
        source: fixture.source, ms, media: 100 + ms / 1000 * .99985, rate: fixture.rate,
        reserve: 6 - ms / 1000 * .00031, completionMs: 1
      } }));
    }, 1000);
  });
  await page.clock.runFor(1205000);
  const recovery = await page.evaluate(() => fixture.recovery);
  const amber = await page.evaluate(() => reserveView.estimate());
  expect(amber.available).toBe(true);
  expect(amber.source).toBe('amber');
  expect(amber.nominalRate).toBeCloseTo(.99954, 9);
  await expect(page.locator('#reserveBalance')).toHaveText('−310.0 ppm');
  await expect(page.locator('#reserveEstimateStatus')).toContainText('Estimate source: Reserve low');
  await expect(page.locator('.reserve-trace')).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: 'Current reserve', exact: true })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: 'Reserve low:', exact: false })).toBeChecked();
  expect(await page.evaluate(() => typeof reserveView.estimateSource)).toBe('undefined');
  await page.clock.runFor(5000);
  expect((await page.locator('.reserve-correction').getAttribute('d')).match(/M/g)).toHaveLength(1);
  await page.locator('#reserveGraph').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveInspect')).toContainText('remaining −310.0ppm (4h trend)');
  expect(await page.evaluate(() => {
    try { reserveView.estimate('purple'); return 'accepted'; } catch (error) { return error.message; }
  })).toBe('Reserve low is the only estimate source.');
  if (testInfo.project.name === 'chromium') {
    await page.locator('#reserveLowFrame').screenshot({ path: '.amp/in/artifacts/reserve-low-only.png' });
    await page.setViewportSize({ width: 390, height: 650 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.locator('#reserveLowFrame').screenshot({ path: '.amp/in/artifacts/reserve-low-narrow.png' });
    await page.setViewportSize({ width: 1100, height: 1000 });
  }
  await page.evaluate(() => { fixture.appends = false; });
  await page.clock.runFor(10000);
  expect(await page.evaluate(() => reserveView.estimate().available)).toBe(false);
  expect(await page.evaluate(() => reserveView.estimate().reason)).toContain('fresh pre-append');
  await expect(page.locator('#reserveBalance')).toHaveText('−310.0 ppm (previous)');
  expect(Number.parseFloat(await page.locator('#reserveNow').textContent())).toBeGreaterThan(9);
  if (testInfo.project.name === 'chromium') {
    await page.locator('#reserveLowFrame').screenshot({ path: '.amp/in/artifacts/reserve-low-missing.png' });
  }
  await page.evaluate(() => { fixture.appends = true; });
  await page.clock.runFor(60000);
  expect(await page.evaluate(() => reserveView.estimate().available)).toBe(false); // Do not bridge the missing interval.
  await page.clock.runFor(955000);
  expect(await page.evaluate(() => reserveView.estimate().available)).toBe(true);
  expect(await page.evaluate(() => fixture.recovery)).toEqual(recovery);
  expect(await page.evaluate(() => ({ rate: aud.playbackRate, paused: aud.paused })))
    .toEqual({ rate: .99985, paused: false });
});

test('correction history records shared four-hour estimates while hidden and preserves gaps', async ({ page }) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.selectOption('#reserveHistory', '1');
  await page.evaluate(() => {
    fixture.target = .9998;
    Object.defineProperty(fixture, 'time', { get: () => 100 + performance.now() / 1000 * .99985 });
    Object.defineProperty(fixture, 'ranges', { get: () => [[0, 110 + performance.now() / 1000 * .99973]] });
    reserveView.show(false);
  });
  await page.clock.runFor(1205000);
  await page.evaluate(() => reserveView.show(true));
  await expect(page.locator('#reserveBalance')).toHaveText('−120.0 ppm');
  const original = await page.locator('.reserve-correction').getAttribute('d');
  expect(original).toContain('L');
  const originalImbalance = await page.locator('.reserve-imbalance').getAttribute('d');
  expect([...originalImbalance.matchAll(/[ML][\d.]+ ([\d.]+)/g)].every(match => Number(match[1]) === 147.5)).toBe(true);
  // The relative −120ppm belongs at y=115 on ±300ppm, not the −270ppm absolute target.
  expect([...original.matchAll(/[ML][\d.]+ ([\d.]+)/g)].every(match => Number(match[1]) === 115)).toBe(true);
  const trend = await page.evaluate(() => reserveView.estimate());
  const axes = await page.locator('.reserve-rate-axis').allTextContents();
  for (const [name, className] of [
    ['Reserve low:', 'reserve-append'],
    ['Element rate', 'reserve-rate'],
    ['Remaining correction', 'reserve-correction'], ['Rate imbalance', 'reserve-imbalance']
  ]) {
    const checkbox = page.getByRole('checkbox', { name, exact: name !== 'Reserve low:' });
    await checkbox.uncheck();
    await expect(page.locator('.' + className)).toHaveCount(0);
    expect(await page.locator('.reserve-rate-axis').allTextContents()).toEqual(axes);
    expect(await page.evaluate(() => reserveView.estimate())).toEqual(trend);
    await checkbox.check();
  }
  expect(await page.locator('.reserve-correction').getAttribute('d')).toBe(original);
  await page.getByRole('checkbox', { name: 'Remaining correction', exact: true }).uncheck();
  await page.clock.runFor(60000);
  await page.getByRole('checkbox', { name: 'Remaining correction', exact: true }).check();
  await page.locator('#reserveGraph').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveInspect')).toContainText('remaining −120.0ppm (4h trend)');
  const beforeHistoryChange = await page.evaluate(() => reserveView.estimate());
  await page.selectOption('#reserveHistory', '3');
  expect(await page.evaluate(() => reserveView.estimate())).toEqual(beforeHistoryChange);
  expect((await page.evaluate(() => reserveView.estimate())).windowMinutes).toBe(240);
  await page.clock.runFor(60000);
  expect((await page.locator('.reserve-correction').getAttribute('d')).match(/M/g)).toHaveLength(1);
  expect((await page.locator('.reserve-imbalance').getAttribute('d')).match(/M/g)).toHaveLength(1);
  await page.evaluate(() => aud.dispatchEvent(new Event('waiting')));
  await expect(page.locator('#reserveBalance')).toContainText('(previous)');
  await page.clock.runFor(60000);
  // The remembered readout must not fill the trace's resumption/confirmation gap.
  await page.locator('#reserveGraph').focus(); await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveInspect')).toContainText('correction unavailable');
  await expect(page.locator('#reserveInspect')).toContainText('imbalance unavailable');
  await expect(page.locator('.reserve-correction')).toHaveAttribute('d', /L/);
  await expect(page.locator('.reserve-imbalance')).toHaveAttribute('d', /L/);
  await page.clock.runFor(890000);
  const settling = await page.evaluate(() => reserveView.estimate());
  expect(settling.available).toBe(true);
  await page.clock.runFor(65000); // Named Waiting adds a fresh resumption quarantine.
  const fresh = await page.evaluate(() => reserveView.estimate());
  expect(fresh.available, fresh.reason).toBe(true);
  expect((await page.locator('.reserve-correction').getAttribute('d')).match(/M/g)).toHaveLength(2);
  expect(await page.evaluate(() => reserveView.averagingHours(6))).toBe(6);
  expect((await page.evaluate(() => reserveView.estimate())).windowMinutes).toBe(360);
  await page.clock.runFor(65000);
  await page.locator('#reserveGraph').focus(); await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveInspect')).toContainText('(6h trend)');
  expect((await page.locator('.reserve-correction').getAttribute('d')).match(/M/g)).toHaveLength(3);
  await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowLeft');
  await expect(page.locator('#reserveInspect')).toContainText('(4h trend)');
  await page.evaluate(() => { state.streamUrl = 'https://example.invalid/new'; });
  await page.clock.runFor(5000);
  await expect(page.locator('.reserve-correction')).toHaveAttribute('d', '');
  await expect(page.locator('.reserve-imbalance')).toHaveAttribute('d', '');
  expect(await page.evaluate(() => fixture.rate)).toBe(.99985);
});

test('previous estimates remain visibly stale during relearning without becoming control evidence', async ({ page }, testInfo) => {
  // Include a small frame in captures so glyph overhang at a readout's edge
  // is not cropped by the screenshot itself.
  await page.evaluate(() => {
    const frame = document.createElement('div');
    frame.id = 'reserveTestFrame'; frame.style.padding = '12px';
    const panel = document.getElementById('reserveView');
    panel.before(frame); frame.append(panel);
  });
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await expect(page.locator('#reserveBalance')).toHaveText('—');
  await page.evaluate(() => {
    fixture.rate = 1;
    fixture.modelAt = performance.now(); fixture.modelMedia = 100;
    Object.defineProperty(fixture, 'time', { get: () => fixture.modelMedia + (performance.now() - fixture.modelAt) / 1000 * fixture.rate });
    Object.defineProperty(fixture, 'ranges', { get: () => [[0, 110 + performance.now() / 1000 * .9998]] });
  });
  await page.clock.runFor(955000);
  await expect(page.locator('#reserveBalance')).toHaveText('−200.0 ppm');
  await expect(page.locator('#reserveBalance')).not.toHaveClass(/reserve-estimate-stale/);
  await page.locator('#reserveTestFrame').screenshot({ path: testInfo.outputPath('current.png') });
  await page.evaluate(() => {
    fixture.modelMedia = fixture.time; fixture.modelAt = performance.now(); fixture.rate = .9999;
    aud.dispatchEvent(new Event('ratechange'));
  });
  // Must retain the OLD remaining correction, not rebase it to −100ppm or let
  // presentation bypass the estimator's normal evidence qualification.
  await expect(page.locator('#reserveBalance')).toHaveText('−200.0 ppm (previous)');
  await expect(page.locator('#reserveSlope')).toHaveText('−0.720 s/h (previous)');
  await expect(page.locator('#reserveBalance')).toHaveClass(/reserve-estimate-stale/);
  await expect(page.locator('#reserveBalance')).toHaveAttribute('title', /at element rate \+0.0 ppm; not updating/);
  expect(await page.evaluate(() => reserveView.estimate().available)).toBe(false);
  await page.clock.runFor(60000);
  await expect(page.locator('#reserveEstimateStatus')).toContainText('Previous estimate from 5.5m ago');
  await page.locator('#reserveTestFrame').screenshot({ path: testInfo.outputPath('previous.png') });
  await page.setViewportSize({ width: 390, height: 700 });
  await page.locator('#reserveTestFrame').screenshot({ path: testInfo.outputPath('previous-narrow.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.clock.runFor(895000);
  await expect(page.locator('#reserveBalance')).toHaveText('−100.0 ppm');
  await expect(page.locator('#reserveBalance')).not.toHaveClass(/reserve-estimate-stale/);
  await expect(page.locator('#reserveBalance')).toHaveAttribute('title', '');
  expect(await page.evaluate(() => reserveView.estimate().available)).toBe(true);
  // An interruption can hold the same station's last value, but changing the
  // station must never carry that reference across; History is display-only.
  await page.evaluate(() => aud.dispatchEvent(new Event('waiting')));
  await expect(page.locator('#reserveBalance')).toHaveText('−100.0 ppm (previous)');
  await page.selectOption('#reserveHistory', '3');
  await expect(page.locator('#reserveBalance')).toHaveText('−100.0 ppm (previous)');
  await page.clock.runFor(955000);
  const settling = await page.evaluate(() => reserveView.estimate());
  expect(settling.available).toBe(true);
  await page.clock.runFor(60000); // Include the named interruption's quarantine.
  await expect(page.locator('#reserveBalance')).toHaveText('−100.0 ppm');
  await page.evaluate(() => {
    state.streamUrl = 'https://example.invalid/different-station';
    aud.dispatchEvent(new Event('ratechange'));
  });
  await expect(page.locator('#reserveBalance')).toHaveText('—');
  await expect(page.locator('#reserveBalance')).not.toHaveClass(/reserve-estimate-stale/);
});

test('recovery keeps correction history enabled while respecting the ppm cap and checkbox', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 900, height: 520 });
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.evaluate(() => {
    const panel = document.getElementById('reserveView');
    const frame = document.createElement('div'); frame.style.padding = '12px';
    panel.before(frame); frame.append(panel);
    fixture.rate = .9995;
    Object.defineProperty(fixture, 'time', { get: () => 100 + performance.now() / 1000 * .9995 });
    Object.defineProperty(fixture, 'ranges', { get: () => [[0, 200 + performance.now() / 1000 * 1.0523]] });
  });
  await page.clock.runFor(955000);
  const before = await page.locator('.reserve-correction').getAttribute('d');
  expect(before).toContain('L');
  await expect(page.locator('.reserve-rate-axis')).toContainText(['Rate (ppm)', '-900', '-600', '-300', '0', '+300', '+600', '+900']);
  if (testInfo.project.name === 'chromium') {
    await page.screenshot({ path: '.amp/in/artifacts/correction-recovery-before.png' });
  }
  await page.evaluate(() => { fixture.recovery = { enabled: true, mode: 'recovery', baselinePpm: 0 }; });
  await page.clock.runFor(5000);
  // Earlier correction history remains visible and still owns its ppm scale.
  await expect(page.locator('.reserve-correction')).toHaveAttribute('d', /L/);
  await expect(page.locator('.reserve-rate-axis')).toHaveText(['Rate (ppm)', '-900', '-600', '-300', '0', '+300', '+600', '+900']);
  await page.clock.runFor(900000); // The displayed 15-minute window is now entirely recovery.
  await expect(page.locator('#reserveBalanceLabel')).toHaveText('Remaining correction');
  await expect(page.locator('#reserveBalance')).toBeVisible();
  await expect(page.locator('#reserveBalance')).toHaveText('+52300.0 ppm');
  await expect(page.locator('.reserve-correction')).toHaveAttribute('d', /L/);
  await expect(page.locator('.reserve-rate-axis')).toHaveText(['Rate (ppm)', '-900', '-600', '-300', '0', '+300', '+600', '+900']);
  await expect(page.locator('#reserveStatus')).toHaveText('');
  const checkbox = page.getByRole('checkbox', { name: 'Remaining correction', exact: true });
  await checkbox.uncheck();
  await page.getByRole('checkbox', { name: 'Rate imbalance', exact: true }).uncheck();
  await expect(page.locator('.reserve-rate-axis')).toHaveText(['Rate (ppm)', '-600', '-400', '-200', '0', '+200', '+400', '+600']);
  await checkbox.check();
  await expect(page.locator('.reserve-correction')).toHaveAttribute('d', /L/);
  // Browsing history during recovery must reveal its earlier correction values.
  await page.selectOption('#reserveHistory', '1');
  await expect(page.locator('.reserve-correction')).toHaveAttribute('d', /L/);
  await page.selectOption('#reserveHistory', '0.25');
  const estimate = await page.evaluate(() => reserveView.estimate());
  expect((estimate.nominalRate - estimate.baseRate) * 1e6).toBeCloseTo(52800, 4);
  await page.locator('#reserveGraph').focus(); await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveInspect')).toContainText('remaining +52300.0ppm');
  if (testInfo.project.name === 'chromium') {
    await page.screenshot({ path: '.amp/in/artifacts/correction-recovery-active.png' });
    await page.setViewportSize({ width: 390, height: 700 });
    await page.screenshot({ path: '.amp/in/artifacts/correction-recovery-active-narrow.png' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.evaluate(() => { fixture.recovery.mode = 'baseline'; });
  await page.clock.runFor(5000);
  await expect(page.locator('.reserve-correction')).not.toHaveAttribute('d', '');
  await expect(page.locator('#reserveBalanceLabel')).toHaveText('Remaining correction');
  await page.selectOption('#reserveHistory', '1');
  expect((await page.locator('.reserve-correction').getAttribute('d')).match(/M/g)).toHaveLength(1);
  await page.evaluate(() => { fixture.recovery.mode = 'recovery'; });
  await page.clock.runFor(5000); await checkbox.uncheck();
  await page.evaluate(() => { fixture.recovery.mode = 'baseline'; });
  await page.clock.runFor(5000);
  await expect(checkbox).not.toBeChecked();
  await expect(page.locator('.reserve-correction')).toHaveCount(0);
  expect(await page.evaluate(() => aud.playbackRate)).toBe(.9995);
});

for (const [recoveryPpm, baselinePpm, balancePpm, expected] of [
  [-500, 0, -200, '−200.0'],
  [-350, -100, -200, '−100.0'],
  [-450, -100, -100, '+0.0'],
  [-400, -100, -75, '+25.0']
]) test(`recovery correction uses the normal baseline at ${recoveryPpm}ppm with ${baselinePpm}ppm baseline and ${balancePpm}ppm balance`, async ({ page }, testInfo) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.evaluate(({ recoveryPpm, baselinePpm, balancePpm }) => {
    fixture.rate = 1 + recoveryPpm / 1e6;
    fixture.recovery = { enabled: true, mode: 'recovery', baselinePpm };
    fixture.startedAt = performance.now();
    Object.defineProperty(fixture, 'time', { get: () => 100 + (performance.now() - fixture.startedAt) / 1000 * fixture.rate });
    Object.defineProperty(fixture, 'ranges', { get: () => [[0, 112 + (performance.now() - fixture.startedAt) / 1000 * (1 + balancePpm / 1e6)]] });
    const frame = document.createElement('div'); frame.id = 'normalizedFrame'; frame.style.padding = '12px';
    const panel = document.getElementById('reserveView'); panel.before(frame); frame.append(panel);
  }, { recoveryPpm, baselinePpm, balancePpm });
  await page.clock.runFor(955000);
  await expect(page.locator('#reserveBalance')).toHaveText(`${expected} ppm`);
  const fit = await page.evaluate(() => reserveView.estimate());
  expect(fit.available).toBe(true);
  expect((fit.nominalRate - 1) * 1e6).toBeCloseTo(balancePpm, 6);
  expect((fit.correctionBaseRate - 1) * 1e6).toBeCloseTo(baselinePpm, 6);
  expect(fit.remainingCorrectionPpm).toBeCloseTo(balancePpm - baselinePpm, 6);
  await expect(page.locator('#reserveSlope')).toHaveText(`+${((balancePpm - recoveryPpm) * .0036).toFixed(3)} s/h`);
  await expect(page.locator('#reserveEstimateStatus')).toContainText(`normal baseline ${baselinePpm < 0 ? '−' : '+'}${Math.abs(baselinePpm).toFixed(1)} ppm`);
  await expect(page.locator('.reserve-correction')).toHaveAttribute('d', /L/);
  await page.locator('#reserveGraph').focus(); await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveInspect')).toContainText(`remaining ${expected}ppm`);
  await expect(page.locator('#reserveInspect')).toContainText(`imbalance −${Math.abs(balancePpm).toFixed(1)}ppm`);
  const imbalancePath = await page.locator('.reserve-imbalance').getAttribute('d');
  expect(imbalancePath).toContain('L');
  const scale = Math.max(300, Math.ceil(Math.abs(recoveryPpm) / 300) * 300);
  for (const point of imbalancePath.matchAll(/[ML][\d.]+ ([\d.]+)/g)) {
    expect(Number(point[1])).toBeCloseTo(89 - balancePpm / scale * 65, 2);
  }
  expect(await page.evaluate(() => aud.playbackRate)).toBe(1 + recoveryPpm / 1e6);
  if (recoveryPpm === -400) {
    await page.setViewportSize({ width: 660, height: 700 });
    await page.selectOption('#reserveScale', 'auto');
    await page.clock.runFor(600000);
    const selector = page.getByRole('combobox', { name: 'Rate scale', exact: true });
    await expect(selector).toHaveValue('auto');
    await expect(selector.locator('option')).toHaveText(['150', '300', '600', '900', 'Auto']);
    const beforeScale = await page.evaluate(() => reserveView.estimate());
    if (testInfo.project.name === 'chromium') {
      await page.locator('#normalizedFrame').screenshot({ path: '.amp/in/artifacts/rate-scale-auto.png' });
    }
    for (const [value, ticks] of [
      ['300', ['-300', '-200', '-100', '0', '+100', '+200', '+300']],
      ['600', ['-600', '-400', '-200', '0', '+200', '+400', '+600']],
      ['900', ['-900', '-600', '-300', '0', '+300', '+600', '+900']],
      ['150', ['-150', '-100', '-50', '0', '+50', '+100', '+150']]
    ]) {
      await selector.selectOption(value);
      await expect(page.locator('.reserve-rate-axis')).toHaveText(['Rate (ppm)', ...ticks]);
      expect(await page.evaluate(() => reserveView.estimate())).toEqual(beforeScale);
      expect(await page.evaluate(() => aud.playbackRate)).toBe(.9996);
      await expect(page.locator('#reserveStatus')).toHaveText('');
      if (value === '150' || value === '300') {
        if (testInfo.project.name === 'chromium') {
          await page.locator('#normalizedFrame').screenshot({ path: `.amp/in/artifacts/rate-scale-${value}.png` });
        }
      }
    }
    // ±150 magnifies near-zero estimates without rebasing them or pinning the
    // −400ppm recovery trace to the bottom edge: the existing plot clip hides it.
    for (const point of (await page.locator('.reserve-imbalance').getAttribute('d')).matchAll(/[ML][\d.]+ ([\d.]+)/g)) {
      expect(Number(point[1])).toBe(121.5); // −75ppm on the ±150ppm scale.
    }
    for (const point of (await page.locator('.reserve-correction').getAttribute('d')).matchAll(/[ML][\d.]+ ([\d.]+)/g)) {
      expect(Number(point[1])).toBeCloseTo(78.17, 2); // +25ppm on the same scale.
    }
    await page.setViewportSize({ width: 390, height: 700 });
    if (testInfo.project.name === 'chromium') {
      await page.locator('#normalizedFrame').screenshot({ path: '.amp/in/artifacts/rate-scale-150-narrow.png' });
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const rateCheckbox = page.getByRole('checkbox', { name: 'Element rate', exact: true });
    await rateCheckbox.uncheck();
    await expect(page.locator('#reserveStatus')).toHaveText('');
    await page.selectOption('#reserveHistory', '1');
    await page.evaluate(() => { fixture.recovery.mode = 'baseline'; });
    await page.clock.runFor(5000);
    await expect(selector).toHaveValue('150');
    await expect(page.locator('.reserve-rate-axis')).toHaveText(['Rate (ppm)', '-150', '-100', '-50', '0', '+50', '+100', '+150']);
    await selector.selectOption('auto');
    await expect(page.locator('.reserve-rate-axis')).toHaveText(['Rate (ppm)', '-300', '-200', '-100', '0', '+100', '+200', '+300']);
    await rateCheckbox.check();
    await expect(page.locator('.reserve-rate-axis')).toHaveText(['Rate (ppm)', '-600', '-400', '-200', '0', '+200', '+400', '+600']);
  }
  if (recoveryPpm === -350) {
    await page.evaluate(() => { fixture.recovery.enabled = false; reserveView.show(true); });
    await expect(page.locator('#reserveBalance')).toHaveText('+150.0 ppm');
    await page.evaluate(() => { fixture.recovery.enabled = true; reserveView.show(true); });
    await expect(page.locator('#reserveBalance')).toHaveText('−100.0 ppm');
    await page.selectOption('#reserveScale', 'auto');
    await page.clock.runFor(600000); // Show a sustained recovery trace, not only its first few points.
    await page.locator('#normalizedFrame').screenshot({ path: testInfo.outputPath('normalized-recovery.png') });
    if (testInfo.project.name === 'chromium') {
      await page.locator('#normalizedFrame').screenshot({ path: '.amp/in/artifacts/shared-estimate-desktop.png' });
    }
    await page.setViewportSize({ width: 390, height: 700 });
    await page.locator('#normalizedFrame').screenshot({ path: testInfo.outputPath('normalized-recovery-narrow.png') });
    if (testInfo.project.name === 'chromium') {
      await page.locator('#normalizedFrame').screenshot({ path: '.amp/in/artifacts/shared-estimate-narrow.png' });
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.locator('#reserveInfoButton').click();
    await expect(page.locator('#reserveInfo')).toBeVisible();
    await expect(page.locator('#reserveInfo')).toContainText('normal learned baseline');
    await page.screenshot({ path: testInfo.outputPath('normalized-recovery-info-narrow.png') });
    await page.keyboard.press('Escape');
    // Changing the live baseline must not rebase a remembered, interrupted fit.
    await page.evaluate(() => {
      aud.dispatchEvent(new Event('waiting'));
      fixture.recovery.baselinePpm = -150; reserveView.show(true);
    });
    expect(await page.evaluate(() => reserveView.estimate().available)).toBe(false);
    await expect(page.locator('#reserveBalance')).toHaveText('−100.0 ppm (previous)');
  }
});

test('recovery keeps the headline correction visible and preserves stale estimate warnings', async ({ page }, testInfo) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.evaluate(() => {
    const panel = document.getElementById('reserveView');
    const frame = document.createElement('div'); frame.id = 'recoveryFrame'; frame.style.padding = '12px';
    panel.before(frame); frame.append(panel);
    fixture.rate = 1;
    Object.defineProperty(fixture, 'time', { get: () => 100 + performance.now() / 1000 });
    Object.defineProperty(fixture, 'ranges', { get: () => [[0, 110 + performance.now() / 1000 * .9998]] });
  });
  await page.clock.runFor(1805000); // Keep substantial pre-recovery history visible in captures.
  await expect(page.locator('#reserveBalanceLabel')).toHaveText('Remaining correction');
  await expect(page.locator('#reserveBalance')).toHaveText('−200.0 ppm');
  await page.locator('#recoveryFrame').screenshot({ path: testInfo.outputPath('normal.png') });
  const estimate = await page.evaluate(() => reserveView.estimate());
  await page.evaluate(() => { fixture.recovery = { enabled: true, mode: 'recovery', baselinePpm: 0 }; reserveView.show(true); });
  await expect(page.locator('#reserveBalanceLabel')).toHaveText('Remaining correction');
  await expect(page.locator('#reserveBalance')).toBeVisible();
  expect(await page.evaluate(() => reserveView.estimate())).toEqual(estimate);
  await page.locator('#reserveGraph').focus(); await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveInspect')).toContainText('remaining −200.0ppm (4h trend)');
  await expect(page.locator('#reserveEstimateStatus')).toContainText('Balance target −200.0 ppm');
  await expect(page.locator('#reserveEstimateStatus')).toContainText('Remaining correction −200.0 ppm: balance only');
  await page.clock.runFor(60000);
  await expect(page.locator('#reserveBalance')).toHaveText('−200.0 ppm');
  await page.locator('#recoveryFrame').screenshot({ path: testInfo.outputPath('recovery.png') });
  await page.setViewportSize({ width: 390, height: 700 });
  await page.locator('#recoveryFrame').screenshot({ path: testInfo.outputPath('recovery-narrow.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // A suspended controller can retain its mode; enabled=false must restore the estimate.
  await page.evaluate(() => { fixture.recovery.enabled = false; reserveView.show(true); });
  await expect(page.locator('#reserveBalanceLabel')).toHaveText('Remaining correction');
  await expect(page.locator('#reserveBalance')).toBeVisible();
  await expect(page.locator('#reserveBalance')).toHaveText('−200.0 ppm');
  await page.evaluate(() => { fixture.recovery = { enabled: true, mode: 'baseline', baselinePpm: 0 }; reserveView.show(true); });
  await expect(page.locator('#reserveBalanceLabel')).toHaveText('Remaining correction');
  await page.clock.runFor(60000);
  expect((await page.locator('.reserve-correction').getAttribute('d')).match(/M/g)).toHaveLength(1);
  await page.locator('#recoveryFrame').screenshot({ path: testInfo.outputPath('resumed.png') });
  await page.evaluate(() => { fixture.recovery.mode = 'recovery'; aud.dispatchEvent(new Event('waiting')); });
  await expect(page.locator('#reserveBalanceLabel')).toHaveText('Remaining correction');
  await expect(page.locator('#reserveBalance')).toBeVisible();
  await page.evaluate(() => { fixture.recovery.mode = 'baseline'; reserveView.show(true); });
  await expect(page.locator('#reserveBalance')).toHaveText('−200.0 ppm (previous)');
});

test('balance hint clamps the absolute target, not the remaining correction', async ({ page }) => {
  await page.evaluate(() => {
    Object.defineProperty(fixture, 'time', { get: () => 100 + performance.now() / 1000 * fixture.rate });
    Object.defineProperty(fixture, 'ranges', { get: () => [[0, 110 + performance.now() / 1000 * fixture.supply]] });
  });
  await page.locator('#reserveInfoButton').click();
  for (const [ppm, applied] of [[-499, 400], [-501, -400], [499, -400], [501, 400]]) {
    await page.evaluate(({ ppm, applied }) => {
      fixture.rate = 1 + applied / 1e6;
      fixture.supply = 1 + ppm / 1e6;
      state.streamUrl = 'https://example.invalid/balance-' + ppm;
    }, { ppm, applied });
    await page.clock.runFor(955000);
    const remaining = ppm - applied;
    await expect(page.locator('#reserveBalance')).toHaveText((remaining < 0 ? '−' : '+') + Math.abs(remaining).toFixed(1) + ' ppm');
    await expect(page.locator('#reserveEstimateStatus')).toContainText('Balance target ' + (ppm < 0 ? '−' : '+') + Math.abs(ppm).toFixed(1) + ' ppm');
    if (Math.abs(ppm) > 500) await expect(page.locator('#reserveEstimateStatus')).toContainText('Outside trial limits; applying will clamp.');
    else await expect(page.locator('#reserveEstimateStatus')).not.toContainText('will clamp');
  }
});

test('bursty supply and brief outliers do not become endpoint slopes; disruptions invalidate estimates', async ({ page }) => {
  await page.evaluate(() => {
    fixture.rate = 1;
    Object.defineProperty(fixture, 'time', { get: () => 100 + performance.now() / 1000 });
    Object.defineProperty(fixture, 'ranges', { get: () => {
      const t = performance.now() / 1000;
      // Exactly repeating within-minute pattern, plus two isolated high points.
      const noise = [0, .1, .2, .3, .4, .5, .4, .3, .2, .1, 0, -.1][Math.floor(t / 5) % 12];
      const spike = t === 305 || t === 905 ? 7 : 0;
      return [[0, 110 + t * .9998 + noise + spike]];
    } });
  });
  await page.clock.runFor(2400000);
  const fit = await page.evaluate(() => reserveView.estimate());
  expect(fit.available).toBe(true);
  // A full-section fit includes periodic interior observations; require the
  // practical 25ppm tolerance, not exact cancellation of the repeating noise.
  expect(Math.abs(fit.nominalRate - .9998)).toBeLessThan(25e-6);
  // These events invalidate synchronously, before another five-second sample.
  for (const type of ['ratechange', 'waiting', 'seeking', 'loadstart']) {
    await page.evaluate(type => {
      if (type === 'ratechange') fixture.rate -= .000025; // Unaccounted change, not a duplicate native notification.
      aud.dispatchEvent(new Event(type));
    }, type);
    expect(await page.evaluate(() => reserveView.estimate().available)).toBe(false);
    // Recognized interruptions exclude an extra real minute of transition data.
    await page.clock.runFor(['waiting', 'loadstart'].includes(type) ? 1015000 : 955000);
    const resumed = await page.evaluate(() => reserveView.estimate());
    expect(resumed.available, `${type}: ${JSON.stringify(resumed)}`).toBe(true);
  }
  await page.clock.fastForward(60000);
  expect(await page.evaluate(() => reserveView.estimate().available)).toBe(false);
});

for (const mode of ['compensate', 'correct']) test(`actual estimator and actuator with synthetic supply (${mode})`, async ({ page }) => {
  test.setTimeout(120000); // Advance over two simulated hours, executing every sample/tick.
  await page.evaluate(() => { window.storage = { getJSON: () => null }; });
  const wrapper = await fs.readFile('stream-player.js', 'utf8');
  await page.addScriptTag({ content: wrapper.slice(wrapper.indexOf('const streamRateControl ='),
    wrapper.indexOf('// Navigation closes the input')) });
  await page.evaluate(() => {
    streamPlayer = null; fixture.paused = true; fixture.rate = 1;
    aud.defaultPlaybackRate = 1; aud.preservesPitch = false;
    fixture.baseMedia = 100; fixture.mediaAt = performance.now();
    Object.defineProperty(fixture, 'time', { get: () => fixture.baseMedia + (performance.now() - fixture.mediaAt) / 1000 * fixture.rate });
    fixture.supply = .9998; fixture.supplyEnd = 110; fixture.supplyAt = 0;
    Object.defineProperty(fixture, 'ranges', { get: () => [[0, fixture.supplyEnd + (performance.now() - fixture.supplyAt) / 1000 * fixture.supply]] });
    Object.defineProperty(aud, 'playbackRate', { get: () => fixture.rate, set(value) {
      fixture.baseMedia = fixture.time; fixture.mediaAt = performance.now(); fixture.rate = value;
      setTimeout(() => aud.dispatchEvent(new Event('ratechange')), 0); // Native delivery is asynchronous.
    } });
    streamRateControl.arm(); streamRateControl.prepare();
    streamPlayer = { playbackMethod: 'mediasource', state: 'playing' };
    fixture.paused = false; streamRateControl.watch(streamPlayer);
  });
  await page.clock.runFor(956000);
  const before = await page.evaluate(() => streamRateControl.estimate());
  expect(before.available).toBe(true);
  expect(before.secondsPerHour).toBeCloseTo(-.72, 6);
  expect(before.nominalRate).toBeCloseTo(.9998, 9);
  await page.evaluate(mode => mode === 'correct'
    ? streamRateControl.correct(-200) : streamRateControl.compensate(), mode);
  expect(await page.evaluate(() => aud.playbackRate)).toBe(1);
  await page.clock.runFor(5000);
  expect(await page.evaluate(() => aud.playbackRate)).toBeLessThan(1);
  expect(await page.evaluate(() => streamRateControl.estimate().available)).toBe(true);
  await page.clock.runFor(720000);
  expect(await page.evaluate(() => aud.playbackRate)).toBeCloseTo(.9998, 9);
  // The mature normalized fit survives the known ramp without reacquisition.
  await page.clock.runFor(240000);
  const after = await page.evaluate(() => streamRateControl.estimate());
  expect(after.available).toBe(true);
  expect(Math.abs(after.secondsPerHour)).toBeLessThan(1e-6);
  expect(after.nominalRate).toBeCloseTo(.9998, 9);
});

async function matureReconnectionHistory(page) {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.selectOption('#reserveScale', 'auto');
  await page.evaluate(() => {
    fixture.rate = 1; fixture.step = 0; fixture.jump = 0;
    Object.defineProperty(fixture, 'time', { get: () => fixture.frozen ?? 100 + performance.now() / 1000 + fixture.jump });
    Object.defineProperty(fixture, 'ranges', { get: () => [[0, fixture.time + 60 - performance.now() / 1000 * .00024 + fixture.step]] });
  });
  await page.clock.runFor(1500000);
  const before = await page.evaluate(() => reserveView.estimate());
  expect(before.available).toBe(true);
  expect(before.remainingCorrectionPpm).toBeCloseTo(-240, 4);
  return before;
}

for (const step of [0, -4]) test(`short frame-matched reconnection preserves confirmation and detects ${step}s step`, async ({ page }, testInfo) => {
  const before = await matureReconnectionHistory(page);
  await page.evaluate(() => { streamPlayer.state = 'retrying'; reserveView.interrupt('retry'); });
  expect((await page.evaluate(() => reserveView.estimate())).available).toBe(false);
  await page.clock.runFor(1500);
  await page.evaluate(step => {
    fixture.step = step;
    reserveView.reconnect('frames'); reserveView.reconnect('playing'); streamPlayer.state = 'playing';
  }, step);
  await page.clock.runFor(5000);
  const first = await page.evaluate(() => reserveView.estimate());
  expect(first.available).toBe(false); // One observation cannot reopen refinement.
  expect(first.continuity).toBe(before.continuity);
  await page.clock.runFor(5000);
  const resumed = await page.evaluate(() => reserveView.estimate());
  expect(resumed.available, resumed.reason).toBe(true);
  expect(resumed.continuity).toBe(before.continuity);
  expect(resumed.sectionCount).toBe(before.sectionCount);
  expect(resumed.sampleMs).toBeGreaterThan(before.sampleMs); // Fixed lag continues, not a new settling interval.
  expect(resumed.remainingCorrectionPpm).toBeCloseTo(-240, 4);
  await expect(page.locator('.reserve-reconnect')).toHaveCount(1);
  await expect(page.locator('.reserve-wait, .reserve-reset')).toHaveCount(0);
  await page.locator('#reserveGraph').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('#reserveEventInfo')).toContainText('frame-matched · no playback wait recorded');
  await expect(page.locator('#reserveEventInfo')).toContainText('1.5s, resumed');
  if (!step && testInfo.project.name === 'chromium') {
    await page.screenshot({ path: '.amp/in/artifacts/reconnection-matched.png' });
    await page.setViewportSize({ width: 390, height: 700 });
    await page.keyboard.press('ArrowRight');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: '.amp/in/artifacts/reconnection-matched-narrow.png' });
  }
  await page.clock.runFor(600000);
  const after = await page.evaluate(() => reserveView.estimate());
  expect(after.available, after.reason).toBe(true);
  expect(after.sectionCount).toBe(before.sectionCount + (step ? 1 : 0));
  expect(after.remainingCorrectionPpm).toBeCloseTo(-240, 4); // A step must not masquerade as clock imbalance.
  expect(await page.evaluate(() => ({ rate: aud.playbackRate, paused: aud.paused }))).toEqual({ rate: 1, paused: false });
});

test('reconnection requires timely neighbours, not two observations inside one sample interval', async ({ page }) => {
  await matureReconnectionHistory(page);
  await page.clock.runFor(4000); // Align exactly with the existing five-second producer/sample.
  await page.evaluate(() => {
    fixture.autoAppends = false; streamPlayer.state = 'retrying'; reserveView.interrupt('retry');
  });
  await page.clock.runFor(1500);
  await page.evaluate(() => { reserveView.reconnect('frames'); reserveView.reconnect('playing'); streamPlayer.state = 'playing'; });
  await page.clock.runFor(13000);
  await page.evaluate(() => aud.dispatchEvent(new CustomEvent('reserveappend', { detail: {
    source: fixture.source, ms: performance.now(), media: fixture.time,
    rate: fixture.rate, reserve: fixture.ranges[0][1] - fixture.time, completionMs: 1
  } })));
  await page.clock.runFor(500); // First receipt exactly 15s after its preceding receipt.
  expect((await page.evaluate(() => reserveView.estimate())).available).toBe(false);
  await page.evaluate(() => { fixture.autoAppends = true; });
  await page.clock.runFor(5000);
  const resumed = await page.evaluate(() => reserveView.estimate());
  expect(resumed.available, resumed.reason).toBe(true);
  expect(resumed.remainingCorrectionPpm).toBeCloseTo(-240, 4);
});

for (const fault of ['pcm', 'failed', 'later frames', 'unverified', 'waiting', 'reset',
  'clock jump', 'source', 'player', 'rate', 'late', 'missing', 'frozen']) {
  test(`reconnection cannot shortcut analysis after ${fault}`, async ({ page }) => {
    const before = await matureReconnectionHistory(page);
    await page.evaluate(() => { streamPlayer.state = 'retrying'; reserveView.interrupt('retry'); });
    await page.clock.runFor(fault === 'late' ? 15001 : 1500);
    await page.evaluate(fault => {
      if (['pcm', 'failed', 'later frames'].includes(fault)) reserveView.reconnect(fault);
      else if (fault !== 'unverified') reserveView.reconnect('frames');
      if (fault === 'waiting') aud.dispatchEvent(new Event('waiting'));
      if (fault === 'reset') { reserveView.interrupt('buffer-reset'); aud.dispatchEvent(new Event('emptied')); }
      if (fault === 'clock jump') fixture.jump = 50;
      if (fault === 'source') fixture.source = 'blob:unowned';
      if (fault === 'player') streamPlayer = { state: 'playing', playbackMethod: 'mediasource' };
      if (fault === 'rate') { fixture.rate = .9999; aud.dispatchEvent(new Event('ratechange')); }
      if (fault === 'missing') fixture.autoAppends = false;
      if (fault === 'frozen') fixture.frozen = fixture.time;
      reserveView.reconnect('playing'); streamPlayer.state = 'playing';
    }, fault);
    await page.clock.runFor(20000);
    const blocked = await page.evaluate(() => reserveView.estimate());
    expect(blocked.available, `${fault} must not admit a short resumption`).toBe(false);
    if (!['clock jump', 'source', 'player', 'rate'].includes(fault)) {
      expect(blocked.continuity).toBe(before.continuity);
      expect(blocked.supportedGap).toBe(true);
    }
  });
}

test('reconnections stay thin across durations and crowded history while waits retain their bands', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 540, height: 800 });
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.clock.runFor(5000);
  await page.selectOption('#reserveHistory', '0.25');
  await page.evaluate(() => { streamPlayer.state = 'retrying'; reserveView.interrupt('retry'); });
  await page.clock.runFor(300000);
  await page.evaluate(() => aud.dispatchEvent(new Event('waiting')));
  await page.clock.runFor(60000);
  await page.evaluate(() => {
    reserveView.reconnect('frames'); reserveView.reconnect('playing');
    streamPlayer.state = 'playing'; aud.dispatchEvent(new Event('playing'));
  });
  await page.clock.runFor(5000);
  const marker = page.locator('.reserve-reconnect');
  await expect(marker).toHaveCount(1);
  expect(await marker.evaluate(node => node.getBBox().width)).toBe(0);
  expect(await marker.evaluate(node => ({
    fill: getComputedStyle(node).fill, strokeWidth: getComputedStyle(node).strokeWidth,
    dash: getComputedStyle(node).strokeDasharray
  }))).toEqual({ fill: 'none', strokeWidth: '1px', dash: '3px, 3px' });
  expect((await page.locator('.reserve-wait').boundingBox()).width).toBeGreaterThan(20);
  const line = await marker.boundingBox();
  await page.mouse.click(line.x, line.y + 30);
  await expect(page.locator('#reserveEventInfo')).toContainText('360.0s, resumed');
  await expect(page.locator('#reserveEventInfo')).toContainText('frame-matched · playback wait recorded');
  await page.keyboard.press('Escape');
  await page.mouse.move(0, 0);
  await page.locator('#reserveView').screenshot({ path: `.amp/in/artifacts/reserve-thin-reconnections-short-${testInfo.project.name}.png` });

  await page.evaluate(() => reserveView.show(false));
  for (let hour = 0; hour < 72; hour++) {
    await page.clock.fastForward(3600000);
    await page.evaluate(hour => {
      // Separate completed retries in one screen column must not stack ink.
      for (let retry = 0; retry < 2; retry++) {
        reserveView.interrupt('retry'); reserveView.reconnect('frames'); reserveView.reconnect('playing');
      }
      if (hour === 60) aud.dispatchEvent(new Event('waiting'));
      if (hour === 61) aud.dispatchEvent(new Event('playing'));
    }, hour);
  }
  await page.evaluate(() => reserveView.show(true));
  await page.selectOption('#reserveHistory', '72');
  const markers = page.locator('.reserve-reconnect');
  await expect(markers).toHaveCount(72);
  const widths = await markers.evaluateAll(nodes => nodes.map(node => node.getBBox().width));
  expect(widths.every(width => width === 0)).toBe(true);
  expect((await page.locator('.reserve-wait').boundingBox()).width).toBeGreaterThan(4);
  // Pixel grouping changes only the drawing, not the two retained intervals.
  // Zoom in to separate their inspection area from the preceding hour's pair.
  await page.selectOption('#reserveHistory', '24');
  const latest = await markers.last().boundingBox();
  await page.mouse.click(latest.x, latest.y + 30);
  expect((await page.locator('#reserveEventInfo').innerText()).match(/Reconnection:/g)).toHaveLength(2);
  await page.keyboard.press('Escape');
  await page.mouse.move(0, 0);
  await page.selectOption('#reserveHistory', '72');
  await page.locator('#reserveView').screenshot({ path: `.amp/in/artifacts/reserve-thin-reconnections-three-days-${testInfo.project.name}.png` });
});

test('reconnection markers group attempts, distinguish waits/resets and close terminal failures', async ({ page }, testInfo) => {
  await matureReconnectionHistory(page);
  await page.selectOption('#reserveHistory', '0.25');
  await page.evaluate(() => { streamPlayer.state = 'retrying'; reserveView.interrupt('retry'); });
  await page.clock.runFor(5000);
  await page.evaluate(() => reserveView.interrupt('retry'));
  await page.clock.runFor(5000);
  await page.locator('#reserveGraph').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('.reserve-reconnect')).toHaveCount(1);
  await expect(page.locator('#reserveEventInfo')).toContainText('ongoing');
  if (testInfo.project.name === 'chromium') await page.screenshot({ path: '.amp/in/artifacts/reconnection-ongoing.png' });
  await page.evaluate(() => {
    aud.readyState = 2; aud.dispatchEvent(new Event('waiting'));
    aud.dispatchEvent(new Event('emptied')); reserveView.reconnect('failed');
  });
  await page.clock.runFor(5000);
  await page.evaluate(() => { streamPlayer.state = 'stopped'; fixture.paused = true; });
  await page.clock.runFor(5000);
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('.reserve-reconnect, .reserve-wait, .reserve-reset')).toHaveCount(3);
  const details = await page.locator('#reserveEventInfo').innerText();
  expect(details).toContain('sync failed · playback wait recorded');
  expect(details).toContain('player stopped'); expect(details).not.toContain('ongoing');
  expect(details).toContain('Buffer reset:'); expect(details).toContain('Waiting:');
  if (testInfo.project.name === 'chromium') await page.screenshot({ path: '.amp/in/artifacts/reconnection-failed.png' });
  await page.clock.runFor(30000);
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reserveEventInfo')).toHaveText(details);
  await page.evaluate(() => { state.streamUrl = 'https://example.invalid/new'; });
  await page.clock.runFor(5000);
  await expect(page.locator('.reserve-reconnect, .reserve-wait, .reserve-reset')).toHaveCount(0);
});

for (const nominal of [-200, 0]) for (const kind of ['buffered', 'reset', 'loading replacements']) {
  test(`mature amber history survives ${kind} interruption at ${nominal}ppm without cold settling`, async ({ page }, testInfo) => {
    test.setTimeout(90000);
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await page.selectOption('#reserveHistory', '3');
    await page.evaluate(nominal => {
      fixture.autoAppends = false;
      fixture.rate = .9999; fixture.nominal = 1 + nominal / 1e6;
      fixture.recovery = { enabled: true, mode: 'baseline', baselinePpm: 0 };
      fixture.modelAt = performance.now(); fixture.modelMedia = 100; fixture.modelReserve = 30;
      fixture.appending = true;
      Object.defineProperty(fixture, 'time', { get: () => fixture.modelMedia + (performance.now() - fixture.modelAt) / 1000 * fixture.rate });
      Object.defineProperty(fixture, 'reserve', { get: () => fixture.modelReserve
        + (performance.now() - fixture.modelAt) / 1000 * (fixture.nominal - fixture.rate) });
      Object.defineProperty(fixture, 'ranges', { get: () => [[0, fixture.time + fixture.reserve]] });
      setInterval(() => {
        if (fixture.appending) aud.dispatchEvent(new CustomEvent('reserveappend', { detail: {
          source: fixture.source, ms: performance.now(), media: fixture.time,
          reserve: fixture.reserve + .15 * Math.sin(performance.now() / 625000 * 2 * Math.PI),
          rate: fixture.rate, completionMs: 1
        } }));
      }, 1000);
    }, nominal);
    await page.clock.runFor(4200000);
    const before = await page.evaluate(() => reserveView.estimate());
    expect(before).toEqual(await page.evaluate(() => reserveView.estimate('amber')));
    expect(before.windowMinutes).toBe(240);
    expect(before.available).toBe(true); expect(before.observedMinutes).toBeGreaterThan(60);
    expect(Math.abs(before.remainingCorrectionPpm - nominal)).toBeLessThan(25);
    // Amber can disappear before the native/library interruption notification.
    await page.evaluate(() => { fixture.appending = false; });
    await page.clock.runFor(10000); // Consume the genuinely fresh append still queued at the preceding sample.
    const missing = await page.evaluate(() => reserveView.estimate('amber'));
    expect(missing.available).toBe(false); expect(missing.supportedGap).toBe(true);
    expect(missing.continuity).toBe(before.continuity);
    await page.evaluate(kind => {
      reserveView.interrupt(kind === 'buffered' ? 'retry' : 'buffer-reset');
      fixture.modelReserve = fixture.reserve - 2;
      fixture.modelMedia = fixture.time; fixture.modelAt = performance.now();
      if (kind !== 'buffered') {
        fixture.paused = true; aud.dispatchEvent(new Event('pause'));
        fixture.source = 'data:startup-placeholder'; fixture.modelMedia = 0;
        aud.dispatchEvent(new Event('emptied'));
        fixture.rate = 1; aud.dispatchEvent(new Event('ratechange')); // Browser default on loading a new clock.
        if (kind === 'loading replacements') fixture.backend = '';
        streamPlayer = { state: 'playing', get playbackMethod() { return fixture.backend; } };
        if (kind === 'loading replacements') reserveView.interrupt('buffer-reset'); // Permission not consumed yet.
        aud.dispatchEvent(new Event('loadstart'));
      }
    }, kind);
    await page.clock.runFor(30000);
    const loading = await page.evaluate(() => reserveView.estimate('amber'));
    expect(loading.available).toBe(false);
    expect(loading.continuity).toBe(before.continuity);
    if (kind === 'loading replacements') {
      await page.evaluate(() => {
        reserveView.interrupt('buffer-reset'); // Sampler has now admitted the failed loading player.
        aud.dispatchEvent(new Event('emptied'));
        streamPlayer = { state: 'playing', get playbackMethod() { return fixture.backend; } };
        aud.dispatchEvent(new Event('loadstart'));
      });
      await page.clock.runFor(15000);
      const retry = await page.evaluate(() => reserveView.estimate());
      expect(retry.available).toBe(false); expect(retry.supportedGap).toBe(true);
      expect(retry.continuity).toBe(before.continuity);
      expect(retry.interruption.ageSeconds).toBeGreaterThan(40); // Replacements cannot slide the gap start.
    }
    await page.evaluate(kind => {
      fixture.modelReserve = kind === 'loading replacements' ? 170 : 27;
      fixture.modelMedia = kind === 'buffered' ? fixture.time : 2;
      fixture.modelAt = performance.now(); fixture.rate = .9995;
      fixture.recovery = { enabled: true, mode: 'recovery', baselinePpm: 0, reference: 30, entryThreshold: 28 };
      reserveView.rateChange(); aud.dispatchEvent(new Event('ratechange'));
      fixture.backend = 'mediasource';
      fixture.source = kind === 'buffered' ? fixture.source : 'blob:replacement';
      fixture.paused = false; fixture.appending = true;
      aud.dispatchEvent(new Event('playing'));
    }, kind);
    await page.clock.runFor(60000);
    const quarantine = await page.evaluate(() => reserveView.estimate('amber'));
    expect(quarantine.available).toBe(false); expect(quarantine.supportedGap).toBe(true);
    expect(quarantine.continuity).toBe(before.continuity);
    // Seven minutes from resumption includes overlapping readiness/startup,
    // the 270s confirmation hold and one fresh confirmed minute.
    await page.clock.runFor(360000);
    const resumed = await page.evaluate(() => reserveView.estimate('amber'));
    expect(resumed.available).toBe(true); expect(resumed.continuity).toBe(before.continuity);
    expect(resumed.observedMinutes).toBeGreaterThan(before.observedMinutes);
    expect(Math.abs(resumed.remainingCorrectionPpm - nominal)).toBeLessThan(25);
    expect(resumed.secondsPerHour).toBeGreaterThan(0);
    expect(resumed.mediaSecondsPerSecond).toBeCloseTo(.9995, 6);
    const correction = await page.locator('.reserve-correction').getAttribute('d');
    expect(correction.match(/M/g).length).toBeGreaterThanOrEqual(2); // Retain the old trace, never join across the gap.
    if (kind === 'reset' && nominal === -200) {
      await page.clock.runFor(120000);
      await page.setViewportSize({ width: 1000, height: 600 });
      await page.selectOption('#reserveHistory', '1');
      await page.selectOption('#reserveScale', 'auto');
      await page.locator('#reserveView').screenshot({ path: testInfo.outputPath('retained-reset-resumed.png') });
    }
    // Unannounced replacement is not the same as an owned reset.
    await page.evaluate(() => { streamPlayer = { state: 'playing', playbackMethod: 'mediasource' }; });
    await page.clock.runFor(5000);
    const unrelated = await page.evaluate(() => reserveView.estimate('amber'));
    expect(unrelated.available).toBe(false); expect(unrelated.continuity).not.toBe(before.continuity);
  });
}

for (const fault of ['missing', 'frozen', 'retry', 'replacement', 'loading replacement']) {
  test(`retained resumption discards candidate input after ${fault} during readiness`, async ({ page }) => {
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await page.evaluate(() => {
      fixture.rate = 1;
      Object.defineProperty(fixture, 'time', { get: () => fixture.frozen ?? 100 + performance.now() / 1000 });
      Object.defineProperty(fixture, 'ranges', { get: () => fixture.missing ? []
        : [[0, fixture.time + 30 - performance.now() / 5000000]] });
    });
    await page.clock.runFor(1800000);
    const before = await page.evaluate(() => reserveView.estimate());
    expect(before.available).toBe(true);
    await page.evaluate(() => reserveView.interrupt('buffer-reset'));
    await page.clock.runFor(35000); // Candidate input exists, but ownership is not released.
    await page.evaluate(fault => {
      if (fault === 'missing') fixture.missing = true;
      if (fault === 'frozen') fixture.frozen = fixture.time;
      if (fault === 'retry') reserveView.interrupt('retry');
      if (fault === 'replacement') {
        fixture.source = 'blob:late-owned-replacement';
        streamPlayer = { state: 'playing', playbackMethod: 'mediasource' };
        fixture.frozen = fixture.time;
      }
      if (fault === 'loading replacement') {
        fixture.backend = '';
        reserveView.interrupt('buffer-reset');
        fixture.paused = true; aud.dispatchEvent(new Event('pause'));
        fixture.source = 'data:placeholder'; aud.dispatchEvent(new Event('emptied'));
        streamPlayer = { state: 'playing', get playbackMethod() { return fixture.backend; } };
        aud.dispatchEvent(new Event('loadstart'));
      }
    }, fault);
    await page.clock.runFor(15000);
    const interrupted = await page.evaluate(() => reserveView.estimate());
    expect(interrupted.available).toBe(false);
    expect(interrupted.supportedGap).toBe(true);
    expect(interrupted.continuity).toBe(before.continuity);
    await page.evaluate(() => {
      fixture.missing = false; delete fixture.frozen;
      fixture.backend = 'mediasource'; fixture.paused = false;
      if (fixture.source === 'data:placeholder') fixture.source = 'blob:resumed';
    });
    await page.clock.runFor(240000);
    // Failed priming cannot turn into confirmed fresh support four minutes later.
    expect((await page.evaluate(() => reserveView.estimate())).available).toBe(false);
    await page.clock.runFor(180000);
    const resumed = await page.evaluate(() => reserveView.estimate());
    expect(resumed.available).toBe(true);
    expect(resumed.continuity).toBe(before.continuity);
    expect(resumed.remainingCorrectionPpm).toBeCloseTo(-200, 3);
  });
}

for (const fault of ['no gap', 'unnamed gap', 'user pause', 'seek', 'station', 'unowned player', 'unsupported backend', 'retry']) {
  test(`loading replacement retention still rejects ${fault}`, async ({ page }) => {
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await page.evaluate(() => {
      fixture.rate = 1;
      Object.defineProperty(fixture, 'time', { get: () => 100 + performance.now() / 1000 });
      Object.defineProperty(fixture, 'ranges', { get: () => [[0, fixture.time + 30 - performance.now() / 5000000]] });
    });
    await page.clock.runFor(1800000);
    const before = await page.evaluate(() => reserveView.estimate());
    expect(before.available).toBe(true);
    if (fault === 'unnamed gap') {
      await page.evaluate(() => { fixture.autoAppends = false; });
      await page.clock.runFor(20000);
    } else if (fault !== 'no gap') {
      await page.evaluate(() => {
        reserveView.interrupt('buffer-reset');
        streamPlayer = { state: 'playing', get playbackMethod() { return fixture.backend; } };
      });
      await page.clock.runFor(5000); // Consume the initial allowPlayer permission.
    }
    await page.evaluate(fault => {
      fixture.backend = '';
      if (fault === 'user pause') state.userPausedStream = true;
      if (fault === 'seek') aud.seeking = true;
      if (fault === 'station') state.streamUrl = 'https://example.invalid/other';
      if (fault === 'unowned player') streamPlayer = { state: 'loading', playbackMethod: '' };
      if (fault === 'unsupported backend') fixture.backend = 'webaudio';
      reserveView.interrupt(fault === 'retry' ? 'retry' : 'buffer-reset');
    }, fault);
    const rejected = await page.evaluate(() => reserveView.estimate());
    expect(rejected.available).toBe(false);
    expect(rejected.supportedGap).toBe(false);
    expect(rejected.continuity).not.toBe(before.continuity);
  });
}

test('unclassified missing-input retention expires after two minutes without a sliding deadline', async ({ page }) => {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.evaluate(() => {
    fixture.rate = 1;
    Object.defineProperty(fixture, 'time', { get: () => 100 + performance.now() / 1000 });
    Object.defineProperty(fixture, 'ranges', { get: () => fixture.missing ? [] : [[0, fixture.time + 20 - performance.now() / 1e6]] });
  });
  await page.clock.runFor(1800000);
  const before = await page.evaluate(() => reserveView.estimate());
  expect(before.available).toBe(true);
  await page.evaluate(() => { fixture.missing = true; });
  await page.clock.runFor(80000);
  expect((await page.evaluate(() => reserveView.estimate())).supportedGap).toBe(true);
  await page.evaluate(() => { fixture.missing = false; });
  // Resumption excludes startup's 60s, confirms a fresh minute and holds 270s,
  // plus the sampler's two advancing observations before admitting the return.
  await page.clock.runFor(400000);
  const returned = await page.evaluate(() => reserveView.estimate());
  expect(returned.available, JSON.stringify(returned)).toBe(true); expect(returned.continuity).toBe(before.continuity);
  expect(returned.nominalRate).toBeCloseTo(.999, 8);
  await page.evaluate(() => { fixture.missing = true; });
  await page.clock.runFor(5000);
  const first = await page.evaluate(() => reserveView.estimate());
  await page.clock.runFor(120000 - first.interruption.ageSeconds * 1000);
  const boundary = await page.evaluate(() => reserveView.estimate());
  expect(boundary.available).toBe(false); expect(boundary.supportedGap).toBe(true);
  expect(boundary.continuity).toBe(before.continuity);
  await page.clock.runFor(5000);
  const expired = await page.evaluate(() => reserveView.estimate());
  expect(expired.available).toBe(false); expect(expired.supportedGap).toBe(false);
  expect(expired.continuity).not.toBe(before.continuity);
});

test('joint history preserves a mature estimate through a level step and a known recovery rate', async ({ page }, testInfo) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 1000, height: 600 });
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.selectOption('#reserveHistory', '3');
  await page.selectOption('#reserveScale', '36');
  await page.evaluate(() => {
    const frame = document.createElement('div'); frame.id = 'jointFrame'; frame.style.padding = '12px';
    document.body.append(frame); frame.append(document.getElementById('reserveView'));
    fixture.rate = 1; fixture.modelMedia = 100; fixture.modelAt = 0; fixture.level = 0;
    Object.defineProperty(fixture, 'time', { get: () => fixture.modelMedia + (performance.now() - fixture.modelAt) / 1000 * fixture.rate });
    Object.defineProperty(fixture, 'ranges', { get: () => {
      const t = performance.now() / 1000;
      return [[0, 130 + .9998 * t + .2 * Math.sin(2 * Math.PI * t / 625) + fixture.level]];
    } });
  });
  await page.clock.runFor(7200000);
  const before = await page.evaluate(() => reserveView.estimate());
  expect(before.available).toBe(true);
  expect(before.observedMinutes).toBeGreaterThan(110);
  expect(Math.abs((before.nominalRate - 1) * 1e6 + 200)).toBeLessThan(25);
  await page.locator('#jointFrame').screenshot({ path: testInfo.outputPath('joint-baseline.png') });
  await page.evaluate(() => { fixture.level -= 2; });
  await page.clock.runFor(270000);
  const gap = await page.evaluate(() => reserveView.estimate());
  expect(gap.available).toBe(false); expect(gap.supportedGap).toBe(true);
  expect(gap.continuity).toBe(before.continuity);
  await expect(page.locator('#reserveBalance')).toContainText('(previous)');
  await page.locator('#jointFrame').screenshot({ path: testInfo.outputPath('joint-supported-gap.png') });
  await page.clock.runFor(180000);
  const resumed = await page.evaluate(() => reserveView.estimate());
  expect(resumed.available).toBe(true); expect(resumed.continuity).toBe(before.continuity);
  expect(resumed.observedMinutes).toBeGreaterThan(before.observedMinutes);
  expect(resumed.sectionCount).toBe(2);
  await page.evaluate(() => {
    fixture.modelMedia = fixture.time; fixture.modelAt = performance.now(); fixture.rate = .9995;
    fixture.recovery = { enabled: true, mode: 'recovery', baselinePpm: 0, reference: 30, entryThreshold: 28 };
    reserveView.rateChange(); aud.dispatchEvent(new Event('ratechange'));
  });
  await page.clock.runFor(600000);
  const recovery = await page.evaluate(() => reserveView.estimate());
  expect(recovery.available).toBe(true); expect(recovery.continuity).toBe(before.continuity);
  expect(Math.abs(recovery.remainingCorrectionPpm + 200)).toBeLessThan(25);
  expect(recovery.secondsPerHour).toBeGreaterThan(0);
  await page.locator('#jointFrame').screenshot({ path: testInfo.outputPath('joint-recovery.png') });
  await page.getByRole('button', { name: 'Reserve information', exact: true }).click();
  await expect(page.locator('#reserveEstimateStatus')).toContainText('joint slope with separate section levels');
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('#jointFrame').screenshot({ path: testInfo.outputPath('joint-info-narrow.png') });
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.locator('#reserveInfo')).toBeHidden();
});

test('amber estimates retain step and impulse safeguards without a filtered display trace and stay passive', async ({ page }, testInfo) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 1000, height: 560 });
  await page.evaluate(() => {
    const frame = document.createElement('div'); frame.id = 'analysisFrame'; frame.style.padding = '12px';
    const panel = document.getElementById('reserveView'); panel.before(frame); frame.append(panel);
  });
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.selectOption('#reserveHistory', '1');
  await page.selectOption('#reserveScale', '24');
  await page.evaluate(() => {
    fixture.autoAppends = false;
    fixture.rate = 1; fixture.appends = true;
    Object.defineProperty(fixture, 'time', { get: () => 100 + performance.now() / 1000 });
    Object.defineProperty(fixture, 'ranges', { get: () => {
      const t = performance.now() / 1000;
      return [[0, fixture.time + 12.2 + .5 * Math.sin(t / 9)]];
    } });
    setInterval(() => {
      if (!fixture.appends) return;
      const ms = performance.now(), t = ms / 1000;
      aud.dispatchEvent(new CustomEvent('reserveappend', { detail: {
        source: fixture.source, ms, media: fixture.time, rate: fixture.rate, completionMs: 1,
        reserve: 12 - t * .00018 + (t >= 1320 ? -2 : 0)
          - (t >= 900 && t < 920 ? 3 : 0) + (t >= 2100 && t < 2105 ? 6 : 0)
      } }));
    }, 1000);
  });
  await page.clock.runFor(1290000);
  await expect(page.locator('#reserveSlope')).toHaveText('−0.648 s/h');
  await expect(page.locator('#reserveBalance')).toHaveText('−180.0 ppm');
  await expect(page.locator('.reserve-legend input[type="checkbox"]')).toHaveCount(4);
  await expect(page.getByRole('checkbox', { name: 'Filtered sections' })).toHaveCount(0);
  await expect(page.locator('.reserve-filtered')).toHaveCount(0);
  // The returning dip did not reset ten-minute qualification or the surviving section.
  expect((await page.evaluate(() => reserveView.estimate())).observedMinutes).toBeGreaterThan(15);
  if (testInfo.project.name === 'chromium') {
    await page.selectOption('#reserveHistory', '0.25');
    await page.locator('#analysisFrame').screenshot({ path: '.amp/in/artifacts/reserve-impulse-clean.png' });
    await page.selectOption('#reserveHistory', '1');
  }
  await page.clock.runFor(300000);
  await expect(page.locator('#reserveBalance')).toContainText('(previous)');
  await expect(page.locator('#reserveEstimateStatus')).toContainText('Discontinuity');
  await page.clock.runFor(1800000);
  // Unlike broad endpoint means, the joint fit also sees the retained isolated
  // positive excursion in the middle. It can perturb the value, not split it.
  expect(Math.abs((await page.evaluate(() => reserveView.estimate())).remainingCorrectionPpm + 180)).toBeLessThan(25);
  await expect(page.locator('#reserveBalance')).not.toContainText('(previous)');
  if (testInfo.project.name === 'chromium') {
    await page.locator('#analysisFrame').screenshot({ path: '.amp/in/artifacts/reserve-impulse-sections.png' });
    await page.setViewportSize({ width: 390, height: 650 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.locator('#analysisFrame').screenshot({ path: '.amp/in/artifacts/reserve-impulse-sections-narrow.png' });
  }
  await page.evaluate(() => { fixture.appends = false; });
  await page.clock.runFor(10000);
  expect(await page.evaluate(() => reserveView.estimate().available)).toBe(false);
  await expect(page.locator('#reserveEstimateStatus')).toContainText('fresh pre-append');
  expect(await page.evaluate(() => ({ rate: fixture.rate, paused: fixture.paused }))).toEqual({ rate: 1, paused: false });
  await page.evaluate(() => { fixture.appends = true; reserveView.interrupt(); });
  await page.clock.runFor(60000);
  expect(await page.evaluate(() => reserveView.estimate().available)).toBe(false);
});
