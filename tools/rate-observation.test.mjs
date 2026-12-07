import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const code = await fs.readFile(new URL('../rate-observation.js', import.meta.url), 'utf8');
const HOUR = 3600000;
function harness({ hostname = 'm.4st.uk', protocol = 'https:', responses = [204], startHour = 0 } = {}) {
  let now = 0, media = 1;
  const requests = [], control = { actual: .9998, recovery: { enabled: true, mode: 'baseline', baselinePpm: -200 } };
  const preference = { enabled: true };
  const context = vm.createContext({ URL, location: { hostname, protocol, href: `${protocol}//${hostname}/` },
    Date: class extends Date { constructor() { super(Date.UTC(2026, 11, 6) + startHour * HOUR + now); } },
    document: { querySelector: () => ({ src: 'https://m.4st.uk/asset.js?v=abc123' }) },
    storage: { getBool: () => preference.enabled },
    streamRateControl: { status: () => control },
    fetch(url, options) { requests.push({ url, ...options, packet: JSON.parse(options.body) });
      const response = responses[Math.min(requests.length - 1, responses.length - 1)];
      if (response instanceof Error) return Promise.reject(response);
      return typeof response === 'number' ? Promise.resolve({ status: response }) : response; } });
  vm.runInContext(code, context);
  const settings = { station: 'https://private.invalid/my-secret-stream', eligible: true,
    progressing: true, available: true, reserve: 23.987, low: 22.234, ppm: -190.2 };
  function tick(ms = 5000, changes = {}) {
    Object.assign(settings, changes); now += ms;
    if (settings.progressing) media += ms / 1000 * control.actual;
    context.selected = settings.station;
    context.row = { ms: now, media, eligible: settings.eligible, rate: (control.actual - 1) * 1e6,
      reserve: settings.reserve, appendReserve: settings.low };
    context.estimate = { available: settings.available, nominalRate: 1 + settings.ppm / 1e6,
      windowMinutes: 240, observedMinutes: 218.9 };
    vm.runInContext('rateObservationReports.observe(selected, row, estimate)', context);
  }
  tick(0);
  return { requests, control, preference, tick, run(ms, changes = {}) {
    for (let elapsed = 0; elapsed < ms; elapsed += 5000) tick(5000, changes);
  } };
}

test('one fresh twelve-hour report is rounded, anonymous and independent of actual recovery rate', () => {
  const h = harness(); h.control.actual = .9993; h.control.recovery.mode = 'recovery';
  h.run(12 * HOUR - 5000); assert.equal(h.requests.length, 0);
  h.tick(); assert.equal(h.requests.length, 1);
  const request = h.requests[0];
  assert.equal(request.url, '/rate-observation.php');
  assert.equal(request.credentials, 'omit'); assert.equal(request.referrerPolicy, 'no-referrer');
  assert.deepEqual(request.packet, { schemaVersion: 1, reason: 'baseline', build: 'abc123.abc123.abc123.abc123',
    playbackSeconds: 43200, reserveLowSeconds: 22.2, currentReserveSeconds: 24,
    correctionPpm: -200, actualCorrectionPpm: -700, rateImbalancePpm: -190,
    recovery: 'recovery', windowMinutes: 240, observedMinutes: 218 });
  assert.ok(!request.body.includes('private.invalid'));
  h.run(48 * HOUR); assert.equal(h.requests.length, 1); // Baseline already reported this outlier.
});

test('pauses, frozen clocks, delayed sampling and station changes do not earn playback time', () => {
  const h = harness();
  h.run(6 * HOUR); h.run(HOUR, { eligible: false }); h.tick(5000, { eligible: true });
  h.run(HOUR, { progressing: false }); h.tick(5000, { progressing: true });
  h.tick(2 * HOUR); // A blocked main thread/sleep is not two hours of observed playback.
  h.run(6 * HOUR - 10000); assert.equal(h.requests.length, 0);
  h.tick(); assert.equal(h.requests.length, 1);
  const other = harness(); other.run(11 * HOUR);
  other.tick(5000, { station: 'https://other.invalid/radio' });
  other.run(HOUR); assert.equal(other.requests.length, 0);
  other.run(11 * HOUR); assert.equal(other.requests.length, 1);
  other.tick(5000, { station: null }); other.run(24 * HOUR);
  assert.equal(other.requests.length, 1);
});

