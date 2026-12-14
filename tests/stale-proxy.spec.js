import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Verifies the stale-proxy detection and repair helpers in livedata.js.
// Background: the Player current-stream and Play History persist fully-proxied
// URLs (https://<proxy-host>/?url=<endpoint>) to localStorage. When a proxy is
// removed from proxy-config.json those URLs reference a dead host and fail
// silently on restore. isProxyCurrent() detects that; refreshProxiedUrl()
// re-derives a working URL by re-probing the inner endpoint across the current
// proxies.

const PROXY_CONFIG = [
  { url: 'https://home-proxy.example', streams: 'all', lastResort: true },
  { url: 'https://good-proxy.example', streams: 'all', note: 'test' }
];

const ENDPOINT = 'https://stream.example.com/live';
// Matches getProxyUrls() output: `${proxy}?url=<encoded>` (proxy URL has no path).
const wrap = (proxyUrl, endpoint) => `${proxyUrl}?url=${encodeURIComponent(endpoint)}`;

test.beforeEach(async ({ page }) => {
  // Deliberately put last-resort first to verify the loaded tag wins over position.
  await page.route('**/streams/proxy-config.json', route => {
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(PROXY_CONFIG)
    });
  });
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('routing-test-initialized')) localStorage.clear();
    sessionStorage.setItem('routing-test-initialized', 'true');
    localStorage.setItem('streamsEverInitialized', 'true');
  });
  await page.goto('/player.html');
  await expect(page.locator('#playPauseBtn')).toBeVisible();
  // Ensure proxy config is loaded before exercising the helpers.
  await page.evaluate(() => loadProxyConfig());
});

test('unwrapProxiedUrl extracts the inner endpoint', async ({ page }) => {
  const result = await page.evaluate(
    ({ host, endpoint }) => unwrapProxiedUrl(`https://${host}/?url=${encodeURIComponent(endpoint)}`),
    { host: 'good-proxy.example', endpoint: ENDPOINT }
  );
  expect(result).toBe(ENDPOINT);
});

test('last-resort routing respects eligibility, deduplicates and keeps ordinary selection ahead of home', async ({ page }) => {
  expect(await page.evaluate(() => getProxyUrls('http://192.0.2.1/live'))).toEqual([
    wrap('https://good-proxy.example', 'http://192.0.2.1/live'),
    wrap('https://home-proxy.example', 'http://192.0.2.1/live')
  ]);
  const results = await page.evaluate(() => {
    proxiesForNamed = ['https://home.test', 'https://c2.test', 'https://named.test', 'https://us.test', 'https://us.test'];
    proxiesForRawIP = proxiesForNamed.filter(proxy => proxy !== 'https://named.test');
    lastResortProxies.add('https://home.test');
    const wrap = (proxy, upstream) => `${proxy}/?url=${encodeURIComponent(upstream)}`;
    const names = urls => urls.map(url => new URL(url).hostname);
    return {
      named: names(getProxyUrls('http://station.test/live')),
      raw: names(getProxyUrls('http://192.0.2.1/live')),
      selected: names(getPlaybackProxyUrls(wrap('https://us.test', 'http://192.0.2.1/live'))),
      savedHome: names(getPlaybackProxyUrls(wrap('https://home.test', 'http://192.0.2.1/live'))),
      direct: getPlaybackProxyUrls('https://station.test/direct'),
      removed: getPlaybackProxyUrls(wrap('https://removed.test', 'http://192.0.2.1/live'))
    };
  });
  expect(results.named).toEqual(['c2.test', 'named.test', 'us.test', 'home.test']);
  expect(results.raw).toEqual(['c2.test', 'us.test', 'home.test']);
  expect(results.selected).toEqual(['us.test', 'c2.test', 'home.test']);
  expect(results.savedHome).toEqual(['c2.test', 'us.test', 'home.test']);
  expect(results.direct).toEqual(['https://station.test/direct']);
  expect(results.removed).toEqual([wrap('https://removed.test/', 'http://192.0.2.1/live')]);
});

