import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inventory, networkAllowed, options, plan, reserveAt, summarize } from './survey.mjs';

// These tests import the tool but never call main(), launch Chromium, load an
// audio sink, contact a proxy, or read a real browser's profile/storage.
test('execution is opt-in, bounded and requires a new output path', () => {
  const defaults = options([]);
  assert.equal(defaults.run, false);
  assert.deepEqual(defaults.thresholds, [3, 5]);
  assert.equal(defaults.limit, 5);
  assert.throws(() => options(['--run']), /output/);
  assert.throws(() => options(['--rnu']), /Unknown/);
  assert.throws(() => options(['--thresholds', '3,NaN']), /Thresholds/);
  assert.throws(() => options(['--thresholds', '3,']), /Thresholds/);
  assert.throws(() => options(['--timeout', '10', '--observe', '5']), /Timeout/);
  assert.throws(() => options(['--repeats', '1.5']), /repeats/);
  assert.throws(() => options(['--limit', '0']), /limit/);
  assert.throws(() => options(['--gap', '-1']), /gap/);
  assert.equal(options(['--all']).limit, Infinity);
  assert.equal(options(['--gap', '0']).gap, 0);
});

test('inventory deduplicates aliases and protects endurance URLs even under a different name', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'startup-survey-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const save = (file, streams) => writeFile(join(dir, file), JSON.stringify({ streams }));
  await save('One.streams', [
    { name: 'Sleepbot', m3u: 'http://sleepbot.com/ambience/cgi/listen.m3u' },
    { name: 'Jungletrain', m3u: 'https://playlist.example/jt.m3u' },
    { name: 'Alias', m3u: 'http://88.208.218.19:9106/stream' },
    { name: 'Other Live365', m3u: 'https://streaming.live365.com/a12345' }
  ]);
  await save('Two.streams', [
    { name: 'Duplicate Sleepbot', m3u: 'http://sleepbot.com/ambience/cgi/listen.m3u' },
    { name: 'Anonymous alias', m3u: 'https://playlist.example/jt.m3u' },
    { name: 'Jazz', m3u: 'https://radio.example/jazz.mp3' },
    { name: 'Unknown', m3u: 'http://178.128.128.44:8096/seb' }
  ]);
  const stations = await inventory(dir);
  assert.equal(stations.length, 6);
  assert.equal(stations[0].entries.length, 2);
  const selected = plan(stations, options(['--all', '--repeats', '2']));
  assert.deepEqual(selected.selected.map(s => s.entries[0].name), ['Sleepbot', 'Jazz']);
  assert.equal(selected.protected, 4);
  assert.equal(selected.attempts, 8);
  assert.equal(plan(stations, options(['--all', '--include-protected'])).selected.length, 6);
  const one = plan(stations, options(['--match', 'two.streams', '--limit', '1']));
  assert.equal(one.selected[0].entries[0].name, 'Sleepbot');
  assert.equal(one.attempts, 2);
  assert.equal(plan(stations, options(['--match', 'Monkey Radio'])).attempts, 0);
  await save('Bad.streams', [{ name: 'Private', m3u: 'https://user:password@radio.example/live' }]);
  await assert.rejects(inventory(dir), /credential-bearing/);
});

test('network policy blocks telemetry, alternate proxies, direct fetches and known protected playlist targets', () => {
  const proxy = 'https://c2.proxy.4st.uk';
  const request = (url, method = 'GET') => ({ url: () => url, method: () => method });
  const proxied = upstream => `${proxy}/?url=${encodeURIComponent(upstream)}`;
  assert.equal(networkAllowed(request(proxied('http://radio.example:8000/live')), proxy), true);
  assert.equal(networkAllowed(request(proxied('https://radio.example/live'), 'OPTIONS'), proxy), true);
  assert.equal(networkAllowed(request(proxied('http://88.208.218.19:9106/stream')), proxy, true), true);
  for (const req of [
    request(proxied('http://88.208.218.19:9106/stream')),
    request(proxied('http://107.181.231.154:8096/seb')),
    request(proxied('https://streaming.live365.com/a52904')),
    request(proxied('https://jungletrain.net/live')),
    request(proxied('file:///etc/passwd')),
    request(proxied('not a URL')),
    request(proxied('https://user:pass@radio.example/live')),
    request(proxied('http://radio.example/live'), 'POST'),
    request('https://h.proxy.4st.uk/?url=http://radio.example/live'),
    request('http://radio.example/live'),
    request('https://p.4st.uk/report.php', 'POST'),
    request('https://c2.proxy.4st.uk/report.php?url=http://radio.example/live')
  ]) assert.equal(networkAllowed(req, proxy), false, req.url());
});

test('reserve uses the containing range, including genuine zero, not disconnected future audio', () => {
  assert.equal(reserveAt(13, [[0, 15], [20, 40]]), 2);
  assert.equal(reserveAt(15, [[0, 15], [20, 40]]), 0);
  assert.equal(reserveAt(18, [[0, 15], [20, 40]]), null);
  assert.equal(reserveAt(0, []), null);
});

test('summary distinguishes playback from progress, silence from failure, and missing reserve from zero', () => {
  const point = (ms, currentTime, end, kind = 'sample') => ({ ms, currentTime, kind,
    buffered: end === null ? [] : [[0, end]], paused: false, inputRms: 0, playbackMethod: 'mediasource' });
  const result = { reason: 'observation-complete', samples: [
    point(100, 0, 100), // Pre-playback reserve is not included in early extrema.
    point(2300, 0.02, 7.52, 'playing'),
    point(2400, 0.12, 7.52),
    point(2500, 0.22, null),
    point(2600, 0.32, 0.32)
  ] };
  const summary = summarize(result);
  assert.equal(summary.status, 'observed');
  assert.equal(summary.firstPlayingMs, 2300);
  assert.equal(summary.firstMediaProgressMs, 2400);
  assert.equal(summary.firstNonSilentSampleMs, null);
  assert.equal(summary.reserveAtPlaying, 7.5);
  assert.equal(summary.earlyReserveMin, 0);
  assert.equal(summary.earlyReserveMax, 7.5);
  assert.equal(summary.earlyReserveLast, 0);
  assert.equal(summary.mseComparable, true);
  assert.equal(summarize({ reason: 'deadline', samples: [] }).status, 'timeout-before-playing');
  assert.equal(summarize({ error: 'resolver failed', samples: [] }).status, 'failed');
  assert.equal(summarize({ samples: [result.samples[1]] }).status, 'no-media-progress');
  assert.equal(summarize({ ...result, reason: 'deadline' }).status, 'incomplete-observation');
  const unsupported = { ...result, samples: result.samples.map(s => ({ ...s, playbackMethod: 'webaudio', buffered: [] })) };
  assert.equal(summarize(unsupported).mseComparable, false);
  assert.equal(summarize(unsupported).reserveAtPlaying, null);
});