test('unavailable evidence delays the baseline and cannot confirm an outlier', async () => {
  const h = harness(); h.run(13 * HOUR, { available: false });
  assert.equal(h.requests.length, 0);
  h.tick(5000, { available: true, ppm: 0 }); assert.equal(h.requests.length, 1);
  await delay(0);
  h.run(12 * HOUR);
  h.run(25 * 60000, { low: 201 }); h.run(10 * 60000, { available: false });
  h.run(30 * 60000, { available: true }); assert.equal(h.requests.length, 1);
  h.tick(); assert.equal(h.requests.length, 2);
});

test('outliers use low reserve and absolute imbalance, with strict thresholds, persistence and cooldown', async () => {
  for (const outlier of [{ low: 200.1 }, { ppm: 101 }, { ppm: -101 }]) {
    const h = harness(); h.run(12 * HOUR, { ppm: 0 });
    await delay(0);
    h.run(HOUR, { low: 200, reserve: 250, ppm: -100 }); // Current reserve alone is not an outlier.
    assert.equal(h.requests.length, 1);
    h.run(10 * HOUR, { low: 22, ...outlier }); assert.equal(h.requests.length, 1);
    h.run(HOUR); assert.equal(h.requests.length, 2);
    assert.equal(h.requests[1].packet.reason, 'outlier');
    await delay(0);
    h.run(24 * HOUR); assert.equal(h.requests.length, 2);
    h.tick(5000, { low: 22, ppm: 0 });
    h.run(30 * 60000, outlier); assert.equal(h.requests.length, 2);
    h.tick(); assert.equal(h.requests.length, 3);
  }
});

test('reload starts over and non-app hosts never send', () => {
  const reloaded = harness(); reloaded.run(HOUR); assert.equal(reloaded.requests.length, 0);
  for (const options of [{ hostname: 'localhost' }, { hostname: 'm.4st.uk.evil.invalid' }, { protocol: 'http:' }]) {
    const blocked = harness(options); blocked.run(13 * HOUR); assert.equal(blocked.requests.length, 0);
  }
});

test('temporary failures retry the identical anonymous observation once after thirty minutes', async () => {
  for (const failure of [503, 500, 599, new Error('offline')]) {
    const h = harness({ responses: [failure, 204] });
    h.run(12 * HOUR); await delay(0);
    h.run(HOUR / 2 - 5000, { low: 400, ppm: 250, available: false });
    assert.equal(h.requests.length, 1);
    h.tick(); assert.equal(h.requests.length, 2);
    assert.equal(h.requests[1].body, h.requests[0].body);
    assert.equal(h.requests[1].credentials, 'omit');
    assert.equal(h.requests[1].referrerPolicy, 'no-referrer');
    await delay(0);
    h.run(3 * HOUR); assert.equal(h.requests.length, 2);
    assert.equal(h.control.actual, .9998);
    assert.equal(h.control.recovery.baselinePpm, -200);
  }
});

test('success and non-server responses never retry; a failed retry is final', async () => {
  for (const status of [204, 200, 400, 422, 429, 404]) {
    const h = harness({ responses: [status] }); h.run(12 * HOUR); await delay(0);
    h.run(3 * HOUR); assert.equal(h.requests.length, 1, String(status));
  }
  for (const failure of [503, new Error('offline')]) {
    const h = harness({ responses: [failure] }); h.run(12 * HOUR); await delay(0);
    h.run(HOUR / 2); await delay(0);
    h.run(36 * HOUR); assert.equal(h.requests.length, 2);
  }
});