test('isProxyCurrent flags removed proxies but spares valid and non-wrapped URLs', async ({ page }) => {
  const results = await page.evaluate(({ good, dead, endpoint }) => ({
    configured: isProxyCurrent(`https://${good}/?url=${encodeURIComponent(endpoint)}`),
    removed: isProxyCurrent(`https://${dead}/?url=${encodeURIComponent(endpoint)}`),
    direct: isProxyCurrent(endpoint)
  }), { good: 'good-proxy.example', dead: 'deleted-proxy.example', endpoint: ENDPOINT });

  expect(results.configured).toBe(true);  // proxy still in config → leave it
  expect(results.removed).toBe(false);    // proxy gone → needs repair
  expect(results.direct).toBe(true);      // not a proxy wrapper → leave it
});

test('refreshProxiedUrl re-wraps the endpoint with a current proxy', async ({ page }) => {
  const fresh = await page.evaluate(async ({ dead, endpoint }) => {
    // Stub probeStream so the first candidate "succeeds" without real network.
    window.probeStream = async () => true;
    return refreshProxiedUrl(`https://${dead}/?url=${encodeURIComponent(endpoint)}`);
  }, { dead: 'deleted-proxy.example', endpoint: ENDPOINT });

  expect(fresh).toBe(wrap('https://good-proxy.example', ENDPOINT));
});

test('refreshProxiedUrl returns null when no proxy can reach the endpoint', async ({ page }) => {
  const fresh = await page.evaluate(async ({ dead, endpoint }) => {
    window.probeStream = async () => false;
    return refreshProxiedUrl(`https://${dead}/?url=${encodeURIComponent(endpoint)}`);
  }, { dead: 'deleted-proxy.example', endpoint: ENDPOINT });

  expect(fresh).toBeNull();
});

// Probing is async; if the user switched the right column to the Tracks/Art tab
// while a probe ran, the repaired URL must still be persisted but the (hidden)
// Recent pane must NOT be redisplayed — that would corrupt the layout.
test('refreshStaleProxies persists repair but skips redisplay when guard is false', async ({ page }) => {
  const result = await page.evaluate(async ({ dead, good, endpoint }) => {
    window.probeStream = async () => true;
    playHistory._entries = [{
      type: 'stream',
      streamUrl: `https://${dead}/?url=${encodeURIComponent(endpoint)}`,
      streamM3u: null,
      streamDisplayText: 'Stale Stream',
      position: null,
      timestamp: Date.now()
    }];
    playHistory._save();

    let displayCalls = 0;
    const realDisplay = playHistory.display.bind(playHistory);
    playHistory.display = () => { displayCalls++; };

    await playHistory.refreshStaleProxies({ shouldRedisplayAfterProbe: () => false });
    playHistory.display = realDisplay;

    return {
      displayCalls,
      memUrl: playHistory._entries[0].streamUrl,
      savedUrl: JSON.parse(localStorage.getItem('playHistory'))[0].streamUrl,
      expected: `https://${good}?url=${encodeURIComponent(endpoint)}`
    };
  }, { dead: 'deleted-proxy.example', good: 'good-proxy.example', endpoint: ENDPOINT });

  expect(result.displayCalls).toBe(0);           // hidden pane not redisplayed
  expect(result.memUrl).toBe(result.expected);   // in-memory entry repaired
  expect(result.savedUrl).toBe(result.expected); // persisted to localStorage
});

test('refreshStaleProxies redisplays when guard is true', async ({ page }) => {
  const displayCalls = await page.evaluate(async ({ dead, endpoint }) => {
    window.probeStream = async () => true;
    playHistory._entries = [{
      type: 'stream',
      streamUrl: `https://${dead}/?url=${encodeURIComponent(endpoint)}`,
      streamM3u: null,
      streamDisplayText: 'Stale Stream',
      position: null,
      timestamp: Date.now()
    }];
    playHistory._save();

    let calls = 0;
    playHistory.display = () => { calls++; };
    await playHistory.refreshStaleProxies({ shouldRedisplayAfterProbe: () => true });
    return calls;
  }, { dead: 'deleted-proxy.example', endpoint: ENDPOINT });

  expect(displayCalls).toBeGreaterThan(0);
});

