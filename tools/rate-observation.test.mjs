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
function harness({ hostname = 'm.4st.uk', protocol = 'https:', failure = false } = {}) {
  let now = 0, media = 1;
  const requests = [], control = { actual: .9998, recovery: { enabled: true, mode: 'baseline', baselinePpm: -200 } };
  const preference = { enabled: true };
  const context = vm.createContext({ URL, location: { hostname, protocol, href: `${protocol}//${hostname}/` },
    Date: class extends Date { constructor() { super(Date.UTC(2026, 11, 6) + now); } },
    document: { querySelector: () => ({ src: 'https://m.4st.uk/asset.js?v=abc123' }) },
    storage: { getBool: () => preference.enabled },
    streamRateControl: { status: () => control },
    fetch(url, options) { requests.push({ url, ...options, packet: JSON.parse(options.body) });
      return failure ? Promise.reject(new Error('offline')) : Promise.resolve({ status: 204 }); } });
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

test('unavailable evidence delays the baseline and cannot confirm an outlier', () => {
  const h = harness(); h.run(13 * HOUR, { available: false });
  assert.equal(h.requests.length, 0);
  h.tick(5000, { available: true, ppm: 0 }); assert.equal(h.requests.length, 1);
  h.run(12 * HOUR);
  h.run(25 * 60000, { low: 201 }); h.run(10 * 60000, { available: false });
  h.run(30 * 60000, { available: true }); assert.equal(h.requests.length, 1);
  h.tick(); assert.equal(h.requests.length, 2);
});

test('outliers use low reserve and absolute imbalance, with strict thresholds, persistence and cooldown', () => {
  for (const outlier of [{ low: 200.1 }, { ppm: 101 }, { ppm: -101 }]) {
    const h = harness(); h.run(12 * HOUR, { ppm: 0 });
    h.run(HOUR, { low: 200, reserve: 250, ppm: -100 }); // Current reserve alone is not an outlier.
    assert.equal(h.requests.length, 1);
    h.run(10 * HOUR, { low: 22, ...outlier }); assert.equal(h.requests.length, 1);
    h.run(HOUR); assert.equal(h.requests.length, 2);
    assert.equal(h.requests[1].packet.reason, 'outlier');
    h.run(24 * HOUR); assert.equal(h.requests.length, 2);
    h.tick(5000, { low: 22, ppm: 0 });
    h.run(30 * 60000, outlier); assert.equal(h.requests.length, 2);
    h.tick(); assert.equal(h.requests.length, 3);
  }
});

test('failed delivery is not retried, reload starts over, and non-app hosts never send', async () => {
  const h = harness({ failure: true }); h.run(36 * HOUR);
  await delay(0); assert.equal(h.requests.length, 1);
  const reloaded = harness(); reloaded.run(HOUR); assert.equal(reloaded.requests.length, 0);
  for (const options of [{ hostname: 'localhost' }, { hostname: 'm.4st.uk.evil.invalid' }, { protocol: 'http:' }]) {
    const blocked = harness(options); blocked.run(13 * HOUR); assert.equal(blocked.requests.length, 0);
  }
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