test('retries require progressing playback and expire after two hours, including sampling gaps', async () => {
  for (const pause of [{ eligible: false }, { progressing: false }]) {
    const h = harness({ responses: [503, 204] }); h.run(12 * HOUR); await delay(0);
    h.run(HOUR, pause); assert.equal(h.requests.length, 1);
    h.tick(5000, { eligible: true, progressing: true }); h.tick();
    assert.equal(h.requests.length, 2);
  }
  const boundary = harness({ responses: [503, 204] }); boundary.run(12 * HOUR); await delay(0);
  boundary.run(2 * HOUR - 5000, { progressing: false });
  boundary.tick(5000, { progressing: true }); assert.equal(boundary.requests.length, 2);
  for (const gap of [false, true]) {
    const h = harness({ responses: [503, 204] }); h.run(12 * HOUR); await delay(0);
    if (gap) h.tick(2 * HOUR + 5000);
    else h.run(2 * HOUR + 5000, { eligible: false });
    h.tick(5000, { eligible: true }); h.tick(); h.run(HOUR);
    assert.equal(h.requests.length, 1);
  }
});

test('station changes and opt-out cancel pending retries, even with late failure responses', async () => {
  for (const late of [false, true]) for (const cancel of ['station', 'preference']) {
    let resolve;
    const response = late ? new Promise(done => { resolve = done; }) : 503;
    const h = harness({ responses: [response] }); h.run(12 * HOUR); await delay(0);
    if (cancel === 'station') h.tick(5000, { station: 'https://other.invalid/radio' });
    else { h.preference.enabled = false; h.tick(); h.preference.enabled = true; }
    if (late) { resolve({ status: 503 }); await delay(0); }
    h.run(3 * HOUR); assert.equal(h.requests.length, 1);
  }
});

test('requests never overlap, even when station changes or expiry discard the original observation', async () => {
  let resolve;
  const h = harness({ responses: [new Promise(done => { resolve = done; }), 204] });
  h.run(12 * HOUR); h.tick(5000, { station: 'https://other.invalid/radio' });
  h.run(13 * HOUR); assert.equal(h.requests.length, 1);
  resolve({ status: 503 }); await delay(0);
  h.tick(); assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].packet.reason, 'baseline');
});

test('retries count against the UTC daily budget and start the next twelve-hour cooldown', async () => {
  const h = harness({ responses: [503, 204, 503, 204] });
  h.run(12 * HOUR, { ppm: 0 }); await delay(0);
  h.run(HOUR / 2); await delay(0); assert.equal(h.requests.length, 2);
  h.run(11.5 * HOUR, { low: 250 }); // Midnight: new day, but only 11.5 hours since retry.
  assert.equal(h.requests.length, 2);
  h.run(HOUR / 2 - 5000); assert.equal(h.requests.length, 2);
  h.tick(); assert.equal(h.requests.length, 3); await delay(0);
  h.run(HOUR / 2); assert.equal(h.requests.length, 4); await delay(0);
  h.tick(5000, { low: 22 }); h.run(12 * HOUR, { low: 250 });
  assert.equal(h.requests.length, 4); // Two attempts already consumed on this UTC day.
  h.run(11 * HOUR); assert.equal(h.requests.length, 5);
});

test('a retry cannot exceed the daily budget, but can use the next UTC day within its lifetime', async () => {
  const full = harness({ responses: [204, 503, 204], startHour: 12 });
  full.run(12 * HOUR, { ppm: 0 }); await delay(0); // First attempt at midnight.
  full.run(12 * HOUR, { low: 250 }); await delay(0); // Second at midday.
  assert.equal(full.requests.length, 2);
  full.run(3 * HOUR); assert.equal(full.requests.length, 2);
  const midnight = harness({ responses: [503, 204], startHour: 11 + 50 / 60 });
  midnight.run(12 * HOUR); await delay(0); // First attempt at 23:50 UTC.
  midnight.run(HOUR / 2); assert.equal(midnight.requests.length, 2); await delay(0);
  midnight.run(3 * HOUR); assert.equal(midnight.requests.length, 2);
});

test('the existing automatic-reporting opt-out also blocks sparse rate reports', () => {
  const h = harness(); h.preference.enabled = false;
  h.run(13 * HOUR); assert.equal(h.requests.length, 0);
  h.preference.enabled = true; h.tick(); assert.equal(h.requests.length, 1);
  h.preference.enabled = false;
  h.run(13 * HOUR, { low: 250 }); assert.equal(h.requests.length, 1);
});