test('direct routing resolves HTTPS playlists, skips HTTP and rejects audio without CORS', async ({ page }) => {
  const audio = await readFile('tests/fixtures/recovery-128.mp3');
  const requested = [];
  await page.route('https://**/*', async route => {
    const url = route.request().url();
    requested.push(url);
    if (url === 'https://station.example/list.pls') return route.fulfill({
      contentType: 'audio/x-scpls', headers: { 'Access-Control-Allow-Origin': '*' },
      body: '[playlist]\nFile1=http://station.example/insecure.mp3\nFile2=https://station.example/no-cors.mp3\nFile3=https://station.example/good.mp3?signature=keep'
    });
    if (url.startsWith('https://station.example/')) return route.fulfill({
      contentType: 'audio/mpeg', body: audio,
      // Playwright adds a permissive CORS header if it is absent entirely.
      headers: { 'Access-Control-Allow-Origin': url.includes('/good.mp3') ? '*' : '' }
    });
    return route.abort();
  });
  expect(await page.evaluate(() => resolveStreamPlaybackUrl('https://station.example/list.pls', { mode: 'direct' })))
    .toBe('https://station.example/good.mp3?signature=keep');
  expect(requested).toEqual([
    'https://station.example/list.pls', 'https://station.example/no-cors.mp3',
    'https://station.example/good.mp3?signature=keep'
  ]);
  expect(await page.evaluate(() => resolveStreamPlaybackUrl('https://station.example/no-cors.mp3', { mode: 'direct' }))).toBeNull();
  expect(requested.some(url => url.includes('proxy'))).toBe(false);
});

test('relay probing is lazy and falls back to proxies for the original playlist endpoint', async ({ page }) => {
  await page.route('https://good-proxy.example/**', route => route.fulfill({
    contentType: 'audio/x-scpls', headers: { 'Access-Control-Allow-Origin': '*' },
    body: '[playlist]\nFile1=http://192.0.2.33:8000/original'
  }));
  const result = await page.evaluate(async () => {
    const calls = [];
    let relayWorks = true;
    probeStream = async url => { calls.push(url); return relayWorks || url.startsWith('https://good-proxy.example'); };
    const route = { mode: 'relay', url: 'https://relay.example/trial/a' };
    const healthy = await resolveStreamPlaybackUrl('https://station.example/list.pls', route);
    const healthyCalls = calls.splice(0);
    relayWorks = false;
    const fallback = await resolveStreamPlaybackUrl('https://station.example/list.pls', route);
    return { healthy, healthyCalls, fallback, calls };
  });
  expect(result).toEqual({
    healthy: 'https://relay.example/trial/a', healthyCalls: ['https://relay.example/trial/a'],
    fallback: wrap('https://good-proxy.example', 'http://192.0.2.33:8000/original'),
    calls: ['https://relay.example/trial/a', wrap('https://good-proxy.example', 'http://192.0.2.33:8000/original')]
  });
});

test('invalid explicit routes are rejected before storage or probing', async ({ page }) => {
  const result = await page.evaluate(async () => {
    probeStream = async () => { throw new Error('Unexpected probe'); };
    const rejected = [];
    for (const [source, route] of [
      ['https://station.example/live', { mode: 'automatic' }],
      ['https://station.example/live', { mode: 'relay', url: '/relative' }],
      ['https://station.example/live', { mode: 'relay', url: 'http://relay.example/live' }],
      ['https://station.example/live', { mode: 'relay', url: 'https://user:secret@relay.example/live' }],
      ['http://station.example/live', { mode: 'direct' }]
    ]) {
      try { await addUserStream('Bad', source, null, null, route); }
      catch (error) { rejected.push(error.message); }
    }
    return { rejected, streams: getUserStreams() };
  });
  expect(result.rejected).toHaveLength(5);
  expect(result.rejected.every(message => /route/i.test(message))).toBe(true);
  expect(result.streams).toEqual([]);
});