const php = process.env.PHP_BINARY || 'php';
test('PHP endpoint validates, stores only the schema privately, expires old days and bounds disk use', {
  skip: spawnSync(php, ['-v']).status !== 0 ? 'Set PHP_BINARY or install PHP CLI for endpoint checks.' : false
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rate-observation-test-'));
  const publicRoot = path.join(root, 'public'); await fs.mkdir(publicRoot);
  await fs.copyFile(new URL('../rate-observation.php', import.meta.url), path.join(publicRoot, 'rate-observation.php'));
  const socket = net.createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
  const server = spawn(php, ['-n', '-S', `127.0.0.1:${port}`, '-t', publicRoot], { stdio: 'ignore' });
  t.after(async () => { const exited = once(server, 'exit'); server.kill(); await exited;
    await fs.rm(root, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${port}/rate-observation.php`;
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { assert.equal((await fetch(url)).status, 405); ready = true; break; } catch { await delay(20); }
  }
  assert.ok(ready, 'PHP server did not start');
  const packet = { schemaVersion: 1, reason: 'baseline', build: 'abc.123.def.456', playbackSeconds: 43200,
    reserveLowSeconds: 25.2, currentReserveSeconds: 26.1, correctionPpm: -200,
    actualCorrectionPpm: -700, rateImbalancePpm: -230, recovery: 'recovery', windowMinutes: 240, observedMinutes: 218 };
  const post = body => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json',
    Cookie: 'private=secret', 'X-Forwarded-For': '192.0.2.123' }, body: JSON.stringify(body) });
  for (const change of [{ nick: 'do-not-store' }, { playbackSeconds: 43199 }, { correctionPpm: '-200' },
    { currentReserveSeconds: null }, { windowMinutes: 60 }, { observedMinutes: 241 },
    { build: '../../private' }, { reason: 'fault' }, { recovery: 'arbitrary' }, { rateImbalancePpm: Infinity }]) {
    assert.equal((await post({ ...packet, ...change })).status, 422, JSON.stringify(change));
  }
  const missing = { ...packet }; delete missing.build;
  assert.equal((await post(missing)).status, 422);
  assert.equal((await post({ junk: 'x'.repeat(2048) })).status, 413);
  assert.deepEqual(await fs.readdir(root), ['public']); // Invalid requests never create storage.
  await fs.mkdir(path.join(publicRoot, 'nested'));
  await fs.copyFile(new URL('../rate-observation.php', import.meta.url), path.join(publicRoot, 'nested', 'rate-observation.php'));
  assert.equal((await fetch(url.replace('/rate-observation.php', '/nested/rate-observation.php'), {
    method: 'POST', body: JSON.stringify(packet)
  })).status, 503); // A nested app must not put its sibling log inside the public document root.
  assert.equal((await post(packet)).status, 204);
  const directory = path.join(root, (await fs.readdir(root)).find(name => name.startsWith('rate-observations-')));
  const filename = (await fs.readdir(directory))[0], log = path.join(directory, filename);
  const stored = JSON.parse((await fs.readFile(log, 'utf8')).trim());
  const { receivedAt, ...fields } = stored; assert.ok(Number.isFinite(Date.parse(receivedAt)));
  assert.deepEqual(fields, packet);
  assert.equal((await fs.stat(directory)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(log)).mode & 0o777, 0o600);
  assert.equal((await fetch(`http://127.0.0.1:${port}/${path.basename(directory)}/${filename}`)).status, 404);
  await fs.writeFile(path.join(directory, '2000-01-01.jsonl'), 'old');
  assert.equal((await post({ ...packet, reason: 'outlier' })).status, 204);
  assert.ok(!(await fs.readdir(directory)).includes('2000-01-01.jsonl'));
  await fs.truncate(log, 1048570);
  assert.equal((await post(packet)).status, 503);
  assert.equal((await fs.stat(log)).size, 1048570);
});