test('route policies survive reload and history without stale-proxy repair', async ({ page }) => {
  await page.evaluate(() => {
    setCurrentStream('https://removed-proxy.example/?url=http%3A%2F%2Fstation.example%2Flive', 'Relayed',
      'http://station.example/live', { mode: 'relay', url: 'https://relay.example/trial/a' });
    storage.set('wasPlaying', false);
    playHistory.record();
  });
  const requested = [];
  await page.route('https://**/*', route => { requested.push(route.request().url()); return route.abort(); });
  await page.reload();
  await expect.poll(() => page.evaluate(() => state.streamRoute)).toEqual({ mode: 'relay', url: 'https://relay.example/trial/a' });
  expect(await page.evaluate(() => state.streamM3u)).toBe('http://station.example/live');
  expect(requested).toEqual([]);
  expect(await page.evaluate(async () => {
    clearCurrentStream();
    playStream = () => {};
    await resumeFromHistory(0);
    return { route: state.streamRoute, source: state.streamM3u };
  })).toEqual({ route: { mode: 'relay', url: 'https://relay.example/trial/a' }, source: 'http://station.example/live' });
});

test('playlist recovery retains unprobed endpoints and covers fresh endpoint/proxy pairs first', async ({ page }) => {
  const result = await page.evaluate(async () => {
    proxiesForNamed = proxiesForRawIP = ['https://c2.test', 'https://us.test', 'https://home.test'];
    lastResortProxies.clear(); lastResortProxies.add('https://home.test');
    let fetches = 0;
    fetchPlaylist = async () => {
      fetches++;
      return [6, 4, 2, 5, 4].map(n => ({ url: `http://ice${n}.test/live` }));
    };
    const probed = [];
    probeStream = async url => { probed.push(url); return true; };
    const source = 'https://station.test/list.pls';
    const selected = await resolveStreamPlaybackUrl(source);
    const candidates = streamRouteSnapshots.get(JSON.stringify([source, null]));
    return { fetches, probed, selected, candidates: candidates.length,
      recovery: orderStreamRecoveryCandidates(candidates, selected).map(c => [new URL(c.endpoint).hostname, new URL(c.proxy).hostname]) };
  });
  expect(result.fetches).toBe(1);
  expect(result.probed).toEqual([wrap('https://c2.test', 'http://ice6.test/live')]);
  expect(result.candidates).toBe(12);
  expect(result.recovery.slice(0, 4)).toEqual([
    ['ice4.test', 'us.test'], ['ice2.test', 'c2.test'], ['ice5.test', 'us.test'], ['ice6.test', 'us.test']
  ]);
  expect(result.recovery.slice(-4).map(c => c[1])).toEqual(Array(4).fill('home.test'));
  expect(result.recovery.at(-4)[0]).not.toBe('ice6.test');
});

test('ordered policy preserves route groups, validates bounds and caps distinct playlist endpoints', async ({ page }) => {
  const result = await page.evaluate(async () => {
    fetchPlaylist = async () => Array.from({ length: 12 }, (_, n) => ({ url: `http://station.test/${n}` }));
    const source = 'https://station.test/list.pls';
    const route = validateStreamRoute({ mode: 'ordered', routes: [
      { mode: 'relay', url: 'https://relay.test/a' }, { mode: 'relay', url: 'https://relay.test/b' },
      { mode: 'direct', url: 'https://direct.test/live?signed=keep' }, { mode: 'proxy' }
    ] }, source);
    await addUserStream('Ordered', source, null, null, route);
    const candidates = await resolveStreamCandidates(source, route);
    const invalid = [[], Array(9).fill({ mode: 'proxy' }), [{ mode: 'direct', url: 'http://station.test/live' }],
      [{ mode: 'relay' }], [{ mode: 'proxy', url: 'file:///tmp/audio' }], [{ mode: 'ordered' }]];
    let rejected = 0;
    for (const routes of invalid) {
      try { validateStreamRoute({ mode: 'ordered', routes }, source); } catch { rejected++; }
    }
    return { saved: getUserStreams()[0].route, rejected, first: candidates.slice(0, 3).map(c => c.url),
      endpoints: new Set(candidates.filter(c => c.mode === 'proxy').map(c => c.endpoint)).size,
      ordered: orderStreamRecoveryCandidates(candidates, candidates[0].url).slice(0, 2).map(c => c.url) };
  });
  expect(result.rejected).toBe(6);
  expect(result.saved.mode).toBe('ordered');
  expect(result.endpoints).toBe(8);
  expect(result.first).toEqual(['https://relay.test/a', 'https://relay.test/b', 'https://direct.test/live?signed=keep']);
  expect(result.ordered).toEqual(['https://relay.test/b', 'https://direct.test/live?signed=keep']);
});
