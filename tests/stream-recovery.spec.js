import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import http from 'node:http';

// Two encodings of identical synthetic audio force the real PCM handoff path.
// Tests exercise the shipped bundle, not an IcecastMetadataPlayer stub.
function frames(data) {
  const output = [];
  for (let offset = 0; offset + 4 < data.length;) {
    const header = data.readUInt32BE(offset);
    if (header >>> 21 !== 0x7ff) { offset++; continue; }
    const bitrate = [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320][header >>> 12 & 15];
    const rate = [44100,48000,32000][header >>> 10 & 3];
    const size = Math.floor(144000 * bitrate / rate) + (header >>> 9 & 1);
    if (!size || offset + size > data.length) break;
    output.push(data.subarray(offset, offset + size));
    offset += size;
  }
  return output;
}
const count = seconds => Math.floor(seconds * 44100 / 1152);
let server, origin, wrapper;
const sessions = new Map();

test.beforeAll(async () => {
  const original = frames(await fs.readFile('tests/fixtures/recovery-128.mp3'));
  const alternate = frames(await fs.readFile('tests/fixtures/recovery-160.mp3'));
  const source = await fs.readFile('stream-player.js', 'utf8');
  wrapper = source.slice(0, source.indexOf('\nlet streamPlayer ='));
  const vendor = new Map(await Promise.all((await fs.readdir('vendor')).filter(name => name.endsWith('.js'))
    .map(async name => [name, await fs.readFile(`vendor/${name}`)])));
  server = http.createServer((req, res) => {
    const requestUrl = new URL(req.url, 'http://localhost');
    // Synthetic proxy routes all deliver the same local fixture. The embedded
    // station URL is an identity only; never connect to its host.
    const url = requestUrl.pathname.startsWith('/proxy-')
      ? new URL(requestUrl.searchParams.get('url')) : requestUrl;
    const id = url.searchParams.get('id');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' });
      res.end(); return;
    }
    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<button id="start">Start</button>'); return;
    }
    if (url.pathname.startsWith('/vendor/')) {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(vendor.get(url.pathname.slice(8))); return;
    }
    if (url.pathname === '/break') {
      const session = sessions.get(id);
      if (url.searchParams.get('unavailable') === 'true') session.unavailable = true;
      session.response.end(); res.end(); return;
    }
    if (url.pathname === '/feed') {
      sessions.get(id).feed(Number(url.searchParams.get('seconds')));
      res.end(); return;
    }
    if (url.pathname === '/timing') {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      // Many small appends expose cumulative rounding, unlike one large file.
      // Skip the encoder's metadata frame and keep the response open at the end.
      let sent = 0;
      const timer = setInterval(() => {
        res.write(original[1 + sent % (original.length - 1)]);
        if (++sent === 1960) clearInterval(timer);
      }, 2);
      res.on('close', () => clearInterval(timer));
      return;
    }
    const previous = sessions.get(id);
    const kind = url.searchParams.get('kind');
    if (previous) previous.response = res;
    // The full app requests ICY metadata. Supply valid empty metadata blocks,
    // rather than leaving its detector waiting for more bytes indefinitely.
    const icy = id.includes('-app-');
    let untilMetadata = 16384;
    const write = data => {
      if (!icy) return res.write(data);
      while (data.length) {
        const size = Math.min(untilMetadata, data.length);
        res.write(data.subarray(0, size));
        data = data.subarray(size);
        untilMetadata -= size;
        if (!untilMetadata) {
          res.write(Buffer.from([0]));
          untilMetadata = 16384;
        }
      }
    };
    if (icy) {
      res.setHeader('icy-metaint', '16384');
      res.setHeader('Access-Control-Expose-Headers', 'icy-metaint');
    }
    let heldAudio = false;
    if (kind === 'http') {
      const session = previous || { requests: 0, closed: [], requestsAt: [], routes: [] };
      sessions.set(id, session);
      session.response = res;
      const request = ++session.requests;
      session.requestsAt.push(Date.now());
      session.routes.push(requestUrl.pathname);
      (session.endpoints ??= []).push(url.href);
      res.on('close', () => session.closed.push(request));
      const status = session.plan?.shift() ?? (url.searchParams.has('deny') ? 401 : 200);
      heldAudio = status === 'held-audio';
      if (status === 'headers') return; // Connection that never supplies headers.
      if (status === 'network') {
        // Fail the body, not a replayable GET before headers: browsers may
        // transparently repeat the latter without a second JavaScript fetch.
        res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Access-Control-Allow-Origin': '*' });
        res.flushHeaders(); setTimeout(() => res.destroy(), 100); return;
      }
      if (Number.isInteger(status) && status !== 200) {
        res.writeHead(status, { 'Access-Control-Allow-Origin': '*' });
        res.end(); return;
      }
      if (status === 'body' || status === 'body-prefix') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Access-Control-Allow-Origin': '*' });
        res.flushHeaders();
        // Expose headers through Firefox's intercepted fetch without supplying
        // any complete audio frame or enough data to start the decoder.
        if (status === 'body-prefix') res.write(Buffer.alloc(1024));
        return;
      }
    }
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Access-Control-Allow-Origin': '*' });
    if (kind === 'patience' || kind === 'http') {
      const session = previous || sessions.get(id) || { requests: 0, closed: [] };
      sessions.set(id, session);
      session.response = res;
      const request = kind === 'http' ? session.requests : ++session.requests;
      const overlap = url.searchParams.get('overlap');
      let cursor = request > 1 && overlap ? overlap === 'tail' ? session.cursor - count(8)
        : count(overlap === 'none' || overlap === 'frames-no-burst' ? 14 : 8) : 0;
      const data = request > 1 && overlap === 'pcm' ? alternate : original;
      session.feed = seconds => {
        write(Buffer.concat(Array.from({ length: count(seconds) }, () => data[1 + cursor++ % (data.length - 1)])));
        session.cursor = cursor;
      };
      const flow = request > 1 && url.searchParams.get('flow') === 'true'
        ? setInterval(() => { if (!heldAudio) session.feed(1); }, 1000) : null;
      session.endFlow = () => clearInterval(flow);
      res.on('close', () => { if (kind !== 'http') session.closed.push(request); clearInterval(flow); });
      const burst = Number(url.searchParams.get(request === 1 ? 'initial' : 'replacement') ?? 12);
      if (heldAudio) session.release = () => { heldAudio = false; session.feed(burst); };
      else if (burst) session.feed(burst);
      return;
    }
    if (!previous) {
      const session = { response: res };
      sessions.set(id, session);
      if (kind === 'reserve') {
        let cursor = 0;
        session.feed = seconds => write(Buffer.concat(Array.from({ length: count(seconds) },
          () => original[1 + cursor++ % (original.length - 1)])));
        session.feed(Number(url.searchParams.get('initial') || 12));
      } else {
        write(Buffer.concat(original.slice(0, count(kind === 'outage' ? 2 : 12))));
      }
    } else if (kind === 'outage' || previous.unavailable) {
      res.flushHeaders();
    } else {
      const data = kind.startsWith('crc') ? original : alternate;
      let offset = count(8);
      const batch = data.slice(offset, offset + count(3));
      if (kind.startsWith('crc-prefix')) {
        const changed = kind === 'crc-prefix-long' ? 65 : 8;
        batch.splice(0, changed, ...alternate.slice(offset, offset + changed));
      }
      if (kind === 'crc-middle') batch.splice(40, 8, ...alternate.slice(offset + 40, offset + 48));
      if (kind === 'crc-prefix-split' || kind === 'crc-prefix-late') {
        write(Buffer.concat(batch.slice(0, 8)));
        setTimeout(() => write(Buffer.concat(batch.slice(8))), kind.endsWith('late') ? 750 : 150);
      } else write(Buffer.concat(batch));
      offset += count(3);
      let batches = 0;
      const timer = setInterval(() => {
        write(Buffer.concat(data.slice(offset, offset + count(1))));
        offset += count(1);
        // Progress matching across batches, but never supply ten seconds.
        if (kind.endsWith('-limited') && ++batches === 5) clearInterval(timer);
      }, 1000);
      res.on('close', () => clearInterval(timer));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

async function start(page, kind = 'pcm', holdPlay = false, bufferLength = 0.25, retryTimeout = 1) {
  const id = `${Date.now()}-${kind}`;
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith(origin + '/')) return route.continue();
    return route.abort();
  });
  await page.goto(origin);
  await page.addScriptTag({ url: `${origin}/vendor/icecast-metadata-player-1.17.13.main.min.js` });
  await page.evaluate(() => { window.playbackDiagnostics = { requestAttempt: () => undefined }; });
  await page.addScriptTag({ content: wrapper });
  await page.evaluate(({ url, holdPlay, bufferLength, retryTimeout }) => {
    window.audio = new Audio();
    window.events = [];
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    context.createMediaElementSource(audio).connect(analyser);
    const gain = context.createGain(); gain.gain.value = 0;
    analyser.connect(gain).connect(context.destination);
    window.rms = () => {
      const data = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(data);
      return Math.sqrt(data.reduce((sum, value) => sum + value * value, 0) / data.length);
    };
    window.player = new IcecastMetadataPlayer(url, {
      audioElement: audio, metadataTypes: [], bufferLength, retryTimeout,
      onWarn: (...messages) => events.push({ type: 'sync', messages: messages.map(String), at: performance.now() }),
      onError: (...messages) => events.push({ type: 'error', messages: messages.map(String), at: performance.now() })
    });
    for (const type of ['playing', 'stopped', 'retrying', 'retrytimeout']) {
      player.addEventListener(type, () => events.push({ type, at: performance.now() }));
    }
    audio.addEventListener('waiting', () => events.push({ type: 'waiting', at: performance.now() }));
    if (holdPlay) {
      const play = audio.play.bind(audio);
      audio.play = () => {
        const result = play();
        // Delay JS settlement only after native decoding/playback has succeeded.
        return audio.src.startsWith('blob:')
          ? result.then(() => new Promise(resolve => { window.releasePlay = resolve; })) : result;
      };
    }
    document.querySelector('#start').onclick = () => { context.resume(); player.play(); };
  }, { url: `${origin}/stream?id=${id}&kind=${kind}`, holdPlay, bufferLength, retryTimeout });
  await page.click('#start');
  await expect.poll(() => page.evaluate(() => audio.currentTime)).toBeGreaterThan(0.3);
  await expect.poll(() => page.evaluate(() => rms())).toBeGreaterThan(0.01);
  return (unavailable = false) => page.request.get(`${origin}/break?id=${id}&unavailable=${unavailable}`);
}

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== 'chromium' && browserName !== 'firefox', 'Native recovery coverage is Chromium and Firefox');
});

test('all stations wait for ten seconds directly or through either proxy', async ({ page, baseURL }) => {
  test.setTimeout(60000);
  let id;
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem('streamsEverInitialized', 'true');
  });
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith(origin + '/') || url.startsWith(baseURL + '/')) return route.continue();
    // Rewrite only these synthetic test inputs to loopback, before any network
    // request. No DVR/proxy/station server is contacted.
    const host = new URL(url).hostname;
    if (host === '88.208.218.19' || host === 'proxy.invalid' || host === 'other-proxy.invalid' || host === 'radio.invalid') {
      return route.continue({ url: `${origin}/stream?id=${id}&kind=reserve&initial=8` });
    }
    return route.abort();
  });
  await page.goto('/player.html');
  await page.waitForFunction(() => liveProbeReady);
  await page.mouse.click(1, 1);
  const dvr = 'http://88.208.218.19:9106/stream';
  for (const [index, url] of [
    dvr,
    `http://proxy.invalid/?url=${encodeURIComponent(dvr)}`,
    `http://other-proxy.invalid/?url=${encodeURIComponent(dvr + '?listener=test')}`,
    'http://88.208.218.19:9106/another-stream',
    'http://radio.invalid/live'
  ].entries()) {
    id = `${Date.now()}-app-reserve-${index}`;
    await page.evaluate(url => {
      volume.mute();
      // The common threshold must not depend on endpoint, proxy or display label.
      playStream(url, 'Deepvibes Radio', true);
    }, url);
    await expect.poll(() => page.evaluate(() => aud.currentSrc.startsWith('blob:')
      && aud.buffered.length && aud.buffered.end(0))).toBeGreaterThan(7.5);
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => aud.currentTime)).toBe(0);
    await expect(page.getByRole('status').filter({ hasText: 'Buffering…' })).toBeVisible();
    await page.request.get(`${origin}/feed?id=${id}&seconds=3`);
    await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(0.3);
    await page.evaluate(() => streamStop());
  }
});

test('passive arrivals retain body demand, frames and append progress through native Waiting', async ({ page, baseURL }) => {
  test.setTimeout(60000);
  const id = `${Date.now()}-app-arrival`;
  await page.addInitScript(() => {
    localStorage.clear(); localStorage.setItem('streamsEverInitialized', 'true');
  });
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith(origin + '/') || url.startsWith(baseURL + '/')) return route.continue();
    if (new URL(url).hostname === 'radio.invalid') {
      return route.continue({ url: `${origin}/stream?id=${id}&kind=reserve&initial=12` });
    }
    return route.abort();
  });
  await page.goto('/player.html');
  await page.waitForFunction(() => liveProbeReady);
  await page.mouse.click(1, 1);
  await page.evaluate(() => {
    window.arrivalFiles = new Map();
    window.showDirectoryPicker = async () => ({
      queryPermission: async () => 'granted',
      getFileHandle: async (name, options) => {
        if (!arrivalFiles.has(name) && !options?.create) throw Object.assign(new Error('Missing'), { name: 'NotFoundError' });
        return { createWritable: async () => ({
          write: async text => { arrivalFiles.set(name, text); }, close: async () => {}, abort: async () => {}
        }) };
      }
    });
  });
  await page.addScriptTag({ content: await fs.readFile('tools/diagnostic-collector/collector.js', 'utf8') });
  await page.evaluate(async () => {
    await diagnosticCollector.start({ arrivals: true });
    volume.mute();
    playStream('http://radio.invalid/live', 'Synthetic arrival test', true);
  });
  await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(0.3);
  const initial = await page.evaluate(() => playbackDiagnostics.arrivals());
  expect(initial.producers).toEqual({ fetch: 1, vendor: 1 });
  expect(initial.requests).toHaveLength(1);
  expect(initial.requests[0].bytes.total).toBeGreaterThan(100000);
  expect(initial.requests[0].frames.total).toBeGreaterThan(300);
  expect(initial.decoders[0].verifiedReturns).toBeGreaterThan(0);
  await expect.poll(() => page.evaluate(() => aud.readyState), { timeout: 18000 }).toBeLessThan(3);
  const stalled = await page.evaluate(() => playbackDiagnostics.arrivals());
  expect(stalled.requests[0]['read-start'].calls).toBeGreaterThan(stalled.requests[0]['read-end'].calls);
  const clock = await page.evaluate(() => aud.currentTime);
  await page.waitForTimeout(5500); // Let the real collector sample while Waiting.
  await page.evaluate(() => diagnosticCollector.saveStudy());
  const waiting = await page.evaluate(() => {
    const study = JSON.parse(arrivalFiles.get(diagnosticCollector.status().study.lastFile));
    return Object.fromEntries(study.columns.map((key, i) => [key, study.minutes.at(-1).samples.at(-1)[i]]));
  });
  expect(waiting.eligible).toBe(0);
  expect(waiting.arrival.requests[0].bytes.total).toBe(stalled.requests[0].bytes.total);
  expect(await page.evaluate(() => aud.currentTime)).toBe(clock);
  await page.request.get(`${origin}/feed?id=${id}&seconds=1`);
  await expect.poll(() => page.evaluate(() => playbackDiagnostics.arrivals().requests[0].bytes.total))
    .toBeGreaterThan(stalled.requests[0].bytes.total);
  await expect.poll(() => page.evaluate(() => playbackDiagnostics.arrivals().decoders[0]['append-start'].calls))
    .toBeGreaterThan(stalled.decoders[0]['append-start'].calls);
  const refill = await page.evaluate(() => playbackDiagnostics.arrivals());
  expect(refill.requests[0].frames.total).toBeGreaterThan(stalled.requests[0].frames.total);
  expect(refill.decoders[0]['append-start'].position.readyState).toBeLessThan(3);
  expect(refill.requests[0].bytes.largestGapMs).toBeGreaterThan(10000);
  expect(await page.evaluate(() => aud.playbackRate)).toBe(1);
  expect(JSON.stringify(refill)).not.toMatch(/radio\.invalid|blob:|metadata|channelData/);
  await page.request.get(`${origin}/feed?id=${id}&seconds=4`);
  await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(clock + 0.2);
  await page.evaluate(() => diagnosticCollector.stop());
  expect(await page.evaluate(() => playbackDiagnostics.arrivals())).toBeNull();
  await page.evaluate(() => streamStop());
});

test('station compensation survives native starvation and a forced MSE restart, but not station selection', async ({ page, baseURL }) => {
  test.setTimeout(50000);
  // Advance only the actuator's scheduling clock. The real media element,
  // decoder, stream delivery and native waiting/playing events use real time.
  await page.addInitScript(() => {
    localStorage.clear(); localStorage.setItem('streamsEverInitialized', 'true');
    let now = 0, serial = 0;
    const timers = new Map();
    window.rateClock = {
      performance: { now: () => now, timeOrigin: Date.now() },
      setInterval(fn, ms) { const id = ++serial; timers.set(id, { fn, ms, at: now + ms }); return id; },
      clearInterval(id) { timers.delete(id); },
      advance(ms) {
        const until = now + ms;
        while (timers.size) {
          const next = Math.min(...[...timers.values()].map(t => t.at));
          if (next > until) break;
          now = next;
          for (const t of [...timers.values()]) if (t.at === now) { t.at += t.ms; t.fn(); }
        }
        now = until;
      }
    };
  });
  await page.route('**/*', route => {
    const url = route.request().url();
    return url.startsWith(origin + '/') || url.startsWith(baseURL + '/') ? route.continue() : route.abort();
  });
  const source = await fs.readFile('stream-player.js', 'utf8');
  const scheduled = source.replace('const streamRateControl = (() => {',
    'const streamRateControl = ((performance, setInterval, clearInterval) => {')
    .replace('})();\n// Navigation closes',
      '})(rateClock.performance, rateClock.setInterval, rateClock.clearInterval);\n// Navigation closes');
  expect(scheduled).not.toBe(source);
  await page.route('**/stream-player.js*', route => route.fulfill({ contentType: 'text/javascript', body: scheduled }));
  await page.goto('/player.html');
  await page.waitForFunction(() => liveProbeReady);
  await page.mouse.click(1, 1);
  const id = `${Date.now()}-app-rate-first`;
  const url = `${origin}/stream?id=${id}&kind=patience&initial=11&replacement=12`;
  await page.evaluate(url => {
    setCurrentStream(url, 'Synthetic station', 'https://station.invalid/station.pls');
    playStream(url, 'Synthetic station', true);
  }, url);
  await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(.2);
  await page.evaluate(() => {
    enduranceProtection.enable();
    streamRateControl.arm();
    streamRateControl.correct(-50); rateClock.advance(1000);
  });
  expect(await page.evaluate(() => aud.playbackRate)).toBeCloseTo(.9999951, 9);
  await page.evaluate(() => {
    rateClock.advance(10000);
    streamRateControl.correct(50); rateClock.advance(11000);
  });
  expect(await page.evaluate(() => aud.playbackRate)).toBeCloseTo(1, 9);
  await page.evaluate(() => {
    streamRateControl.correct(-200); rateClock.advance(1000);
  });
  expect(await page.evaluate(() => aud.playbackRate)).toBeCloseTo(.9999951, 9);
  await expect(page.evaluate(() => streamRateControl.correct(25))).rejects.toThrow('ramp to finish');
  await page.evaluate(() => {
    rateClock.advance(40000);
    window.waitRates = [];
    aud.addEventListener('waiting', () => waitRates.push(aud.playbackRate));
  });
  expect(await page.evaluate(() => aud.playbackRate)).toBeCloseTo(.9998, 9);
  await expect.poll(() => page.evaluate(() => reserveView.estimate().segment)).not.toBeUndefined();
  const analysisContinuity = await page.evaluate(() => reserveView.estimate().continuity);
  await expect.poll(() => page.evaluate(() => waitRates.length), { timeout: 15000 }).toBeGreaterThan(0);
  expect(await page.evaluate(() => waitRates[0])).toBeCloseTo(.9998, 9);
  await page.evaluate(() => rateClock.advance(600000));
  expect(await page.evaluate(() => aud.playbackRate)).toBeCloseTo(.9998, 9);
  const stalledAt = await page.evaluate(() => aud.currentTime);
  await page.request.get(`${origin}/feed?id=${id}&seconds=4`);
  await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(stalledAt + .2);
  await page.evaluate(() => rateClock.advance(1000));
  expect(await page.evaluate(() => aud.playbackRate)).toBeCloseTo(.9998, 9);
  const oldSource = await page.evaluate(() => aud.currentSrc);
  await expect.poll(() => sessions.get(id).requests, { timeout: 20000 }).toBe(2);
  await expect.poll(() => page.evaluate(() => aud.currentSrc)).not.toBe(oldSource);
  await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(.2);
  await page.evaluate(() => rateClock.advance(1000));
  expect(await page.evaluate(() => aud.playbackRate)).toBeCloseTo(.9998, 9);
  const resumedAnalysis = await page.evaluate(() => reserveView.estimate());
  expect(resumedAnalysis.continuity, JSON.stringify(resumedAnalysis)).toBe(analysisContinuity);
  expect(await page.evaluate(() => enduranceProtection.status())).toEqual({ enabled: true });
  await page.evaluate(() => enduranceProtection.disable());
  await page.evaluate(url => setCurrentStream(url, 'Other station', 'https://station.invalid/other.pls'), url);
  expect(await page.evaluate(() => aud.playbackRate)).toBe(1);
  expect(await page.evaluate(() => streamRateControl.status().rememberedRate)).toBe(1);
  await page.evaluate(() => streamStop());
});

test('buffered frame-matched reconnect preserves sampler continuity through actual native playback', async ({ page, baseURL }) => {
  test.setTimeout(30000);
  await page.addInitScript(() => {
    localStorage.clear(); localStorage.setItem('streamsEverInitialized', 'true');
  });
  await page.route('**/*', route => {
    const url = route.request().url();
    return url.startsWith(origin + '/') || url.startsWith(baseURL + '/') ? route.continue() : route.abort();
  });
  await page.goto('/player.html');
  await page.waitForFunction(() => liveProbeReady);
  await page.mouse.click(1, 1);
  const id = `${Date.now()}-app-retained-frames`;
  await page.evaluate(url => {
    setCurrentStream(url, 'Local frame-match control');
    playStream(url, 'Local frame-match control', true);
  }, `${origin}/stream?id=${id}&kind=crc`);
  await expect.poll(() => page.evaluate(() => aud.currentTime), { timeout: 10000 }).toBeGreaterThan(5.1);
  const before = await page.evaluate(() => ({ source: aud.currentSrc,
    continuity: reserveView.estimate().continuity, media: aud.currentTime }));
  await page.request.get(`${origin}/break?id=${id}`);
  await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions.some(e => e.sync === 'frames')),
    { timeout: 10000 }).toBe(true);
  await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(before.media + 1);
  expect(await page.evaluate(() => aud.currentSrc)).toBe(before.source);
  expect(await page.evaluate(() => reserveView.estimate().continuity)).toBe(before.continuity);
  expect(await page.evaluate(() => streamRateControl.status().phase)).toBe('off');
  await page.evaluate(() => streamStop());
});

for (const mode of [false, true, 'automatic']) test(`reserve recovery uses native MSE with ${mode === 'automatic' ? 'automatic test-site setup and reporting' : mode ? 'conditional refinement enabled' : 'a captured baseline'} without reconnecting`, async ({ page, baseURL, browserName }) => {
  test.setTimeout(45000);
  const automatic = mode === 'automatic', refine = mode !== false;
  // The synthetic public origin talks only to a loopback stream server.
  if (automatic && browserName === 'chromium') {
    await page.context().grantPermissions(['local-network-access'], { origin: 'https://m.4st.uk' });
  }
  // Only the actuator clock is accelerated. Audio, buffered ranges, native
  // events and local encoded delivery remain real; no personal stream is used.
  await page.addInitScript(() => {
    localStorage.clear(); localStorage.setItem('streamsEverInitialized', 'true');
    let now = 0, callback = null;
    window.reserveClock = {
      performance: { now: () => now, timeOrigin: Date.now() },
      setInterval(fn) { callback = fn; return 1; }, clearInterval() { callback = null; },
      advance(ms) { for (let i = 0; i < ms; i += 1000) { now += 1000; callback?.(); } }
    };
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (automatic && url.origin === 'https://m.4st.uk') {
      // Fulfil the test hostname entirely from the local server; no live site access.
      return route.fulfill({ response: await page.request.get(baseURL + url.pathname + url.search) });
    }
    return url.href.startsWith(origin + '/') || url.href.startsWith(baseURL + '/') ? route.continue() : route.abort();
  });
  const source = await fs.readFile('stream-player.js', 'utf8');
  const scheduled = source.replace('const streamRateControl = (() => {',
    'const streamRateControl = ((performance, setInterval, clearInterval) => {')
    .replace('})();\n// Navigation closes',
      '})(reserveClock.performance, reserveClock.setInterval, reserveClock.clearInterval);\n// Navigation closes');
  expect(scheduled).not.toBe(source);
  await page.route('**/stream-player.js*', route => route.fulfill({ contentType: 'text/javascript', body: scheduled }));
  await page.goto(automatic ? 'https://m.4st.uk/player.html' : '/player.html');
  await page.waitForFunction(() => liveProbeReady);
  // Isolate ordinary recovery from the separately covered default 60s builder.
  await page.evaluate(() => streamRateControl.reserveBuilding(false));
  await page.mouse.click(1, 1);
  if (automatic) {
    await page.evaluate(() => {
      window.controlFiles = new Map();
      window.showDirectoryPicker = async () => ({
        queryPermission: async () => 'granted',
        getFileHandle: async (name, options) => {
          if (!controlFiles.has(name) && !options?.create) throw Object.assign(new Error('Missing'), { name: 'NotFoundError' });
          return { createWritable: async () => ({
            write: async text => { controlFiles.set(name, text); }, close: async () => {}, abort: async () => {}
          }) };
        }
      });
    });
    await page.addScriptTag({ content: await fs.readFile('tools/diagnostic-collector/collector.js', 'utf8') });
    const started = await page.evaluate(() => diagnosticCollector.start());
    expect(started.options).toEqual({ hours: 12, arrivals: true });
    expect(started.arrivalProducers).toEqual({ fetch: 1, vendor: 1 });
    // Automation keeps these pages visible, even with another foreground tab.
    // Simulate the visibility signal while retaining real native MSE, clocks and
    // events. This checks controller behavior, not browser throttling policy.
    // The app stays unmuted, using only the test runner's private OS null sink.
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect.poll(() => page.evaluate(() => document.hidden)).toBe(true);
    expect(await page.evaluate(() => state.muted || aud.muted || aud.volume === 0)).toBe(false);
  }
  const id = `${Date.now()}-app-reserve-control`;
  await page.evaluate(url => {
    setCurrentStream(url, 'Synthetic reserve control'); playStream(url, 'Synthetic reserve control', true);
  }, `${origin}/stream?id=${id}&kind=patience&initial=18&replacement=18`);
  await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(.2);
  if (automatic) {
    await page.evaluate(() => reserveClock.advance(2000));
    const control = await page.evaluate(() => streamRateControl.status());
    expect(control.automatic).toBe(true);
    expect(control.recovery.enabled).toBe(true); expect(control.recovery.refinementEnabled).toBe(true);
  } else {
    await page.evaluate(refine => {
      streamRateControl.arm(); streamRateControl.correct(-200); reserveClock.advance(41000);
      streamRateControl.recovery(true, { refine });
    }, refine);
  }
  const originalSource = await page.evaluate(() => aud.currentSrc);
  // Spaced clock advancement preserves real observed media progress at each
  // accelerated five-second controller sample. No media property is mocked.
  for (let i = 0; i < 14; i++) {
    await page.waitForTimeout(100); await page.evaluate(() => reserveClock.advance(5000));
  }
  const reference = await page.evaluate(() => streamRateControl.status().recovery.reference);
  expect(reference).toBeGreaterThan(12);
  await expect.poll(() => page.evaluate(() => {
    const t = aud.currentTime; return aud.buffered.end(0) - t;
  })).toBeLessThan(reference - 2);
  for (let i = 0; i < 62; i++) {
    await page.waitForTimeout(100); await page.evaluate(() => reserveClock.advance(5000));
  }
  expect(await page.evaluate(() => streamRateControl.status().target)).toBe(.9995);
  for (let i = 0; i < (automatic ? 22 : 13); i++) {
    await page.waitForTimeout(100); await page.evaluate(() => reserveClock.advance(5000));
  }
  expect(await page.evaluate(() => aud.playbackRate)).toBe(.9995);
  await page.request.get(`${origin}/feed?id=${id}&seconds=16`);
  await expect.poll(() => page.evaluate(() => aud.buffered.end(0) - aud.currentTime)).toBeGreaterThan(reference);
  for (let i = 0; i < 9; i++) {
    await page.waitForTimeout(100); await page.evaluate(() => reserveClock.advance(5000));
  }
  // Only the controller clock was accelerated: real observations cannot supply
  // the required long fit and thirty-minute settling support. Recovery must still
  // finish, but enabling refinement alone must not change the captured baseline.
  const baseline = automatic ? 1 : .9998;
  const completed = await page.evaluate(() => streamRateControl.status());
  expect(completed.recovery.mode).toBe('baseline');
  expect(completed.recovery.refinementEnabled).toBe(refine);
  expect(completed.recovery.refinementPending).toBe(false);
  expect(completed.recovery.learnedPpm).toBeCloseTo(0, 6);
  expect(completed.recovery.refinementQualification).toBeNull();
  const report = await page.evaluate(() => streamRateControl.report());
  expect(report.events.filter(e => e.type === 'reserve-refinement-qualified')).toHaveLength(0);
  expect(report.events.filter(e => e.type === 'reserve-baseline-refined')).toHaveLength(0);
  expect(completed.target).toBeCloseTo(baseline, 12);
  await page.evaluate(() => reserveClock.advance(110000));
  expect(await page.evaluate(() => aud.playbackRate)).toBeCloseTo(baseline, 12);
  expect(await page.evaluate(() => streamRateControl.status().recovery.reference)).toBe(reference);
  expect(await page.evaluate(() => aud.currentSrc)).toBe(originalSource);
  expect(sessions.get(id).requests).toBe(1);
  if (automatic) {
    // With no accepted refinement there is no refinement-triggered report.
    // Save explicitly: completion is not an independent refinement opportunity.
    await page.evaluate(() => diagnosticCollector.save());
    const checkpoint = await page.evaluate(() => JSON.parse(controlFiles.get(diagnosticCollector.status().lastFile)));
    expect(checkpoint.rateControl.status.recovery.baselinePpm).toBeCloseTo(0, 6);
    expect(checkpoint.rateControl.status.recovery.refinementQualification).toBeNull();
    expect(checkpoint.rateControl.events.filter(e => e.type === 'reserve-baseline-refined')).toHaveLength(0);
    expect(checkpoint.current.hidden).toBe(true);
    expect(await page.evaluate(() => document.hidden)).toBe(true);
    await page.evaluate(async () => { await diagnosticCollector.stop(); });
    expect(await page.evaluate(() => diagnosticCollector.status().running)).toBe(false);
  }
  await page.evaluate(() => streamStop());
});

test('ten-second startup reserve survives cleanup and a six-second delivery gap', async ({ page }) => {
  test.setTimeout(45000);
  await start(page, 'reserve', false, 10);
  const id = [...sessions.keys()].find(key => key.endsWith('-reserve'));
  // Keep a substantial forward reserve while crossing multiple cleanup passes.
  const retainedHistory = [];
  for (let second = 0; second < 18; second++) {
    await page.request.get(`${origin}/feed?id=${id}&seconds=1`);
    await page.waitForTimeout(1000);
    const behind = await page.evaluate(() => audio.buffered.start(0) > 0
      ? audio.currentTime - audio.buffered.start(0) : null);
    if (behind !== null) retainedHistory.push(behind);
  }
  expect(retainedHistory.length).toBeGreaterThan(5);
  expect(Math.min(...retainedHistory)).toBeGreaterThan(3.5);
  const before = await page.evaluate(() => ({
    clock: audio.currentTime, start: audio.buffered.start(0),
    ahead: audio.buffered.end(0) - audio.currentTime,
    waits: events.filter(event => event.type === 'waiting').length
  }));
  expect(before.clock).toBeGreaterThan(16);
  expect(before.start).toBeGreaterThan(0);
  expect(before.start).toBeLessThan(before.clock - 3.5);
  expect(before.ahead).toBeGreaterThan(8);
  await page.waitForTimeout(6000);
  expect(await page.evaluate(() => audio.currentTime)).toBeGreaterThan(before.clock + 5.5);
  expect(await page.evaluate(() => events.filter(event => event.type === 'waiting').length)).toBe(before.waits);
  expect(await page.evaluate(() => rms())).toBeGreaterThan(0.01);
  await page.request.get(`${origin}/feed?id=${id}&seconds=6`);
  await expect.poll(() => page.evaluate(() => audio.currentTime)).toBeGreaterThan(before.clock + 6.5);
});

for (const kind of ['pcm-limited', 'failed-limited']) {
  test(`${kind} replacement resumes with two-second readiness without waiting for ten`, async ({ page }) => {
    test.setTimeout(30000);
    const disconnect = await start(page, kind, false, 10, 5);
    if (kind === 'failed-limited') {
      // Exhaust the real old buffer before asynchronous PCM alignment can finish.
      await page.evaluate(() => { audio.currentTime = audio.buffered.end(0) - .01; });
    }
    const before = await page.evaluate(() => ({ source: audio.src, clock: audio.currentTime }));
    await disconnect();
    await expect.poll(() => page.evaluate(() => events.filter(event => event.type === 'sync')
      .flatMap(event => event.messages)), { timeout: 15000 })
      .toEqual(expect.arrayContaining([expect.stringMatching(kind === 'pcm-limited'
        ? /% confidence/ : /Unable to sync old and new request/)]));
    await expect.poll(() => page.evaluate(() => audio.src), { timeout: 15000 }).not.toBe(before.source);
    await expect.poll(() => page.evaluate(() => audio.currentTime), { timeout: 15000 }).toBeGreaterThan(.3);
    expect(await page.evaluate(() => audio.buffered.end(0))).toBeGreaterThanOrEqual(2);
    expect(await page.evaluate(() => audio.buffered.end(0))).toBeLessThan(9);
    await expect.poll(() => page.evaluate(() => rms())).toBeGreaterThan(.01);
    expect(await page.evaluate(() => events.some(event => event.type === 'retrytimeout'))).toBe(false);
  });
}

for (const kind of ['crc', 'pcm']) {
  test(`ten-second reserve recovers through ${kind} matching`, async ({ page }) => {
    test.setTimeout(45000);
    const disconnect = await start(page, kind, false, 10);
    const before = await page.evaluate(() => ({ source: audio.src, clock: audio.currentTime }));
    await disconnect();
    await expect.poll(() => page.evaluate(kind => events.some(event => event.type === 'sync'
      && event.messages.some(message => message.includes(kind === 'crc' ? 'overlapping audio' : '% confidence'))), kind),
    { timeout: 15000 }).toBe(true);
    if (kind === 'pcm') {
      await expect.poll(() => page.evaluate(() => audio.src), { timeout: 15000 }).not.toBe(before.source);
    } else {
      expect(await page.evaluate(() => audio.src)).toBe(before.source);
    }
    await expect.poll(() => page.evaluate(() => player.state), { timeout: 15000 }).toBe('playing');
    const clock = await page.evaluate(() => audio.currentTime);
    await expect.poll(() => page.evaluate(() => audio.currentTime)).toBeGreaterThan(clock + 0.5);
    await expect.poll(() => page.evaluate(() => rms())).toBeGreaterThan(0.01);
    expect(await page.evaluate(() => events.some(event => event.type === 'retrytimeout'))).toBe(false);
    expect(await page.evaluate(() => events.flatMap(event => event.messages || [])
      .some(message => message.startsWith('Later-frame CRC recovery')))).toBe(false);
  });
}

for (const kind of ['crc-prefix', 'crc-prefix-split', 'crc-middle', 'crc-prefix-late', 'crc-prefix-long']) {
  test(`later CRC overlap handles ${kind}`, async ({ page }) => {
    test.setTimeout(30000);
    await page.addInitScript(() => {
      window.appended = [];
      const append = SourceBuffer.prototype.appendBuffer;
      SourceBuffer.prototype.appendBuffer = function(data) {
        appended.push(Array.from(new Uint8Array(data.buffer || data, data.byteOffset || 0, data.byteLength)));
        return append.call(this, data);
      };
    });
    const disconnect = await start(page, kind, false, 3);
    const before = await page.evaluate(() => ({ source: audio.src, clock: audio.currentTime,
      waits: events.filter(e => e.type === 'waiting').length }));
    await disconnect();
    const crc = !['crc-prefix-late', 'crc-prefix-long'].includes(kind);
    await expect.poll(() => page.evaluate(crc => events.some(e => e.type === 'sync'
      && e.messages.some(m => m.includes(crc ? 'overlapping audio' : '% confidence'))), crc),
    { timeout: 15000 }).toBe(true);
    const attribution = await page.evaluate(() => events.flatMap(e => e.messages || [])
      .filter(message => message.startsWith('Later-frame CRC recovery')));
    expect(attribution).toEqual(crc
      ? [`Later-frame CRC recovery skipped ${kind === 'crc-middle' ? 48 : 8} incoming frames.`] : []);
    if (!crc) await expect.poll(() => page.evaluate(() => audio.src), { timeout: 15000 }).not.toBe(before.source);
    const clock = await page.evaluate(() => audio.currentTime);
    await expect.poll(() => page.evaluate(() => audio.currentTime)).toBeGreaterThan(clock + 0.5);
    expect(await page.evaluate(() => rms())).toBeGreaterThan(0.01);
    if (crc) {
      expect(await page.evaluate(() => audio.src)).toBe(before.source);
      expect(await page.evaluate(() => audio.currentTime)).toBeGreaterThan(before.clock);
      expect(await page.evaluate(() => events.filter(e => e.type === 'waiting').length)).toBe(before.waits);
      // Decode containers only as far as extracting their MP3 payload. The
      // actual appended frames must be the original contiguous programme,
      // not a skipped or duplicated section that merely advances the clock.
      const actual = frames(Buffer.concat((await page.evaluate(() => appended)).map(a => Buffer.from(a))));
      const original = frames(await fs.readFile('tests/fixtures/recovery-128.mp3'));
      const first = original.findIndex(frame => frame.equals(actual[0]));
      expect(first).toBeGreaterThanOrEqual(0);
      expect(first).toBeLessThanOrEqual(1);
      expect(actual.length).toBeGreaterThan(count(12));
      expect(Buffer.concat(actual).equals(Buffer.concat(original.slice(first, first + actual.length)))).toBe(true);
    }
  });
}

test('stop cancels a pending later CRC search', async ({ page }) => {
  const disconnect = await start(page, 'crc-prefix-split', false, 3);
  await disconnect();
  await page.waitForTimeout(30);
  await page.evaluate(() => player.stop());
  await page.waitForTimeout(1200);
  expect(await page.evaluate(() => player.state)).toBe('stopped');
  expect(await page.evaluate(() => audio.paused)).toBe(true);
  expect(await page.evaluate(() => audio.src.startsWith('blob:'))).toBe(false);
  expect(await page.evaluate(() => events.flatMap(event => event.messages || [])
    .some(message => message.startsWith('Later-frame CRC recovery')))).toBe(false);
});

test('passive pre-append observations describe actual replenishment without changing playback', async ({ page }) => {
  test.setTimeout(45000);
  const request = page.waitForRequest(request => request.url().startsWith(origin + '/stream?'));
  await start(page, 'reserve', false, 3);
  const id = new URL((await request).url()).searchParams.get('id');
  await page.evaluate(() => {
    window.appendObservations = []; window.appendInputs = []; window.abortNext = false;
    window.abortedAppends = 0;
    audio.addEventListener('reserveappend', event => appendObservations.push(event.detail));
    const append = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function(data) {
      const media = audio.currentTime;
      let end = null;
      for (let n = 0; n < audio.buffered.length; n++) {
        if (audio.buffered.start(n) <= media && media <= audio.buffered.end(n)) end = audio.buffered.end(n);
      }
      const input = { media, end, reserve: end === null ? null : end - media };
      appendInputs.push(input);
      this.addEventListener('updateend', () => {
        input.completedMedia = audio.currentTime;
        for (let n = 0; n < audio.buffered.length; n++) {
          if (audio.buffered.start(n) <= input.completedMedia && input.completedMedia <= audio.buffered.end(n)) {
            input.completedEnd = audio.buffered.end(n);
          }
        }
      }, { once: true });
      const result = append.call(this, data);
      if (abortNext) {
        abortNext = false;
        // Let native processing extend coverage while its terminal events are
        // still queued. abort() then clears updating before those events run.
        const until = performance.now() + 50;
        while (performance.now() < until) { /* Deliberate isolated event-delivery delay. */ }
        this.addEventListener('abort', () => { abortedAppends++; }, { once: true });
        this.abort();
      }
      return result;
    };
  });
  const feed = seconds => page.request.get(`${origin}/feed?id=${id}&seconds=${seconds}`);
  await feed(1);
  await expect.poll(() => page.evaluate(() => appendObservations.length)).toBe(1);
  const observed = await page.evaluate(() => ({ observation: appendObservations[0], input: appendInputs[0],
    reserve: audio.buffered.end(0) - audio.currentTime, source: audio.currentSrc, clock: audio.currentTime }));
  expect(observed.observation.source).toBe(observed.source);
  expect(Math.abs(observed.observation.reserve - observed.input.reserve)).toBeLessThan(0.05);
  expect(observed.observation.rate).toBe(1);
  expect(observed.observation.completedMs).toBeGreaterThanOrEqual(observed.observation.ms);
  expect(observed.observation.completionMs).toBeGreaterThanOrEqual(0);
  expect(observed.observation.end).toBe(observed.input.end);
  expect(observed.observation.completedEnd).toBe(observed.input.completedEnd);
  expect(Math.abs(observed.observation.completedMedia - observed.input.completedMedia)).toBeLessThan(0.05);
  expect(observed.observation.completedMedia).toBeGreaterThanOrEqual(observed.observation.media);
  expect(observed.observation.completedEnd - observed.observation.end).toBeGreaterThan(0.5);
  expect(observed.reserve).toBeGreaterThan(observed.observation.reserve + 0.5);

  await feed(1);
  await expect.poll(() => page.evaluate(() => appendObservations.length)).toBe(2);
  expect(await page.evaluate(() => audio.currentSrc)).toBe(observed.source);
  await expect.poll(() => page.evaluate(() => audio.currentTime)).toBeGreaterThan(observed.clock);
  expect(await page.evaluate(() => rms())).toBeGreaterThan(0.01);

  await page.evaluate(() => audio.pause());
  await feed(1);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => appendObservations.length)).toBe(2);
  // The existing player may replace its container when resumed; that is not
  // caused by this observer and does not preserve the previous media clock.
  await page.evaluate(() => audio.play());
  await feed(1);
  await expect.poll(() => page.evaluate(() => appendObservations.length)).toBe(3);
  // Deliberate abort is not a continuity test: it can discard programme data
  // or trigger container replacement. It must never be reported as a refill.
  await page.evaluate(() => { abortNext = true; });
  await feed(1);
  await expect.poll(() => page.evaluate(() => abortedAppends)).toBe(1);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => appendObservations.length)).toBe(3);
});

test('MP3 append boundaries do not accumulate timestamp drift', async ({ page }) => {
  await page.route('**/*', route => route.request().url().startsWith(origin + '/')
    && !route.request().url().endsWith('/favicon.ico') ? route.continue() : route.abort());
  await page.goto(origin);
  await page.evaluate(() => {
    window.appended = [];
    const append = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function(data) {
      // Observe the actual bytes passed to native MSE; do not fake its timing.
      appended.push(Array.from(new Uint8Array(data)));
      return append.call(this, data);
    };
  });
  await page.addScriptTag({ url: `${origin}/vendor/icecast-metadata-player-1.17.13.main.min.js` });
  await page.evaluate(url => {
    window.audio = new Audio(); audio.muted = true;
    window.player = new IcecastMetadataPlayer(url, { audioElement: audio, metadataTypes: [] });
    document.querySelector('#start').onclick = () => player.play();
  }, `${origin}/timing`);
  await page.click('#start');
  await expect.poll(() => page.evaluate(() => audio.buffered.length ? audio.buffered.end(0) : 0),
    { timeout: 15000 }).toBeGreaterThan(51);
  // Finish the last few writes before comparing the completed append sequence.
  await page.waitForTimeout(250);
  // The parser may retain its last frames awaiting more input. Count samples
  // actually appended, independently of the browser's reported timestamps.
  const chunks = (await page.evaluate(() => appended)).map(data => Buffer.from(data));
  function samples(data) {
    if (!data.length) return 0;
    if (data.readUInt32BE(0) >>> 21 === 0x7ff) return frames(data).length * 1152;
    let count = 0;
    for (let offset = 0; offset + 8 <= data.length;) {
      const size = data.readUInt32BE(offset);
      const type = data.toString('ascii', offset + 4, offset + 8);
      if (size < 8 || offset + size > data.length) throw new Error('Invalid MP4 box');
      if (type === 'moof' || type === 'traf') count += samples(data.subarray(offset + 8, offset + size));
      if (type === 'trun') count += data.readUInt32BE(offset + 12) * 1152;
      offset += size;
    }
    return count;
  }
  const expected = chunks.reduce((total, data) => total + samples(data), 0) / 44100;
  const actual = await page.evaluate(() => audio.buffered.end(audio.buffered.length - 1));
  expect(expected).toBeGreaterThan(51);
  expect(Math.abs(actual - expected)).toBeLessThan(0.00001);
  await expect.poll(() => page.evaluate(() => audio.currentTime)).toBeGreaterThan(1);
});

test('delayed PCM handoff resumes decoded audio after the old retry deadline', async ({ page }) => {
  const disconnect = await start(page);
  const source = await page.evaluate(() => audio.src);
  await disconnect();
  await expect.poll(() => page.evaluate(() => {
    return events.some(e => e.type === 'sync' && e.messages.some(m => m.includes('% confidence')));
  })).toBe(true);
  await expect.poll(() => page.evaluate(() => audio.src), { timeout: 15000 }).not.toBe(source);
  await expect.poll(() => page.evaluate(() => player.state)).toBe('playing');
  await expect.poll(() => page.evaluate(() => audio.currentTime)).toBeGreaterThan(0.7);
  await expect.poll(() => page.evaluate(() => rms())).toBeGreaterThan(0.01);
  expect(await page.evaluate(() => events.some(e => e.type === 'retrytimeout'))).toBe(false);
});

test('late successful play completion cannot revive an explicitly stopped player', async ({ page }) => {
  await start(page, 'pcm', true);
  await expect.poll(() => page.evaluate(() => Boolean(window.releasePlay))).toBe(true);
  await page.evaluate(async () => { await player.stop(); releasePlay(); });
  await expect.poll(() => page.evaluate(() => player.state)).toBe('stopped');
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => ({ state: player.state, paused: audio.paused, clock: audio.currentTime })))
    .toEqual({ state: 'stopped', paused: true, clock: 0 });
});

test('a real outage still times out once, one retry interval after audio waits', async ({ page }) => {
  const disconnect = await start(page, 'outage');
  await disconnect();
  await expect.poll(() => page.evaluate(() => player.state), { timeout: 7000 }).toBe('stopped');
  const result = await page.evaluate(() => {
    const retry = events.find(e => e.type === 'retrying');
    const waiting = events.find(e => e.type === 'waiting' && e.at > retry.at);
    const timeouts = events.filter(e => e.type === 'retrytimeout');
    return { count: timeouts.length, delay: timeouts[0].at - waiting.at, paused: audio.paused };
  });
  expect(result.count).toBe(1);
  expect(result.paused).toBe(true);
  expect(result.delay).toBeGreaterThanOrEqual(950);
  expect(result.delay).toBeLessThan(1800);
});

test('identical-frame reconnection continues without resetting the clock', async ({ page }) => {
  const disconnect = await start(page, 'crc');
  await expect.poll(() => page.evaluate(() => audio.currentTime)).toBeGreaterThan(2.5);
  const before = await page.evaluate(() => audio.currentTime);
  await disconnect();
  await expect.poll(() => page.evaluate(() => {
    return events.some(e => e.type === 'sync' && e.messages.some(m => m.includes('overlapping audio')));
  })).toBe(true);
  expect(await page.evaluate(() => audio.currentTime)).toBeGreaterThanOrEqual(before);
  await expect.poll(() => page.evaluate(() => audio.currentTime)).toBeGreaterThan(before + 0.5);
  expect(await page.evaluate(() => player.state)).toBe('playing');
  expect(await page.evaluate(() => events.some(e => e.type === 'retrytimeout'))).toBe(false);
  // A completed retry must not leave a waiting continuation which cuts short
  // the next retry. Seek near the buffered end to exercise this without a long wait.
  await disconnect(true);
  await expect.poll(() => page.evaluate(() => player.state)).toBe('retrying');
  await page.evaluate(() => { audio.currentTime = audio.buffered.end(audio.buffered.length - 1) - 0.2; });
  await expect.poll(() => page.evaluate(() => player.state)).toBe('stopped');
  const delay = await page.evaluate(() => {
    const retry = events.filter(e => e.type === 'retrying').at(-1);
    const waiting = events.find(e => e.type === 'waiting' && e.at > retry.at);
    return events.find(e => e.type === 'retrytimeout').at - waiting.at;
  });
  expect(delay).toBeGreaterThanOrEqual(950);
});

test('app offers Play after a terminal retry timeout and can restart', async ({ page, baseURL }) => {
  test.setTimeout(65000);
  const id = `${Date.now()}-app-terminal`;
  const url = `${origin}/stream?id=${id}&kind=reserve&initial=11`;
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem('streamsEverInitialized', 'true');
    localStorage.setItem('bpmEnabled', 'false');
    localStorage.setItem('visualiserEnabled', 'false');
  });
  await page.route('**/*', route => {
    const url = route.request().url();
    return url.startsWith(origin + '/') || url.startsWith(baseURL + '/')
      ? route.continue() : route.abort();
  });
  await page.goto('/player.html');
  await page.waitForFunction(() => liveProbeReady);
  await page.mouse.click(1, 1);
  await page.evaluate(url => {
    volume.mute();
    playStream(url, 'Synthetic terminal timeout', true);
  }, url);
  await expect.poll(() => page.evaluate(() => aud.currentTime), { timeout: 15000 }).toBeGreaterThan(0.5);
  await expect(page.locator('#playPauseBtn')).toHaveText('❚❚');
  await page.request.get(`${origin}/break?id=${id}&unavailable=true`);
  await expect.poll(() => page.evaluate(() => streamPlayer.state)).toBe('retrying');
  await expect(page.locator('#playPauseBtn')).toHaveText('❚❚');
  await expect.poll(() => page.evaluate(() => streamPlayer.state), { timeout: 45000 }).toBe('stopped');
  await expect(page.locator('#playPauseBtn')).toHaveText('▶');
  await expect(page.locator('#timeDisplay')).toHaveText(/PAUSED/);
  // A new connection to the same synthetic station can supply audio again.
  sessions.delete(id);
  await page.locator('#playPauseBtn').click();
  await expect.poll(() => page.evaluate(() => aud.currentTime), { timeout: 15000 }).toBeGreaterThan(0.5);
  await expect(page.locator('#playPauseBtn')).toHaveText('❚❚');
  await expect(page.locator('#timeDisplay')).toHaveText(/LIVE/);
});

test('reserve-building preferences persist across reload without starting idle playback', async ({ page, baseURL }) => {
  await page.route('**/*', route => route.request().url().startsWith(baseURL + '/') ? route.continue() : route.abort());
  await page.goto('/player.html');
  await page.evaluate(() => { localStorage.clear(); localStorage.setItem('streamsEverInitialized', 'true'); });
  await page.reload();
  expect(await page.evaluate(() => streamRateControl.status().buildingPreference))
    .toEqual({ enabled: true, targetSeconds: 60, emergencyBelowSeconds: 50 });
  await page.evaluate(() => {
    streamRateControl.reserveBuilding(true, { emergencyBelowSeconds: 40 });
    streamRateControl.reserveBuilding(false);
  });
  await page.reload();
  expect(await page.evaluate(() => streamRateControl.status().buildingPreference))
    .toEqual({ enabled: false, targetSeconds: 60, emergencyBelowSeconds: 40 });
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('streamReserveBuilding'))))
    .toEqual({ enabled: false, targetSeconds: 60, emergencyBelowSeconds: 40 });
  expect(await page.evaluate(() => ({ phase: streamRateControl.status().phase,
    recovery: streamRateControl.status().recovery, player: streamPlayer, rate: aud.playbackRate, paused: aud.paused })))
    .toEqual({ phase: 'off', recovery: null, player: null, rate: 1, paused: true });
});

test.describe('limited patience app recovery', () => {
  test.beforeEach(async ({ page, baseURL }, testInfo) => {
    await page.addInitScript(freshBuilding => {
      localStorage.clear();
      localStorage.setItem('streamsEverInitialized', 'true');
      localStorage.setItem('bpmEnabled', 'false');
      localStorage.setItem('visualiserEnabled', 'false');
      // Existing recovery cases retain their explicit opt-out/custom band.
      // The default-building replay exercises fresh 60/50 storage instead.
      if (!freshBuilding) localStorage.setItem('streamReserveBuilding', JSON.stringify({
        enabled: false, targetSeconds: 30, emergencyBelowSeconds: 20
      }));
      window.programmeWaits = [];
      window.addEventListener('DOMContentLoaded', () => {
        document.querySelector('audio').addEventListener('waiting', () => {
          const audio = document.querySelector('audio');
          if (audio.src.startsWith('blob:') && audio.currentTime > 1) programmeWaits.push(performance.now());
        });
      });
    }, testInfo.title.endsWith(': default-building'));
    await page.route('**/*', route => {
      const url = route.request().url();
      return url.startsWith(origin + '/') || url.startsWith(baseURL + '/') ? route.continue() : route.abort();
    });
    await page.goto('/player.html');
    await page.waitForFunction(() => liveProbeReady);
    await page.mouse.click(1, 1);
  });

  for (const [mode, cached] of [['direct', false], ['relay', false], ['direct', true], ['ordered', false]]) {
    test(`${mode} route decodes synthetic audio without proxy URL flags${cached ? ' despite an unavailable saved playlist' : ''}`, async ({ page }) => {
      const requests = [];
      const audio = await fs.readFile('tests/fixtures/recovery-128.mp3');
      const chunks = [];
      for (let offset = 0; offset < audio.length; offset += 16384) {
        const chunk = audio.subarray(offset, offset + 16384);
        chunks.push(chunk);
        if (chunk.length === 16384) chunks.push(Buffer.from([0]));
      }
      await page.route('https://station.example/**', route => {
        if (route.request().method() === 'OPTIONS') return route.fulfill({
          status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' }
        });
        requests.push(route.request().url());
        return route.fulfill({ contentType: 'audio/mpeg', body: Buffer.concat(chunks), headers: {
          'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'icy-metaint', 'icy-metaint': '16384'
        } });
      });
      await page.evaluate(({ mode, cached }) => {
        const url = 'https://station.example/fixture.mp3?signature=unchanged';
        if (cached) fetchPlaylist = async () => { throw new TypeError('Synthetic playlist unavailable'); };
        setCurrentStream(url, 'Synthetic route', cached ? 'https://station.example/list.pls' : mode === 'direct' ? url : 'http://original.invalid/live',
          mode === 'ordered' ? { mode, routes: [{ mode: 'direct', url }] } : mode === 'direct' ? { mode } : { mode, url });
        volume.mute();
        playStream(url, 'Synthetic route', true);
      }, { mode, cached });
      await expect.poll(() => page.evaluate(() => aud.currentTime), { timeout: 15000 }).toBeGreaterThan(.5);
      expect(await page.evaluate(() => streamPlayer.playbackMethod)).toBe('mediasource');
      expect(await page.evaluate(() => aud.buffered.end(0))).toBeGreaterThan(9.5);
      expect(requests).toEqual(['https://station.example/fixture.mp3?signature=unchanged']);
      expect(await page.evaluate(() => playbackDiagnostics.report().transitions
        .find(e => e.type === 'route-selected')?.routeType)).toBe(mode === 'relay' ? 'relay' : 'direct');
      await page.locator('#playPauseBtn').click();
    });
  }

  // Keep the real app/vendor and native MSE startup, then control only observed
  // media time/reserve and browser time to replay sparse multi-minute evidence.
  async function observePlayback(page, id, kind = 'patience', installClock = true) {
    if (installClock) await page.clock.install();
    await page.evaluate(url => { volume.mute(); playStream(url, 'Recovery policy replay', true); },
      `${origin}/stream?id=${id}&kind=${kind}&initial=12&replacement=0&flow=true`);
    await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(.5);
    await page.evaluate(() => {
      window.observation = { moving: true, reserve: 8, at: performance.now(), clock: aud.currentTime };
      Object.defineProperty(aud, 'currentTime', { configurable: true, get: () => observation.clock
        + (observation.moving ? (performance.now() - observation.at) / 1000 : 0),
      set: value => {
        observation.clock = value; observation.at = performance.now();
        Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime').set.call(aud, value);
      } });
      Object.defineProperty(aud, 'buffered', { configurable: true, get: () => ({ length: 1,
        start: () => 0, end: () => aud.currentTime + observation.reserve }) });
      window.observeWait = () => {
        observation.clock = aud.currentTime; observation.at = performance.now(); observation.moving = false;
        aud.dispatchEvent(new Event('waiting'));
      };
      window.observePlaying = () => {
        observation.at = performance.now(); observation.moving = true;
        aud.dispatchEvent(new Event('playing'));
      };
    });
    await page.clock.runFor(1000);
  }

  test('refilled native waits warn immediately and qualify only at the third start and five seconds', async ({ page }) => {
    const id = `${Date.now()}-app-refilled-waits`;
    await observePlayback(page, id);
    const warning = page.getByRole('status').filter({ hasText: 'Playback issues detected…' });
    await page.evaluate(() => observeWait());
    await expect(warning).toBeVisible();
    if (test.info().project.name === 'chromium') await page.screenshot({ path: '.amp/in/artifacts/recovery-warning.png' });
    await page.clock.runFor(2000);
    await page.evaluate(() => observePlaying());
    // Playing alone must not dismiss feedback; clock progress must confirm it.
    await expect(warning).toBeVisible();
    await page.clock.runFor(500);
    await expect(warning).toHaveCount(0);
    await page.evaluate(() => observeWait());
    await page.clock.runFor(2500);
    expect(sessions.get(id).requests).toBe(1);
    await page.evaluate(() => observePlaying());
    await page.clock.runFor(500);
    await page.evaluate(() => observeWait());
    await page.clock.runFor(250);
    expect(sessions.get(id).requests).toBe(1);
    await page.clock.runFor(500);
    await expect.poll(() => sessions.get(id).requests).toBe(2);
    const restart = await page.evaluate(() => playbackDiagnostics.report().transitions.find(e => e.type === 'patience-restart'));
    expect(restart).toMatchObject({ trigger: 'repeated-waits', waitCount: 3, windowMs: 30000 });
    expect(restart.waitingMs).toBeGreaterThanOrEqual(5000);
    expect(restart.bufferSeconds).toBe(8);
    expect(restart.episodeMs).toBeLessThan(7000);
    await expect(page.getByRole('status').filter({ hasText: 'Reconnecting…' })).toHaveCount(1);
    if (test.info().project.name === 'chromium') await page.screenshot({ path: '.amp/in/artifacts/recovery-reconnecting.png' });
    await page.locator('#playPauseBtn').click();
    await expect(page.getByRole('status').filter({ hasText: /Playback issues|Reconnecting|Buffering/ })).toHaveCount(0);
  });

  test('a nonempty stalled wait qualifies at twenty seconds, but moving audio and old pairs do not', async ({ page }) => {
    const id = `${Date.now()}-app-stalled-wait`;
    await observePlayback(page, id);
    await page.evaluate(() => aud.dispatchEvent(new Event('waiting')));
    await page.clock.runFor(31000); // The programme clock still advances; this wait then expires.
    expect(sessions.get(id).requests).toBe(1);
    await page.evaluate(() => observeWait());
    await page.clock.runFor(2000);
    await page.evaluate(() => observePlaying());
    await page.clock.runFor(500);
    await page.evaluate(() => observeWait());
    await page.clock.runFor(3100);
    await page.evaluate(() => observePlaying());
    await page.clock.runFor(30500); // That pair must expire before the next wait.
    expect(sessions.get(id).requests).toBe(1);
    await page.evaluate(() => observeWait());
    await page.clock.runFor(19750);
    expect(sessions.get(id).requests).toBe(1);
    await page.clock.runFor(500);
    await expect.poll(() => sessions.get(id).requests).toBe(2);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .find(e => e.type === 'patience-restart')?.trigger)).toBe('stalled-wait');
  });

  test('passive onset does not stop audio, but later recovery inherits its exhausted outer budget', async ({ page }) => {
    const id = `${Date.now()}-app-episode-budget`;
    await observePlayback(page, id);
    await page.evaluate(() => observeWait());
    await page.clock.runFor(1000);
    await page.evaluate(() => observePlaying());
    // Each short interruption prevents rearm, without qualifying replacement.
    for (let i = 0; i < 3; i++) {
      await page.clock.runFor(40000);
      await page.evaluate(() => observeWait());
      await page.clock.runFor(250);
      await page.evaluate(() => observePlaying());
    }
    await page.clock.runFor(500);
    expect(sessions.get(id).requests).toBe(1);
    await expect(page.locator('#playPauseBtn')).toHaveText('❚❚');
    await page.evaluate(() => observeWait());
    await page.clock.runFor(20250);
    await expect(page.locator('#playPauseBtn')).toHaveText('▶');
    expect(sessions.get(id).requests).toBe(1);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(e => e.type === 'patience-timeout'))).toMatchObject({ outcome: 'episode-deadline', remainingMs: 0 });
  });

  test('pending decoder cleanup cannot extend the shared episode deadline', async ({ page }) => {
    const id = `${Date.now()}-app-cleanup-budget`;
    await observePlayback(page, id);
    await page.evaluate(() => observeWait());
    await page.clock.runFor(1000);
    await page.evaluate(() => observePlaying());
    for (let i = 0; i < 2; i++) {
      await page.clock.runFor(40000);
      await page.evaluate(() => observeWait());
      await page.clock.runFor(250);
      await page.evaluate(() => observePlaying());
    }
    await page.clock.runFor(10000);
    await page.evaluate(() => {
      const player = streamPlayer, detach = player.detachAudioElement.bind(player);
      player.detachAudioElement = async () => {
        await new Promise(resolve => { window.releaseCleanup = resolve; });
        await detach();
      };
      observeWait();
    });
    await page.clock.runFor(20250);
    await expect.poll(() => page.evaluate(() => Boolean(window.releaseCleanup))).toBe(true);
    await page.clock.runFor(10000);
    await expect(page.locator('#playPauseBtn')).toHaveText('▶');
    await page.evaluate(() => releaseCleanup());
    expect(sessions.get(id).requests).toBe(1);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(e => e.type === 'patience-timeout'))).toMatchObject({ outcome: 'episode-deadline' });
  });

  test('one healthy minute clears a passive episode and gives the next stall its own budget', async ({ page }) => {
    const id = `${Date.now()}-app-passive-rearm`;
    await observePlayback(page, id);
    await page.evaluate(() => observeWait());
    await page.clock.runFor(1000);
    await page.evaluate(() => observePlaying());
    await page.clock.runFor(121000); // Healthy playback crosses the old outer deadline.
    await expect(page.locator('#playPauseBtn')).toHaveText('❚❚');
    await page.evaluate(() => observeWait());
    await page.clock.runFor(20250);
    await expect.poll(() => sessions.get(id).requests).toBe(2);
    const restart = await page.evaluate(() => playbackDiagnostics.report().transitions.find(e => e.type === 'patience-restart'));
    expect(restart.episodeMs).toBeLessThan(21000);
    expect(restart.remainingMs).toBeGreaterThan(99000);
  });

  for (const stalled of ['headers', 'body', 'playready']) test(`HTTP handoff and late ${stalled} share the first interruption deadline`, async ({ page }) => {
    const id = `${Date.now()}-app-http-outer-deadline-${stalled}`;
    await observePlayback(page, id, 'http');
    await page.evaluate(() => observeWait());
    await page.clock.runFor(1000);
    await page.evaluate(() => observePlaying());
    for (let i = 0; i < 2; i++) {
      await page.clock.runFor(40000);
      await page.evaluate(() => observeWait());
      await page.clock.runFor(250);
      await page.evaluate(() => observePlaying());
    }
    await page.clock.runFor(10000);
    sessions.get(id).plan = [401, stalled === 'playready' ? 'body' : stalled];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .some(e => e.type === 'http-retry-scheduled'))).toBe(true);
    await page.clock.runFor(2500);
    await expect.poll(() => sessions.get(id).requests).toBe(3);
    // Jump the monotonic clock only: no watchdog tick has had an opportunity
    // to stop the request before its successful late HTTP response arrives.
    await page.evaluate(stalled => {
      const now = performance.now.bind(performance);
      const expire = () => { performance.now = () => now() + 31000; };
      if (stalled === 'playready') {
        delete aud.currentTime; delete aud.buffered;
        window.lateProgrammeStarts = 0;
        aud.addEventListener('play', () => { if (aud.src.startsWith('blob:')) lateProgrammeStarts++; });
        // The library emits this after real MSE buffering, immediately before
        // its own programme play callback. Capture runs before that callback.
        streamPlayer.addEventListener('playready', expire, { capture: true, once: true });
      } else expire();
    }, stalled);
    const response = sessions.get(id).response;
    if (stalled === 'headers') {
      response.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Access-Control-Allow-Origin': '*' });
      response.flushHeaders();
    } else if (stalled === 'playready') {
      // Valid ICY-framed MP3 reaches the decoder before expiry; only its final
      // permission to play is delayed beyond the shared episode deadline.
      const data = Buffer.concat(frames(await fs.readFile('tests/fixtures/recovery-128.mp3')).slice(0, count(12)));
      for (let at = 0; at < data.length; at += 16384) {
        response.write(data.subarray(at, at + 16384));
        if (at + 16384 <= data.length) response.write(Buffer.from([0]));
      }
    } else response.write(Buffer.from([1])); // Expired bytes must not reach the decoder.
    await expect(page.locator('#playPauseBtn')).toHaveText('▶');
    expect(sessions.get(id).requests).toBe(3);
    const result = await page.evaluate(() => playbackDiagnostics.report().transitions);
    expect(result.findLast(e => e.type === 'http-recovery-stopped')).toMatchObject({ outcome: 'episode-deadline', remainingMs: 0 });
    expect(result.some(e => e.type === 'http-resumed')).toBe(false);
    if (stalled === 'playready') expect(await page.evaluate(() => lateProgrammeStarts)).toBe(0);
    await expect(page.getByRole('status').filter({ hasText: /Playback issues|Reconnecting|Buffering/ })).toHaveCount(0);
  });

  for (const kind of ['falling', 'near-balanced', 'rising', 'unstable', 'boundary', 'supported-step', 'returning-dip', 'long-returning-dip', 'supported-retry', 'building', 'configured-building', 'refining-building', 'growing-building', 'long-running-building', 'default-building', 'critical-building']) test(`reserve refinement uses independent normalized evidence: ${kind}`, async ({ page }) => {
    test.setTimeout(90000);
    const building = kind.endsWith('building');
    const targetSeconds = kind === 'default-building' ? 60 : building && kind !== 'building' ? 40 : 30;
    // Accelerate only the two reserve owners, as in the native recovery fixture
    // above. Running every app/vendor timer for an hour is needlessly expensive.
    await page.addInitScript(() => {
      let now = 0, serial = 0;
      const timers = new Map();
      window.reserveClock = {
        performance: { now: () => now, timeOrigin: Date.now() },
        setInterval(fn, ms) { const id = ++serial; timers.set(id, { fn, ms, at: now + ms }); return id; },
        clearInterval(id) { timers.delete(id); },
        advance(ms) {
          for (let i = 0; i < ms; i += 1000) {
            now += 1000; reserveClock.beforeTick?.();
            for (const t of [...timers.values()]) if (t.at <= now) { t.at += t.ms; t.fn(); }
          }
        }
      };
    });
    const control = (await fs.readFile('stream-player.js', 'utf8'))
      .replace('const streamRateControl = (() => {', 'const streamRateControl = ((performance, setInterval, clearInterval) => {')
      .replace('})();\n// Navigation closes', '})(reserveClock.performance, reserveClock.setInterval, reserveClock.clearInterval);\n// Navigation closes');
    const reserve = (await fs.readFile('stream-reserve.js', 'utf8'))
      .replace('const reserveView = (() => {', 'const reserveView = ((performance, setInterval) => {')
      .replace(/\}\)\(\);\s*$/, '})(reserveClock.performance, reserveClock.setInterval);');
    await page.route('**/stream-player.js*', route => route.fulfill({ contentType: 'text/javascript', body: control }));
    await page.route('**/stream-reserve.js*', route => route.fulfill({ contentType: 'text/javascript', body: reserve }));
    await page.reload();
    await page.waitForFunction(() => liveProbeReady); await page.mouse.click(1, 1);
    await page.evaluate(url => { volume.mute(); playStream(url, 'Completion replay', true); },
      `${origin}/stream?id=${Date.now()}-app-completion-${kind}&kind=patience&initial=12&replacement=0&flow=true`);
    await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(.5);
    await page.evaluate(kind => {
      const building = kind.endsWith('building');
      // Native startup is real. The following hour is an observation replay,
      // not an hour of decoded programme; isolate unrelated real media faults.
      window.requestAnimationFrame = () => 0;
      for (const type of ['waiting', 'pause', 'ended', 'seeking', 'error', 'emptied']) {
        aud.addEventListener(type, event => { if (event.isTrusted) event.stopImmediatePropagation(); }, true);
      }
      for (const [key, value] of Object.entries({ paused: false, ended: false, seeking: false, readyState: 4, error: null })) {
        Object.defineProperty(aud, key, { configurable: true, get: () => value });
      }
      const clock = reserveClock.performance;
      const media = aud.currentTime;
      Object.defineProperty(aud, 'currentTime', { configurable: true, get: () => media + clock.now() / 1000 });
      // The growing baseline reaches its target sooner; start lower so its
      // completed build also earns the full settling envelope before handback.
      let amber = kind === 'critical-building' ? 40 : kind === 'growing-building' ? 10 : building ? 16 : 7.5;
      reserveClock.setReserve = value => { amber = value; };
      Object.defineProperty(aud, 'buffered', { configurable: true, get: () => ({ length: 1,
        start: () => 0, end: () => aud.currentTime + (building ? amber
          : clock.now() < 70000 ? 8.25 : clock.now() >= 4200000 ? 12.25 : 5) }) });
      // Leave enough headroom below 10s for the rising control to remain in
      // recovery until the explicit replenishment near the end of this replay.
      reserveClock.beforeTick = () => {
        const ms = clock.now(), t = ms / 1000;
        const balance = kind === 'growing-building' ? -120 : kind === 'refining-building' ? -320
          : building || kind === 'near-balanced' ? 0 : kind === 'rising' ? 50
          : kind === 'unstable' ? (t < 2500 ? -600 : 600) : -200;
        // The replay's media clock advances at 1x. Produce a reserve slope
        // whose independently specified nominal balance is correct at any rate.
        amber += (1 + balance / 1e6) / aud.playbackRate - 1;
        // Keep this policy replay low beyond two hours and through a subsequent
        // explicit abort, so reserve replenishment cannot mask a time-based exit.
        if (kind === 'long-running-building') amber = ms < 70000 ? 16 : 7;
        // Move these edges 90s earlier with the longer confirmation lag: one
        // remains unavailable at completion; the other has confirmed resumption.
        if (kind === 'boundary' && ms === 4010000 || kind === 'supported-step' && ms === 3810000) amber -= 3;
        // Finish with a real low-reserve crossing too, not only a high current
        // reading. The 10s completion floor applies even to the 8s startup.
        if (!building && ms === 4200000) amber += 5;
        if (kind === 'supported-retry' && ms === 4100000) {
          streamRateControl.interrupt('retry'); amber += 3;
        }
        // This synthetic append precedes the actuator's write in the same
        // simulated millisecond. Preserve that order for ramp normalization.
        const beforeWrite = building ? .01 : 0;
        aud.dispatchEvent(new CustomEvent('reserveappend', { detail: { source: aud.currentSrc,
          ms: ms - beforeWrite, media: aud.currentTime - beforeWrite / 1000, rate: aud.playbackRate, completionMs: 1,
          // Retain the short-dip regression and a longer delivery dip. Five-second
          // minimum aggregation can extend the observed return by one interval.
          reserve: amber - (kind === 'returning-dip' && t >= 3900 && t < 3925
            || kind === 'long-returning-dip' && t >= 3600 && t < 3670 ? 2 : 0) } }));
      };
      // History and visibility cannot alter the shared six-hour estimate.
      reserveView.show(false);
      document.getElementById('reserveHistory').value = '0.25';
      document.querySelector('[data-reserve-trace="correction"]').checked = false;
      streamRateControl.arm();
      if (kind === 'growing-building') {
        streamRateControl.correct(-300); reserveClock.advance(70000);
      }
      streamRateControl.recovery(true, { refine: true });
      if (kind === 'critical-building') {
        streamRateControl.reserveBuilding(true, { targetSeconds: 40, emergencyBelowSeconds: 25 });
        reserveClock.advance(70000);
        streamRateControl.reserveBuilding(false);
        reserveClock.setReserve(35); reserveClock.advance(310000);
        streamRateControl.reserveBuilding(true); reserveClock.advance(2000);
        window.criticalStart = { player: streamPlayer, source: aud.currentSrc,
          status: streamRateControl.status(), at: clock.now() };
        aud.dispatchEvent(new CustomEvent('reserveappend', { detail: { source: aud.currentSrc,
          ms: clock.now(), rate: aud.playbackRate, reserve: 4.99 } }));
        reserveClock.advance(1000);
        return;
      }
      if (building && kind !== 'building' && kind !== 'default-building') {
        window.buildingPlayer = streamPlayer; window.buildingSource = aud.currentSrc;
        window.builderRefinements = [];
        window.addEventListener('streamratecontrolrefined', () => builderRefinements.push(playbackDiagnostics.report()));
        streamRateControl.reserveBuilding(true, { targetSeconds: 40, emergencyBelowSeconds: 25 });
      } else if (kind === 'building') streamRateControl.reserveBuilding(true);
    }, kind);
    if (kind === 'critical-building') {
      const urgent = await page.evaluate(() => ({ before: criticalStart.status,
        after: streamRateControl.status(), elapsed: reserveClock.performance.now() - criticalStart.at,
        critical: streamRateControl.report().events.filter(e => e.type === 'reserve-building-critical') }));
      expect(urgent.before.recovery.mode, JSON.stringify(urgent)).toBe('recovery');
      expect(urgent.before.actual).not.toBe(urgent.before.target);
      expect(urgent.after.recovery.building).toMatchObject({ active: true, phase: 'building', reason: 'critical-reserve' });
      expect(urgent.after.recovery.mode).toBe('baseline');
      expect(urgent.after.target).toBe(.99);
      expect(urgent.before.actual - urgent.after.actual).toBeCloseTo(.01 / 300, 10);
      expect(urgent.elapsed).toBe(1000);
      expect(urgent.critical).toHaveLength(1);
      expect(urgent.critical[0]).toMatchObject({ reserveSource: 'low', reserve: 4.99 });
      await page.evaluate(() => {
        for (let ms = 0; ms < 7200000 && streamRateControl.status().recovery.building.active; ms += 1000) reserveClock.advance(1000);
        reserveClock.advance(60000);
      });
      const completed = await page.evaluate(() => ({ status: streamRateControl.status(),
        samePlayer: streamPlayer === criticalStart.player, sameSource: aud.currentSrc === criticalStart.source }));
      expect(completed.samePlayer).toBe(true); expect(completed.sameSource).toBe(true);
      expect(completed.status.recovery.building.active).toBe(false);
      expect(completed.status.actual).toBe(1);
      expect(completed.status.recovery.reference).toBeCloseTo(40, 10);
      expect(completed.status.recovery.baselinePpm).toBe(0);
      expect(completed.status.recovery.currentReserve).toBeGreaterThanOrEqual(40);
      await page.evaluate(() => streamStop());
      return;
    }
    if (building) {
      await page.evaluate(() => {
        for (let ms = 0; ms < 3600000 && !streamRateControl.status().recovery.building.active; ms += 1000) reserveClock.advance(1000);
        reserveClock.advance(150000);
      });
      const built = await page.evaluate(() => ({ status: streamRateControl.status(), estimate: reserveView.estimate('amber') }));
      expect(built.status.recovery.building.active, JSON.stringify(built)).toBe(true);
      expect(built.status.recovery.building.phase, JSON.stringify(built)).toBe('building');
      expect(built.status.actual).toBeCloseTo(kind === 'growing-building' ? .9947 : .995, 6);
      expect(built.status.recovery.baselinePpm).toBeCloseTo(kind === 'growing-building' ? -300 : 0, 6);
      expect(built.status.recovery.refinementPending).toBe(false);
      expect(built.estimate.available, JSON.stringify(built.estimate)).toBe(false);
      if (kind === 'long-running-building') {
        await page.evaluate(() => reserveClock.advance(streamRateControl.status().recovery.building.startedAt
          + 7500000 - reserveClock.performance.now()));
        const continuing = await page.evaluate(() => streamRateControl.status());
        expect(continuing.recovery.building).toMatchObject({ enabled: true, active: true, phase: 'building' });
        expect(continuing.target).toBe(.99);
        expect(continuing.actual).toBe(.99);
        await page.evaluate(() => streamRateControl.recovery(true, { refine: false }));
        await page.evaluate(() => reserveClock.advance(310000));
        expect((await page.evaluate(() => streamRateControl.status())).recovery.building)
          .toMatchObject({ enabled: true, active: true, phase: 'building', aborted: false });
        await page.evaluate(() => { streamRateControl.reserveBuilding(false); reserveClock.advance(310000); });
        const end = await page.evaluate(() => ({ status: streamRateControl.status(),
          reports: builderRefinements, samePlayer: streamPlayer === buildingPlayer, sameSource: aud.currentSrc === buildingSource }));
        expect(end.status.recovery.building).toMatchObject({ aborted: true, enabled: false, active: false });
        expect(end.status.recovery.mode).toBe('recovery');
        expect(end.status.actual).toBe(.9995);
        expect(end.status.recovery.baselinePpm).toBe(0);
        expect(end.status.recovery.reference).toBeLessThan(40);
        expect(end.status.recovery.refinementQualification.applied).toBe(false);
        expect(end.samePlayer).toBe(true); expect(end.sameSource).toBe(true);
        expect(end.reports).toHaveLength(0);
        return;
      }
      await page.evaluate(() => {
        for (let ms = 0; ms < 7200000 && streamRateControl.status().recovery.building.active; ms += 1000) reserveClock.advance(1000);
      });
      const completed = await page.evaluate(() => streamRateControl.status());
      expect(completed.recovery.building.active).toBe(false);
      if (kind === 'refining-building' || kind === 'growing-building') {
        const baseline = kind === 'growing-building' ? -300 : 0;
        expect(completed.actual, JSON.stringify(completed)).toBeCloseTo(1 + baseline / 1e6, 10);
        expect(completed.target).toBeCloseTo(1 + baseline / 1e6, 10);
        expect(completed.recovery.baselinePpm).toBeCloseTo(baseline, 6);
        expect(completed.recovery.mode).toBe('baseline');
        expect(completed.recovery.refinementQualification).toMatchObject({ applied: false, decisionSource: 'scheduled' });
        const evidence = await page.evaluate(() => ({ reports: builderRefinements,
          samePlayer: streamPlayer === buildingPlayer, sameSource: aud.currentSrc === buildingSource }));
        expect(evidence.samePlayer).toBe(true); expect(evidence.sameSource).toBe(true);
        expect(evidence.reports).toHaveLength(0);
        // Only the next independent opportunity may use the retained evidence.
        await page.evaluate(() => reserveClock.advance(streamRateControl.status().recovery.refinement.nextCheckMs - reserveClock.performance.now()));
        const scheduled = await page.evaluate(() => streamRateControl.status().recovery.refinementQualification);
        expect(scheduled).toMatchObject({ applied: true, decisionSource: 'scheduled',
          direction: kind === 'growing-building' ? 'increase' : 'decrease' });
        expect(await page.evaluate(() => builderRefinements.length)).toBe(1);
        await page.evaluate(() => streamStop());
        return;
      }
      expect(completed.actual).toBe(1);
      expect(completed.recovery.baselinePpm).toBe(0);
      expect(completed.recovery.currentReserve).toBeGreaterThanOrEqual(targetSeconds);
      expect(completed.recovery.currentReserve).toBeLessThan(targetSeconds + 1.6);
      await page.evaluate(() => reserveClock.advance(70000));
      expect((await page.evaluate(() => streamRateControl.status())).recovery.reference).toBe(targetSeconds);
      expect(completed.recovery.acquiredReference).toBeCloseTo(16, 1);
      expect(completed.recovery.refinementQualification).toMatchObject({ decisionSource: 'scheduled', applied: false });
      const phases = await page.evaluate(() => streamRateControl.report().events.filter(e => e.type === 'reserve-building-phase'));
      expect(phases.some(e => e.phase === 'returning' && e.reason === 'target-approach')).toBe(true);
      if (kind === 'configured-building') {
        const lowered = await page.evaluate(() => {
          const before = { time: aud.currentTime, reserve: streamRateControl.status().recovery.currentReserve };
          streamRateControl.reserveBuilding(true, { targetSeconds: 30, emergencyBelowSeconds: 20 });
          return { before, time: aud.currentTime, status: streamRateControl.status() };
        });
        expect(lowered.status.recovery.reference).toBe(30);
        expect(lowered.status.actual).toBe(1);
        expect(lowered.time).toBe(lowered.before.time);
        expect(lowered.status.recovery.currentReserve).toBe(lowered.before.reserve);
        await page.evaluate(() => {
          streamRateControl.reserveBuilding(true, { targetSeconds: 45, emergencyBelowSeconds: 25 });
          reserveClock.advance(5000);
        });
        expect((await page.evaluate(() => streamRateControl.status())).recovery.building.active).toBe(true);
        await page.evaluate(() => reserveClock.advance(1500000));
        const raised = await page.evaluate(() => ({ status: streamRateControl.status(),
          samePlayer: streamPlayer === buildingPlayer, sameSource: aud.currentSrc === buildingSource }));
        expect(raised.samePlayer).toBe(true); expect(raised.sameSource).toBe(true);
        expect(raised.status.recovery.building.active).toBe(false);
        expect(raised.status.recovery.reference).toBe(45);
        expect(raised.status.recovery.low.reference).toBe(45);
        expect(raised.status.actual).toBe(1);
        expect(raised.status.recovery.baselinePpm).toBe(0);
        expect(raised.status.recovery.currentReserve).toBeGreaterThanOrEqual(45);
        expect(raised.status.recovery.currentReserve).toBeLessThan(46.6);
        await page.evaluate(() => streamStop());
        return;
      }
      await page.evaluate(targetSeconds => { reserveClock.setReserve(targetSeconds === 60 ? 49 : 19); reserveClock.advance(55000); }, targetSeconds);
      expect((await page.evaluate(() => streamRateControl.status())).recovery.building.active).toBe(false);
      await page.evaluate(() => reserveClock.advance(15000));
      const emergency = await page.evaluate(() => streamRateControl.status());
      expect(emergency.recovery.building.active).toBe(true);
      expect(emergency.recovery.reference).toBe(targetSeconds);
      expect(emergency.actual).toBeGreaterThan(.999);
      expect(emergency.recovery.refinementPending).toBe(false);
      await page.evaluate(() => reserveClock.advance(2000000));
      const rebuilt = await page.evaluate(() => streamRateControl.status());
      expect(rebuilt.recovery.building.active).toBe(false);
      expect(rebuilt.actual).toBe(1);
      expect(rebuilt.recovery.reference).toBe(targetSeconds);
      expect(rebuilt.recovery.currentReserve).toBeGreaterThanOrEqual(targetSeconds - .01);
      expect(rebuilt.recovery.currentReserve).toBeLessThan(targetSeconds + 1.6);
      expect(rebuilt.recovery.refinementQualification.applied).toBe(false);
      await page.evaluate(() => streamStop());
      return;
    }
    // Yield after the entry ramp so native ratechange events are delivered at
    // that boundary, rather than being queued until after the hour-long replay.
    await page.evaluate(() => reserveClock.advance(500000));
    await page.evaluate(() => reserveClock.advance(3600000));
    const pending = await page.evaluate(() => streamRateControl.status().recovery);
    expect(pending.mode).toBe('recovery'); expect(pending.baselinePpm).toBe(0);
    expect(pending.refinementQualification).toMatchObject({ reason: 'recovery', decisionSource: 'scheduled', applied: false });
    if (kind === 'falling') {
      const displayed = await page.evaluate(() => reserveView.estimate());
      expect(displayed.available, JSON.stringify(displayed)).toBe(true);
      expect(displayed.windowMinutes).toBe(240);
      // History is 15m; the fit must also exceed the former 30m display cap.
      expect(displayed.observedMinutes).toBeGreaterThan(30);
      expect(displayed.nominalRate).toBeCloseTo(.9998, 6);
      expect(pending.refinementQualification.nominalBalancePpm).toBeCloseTo((displayed.nominalRate - 1) * 1e6, 1);
    }
    if (kind === 'supported-retry') {
      expect(await page.evaluate(() => reserveView.estimate('amber'))).toMatchObject({ available: false, supportedGap: true });
    }
    await page.evaluate(() => reserveClock.advance(200000));
    const completed = await page.evaluate(() => streamRateControl.status().recovery);
    expect(completed.mode).toBe('baseline');
    expect(completed.baselinePpm).toBe(0);
    expect(completed.refinementQualification).toEqual(pending.refinementQualification);
    const report = await page.evaluate(() => streamRateControl.report());
    expect(report.events.filter(e => e.type === 'reserve-baseline-refined')).toHaveLength(0);
    await page.evaluate(() => reserveClock.advance(streamRateControl.status().recovery.refinement.nextCheckMs - reserveClock.performance.now()));
    let scheduled = await page.evaluate(() => streamRateControl.status().recovery.refinementQualification);
    expect(scheduled.decisionSource).toBe('scheduled');
    if (['falling', 'boundary', 'supported-step', 'returning-dip', 'long-returning-dip', 'supported-retry'].includes(kind)) {
      // The replenishment edge and asynchronous native ratechange delivery can
      // still be inside the analyser's confirmation lag at the first check.
      // They must never authorize unavailable evidence; allow fresh support to
      // qualify at a later independent opportunity, not a completion fallback.
      for (let check = 0; check < 3 && !scheduled.applied; check++) {
        expect(['estimate-unavailable', 'insufficient-settling-support']).toContain(scheduled.reason);
        await page.evaluate(() => reserveClock.advance(streamRateControl.status().recovery.refinement.nextCheckMs - reserveClock.performance.now()));
        scheduled = await page.evaluate(() => streamRateControl.status().recovery.refinementQualification);
      }
      expect(scheduled, JSON.stringify(scheduled)).toMatchObject({ applied: true, requestedStepPpm: 100, source: 'amber', windowMinutes: 240 });
      expect(scheduled.remainingCorrectionPpm).toBeCloseTo(-200, 1);
      expect(scheduled.supportedMinutes).toBeGreaterThanOrEqual(23);
      expect(scheduled.envelopeMinutes).toBeGreaterThanOrEqual(29);
      const accepted = await page.evaluate(() => streamRateControl.report().events.filter(e => e.type === 'reserve-baseline-refined'));
      expect(accepted).toHaveLength(1);
    } else {
      expect(scheduled.applied).toBe(false);
      expect(await page.evaluate(() => streamRateControl.status().recovery.baselinePpm)).toBe(0);
    }
    await page.locator('#playPauseBtn').click();
  });

  async function startProxyRecovery(page, id, selected = 'a', routes = ['a', 'b', 'b', 'c'], entry = 'play', overlap = null) {
    await page.evaluate(async ({ origin, id, selected, routes, entry, overlap }) => {
      proxiesForNamed = routes.map(name => `${origin}/proxy-${name}`);
      proxiesForRawIP = [...proxiesForNamed];
      lastResortProxies.clear();
      lastResortProxies.add(`${origin}/proxy-home`);
      const endpoint = `${origin}/stream?id=${id}&kind=http&flow=true&replacement=${overlap === 'frames-no-burst' ? '0&initial=18' : 4}${overlap ? `&overlap=${overlap}` : ''}`;
      const url = selected === 'direct' ? endpoint
        : `${origin}/proxy-${selected}?url=${encodeURIComponent(endpoint)}`;
      // Cached/history starts resolve their playlist once before audio. Keep
      // that discovery local too; station.invalid is only an identity.
      fetchPlaylist = async () => [{ url: endpoint }];
      volume.mute();
      if (entry === 'restore') {
        setCurrentStream(url, 'Proxy recovery fixture', 'https://station.invalid/fixture.pls');
        storage.set('wasPlaying', true);
        await restoreStreamPlayer();
      } else if (entry === 'history') {
        playHistory._entries = [{ type: 'stream', streamUrl: url,
          streamM3u: 'https://station.invalid/fixture.pls', streamDisplayText: 'Proxy recovery fixture' }];
        await resumeFromHistory(0);
      } else playStream(url, 'Proxy recovery fixture', true);
    }, { origin, id, selected, routes, entry, overlap });
    if (entry !== 'start') await expect.poll(() => page.evaluate(() => aud.currentTime), { timeout: 15000 }).toBeGreaterThan(.5);
  }

  test('startup proxy fallback still waits for ten seconds before programme playback', async ({ page }) => {
    const id = `${Date.now()}-app-http-proxy-startup`;
    sessions.set(id, { requests: 0, closed: [], requestsAt: [], routes: [], plan: [502, 200] });
    await startProxyRecovery(page, id);
    expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-b']);
    expect(await page.evaluate(() => aud.buffered.end(0))).toBeGreaterThan(9.5);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .find(event => event.type === 'startup-proxy-resumed'))).toMatchObject({ retryCount: 1 });
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .some(event => event.type === 'http-proxy-start'))).toBe(false);
    await page.locator('#playPauseBtn').click();
  });

  test('playlist recovery diversifies endpoints and reserves its fifth request for home', async ({ page }) => {
    const id = `${Date.now()}-app-diverse-home`;
    await page.evaluate(async ({ origin, id }) => {
      proxiesForNamed = proxiesForRawIP = [`${origin}/proxy-a`, `${origin}/proxy-b`, `${origin}/proxy-home`];
      lastResortProxies.clear(); lastResortProxies.add(`${origin}/proxy-home`);
      const endpoints = [6, 4, 2, 5].map(n => `${origin}/stream?id=${id}&kind=http&flow=true&initial=12&replacement=4&overlap=frames&station=${n}`);
      fetchPlaylist = async () => endpoints.map(url => ({ url }));
      const source = 'https://station.invalid/diverse.pls';
      // Real playlist resolution, with the audio probe suppressed so it cannot
      // open a second source before the actual player starts.
      probeStream = async () => true;
      const selected = await resolveStreamPlaybackUrl(source);
      setCurrentStream(selected, 'Diverse recovery', source);
      volume.mute(); playStream(selected, 'Diverse recovery', true);
    }, { origin, id });
    await expect.poll(() => page.evaluate(() => aud.currentTime), { timeout: 15000 }).toBeGreaterThan(1);
    const before = await page.evaluate(() => { window.originalPlayer = streamPlayer; return aud.currentSrc; });
    sessions.get(id).plan = [502, 502, 502, 502, 502, 200];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => sessions.get(id).requests, { timeout: 15000 }).toBe(7);
    expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-a', '/proxy-b', '/proxy-a', '/proxy-b', '/proxy-b', '/proxy-home']);
    const decisions = await page.evaluate(() => playbackDiagnostics.report().transitions.filter(e => e.type === 'recovery-route-selected'));
    expect(sessions.get(id).endpoints.slice(2).map(url => new URL(url).searchParams.get('station'))).toEqual(['4', '2', '5', '6', '4']);
    expect(decisions.at(-1)).toMatchObject({ retryCount: 5, reason: 'reserved-home' });
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions.some(e => e.type === 'http-resumed')),
      { timeout: 15000 }).toBe(true);
    expect(await page.evaluate(() => streamPlayer === originalPlayer)).toBe(true);
    expect(await page.evaluate(() => aud.currentSrc)).toBe(before);
    await page.evaluate(() => streamStop());
  });

  test('a stalled body yields to home before the shared deadline expires', async ({ page }) => {
    const id = `${Date.now()}-app-home-time-reservation`;
    await page.clock.install();
    await startProxyRecovery(page, id, 'a', ['a', 'b', 'home'], 'play', 'frames');
    sessions.get(id).plan = [502, 'body-prefix', 'headers'];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => sessions.get(id).requests).toBe(3);
    // No programme progress while matching: a successful header response must
    // not consume home's opportunity, or renew the recovery deadline.
    await page.clock.runFor(55250);
    await expect.poll(() => sessions.get(id).requests).toBe(4);
    expect(sessions.get(id).routes.at(-1)).toBe('/proxy-home');
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(e => e.type === 'recovery-route-selected'))).toMatchObject({ reason: 'reserved-home', retryCount: 2 });
    await page.clock.runFor(5000);
    expect(await page.evaluate(() => state.userPausedStream)).toBe(true);
    expect(sessions.get(id).requests).toBe(4);
    await page.evaluate(() => streamStop());
  });

  test('ordered recovery crosses relay, direct and proxy routes without replacing matching audio', async ({ page }) => {
    const id = `${Date.now()}-app-ordered-routes`;
    const endpoint = `${origin}/stream?id=${id}&kind=http&initial=12&replacement=4&flow=true&overlap=frames`;
    const directRequests = [];
    await page.route('https://routes.example/**', route => {
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204,
        headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' } });
      if (route.request().url().includes('/direct')) {
        directRequests.push(route.request().url());
        return route.fulfill({ status: 502, headers: { 'Access-Control-Allow-Origin': '*' } });
      }
      return route.fulfill({ status: 302, headers: { Location: endpoint, 'Access-Control-Allow-Origin': '*' } });
    });
    await page.evaluate(({ origin, endpoint }) => {
      proxiesForNamed = proxiesForRawIP = [`${origin}/proxy-a`, `${origin}/proxy-home`];
      lastResortProxies.clear(); lastResortProxies.add(`${origin}/proxy-home`);
      const route = { mode: 'ordered', routes: [
        { mode: 'relay', url: 'https://routes.example/a' },
        { mode: 'relay', url: 'https://routes.example/b' },
        { mode: 'direct', url: 'https://routes.example/direct?signed=keep' },
        { mode: 'proxy', url: endpoint }
      ] };
      setCurrentStream(route.routes[0].url, 'Ordered recovery', 'https://station.invalid/list.pls', route);
      volume.mute(); playStream(route.routes[0].url, 'Ordered recovery', true);
    }, { origin, endpoint });
    await expect.poll(() => page.evaluate(() => aud.currentTime), { timeout: 15000 }).toBeGreaterThan(1);
    const before = await page.evaluate(() => { window.orderedPlayer = streamPlayer; return aud.currentSrc; });
    sessions.get(id).plan = [502, 200];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(e => e.type === 'http-resumed')?.retryCount), { timeout: 15000 }).toBe(3);
    expect(directRequests).toEqual(['https://routes.example/direct?signed=keep']);
    expect(sessions.get(id).routes).toEqual(['/stream', '/stream', '/proxy-a']);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .filter(e => e.type === 'recovery-route-selected').map(e => e.routeType))).toEqual(['relay', 'direct', 'proxy']);
    expect(await page.evaluate(() => streamPlayer === orderedPlayer)).toBe(true);
    expect(await page.evaluate(() => aud.currentSrc)).toBe(before);
    await page.evaluate(() => streamStop());
  });

  for (const [overlap, failure] of [['frames', 502], ['frames-no-burst', 'headers'], ['pcm', 502], ['none', 502]]) {
    test(`proxy handover retains the player and qualifies actual ${overlap} audio after ${failure}`, async ({ page }) => {
      test.setTimeout(45000);
      const id = `${Date.now()}-app-handover-${overlap}-${failure}`;
      await page.evaluate(() => { aud.preservesPitch = false; streamRateControl.arm(); });
      await startProxyRecovery(page, id, 'a', ['a', 'b', 'home'], 'play', overlap);
      await expect.poll(() => page.evaluate(() => streamRateControl.status().phase)).toBe('active');
      if (failure === 502) {
        await page.evaluate(() => streamRateControl.correct(-25));
        await expect.poll(() => page.evaluate(() => aud.playbackRate), { timeout: 8000 }).toBeCloseTo(.999975, 8);
      }
      // Establish the passive sampler before comparing analysis continuity.
      await expect.poll(() => page.evaluate(() => aud.currentTime), { timeout: 8000 }).toBeGreaterThan(5.1);
      const before = await page.evaluate(() => {
        window.handoverPlayer = streamPlayer;
        window.programmeWaits = [];
        return { source: aud.currentSrc, clock: aud.currentTime,
          continuity: reserveView.estimate().continuity, rate: aud.playbackRate };
      });
      sessions.get(id).plan = [failure, 200];
      await page.request.get(`${origin}/break?id=${id}`);
      await expect.poll(() => sessions.get(id).requests, { timeout: 8000 }).toBe(3);
      await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
        .findLast(e => e.type === 'http-resumed')?.retryCount), { timeout: 18000 }).toBe(1);
      expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-a', '/proxy-b']);
      expect(await page.evaluate(() => streamPlayer === handoverPlayer)).toBe(true);
      await expect.poll(() => page.evaluate(() => aud.playbackRate)).toBeCloseTo(before.rate, 8);
      const report = await page.evaluate(() => playbackDiagnostics.report());
      expect(report.transitions.some(e => e.type === 'http-retry-scheduled')).toBe(false);
      expect(new URL(await page.evaluate(() => storage.get('streamUrl'))).pathname).toBe('/proxy-b');
      if (overlap.startsWith('frames')) {
        expect(report.transitions.some(e => e.sync === 'frames')).toBe(true);
        expect(await page.evaluate(() => aud.currentSrc)).toBe(before.source);
        expect(await page.evaluate(() => aud.currentTime)).toBeGreaterThan(before.clock + 1);
        expect(await page.evaluate(() => reserveView.estimate().continuity)).toBe(before.continuity);
        expect(await page.evaluate(() => programmeWaits)).toEqual([]);
      } else {
        expect(await page.evaluate(() => aud.currentSrc)).not.toBe(before.source);
        expect(report.transitions.some(e => e.sync === 'pcm' || e.sync === 'failed')).toBe(true);
      }
      await page.locator('#playPauseBtn').click();
    });
  }

  async function startRelayRecovery(page, id, overlap = 'frames', initial = 12) {
    const endpoint = `${origin}/stream?id=${id}&kind=http&initial=${initial}&replacement=4&flow=true&overlap=${overlap}`;
    await page.route('https://relay.example/**', route => route.fulfill({ status: 302,
      headers: { Location: endpoint, 'Access-Control-Allow-Origin': '*' } }));
    await page.evaluate(({ origin, endpoint }) => {
      proxiesForNamed = proxiesForRawIP = [`${origin}/proxy-a`, `${origin}/proxy-b`];
      lastResortProxies.clear();
      fetchPlaylist = async () => [{ url: endpoint }];
      const relay = 'https://relay.example/trial/a';
      setCurrentStream(relay, 'Relay recovery fixture', 'https://station.invalid/list.pls',
        { mode: 'relay', url: relay });
      volume.mute();
      playStream(relay, 'Relay recovery fixture', true);
    }, { origin, endpoint });
    await expect.poll(() => page.evaluate(() => aud.currentTime), { timeout: 15000 }).toBeGreaterThan(1);
  }

  for (const overlap of ['frames', 'none']) {
    test(`relay fallback preserves buffered programme through failed requests with ${overlap} overlap`, async ({ page }) => {
      test.setTimeout(45000);
      const id = `${Date.now()}-app-relay-handover-${overlap}`;
      await startRelayRecovery(page, id, overlap);
      const before = await page.evaluate(() => ({ source: aud.currentSrc, clock: aud.currentTime }));
      // A 404 during relay fallback. Hold the next
      // response so retaining the old audio is observable before matching starts.
      sessions.get(id).plan = [404, 'held-audio'];
      await page.request.get(`${origin}/break?id=${id}`);
      await expect.poll(() => sessions.get(id).requests, { timeout: 10000 }).toBe(3);
      await page.waitForTimeout(1500);
      expect(await page.evaluate(() => aud.currentSrc)).toBe(before.source);
      expect(await page.evaluate(() => aud.currentTime)).toBeGreaterThan(before.clock + 1);
      expect(await page.evaluate(() => aud.paused)).toBe(false);
      expect(await page.evaluate(() => programmeWaits)).toEqual([]);
      expect(await page.evaluate(() => playbackDiagnostics.report().transitions
        .some(e => e.type === 'http-resumed'))).toBe(false);
      expect(sessions.get(id).routes).toEqual(['/stream', '/proxy-a', '/proxy-b']);
      sessions.get(id).release();
      await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
        .findLast(e => e.type === 'http-resumed')), { timeout: 20000 }).toBeTruthy();
      if (overlap === 'frames') expect(await page.evaluate(() => aud.currentSrc)).toBe(before.source);
      else expect(await page.evaluate(() => aud.currentSrc)).not.toBe(before.source);
      // Without identical frames the existing matcher may use PCM correlation
      // or decline the match. Either path must replace, not clear early.
      expect(await page.evaluate(exact => playbackDiagnostics.report().transitions
        .some(e => exact ? e.sync === 'frames' : ['pcm', 'failed'].includes(e.sync)), overlap === 'frames')).toBe(true);
      await page.evaluate(() => streamStop());
    });
  }

  for (const action of ['stop', 'selection', 'deadline']) {
    test(`retained relay fallback cancels pending work on ${action}`, async ({ page }) => {
      const id = `${Date.now()}-app-relay-cancel-${action}`;
      await page.clock.install();
      await startRelayRecovery(page, id);
      sessions.get(id).plan = [404, 'body-prefix'];
      await page.request.get(`${origin}/break?id=${id}`);
      await expect.poll(() => sessions.get(id).requests, { timeout: 10000 }).toBe(3);
      if (action === 'stop') await page.evaluate(() => streamStop());
      if (action === 'selection') {
        const next = `${Date.now()}-app-new-station`;
        await page.evaluate(url => {
          clearCurrentStream();
          playStream(url, 'New station', true);
        }, `${origin}/stream?id=${next}&kind=http`);
        await expect.poll(() => sessions.get(next)?.requests).toBe(1);
      }
      await page.clock.runFor(action === 'deadline' ? 61000 : 10000);
      expect(sessions.get(id).requests).toBe(3);
      if (action === 'deadline') {
        expect(await page.evaluate(() => state.userPausedStream)).toBe(true);
        expect(await page.evaluate(() => playbackDiagnostics.report().transitions
          .findLast(e => e.type === 'http-recovery-stopped')?.outcome)).toBe('deadline');
        await expect.poll(() => sessions.get(id).closed.includes(3)).toBe(true);
      }
      await page.evaluate(() => streamStop());
    });
  }

  test('retained relay retries share the five-request limit across network and HTTP failures', async ({ page }) => {
    test.setTimeout(65000);
    const id = `${Date.now()}-app-relay-request-limit`;
    await startRelayRecovery(page, id, 'frames', 60);
    let requests = 0;
    await page.route(url => url.origin === origin && url.pathname.startsWith('/proxy-'), route => {
      if (++requests === 2) return route.abort('failed');
      return route.continue();
    });
    sessions.get(id).plan = [404, 401, 401, 401, 401];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => page.evaluate(() => state.userPausedStream), { timeout: 60000 }).toBe(true);
    expect(requests).toBe(5);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(e => e.type === 'http-recovery-stopped'))).toMatchObject({ outcome: 'request-limit', retryCount: 5 });
  });

  test('a new endpoint body failure during matching spends the existing HTTP retry budget', async ({ page }) => {
    test.setTimeout(30000);
    const id = `${Date.now()}-app-handover-body-error`;
    await startProxyRecovery(page, id, 'a', ['a', 'b', 'home'], 'play', 'frames');
    sessions.get(id).plan = [502, 'network', 200];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(e => e.type === 'http-resumed')?.retryCount), { timeout: 15000 }).toBe(2);
    expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-a', '/proxy-b', '/proxy-home']);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .filter(e => e.type === 'http-retry-scheduled'))).toEqual([]);
    await page.locator('#playPauseBtn').click();
  });

  test('old advancing audio cannot complete a pending handover or renew its deadline', async ({ page }) => {
    const id = `${Date.now()}-app-handover-pending`;
    await page.clock.install();
    await startProxyRecovery(page, id, 'a', ['a', 'b']);
    sessions.get(id).plan = [502, 'body-prefix'];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => sessions.get(id).requests).toBe(3);
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .filter(e => e.type === 'fetch-headers').length)).toBe(3);
    // Policy replay: retain the real player and pending response, but supply an
    // advancing old media clock so a stalled handover cannot borrow its success.
    await page.evaluate(() => {
      const clock = aud.currentTime, at = performance.now();
      Object.defineProperty(aud, 'currentTime', { configurable: true,
        get: () => clock + (performance.now() - at) / 1000,
        set: value => Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime').set.call(aud, value) });
    });
    await page.clock.runFor(59000);
    expect(await page.evaluate(() => streamPlayer.state)).toBe('switching');
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .some(e => e.type === 'http-resumed'))).toBe(false);
    await expect(page.getByRole('status').filter({ hasText: 'Reconnecting…' })).toBeVisible();
    await page.clock.runFor(2000);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(e => e.type === 'http-recovery-stopped'))).toMatchObject({ outcome: 'deadline', retryCount: 1 });
    expect(sessions.get(id).requests).toBe(3);
    await expect.poll(() => sessions.get(id).closed.includes(3)).toBe(true);
    await page.evaluate(() => { delete aud.currentTime; });
    await expect(page.locator('#playPauseBtn')).toHaveText('▶');
  });

  test('startup tries all ordinary proxies before home even when home precedes them in configuration', async ({ page }) => {
    const id = `${Date.now()}-app-last-resort-startup`;
    sessions.set(id, { requests: 0, closed: [], requestsAt: [], routes: [], plan: [502, 502, 502, 200] });
    await startProxyRecovery(page, id, 'b', ['a', 'home', 'b', 'b', 'c']);
    expect(sessions.get(id).routes).toEqual(['/proxy-b', '/proxy-a', '/proxy-c', '/proxy-home']);
    expect(new URL(await page.evaluate(() => storage.get('streamUrl'))).pathname).toBe('/proxy-home');
    await page.locator('#playPauseBtn').click();
  });

  test('startup fallback reserves home time even when the ordinary response body stalls', async ({ page }) => {
    const id = `${Date.now()}-app-startup-home-reservation`;
    await page.clock.install();
    sessions.set(id, { requests: 0, closed: [], requestsAt: [], routes: [], plan: [502, 'body-prefix', 'headers'] });
    await startProxyRecovery(page, id, 'a', ['a', 'b', 'home'], 'start');
    await expect.poll(() => sessions.get(id).requests).toBe(2);
    await page.clock.runFor(55250);
    await expect.poll(() => sessions.get(id).requests).toBe(3);
    expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-b', '/proxy-home']);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(e => e.type === 'recovery-route-selected'))).toMatchObject({ reason: 'reserved-home', retryCount: 2 });
    await page.clock.runFor(5000);
    expect(await page.evaluate(() => state.userPausedStream)).toBe(true);
    expect(sessions.get(id).requests).toBe(3);
    await page.evaluate(() => streamStop());
  });

  test('saved home starts on an ordinary proxy and pause/resume reconsiders a successful home fallback', async ({ page }) => {
    const id = `${Date.now()}-app-saved-home`;
    sessions.set(id, { requests: 0, closed: [], requestsAt: [], routes: [], plan: [502, 502, 200] });
    await startProxyRecovery(page, id, 'home', ['home', 'a', 'b']);
    expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-b', '/proxy-home']);
    const requests = sessions.get(id).requests;
    await page.waitForTimeout(1500);
    expect(sessions.get(id).requests).toBe(requests); // Healthy home playback is not migrated.
    await page.locator('#playPauseBtn').click();
    await page.locator('#playPauseBtn').click();
    await expect.poll(() => sessions.get(id).routes.at(-1)).toBe('/proxy-a');
    await expect.poll(() => page.evaluate(() => aud.currentTime), { timeout: 15000 }).toBeGreaterThan(.5);
    expect(new URL(await page.evaluate(() => storage.get('streamUrl'))).pathname).toBe('/proxy-a');
    await page.locator('#playPauseBtn').click();
  });

  for (const entry of ['restore', 'history']) {
    test(`saved home ${entry} starts on an ordinary proxy without re-resolving its playlist`, async ({ page }) => {
      const id = `${Date.now()}-app-saved-home-${entry}`;
      await startProxyRecovery(page, id, 'home', ['home', 'a', 'b'], entry);
      expect(sessions.get(id).routes).toEqual(['/proxy-a']);
      expect(await page.evaluate(() => state.streamM3u)).toBe('https://station.invalid/fixture.pls');
      expect(new URL(await page.evaluate(() => storage.get('streamUrl'))).pathname).toBe('/proxy-a');
      await page.locator('#playPauseBtn').click();
    });
  }

  test('established 502 recovery tries an earlier ordinary route before home', async ({ page }) => {
    const id = `${Date.now()}-app-last-resort-recovery`;
    await startProxyRecovery(page, id, 'b', ['a', 'home', 'b']);
    sessions.get(id).plan = [502, 502, 200];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(event => event.type === 'http-resumed')?.retryCount), { timeout: 15000 }).toBe(2);
    expect(sessions.get(id).routes).toEqual(['/proxy-b', '/proxy-b', '/proxy-a', '/proxy-home']);
    expect(await page.evaluate(() => aud.buffered.end(0) - aud.currentTime)).toBeLessThan(7);
    await page.locator('#playPauseBtn').click();
  });

  test('header wait chooses bounded timeouts from current reserve', async ({ page }) => {
    test.setTimeout(90000);
    for (const [reserve, expected] of [[20, 5000], [25, 7500], [30, 10000],
      [40, 10000], [null, 5000], [Infinity, 5000]]) {
      const id = `${Date.now()}-app-header-boundary`;
      await startProxyRecovery(page, id);
      // Native MSE startup and requests stay real; only this observation is
      // controlled to cover exact boundaries and unusable reserve readings.
      await page.evaluate(reserve => {
        Object.defineProperty(aud, 'buffered', { configurable: true, get: () => ({
          length: reserve === null ? 0 : 1, start: () => 0, end: () => aud.currentTime + reserve
        }) });
      }, reserve);
      sessions.get(id).plan = ['headers'];
      await page.request.get(`${origin}/break?id=${id}`);
      await expect.poll(() => sessions.get(id).requests).toBe(2);
      await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
        .findLast(event => event.type === 'reconnect-header-wait')?.timeoutMs)).toBeCloseTo(expected, 5);
      await page.evaluate(async () => { await streamStop(); delete aud.buffered; });
    }
  });

  for (const highReserve of [false, true]) test(`six-second reconnect headers ${highReserve ? 'succeed with high reserve' : 'time out with low reserve'}`, async ({ page }) => {
    test.setTimeout(30000);
    const id = `${Date.now()}-app-header-six-seconds`;
    await startProxyRecovery(page, id, 'a', ['a', 'b', 'home']);
    if (highReserve) {
      await page.request.get(`${origin}/feed?id=${id}&seconds=30`);
      await expect.poll(() => page.evaluate(() => aud.buffered.end(0) - aud.currentTime)).toBeGreaterThan(35);
    }
    await page.route(url => url.origin === origin && url.pathname === '/proxy-a', async route => {
      await new Promise(resolve => setTimeout(resolve, 6200));
      await route.continue();
    }, { times: 1 });
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(event => event.type === 'reconnect-header-wait')?.timeoutMs)).toBe(highReserve ? 10000 : 5000);
    if (highReserve) {
      await expect.poll(() => sessions.get(id).requests, { timeout: 9000 }).toBe(2);
      await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
        .filter(event => event.type === 'fetch-headers').length)).toBe(2);
      expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-a']);
      expect(await page.evaluate(() => playbackDiagnostics.report().transitions
        .some(event => event.type === 'reconnect-header-timeout'))).toBe(false);
    } else {
      await expect.poll(() => sessions.get(id).routes.at(-1), { timeout: 8000 }).toBe('/proxy-b');
      expect(await page.evaluate(() => playbackDiagnostics.report().transitions
        .findLast(event => event.type === 'reconnect-header-timeout')?.timeoutMs)).toBe(5000);
    }
    await page.evaluate(() => streamStop());
  });

  test('header waits resample reserve between proxies without retiming an outstanding request', async ({ page }) => {
    test.setTimeout(40000);
    const id = `${Date.now()}-app-header-resample`;
    await startProxyRecovery(page, id, 'a', ['a', 'b', 'home']);
    await page.evaluate(() => {
      window.waitReserve = 30;
      Object.defineProperty(aud, 'buffered', { configurable: true, get: () => ({
        length: 1, start: () => 0, end: () => aud.currentTime + waitReserve
      }) });
    });
    sessions.get(id).plan = ['headers', 'headers', 200];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => sessions.get(id).requests).toBe(2);
    await page.evaluate(() => { waitReserve = 20; });
    await expect.poll(() => sessions.get(id).requests, { timeout: 13000 }).toBe(3);
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(event => event.type === 'reconnect-header-wait')?.timeoutMs)).toBe(5000);
    await page.evaluate(() => { waitReserve = 40; });
    await expect.poll(() => sessions.get(id).requests, { timeout: 8000 }).toBe(4);
    const session = sessions.get(id);
    expect(session.routes).toEqual(['/proxy-a', '/proxy-a', '/proxy-b', '/proxy-home']);
    expect(session.requestsAt[2] - session.requestsAt[1]).toBeGreaterThanOrEqual(9800);
    expect(session.requestsAt[2] - session.requestsAt[1]).toBeLessThan(12000);
    expect(session.requestsAt[3] - session.requestsAt[2]).toBeGreaterThanOrEqual(4900);
    expect(session.requestsAt[3] - session.requestsAt[2]).toBeLessThan(7000);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .filter(event => event.type === 'reconnect-header-timeout').map(event => event.timeoutMs))).toEqual([10000, 5000]);
    await page.evaluate(() => streamStop());
  });

  for (const alternate of [200, 'headers', 502]) test(`header timeout preserves buffered playback through asynchronous switching: ${alternate}`, async ({ page }) => {
    test.setTimeout(45000);
    const id = `${Date.now()}-app-header-switch-race`;
    await startProxyRecovery(page, id, 'a', ['a', 'home', 'b'], 'play', 'tail');
    // Stay inside the unique 20-second fixture rather than looping identical
    // frames, which makes CRC alignment ambiguous for an unrelated reason.
    await page.request.get(`${origin}/feed?id=${id}&seconds=6`);
    await expect.poll(() => page.evaluate(() => aud.buffered.end(0) - aud.currentTime)).toBeGreaterThan(16);
    await page.evaluate(() => {
      window.handoverPlayer = streamPlayer;
      window.handoverSource = aud.currentSrc;
      window.handoverPauses = [];
      aud.addEventListener('pause', () => handoverPauses.push(aud.currentTime));
      const switchEndpoint = streamPlayer.switchEndpoint.bind(streamPlayer);
      let switches = 0;
      // Exercise a switch that yields before the library claims the old request.
      // Keep its real fetch, decoder, matching and audio output unchanged.
      streamPlayer.switchEndpoint = async (...args) => {
        if (++switches === 1) await new Promise(resolve => setTimeout(resolve, 150));
        return switchEndpoint(...args);
      };
    });
    sessions.get(id).plan = ['headers', alternate, 200];
    await page.request.get(`${origin}/break?id=${id}`);
    const expectedRoute = alternate === 200 ? '/proxy-b' : '/proxy-home';
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .some(event => event.type === 'http-proxy-start')), { timeout: 14000 }).toBe(true);
    await page.waitForTimeout(350);
    expect(await page.evaluate(() => ({ stopped: streamPlayer.state === 'stopped',
      paused: aud.paused, pauses: handoverPauses }))).toEqual({ stopped: false, paused: false, pauses: [] });
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(event => event.type === 'http-resumed')?.retryCount), { timeout: 28000 })
      .toBe(alternate === 200 ? 1 : 2);
    expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-a', '/proxy-b',
      ...(alternate === 200 ? [] : ['/proxy-home'])]);
    const resumed = await page.evaluate(() => ({ samePlayer: streamPlayer === handoverPlayer,
      sameSource: aud.currentSrc === handoverSource, pauses: handoverPauses,
      time: aud.currentTime, paused: aud.paused,
      episode: playbackDiagnostics.report().reconnections.episodes.at(-1) }));
    expect(resumed.samePlayer).toBe(true);
    expect(resumed.sameSource).toBe(true);
    expect(resumed.pauses).toEqual([]);
    expect(resumed.paused).toBe(false);
    expect(resumed.episode.outcome).toBe('resumed');
    expect(new URL(await page.evaluate(() => storage.get('streamUrl'))).pathname).toBe(expectedRoute);
    await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(resumed.time + .5);
    await page.evaluate(() => streamStop());
  });

  for (const action of ['pause', 'selection']) test(`a pending header-timeout switch cannot revive playback after ${action}`, async ({ page }) => {
    test.setTimeout(30000);
    const id = `${Date.now()}-app-header-switch-cancel`;
    await startProxyRecovery(page, id, 'a', ['a', 'b', 'home'], 'play', 'tail');
    await page.evaluate(() => {
      const switchEndpoint = streamPlayer.switchEndpoint.bind(streamPlayer);
      streamPlayer.switchEndpoint = async (...args) => {
        await new Promise(resolve => { window.releaseEndpointSwitch = resolve; });
        await switchEndpoint(...args);
        window.oldSwitchFinished = true;
      };
    });
    sessions.get(id).plan = ['headers'];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => page.evaluate(() => typeof releaseEndpointSwitch), { timeout: 14000 }).toBe('function');
    const next = `${id}-new-station`;
    if (action === 'pause') await page.locator('#playPauseBtn').click();
    else {
      await page.evaluate(url => { clearCurrentStream(); playStream(url, 'New station', true); },
        `${origin}/stream?id=${next}&kind=http`);
      await expect.poll(() => sessions.get(next)?.requests).toBe(1);
      await expect.poll(() => page.evaluate(() => aud.currentTime), { timeout: 15000 }).toBeGreaterThan(.5);
    }
    await page.evaluate(() => releaseEndpointSwitch());
    await expect.poll(() => page.evaluate(() => oldSwitchFinished)).toBe(true);
    expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-a']);
    if (action === 'pause') {
      expect(await page.evaluate(() => ({ paused: aud.paused, userPaused: state.userPausedStream })))
        .toEqual({ paused: true, userPaused: true });
    } else {
      const time = await page.evaluate(() => aud.currentTime);
      await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(time + .5);
      expect(await page.evaluate(() => aud.paused)).toBe(false);
      expect(sessions.get(next).requests).toBe(1);
    }
    await page.evaluate(() => streamStop());
  });

  test('header timeout recovery tries ordinary proxies then home and retains correction', async ({ page }) => {
    test.setTimeout(45000);
    const id = `${Date.now()}-app-header-timeout`;
    await page.evaluate(() => { aud.preservesPitch = false; streamRateControl.arm(); });
    await startProxyRecovery(page, id, 'a', ['a', 'home', 'b']);
    await expect.poll(() => page.evaluate(() => streamRateControl.status().phase)).toBe('active');
    await page.evaluate(() => streamRateControl.correct(-25));
    await expect.poll(() => page.evaluate(() => aud.playbackRate), { timeout: 8000 }).toBeCloseTo(.999975, 8);
    sessions.get(id).plan = ['headers', 'headers', 200];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(event => event.type === 'reconnect-header-timeout')?.timeoutMs), { timeout: 8000 }).toBe(5000);
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(event => event.type === 'http-resumed')?.retryCount), { timeout: 18000 }).toBe(2);
    const session = sessions.get(id);
    expect(session.routes).toEqual(['/proxy-a', '/proxy-a', '/proxy-b', '/proxy-home']);
    for (const index of [1, 2]) {
      expect(session.requestsAt[index + 1] - session.requestsAt[index]).toBeGreaterThanOrEqual(4900);
      expect(session.requestsAt[index + 1] - session.requestsAt[index]).toBeLessThan(7000);
      expect(session.closed).toContain(index + 1);
    }
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(event => event.type === 'http-proxy-fallback'))).toMatchObject({ trigger: 'header-timeout', retryCount: 2 });
    const episode = await page.evaluate(() => playbackDiagnostics.report().reconnections.episodes.at(-1));
    expect(episode.outcome).toBe('resumed');
    expect(episode.requests).toHaveLength(3);
    expect(new Set(episode.requests.map(request => request.id)).size).toBe(3);
    for (const request of episode.requests.slice(0, 2)) {
      expect(request.outcome).toBe('header-timeout');
      expect(request.headersMs).toBeUndefined();
      expect(request.timeoutMs).toBe(5000);
      expect(request.endMs - request.startMs).toBeGreaterThanOrEqual(4900);
      expect(request.overlapRemainingMs).toBeNull();
    }
    const finalRequest = episode.requests.at(-1);
    expect(finalRequest.headersMs).toBeGreaterThanOrEqual(finalRequest.startMs);
    expect(finalRequest.firstBytesMs).toBeGreaterThanOrEqual(finalRequest.headersMs);
    expect(finalRequest.firstFramesMs).toBeGreaterThanOrEqual(finalRequest.firstBytesMs);
    expect(episode.endMs).toBeGreaterThanOrEqual(finalRequest.firstFramesMs);
    expect(await page.evaluate(() => aud.buffered.end(0) - aud.currentTime)).toBeLessThan(7);
    await expect.poll(() => page.evaluate(() => aud.playbackRate)).toBeCloseTo(.999975, 8);
    await page.locator('#playPauseBtn').click();
  });

  test('header deadline also bounds the final home proxy within the recovery episode', async ({ page }) => {
    const id = `${Date.now()}-app-header-final`;
    await startProxyRecovery(page, id, 'a', ['a', 'home']);
    sessions.get(id).plan = [502, 'headers'];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => sessions.get(id).requests).toBe(3);
    await page.waitForTimeout(5600);
    expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-a', '/proxy-home']);
    expect(sessions.get(id).closed).toContain(3);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .find(event => event.type === 'reconnect-header-timeout'))).toMatchObject({ timeoutMs: 5000 });
    await page.locator('#playPauseBtn').click();
  });

  test('header deadline excludes startup and stops watching once headers arrive', async ({ page }) => {
    test.setTimeout(40000);
    const id = `${Date.now()}-app-header-startup`;
    await page.route(url => url.origin === origin && url.pathname === '/proxy-a', async route => {
      await new Promise(resolve => setTimeout(resolve, 5500));
      await route.continue();
    }, { times: 1 });
    await startProxyRecovery(page, id);
    expect(sessions.get(id).routes).toEqual(['/proxy-a']);
    // A replacement with prompt headers but no body must not switch proxies.
    sessions.get(id).plan = ['body-prefix'];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => sessions.get(id).requests).toBe(2);
    await page.waitForTimeout(5800);
    expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-a']);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .some(event => event.type === 'reconnect-header-timeout'))).toBe(false);
    await page.locator('#playPauseBtn').click();
  });

  test('headers arriving before the reconnect deadline retain the current proxy', async ({ page }) => {
    const id = `${Date.now()}-app-header-before-deadline`;
    await startProxyRecovery(page, id);
    await page.route(url => url.origin === origin && url.pathname === '/proxy-a', async route => {
      await new Promise(resolve => setTimeout(resolve, 4200));
      await route.continue();
    }, { times: 1 });
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => sessions.get(id).requests, { timeout: 8000 }).toBe(2);
    await page.waitForTimeout(1800);
    expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-a']);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .some(event => event.type === 'reconnect-header-timeout'))).toBe(false);
    await page.locator('#playPauseBtn').click();
  });

  for (const action of ['pause', 'station-change', 'teardown']) {
    test(`header deadline cancels on ${action}`, async ({ page }) => {
      const id = `${Date.now()}-app-header-${action}`;
      await startProxyRecovery(page, id);
      sessions.get(id).plan = ['headers'];
      await page.request.get(`${origin}/break?id=${id}`);
      await expect.poll(() => sessions.get(id).requests).toBe(2);
      if (action === 'pause') await page.locator('#playPauseBtn').click();
      else if (action === 'station-change') await page.evaluate(url => playStream(url, 'Next station', true),
        `${origin}/stream?id=${id}-next&kind=http`);
      else await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
      await page.waitForTimeout(5500);
      expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-a']);
      expect(await page.evaluate(() => playbackDiagnostics.report().transitions
        .some(event => event.type === 'reconnect-header-timeout'))).toBe(false);
    });
  }

  test('502 proxy recovery moves forward after brief resumption and retains correction and selection', async ({ page }) => {
    test.setTimeout(45000);
    const id = `${Date.now()}-app-http-proxies`;
    await page.evaluate(() => {
      aud.preservesPitch = false; streamRateControl.arm();
      state.streamM3u = 'https://station.invalid/fixture.pls';
    });
    await startProxyRecovery(page, id);
    await expect.poll(() => page.evaluate(() => streamRateControl.status().phase)).toBe('active');
    await page.evaluate(() => streamRateControl.correct(-25));
    await expect.poll(() => page.evaluate(() => aud.playbackRate), { timeout: 8000 }).toBeCloseTo(.999975, 8);
    const before = await page.evaluate(() => ({ volume: state.volume, muted: state.muted, playlist: state.streamM3u }));
    let secondFailureAt;
    for (const [index, route] of ['b', 'c'].entries()) {
      sessions.get(id).plan = index === 0 ? [502, 200] : [200];
      if (index === 1) secondFailureAt = Date.now();
      await page.request.get(`${origin}/break?id=${id}`);
      await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
        .findLast(event => event.type === 'http-resumed')?.retryCount), { timeout: 15000 }).toBe(index + 1);
      expect(await page.evaluate(() => playbackDiagnostics.report().transitions
        .findLast(event => event.type === 'http-proxy-start')?.retryCount)).toBe(index + 1);
      expect(sessions.get(id).routes).toEqual(index === 0
        ? ['/proxy-a', '/proxy-a', '/proxy-b']
        : ['/proxy-a', '/proxy-a', '/proxy-b', '/proxy-c']);
      const resumed = await page.evaluate(() => ({ url: state.streamUrl, saved: storage.get('streamUrl'),
        name: state.streamDisplayText, volume: state.volume, muted: state.muted, playlist: state.streamM3u,
        reserve: aud.buffered.end(0) - aud.currentTime }));
      expect(new URL(resumed.url).pathname).toBe(`/proxy-${route}`);
      expect(new URL(resumed.url).searchParams.get('url')).toBe(`${origin}/stream?id=${id}&kind=http&flow=true&replacement=4`);
      expect(resumed.saved).toBe(resumed.url);
      expect(resumed).toMatchObject({ ...before, name: 'Proxy recovery fixture' });
      expect(resumed.reserve).toBeGreaterThan(0); // A handover retains usable old audio without capping its reserve.
      await expect.poll(() => page.evaluate(() => aud.playbackRate)).toBeCloseTo(.999975, 8);
    }
    const transitions = await page.evaluate(() => playbackDiagnostics.report().transitions);
    // Closing the brief resumed response is a network failure within the same
    // HTTP episode: immediately changing route spends attempt two, not a fresh allowance.
    expect(transitions.filter(event => event.type === 'http-retry-scheduled')).toEqual([]);
    const times = sessions.get(id).requestsAt;
    expect(times[2] - times[1]).toBeLessThan(1900);
    expect(times[3] - secondFailureAt).toBeLessThan(1900);
    await page.locator('#playPauseBtn').click();
  });

  test('502 proxy recovery tries later routes once and shares the five-start cap', async ({ page }) => {
    const id = `${Date.now()}-app-http-proxy-cap`;
    await startProxyRecovery(page, id, 'a', ['a', 'b', 'b', 'c', 'd', 'e', 'f', 'g']);
    sessions.get(id).plan = Array(7).fill(502);
    await page.request.get(`${origin}/break?id=${id}`);
    await expect(page.locator('#timeDisplay')).toHaveText(/PAUSED/, { timeout: 15000 });
    expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-a', '/proxy-b', '/proxy-c', '/proxy-d', '/proxy-e', '/proxy-f']);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(event => event.type === 'http-recovery-stopped'))).toMatchObject({
      httpStatus: 502, retryCount: 5, outcome: 'request-limit'
    });
  });

  for (const [selected, status] of [['direct', 502], ['removed', 502], ['c', 502], ['a', 401]]) {
    test(`HTTP proxy recovery ${status === 401 ? 'uses an alternative' : 'keeps bounded same-route retries'} for ${selected} streams with ${status}`, async ({ page }) => {
      const id = `${Date.now()}-app-http-proxy-${selected}`;
      await startProxyRecovery(page, id, selected, selected === 'c' ? ['c'] : undefined);
      sessions.get(id).plan = [status, 200];
      await page.request.get(`${origin}/break?id=${id}`);
      await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
        .find(event => event.type === 'http-resumed')?.retryCount), { timeout: 15000 }).toBe(1);
      expect(sessions.get(id).routes).toEqual(status === 401 ? ['/proxy-a', '/proxy-a', '/proxy-b']
        : Array(3).fill(selected === 'direct' ? '/stream' : `/proxy-${selected}`));
      const delay = sessions.get(id).requestsAt[2] - sessions.get(id).requestsAt[1];
      if (status === 401) expect(delay).toBeLessThan(1900);
      else expect(delay).toBeGreaterThanOrEqual(1900);
      await page.locator('#playPauseBtn').click();
    });
  }

  for (const action of ['pause', 'station-change', 'teardown']) {
    test(`502 proxy recovery cancels a pending switch on ${action}`, async ({ page }) => {
      const id = `${Date.now()}-app-http-proxy-${action}`;
      await startProxyRecovery(page, id);
      // Hold the alternate response before headers, with the original decoder
      // still playing. Cancellation must close that request and the handover.
      sessions.get(id).plan = [502, 'headers'];
      await page.request.get(`${origin}/break?id=${id}`);
      await expect.poll(() => sessions.get(id).requests).toBe(3);
      if (action === 'pause') await page.locator('#playPauseBtn').click();
      else if (action === 'station-change') await page.evaluate(url => playStream(url, 'Next station', true),
        `${origin}/stream?id=${id}-next&kind=http`);
      else await page.goto('about:blank');
      await page.waitForTimeout(2300);
      expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-a', '/proxy-b']);
      expect(sessions.get(id).closed).toContain(3);
      if (action === 'station-change') {
        await expect(page.locator('#nowPlaying')).toHaveText('Next station');
        await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(.5);
      } else if (action === 'pause') await expect(page.locator('#timeDisplay')).toHaveText(/PAUSED/);
    });
  }

  for (const stalled of ['headers', 'body']) {
    test(`502 proxy recovery retains its original deadline through missing ${stalled}`, async ({ page }) => {
      test.setTimeout(80000);
      const id = `${Date.now()}-app-http-proxy-${stalled}`;
      await startProxyRecovery(page, id);
      await page.route(url => url.origin === origin && url.pathname === '/proxy-b', async route => {
        // Separate the failures enough to catch accidentally granting a fresh
        // sixty seconds at each route switch.
        await new Promise(resolve => setTimeout(resolve, 4000));
        await route.continue();
      });
      sessions.get(id).plan = [502, 502, stalled];
      await page.request.get(`${origin}/break?id=${id}`);
      await expect.poll(() => sessions.get(id).requests, { timeout: 15000 }).toBe(4);
      await expect(page.locator('#timeDisplay')).toHaveText(/PAUSED/, { timeout: 65000 });
      const stopped = await page.evaluate(() => playbackDiagnostics.report().transitions
        .findLast(event => event.type === 'http-recovery-stopped'));
      expect(stopped).toMatchObject({ retryCount: 2, outcome: 'deadline' });
      expect(stopped.recoveryMs).toBeGreaterThanOrEqual(60000);
      expect(stopped.recoveryMs).toBeLessThan(61500);
      expect(Date.now() - sessions.get(id).requestsAt[1]).toBeLessThan(62500);
      expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-a', '/proxy-b', '/proxy-c']);
      await expect.poll(() => sessions.get(id).closed.includes(4)).toBe(true);
    });
  }

  test('bounded HTTP recovery spaces retries, tolerates a network failure and retains correction', async ({ page }) => {
    test.setTimeout(75000);
    const id = `${Date.now()}-app-http-recover`;
    await page.evaluate(url => {
      volume.mute(); aud.preservesPitch = false; streamRateControl.arm();
      playStream(url, 'HTTP recovery', true);
    }, `${origin}/stream?id=${id}&kind=http&flow=true`);
    await expect.poll(() => page.evaluate(() => streamRateControl.status().phase)).toBe('active');
    await page.evaluate(() => streamRateControl.correct(-25));
    await expect.poll(() => page.evaluate(() => aud.playbackRate), { timeout: 8000 }).toBeCloseTo(.999975, 8);
    sessions.get(id).plan = [401, 'network', 200];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .find(event => event.type === 'http-resumed')?.retryCount), { timeout: 15000 }).toBe(2);
    expect(sessions.get(id).requests).toBe(4);
    const times = sessions.get(id).requestsAt;
    for (const [index, delay] of [[2, 2000], [3, 5000]]) {
      expect(times[index] - times[index - 1]).toBeGreaterThanOrEqual(delay - 100);
    }
    await expect.poll(() => page.evaluate(() => streamRateControl.status().phase)).toBe('active');
    expect(await page.evaluate(() => aud.playbackRate)).toBeCloseTo(.999975, 8);
    await expect(page.locator('#timeDisplay')).toHaveText(/LIVE/);
    await expect(page.getByRole('status').filter({ hasText: /Reconnecting…|Buffering…/ })).toHaveCount(0);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .some(event => event.type === 'patience-timeout' || event.type === 'http-recovery-stopped'))).toBe(false);
    // A brief successful decoder is not a fresh recovery allowance.
    sessions.get(id).plan = [401, 200];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(event => event.type === 'http-resumed')?.retryCount), { timeout: 35000 }).toBe(4);
    expect(sessions.get(id).requests).toBe(6);
    await page.locator('#playPauseBtn').click();
  });

  test('bounded HTTP recovery caps permanent denial and ends genuinely paused', async ({ page }) => {
    test.setTimeout(75000);
    const id = `${Date.now()}-app-http-denied`;
    const reports = [];
    await page.route('**/report.php', route => {
      reports.push(route.request().postDataJSON()); return route.fulfill({ status: 204 });
    });
    await page.evaluate(url => { volume.mute(); playStream(url, 'Permanent HTTP denial', true); },
      `${origin}/stream?id=${id}&kind=http`);
    await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(.5);
    sessions.get(id).plan = Array(6).fill(401);
    await page.request.get(`${origin}/break?id=${id}`);
    await expect(page.locator('#playPauseBtn')).toHaveText('▶', { timeout: 65000 });
    await expect(page.locator('#timeDisplay')).toHaveText(/PAUSED/);
    expect(sessions.get(id).requests).toBe(7); // Established play, denial, then five retries.
    const times = sessions.get(id).requestsAt.slice(1);
    for (const [index, delay] of [2000, 5000, 10000, 20000, 20000].entries()) {
      expect(times[index + 1] - times[index]).toBeGreaterThanOrEqual(delay - 100);
    }
    const stopped = await page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(event => event.type === 'http-recovery-stopped'));
    expect(stopped).toMatchObject({ httpStatus: 401, retryCount: 5, outcome: 'request-limit' });
    expect(stopped.recoveryMs).toBeLessThan(60000);
    await expect.poll(() => reports.length).toBe(1);
    // The unchanged 30s stall monitor may report first; the hourly throttle
    // must not send a second report when the bounded episode later expires.
    expect(['stalled-playback', 'http-recovery-failed']).toContain(reports[0].fault.reason);
    expect(await page.evaluate(() => playbackDiagnostics.report().incidents
      .some(incident => incident.errors.some(error => error.reason === 'http-recovery-failed')))).toBe(true);
    expect(reports[0].fault.httpStatuses).toEqual([401]);
    await page.waitForTimeout(2300);
    expect(sessions.get(id).requests).toBe(7);
    await expect(page.getByRole('status').filter({ hasText: /Reconnecting…|Buffering…/ })).toHaveCount(0);
  });

  for (const stalled of ['headers', 'body']) {
    test(`bounded HTTP recovery deadline includes missing ${stalled}`, async ({ page }) => {
      test.setTimeout(100000);
      const id = `${Date.now()}-app-http-${stalled}`;
      await page.evaluate(url => { volume.mute(); playStream(url, 'Stalled HTTP recovery', true); },
        `${origin}/stream?id=${id}&kind=http&initial=11`);
      await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(.5);
      sessions.get(id).plan = [401, stalled];
      // Headers case enters via a patience replacement, body case via library retry.
      if (stalled === 'body') await page.request.get(`${origin}/break?id=${id}`);
      await expect.poll(() => sessions.get(id).requests, { timeout: 30000 }).toBe(3);
      await expect(page.locator('#playPauseBtn')).toHaveText('❚❚');
      await expect(page.locator('#playPauseBtn')).toHaveText('▶', { timeout: 65000 });
      const stopped = await page.evaluate(() => playbackDiagnostics.report().transitions
        .findLast(event => event.type === 'http-recovery-stopped'));
      expect(stopped).toMatchObject({ retryCount: 1, outcome: 'deadline' });
      expect(stopped.recoveryMs).toBeGreaterThanOrEqual(60000);
      expect(stopped.recoveryMs).toBeLessThan(61500);
      expect(sessions.get(id).requests).toBe(3);
      await expect.poll(() => sessions.get(id).closed.includes(3)).toBe(true);
      await expect(page.locator('#timeDisplay')).toHaveText(/PAUSED/);
    });
  }

  for (const action of ['pause', 'station-change']) {
    test(`bounded HTTP recovery cancels pending retries on ${action}`, async ({ page }) => {
      const id = `${Date.now()}-app-http-${action}`;
      await page.evaluate(url => { volume.mute(); playStream(url, 'Cancelled HTTP recovery', true); },
        `${origin}/stream?id=${id}&kind=http`);
      await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(.5);
      sessions.get(id).plan = [401, 401];
      await page.request.get(`${origin}/break?id=${id}`);
      await expect(page.getByRole('status').filter({ hasText: 'Reconnecting…' })).toBeVisible();
      await expect(page.locator('#playPauseBtn')).toHaveText('❚❚');
      if (action === 'pause') await page.locator('#playPauseBtn').click();
      else await page.evaluate(url => playStream(url, 'Next station', true),
        `${origin}/stream?id=${id}-next&kind=patience`);
      await page.waitForTimeout(3000);
      expect(sessions.get(id).requests).toBe(2);
      if (action === 'pause') await expect(page.locator('#timeDisplay')).toHaveText(/PAUSED/);
      else {
        await expect(page.locator('#nowPlaying')).toHaveText('Next station');
        await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(.5);
      }
      await expect(page.getByRole('status').filter({ hasText: 'Reconnecting…' })).toHaveCount(0);
    });
  }

  test('bounded HTTP recovery never retries an initial denial', async ({ page }) => {
    const id = `${Date.now()}-app-http-initial`;
    await page.evaluate(url => { volume.mute(); playStream(url, 'Initial denial', true); },
      `${origin}/stream?id=${id}&kind=http&deny=true`);
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .find(event => event.type === 'http-recovery-stopped')?.outcome)).toBe('not-started');
    await expect(page.locator('#playPauseBtn')).toHaveText('▶');
    await page.waitForTimeout(2300);
    expect(sessions.get(id).requests).toBe(1);
  });

  for (const status of [401, 502]) test(`bounded HTTP recovery rearms only after a minute of healthy programme playback with ${status}`, async ({ page }) => {
    test.setTimeout(100000);
    const id = `${Date.now()}-app-http-rearm`;
    await startProxyRecovery(page, id);
    sessions.get(id).plan = [status, 200];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .find(event => event.type === 'http-resumed')?.retryCount), { timeout: 15000 }).toBe(1);
    const resumedAt = await page.evaluate(() => aud.currentTime);
    // Endpoint matching can retain the original media clock. A minute of
    // healthy playback starts at resumption, not at that clock's zero.
    await expect.poll(() => page.evaluate(() => aud.currentTime), { timeout: 65000 }).toBeGreaterThan(resumedAt + 61);
    sessions.get(id).plan = [status, 200];
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .filter(event => event.type === 'http-resumed').length), { timeout: 15000 }).toBe(2);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(event => event.type === 'http-resumed')?.retryCount)).toBe(1);
    expect(sessions.get(id).requests).toBe(5);
    // A fresh episode can reconsider earlier ordinary proxies; only the
    // previous episode's untried-route list excluded the original proxy.
    expect(sessions.get(id).routes).toEqual(['/proxy-a', '/proxy-a', '/proxy-b', '/proxy-b', '/proxy-a']);
    await page.locator('#playPauseBtn').click();
  });

  test('rapid sub-tick waits rebuild reserve once and share the continuous-starvation allowance', async ({ page, browserName }) => {
    test.skip(browserName !== 'firefox', 'Chromium needs a larger native refill; this fixture reproduces Firefox sub-tick churn.');
    test.setTimeout(70000);
    const id = `${Date.now()}-app-short-waits`;
    const errors = []; page.on('pageerror', error => errors.push(String(error)));
    await page.route('**/report.php', route => route.fulfill({ status: 204 }));
    let feeds = 0;
    await page.exposeFunction('feedShortWait', async () => {
      // Shorter than the 250ms watchdog tick: only native-event observation can
      // reliably account for these waits. Feed real MP3, not synthetic events.
      await new Promise(resolve => setTimeout(resolve, 150));
      if (sessions.get(id)?.requests !== 1) return;
      sessions.get(id).feed(++feeds < 24 ? .18 : 12);
    });
    await page.evaluate(() => {
      aud.addEventListener('waiting', () => {
        if (aud.currentSrc.startsWith('blob:') && aud.currentTime > 1) window.feedShortWait();
      });
    });
    await page.evaluate(url => { volume.mute(); playStream(url, 'Rapid short waits', true); },
      `${origin}/stream?id=${id}&kind=patience&initial=11&replacement=12`);
    await expect.poll(() => sessions.get(id)?.requests, { timeout: 30000 }).toBe(2);
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .find(event => event.type === 'patience-resumed')?.bufferSeconds)).toBeGreaterThan(10);
    const report = await page.evaluate(() => playbackDiagnostics.report());
    const restart = report.transitions.find(event => event.type === 'patience-restart');
    expect(restart.trigger).toBe('short-waits');
    expect(restart.waitCount).toBeGreaterThanOrEqual(6);
    expect(restart.waitingMs).toBeGreaterThanOrEqual(2000);
    expect(restart.windowMs).toBe(15000);
    expect(report.startups.at(-1).milestones.find(event => event.phase === 'patience-restart').trigger).toBe('short-waits');
    expect(sessions.get(id).closed).toContain(1);
    await expect(page.locator('#playPauseBtn')).toHaveText('❚❚');
    // Changing trigger kind must not grant a second allowance before 60s healthy.
    await expect(page.locator('#playPauseBtn')).toHaveText('▶', { timeout: 30000 });
    expect(sessions.get(id).requests).toBe(2);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .findLast(event => event.type === 'patience-timeout')?.trigger)).toBe('continuous');
    expect(errors).toEqual([]);
  });

  test('a burst of tiny native waits does not restart', async ({ page, browserName }) => {
    test.skip(browserName !== 'firefox', 'Chromium needs a larger native refill; this fixture reproduces Firefox sub-tick churn.');
    test.setTimeout(40000);
    const id = `${Date.now()}-app-tiny-waits`;
    let feeds = 0;
    await page.exposeFunction('feedTinyWait', async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      if (sessions.get(id)?.requests !== 1) return;
      sessions.get(id).feed(++feeds < 7 ? .18 : 12);
    });
    await page.evaluate(() => {
      aud.addEventListener('waiting', () => {
        if (aud.currentSrc.startsWith('blob:') && aud.currentTime > 1) window.feedTinyWait();
      });
    });
    await page.evaluate(url => { volume.mute(); playStream(url, 'Tiny harmless waits', true); },
      `${origin}/stream?id=${id}&kind=patience&initial=11&replacement=12`);
    await expect.poll(() => feeds, { timeout: 25000 }).toBe(7);
    await expect.poll(() => page.evaluate(() => aud.buffered.length &&
      aud.buffered.end(aud.buffered.length - 1) - aud.currentTime)).toBeGreaterThan(10);
    await page.waitForTimeout(2500);
    expect(sessions.get(id).requests).toBe(1);
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .some(event => event.type === 'patience-restart'))).toBe(false);
    await page.locator('#playPauseBtn').click();
  });

  test('restarts once, rebuilds reserve with feedback, then stops a repeated starvation', async ({ page }) => {
    test.setTimeout(75000);
    const errors = []; page.on('pageerror', e => errors.push(String(e)));
    const reports = [];
    await page.route('**/report.php', route => {
      reports.push(route.request().postDataJSON());
      return route.fulfill({ status: 204 });
    });
    const id = `${Date.now()}-app-patience-burst`;
    await page.evaluate(url => { volume.mute(); playStream(url, 'Synthetic patience test', true); },
      `${origin}/stream?id=${id}&kind=patience&initial=11&replacement=0`);
    await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(.3);
    await page.evaluate(() => enduranceProtection.enable());
    await expect.poll(() => sessions.get(id)?.requests, { timeout: 30000 }).toBe(2);
    expect(sessions.get(id).closed).toContain(1);
    await expect(page.getByRole('status').filter({ hasText: 'Reconnecting…' })).toBeVisible();
    const restart = await page.evaluate(() => playbackDiagnostics.report().transitions.find(e => e.type === 'patience-restart'));
    expect(restart.starvationMs).toBeGreaterThanOrEqual(10000);
    expect(restart.starvationMs).toBeLessThan(12000);
    await page.request.get(`${origin}/feed?id=${id}&seconds=1.5`);
    await expect(page.getByRole('status').filter({ hasText: 'Buffering…' })).toBeVisible();
    expect(await page.evaluate(() => aud.currentTime)).toBe(0);
    await page.request.get(`${origin}/feed?id=${id}&seconds=1`);
    await expect.poll(() => page.evaluate(() => playbackDiagnostics.report().transitions
      .find(e => e.type === 'patience-resumed')?.bufferSeconds)).toBeGreaterThan(2);
    expect(await page.evaluate(() => aud.buffered.end(0))).toBeLessThan(3);
    await expect(page.getByRole('status').filter({ hasText: /Reconnecting…|Buffering…/ })).toHaveCount(0);
    await expect(page.locator('#playPauseBtn')).toHaveText('❚❚');
    // Less than one minute of normal playback must not grant another restart.
    await expect(page.locator('#playPauseBtn')).toHaveText('▶', { timeout: 35000 });
    await expect(page.locator('#timeDisplay')).toHaveText(/PAUSED/);
    expect(sessions.get(id).requests).toBe(2);
    expect(await page.evaluate(() => playbackDiagnostics.report().incidents
      .some(i => i.reason === 'patience-restart-exhausted' || i.errors?.some(e => e.reason === 'patience-restart-exhausted')))).toBe(true);
    await expect.poll(() => reports.length).toBe(1);
    expect(reports[0].fault.reason).toBe('patience-restart-exhausted');
    expect(reports[0]).not.toHaveProperty('diagnostics');
    expect(await page.evaluate(() => enduranceProtection.status())).toEqual({ enabled: true });
    expect(errors).toEqual([]);
  });

  test('leaves short waits alone and a user pause cancels the pending restart', async ({ page }) => {
    test.setTimeout(55000);
    const id = `${Date.now()}-app-patience-pause`;
    await page.evaluate(url => { volume.mute(); playStream(url, 'Short stall', true); },
      `${origin}/stream?id=${id}&kind=patience&initial=11`);
    await expect.poll(() => page.evaluate(() => programmeWaits.length), { timeout: 18000 }).toBe(1);
    await page.waitForTimeout(3000);
    await page.request.get(`${origin}/feed?id=${id}&seconds=4`);
    const clock = await page.evaluate(() => aud.currentTime);
    await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(clock + .2);
    expect(sessions.get(id).requests).toBe(1);
    await expect.poll(() => page.evaluate(() => programmeWaits.length), { timeout: 10000 }).toBe(2);
    await page.waitForTimeout(8000);
    await page.locator('#playPauseBtn').click();
    await expect(page.locator('#timeDisplay')).toHaveText(/PAUSED/);
    await page.waitForTimeout(3000);
    expect(sessions.get(id).requests).toBe(1);
    await expect(page.getByRole('status').filter({ hasText: /Reconnecting…|Buffering…/ })).toHaveCount(0);
  });

  test('does not restart an obsolete station while old decoder cleanup is pending', async ({ page }) => {
    test.setTimeout(45000);
    const oldId = `${Date.now()}-app-patience-old`, nextId = `${Date.now()}-app-patience-next`;
    await page.evaluate(url => { volume.mute(); playStream(url, 'Old station', true); },
      `${origin}/stream?id=${oldId}&kind=patience&initial=11`);
    await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(.3);
    await page.evaluate(() => {
      const player = streamPlayer, detach = player.detachAudioElement.bind(player);
      player.detachAudioElement = async () => {
        window.cleanupPending = true;
        await new Promise(resolve => { window.releaseCleanup = resolve; });
        player.detachAudioElement = detach;
        await detach();
      };
    });
    await expect.poll(() => page.evaluate(() => window.cleanupPending), { timeout: 30000 }).toBe(true);
    await page.evaluate(url => playStream(url, 'New station', true),
      `${origin}/stream?id=${nextId}&kind=patience&initial=12`);
    await page.evaluate(() => releaseCleanup());
    await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(.3);
    await expect(page.locator('#nowPlaying')).toHaveText('New station');
    await expect(page.locator('#timeDisplay')).toHaveText(/LIVE/);
    expect(sessions.get(oldId).requests).toBe(1);
    expect(sessions.get(nextId).requests).toBe(1);
    await expect(page.getByRole('status').filter({ hasText: /Reconnecting…|Buffering…/ })).toHaveCount(0);
  });

  test('permits another recovery only after a full minute of progressing playback', async ({ page }) => {
    test.setTimeout(130000);
    const id = `${Date.now()}-app-patience-rearm`;
    await page.evaluate(url => { volume.mute(); playStream(url, 'Rearmed recovery', true); },
      `${origin}/stream?id=${id}&kind=patience&initial=11&replacement=11&flow=true`);
    await expect.poll(() => sessions.get(id)?.requests, { timeout: 30000 }).toBe(2);
    await expect.poll(() => page.evaluate(() => aud.currentTime), { timeout: 70000 }).toBeGreaterThan(62);
    sessions.get(id).endFlow();
    await expect.poll(() => sessions.get(id).requests, { timeout: 30000 }).toBe(3);
    await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(.3);
    await expect(page.locator('#timeDisplay')).toHaveText(/LIVE/);
    await page.locator('#playPauseBtn').click();
  });

  test('does not compete with the library retry during a long wait', async ({ page }) => {
    test.setTimeout(45000);
    const id = `${Date.now()}-app-patience-retry`;
    await page.evaluate(url => { volume.mute(); playStream(url, 'Library retry', true); },
      `${origin}/stream?id=${id}&kind=patience&initial=11&replacement=0`);
    await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(.3);
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => page.evaluate(() => streamPlayer.state)).toBe('retrying');
    await expect.poll(() => page.evaluate(() => programmeWaits.length), { timeout: 18000 }).toBe(1);
    await page.waitForTimeout(12000);
    expect(sessions.get(id).requests).toBe(2);
    expect(await page.evaluate(() => streamPlayer.state)).toBe('retrying');
    expect(await page.evaluate(() => playbackDiagnostics.report().transitions
      .some(e => e.type === 'patience-restart'))).toBe(false);
    await page.locator('#playPauseBtn').click();
    await expect(page.locator('#timeDisplay')).toHaveText(/PAUSED/);
  });

  test('bounds a replacement that never supplies headers or audio', async ({ page }) => {
    test.setTimeout(65000);
    const id = `${Date.now()}-app-patience-unavailable`;
    await page.evaluate(url => { volume.mute(); playStream(url, 'Unavailable replacement', true); },
      `${origin}/stream?id=${id}&kind=patience&initial=11&replacement=0`);
    await expect.poll(() => sessions.get(id)?.requests, { timeout: 30000 }).toBe(2);
    await expect(page.locator('#playPauseBtn')).toHaveText('▶', { timeout: 35000 });
    await expect(page.locator('#timeDisplay')).toHaveText(/PAUSED/);
    expect(sessions.get(id).requests).toBe(2);
    await expect(page.getByRole('status').filter({ hasText: /Reconnecting…|Buffering…/ })).toHaveCount(0);
  });
});

for (const kind of ['pcm', 'crc']) {
  test(`app listening time survives a real ${kind} reconnection`, async ({ page, baseURL }) => {
    test.setTimeout(45000);
    const id = `${Date.now()}-app-${kind}`;
    await page.addInitScript(() => {
      localStorage.clear();
      localStorage.setItem('streamsEverInitialized', 'true');
      localStorage.setItem('bpmEnabled', 'false');
      localStorage.setItem('visualiserEnabled', 'false');
    });
    await page.route('**/*', route => {
      const url = route.request().url();
      if (url.startsWith(origin + '/') || url.startsWith(baseURL + '/')) return route.continue();
      return route.abort();
    });
    await page.goto('/player.html');
    await page.waitForFunction(() => liveProbeReady);
    // Mute output, not decoding: this uses the real app, library and media stack.
    await page.mouse.click(1, 1);
    await page.evaluate(url => {
      volume.mute();
      playStream(url, 'Synthetic recovery station', true);
    }, `${origin}/stream?id=${id}&kind=${kind}`);
    await page.waitForFunction(() => streamPlayer !== null);
    await page.evaluate(() => {
      window.handoffs = [];
      streamPlayer.addEventListener('warn', event => handoffs.push(event.detail.map(String).join(' ')));
    });
    await expect.poll(() => page.evaluate(() => aud.currentTime), { timeout: 15000 }).toBeGreaterThan(4);
    await page.evaluate(() => updateVisualiserEnabled(true));
    await page.locator('[data-vis="reserve"]').click();
    await expect(page.locator('#reserveView')).toBeVisible();
    await expect(page.locator('#waveformContainer')).toBeHidden();
    await expect(page.locator('#reserveNow')).toHaveText(/\d+\.\d{3} s/);
    await expect(page.locator('#reserveRateNow')).toHaveText('+0.0 ppm');
    await page.selectOption('#reserveScale', '12');
    // Selection/inspection is observational, not a seek, pause or rate command.
    await page.locator('#reserveGraph').focus();
    await page.keyboard.press('ArrowLeft');
    expect(await page.evaluate(() => aud.playbackRate)).toBe(1);
    expect(await page.evaluate(() => aud.paused)).toBe(false);
    const before = await page.evaluate(() => ({ source: aud.currentSrc, clock: aud.currentTime }));
    await expect(page.locator('#timeDisplay')).toHaveText(/LIVE/);
    await page.evaluate(() => enduranceProtection.enable());
    await page.request.get(`${origin}/break?id=${id}`);
    await expect.poll(() => page.evaluate(kind => handoffs.some(message =>
      message.includes(kind === 'pcm' ? '% confidence' : 'overlapping audio')), kind), { timeout: 15000 }).toBe(true);
    if (kind === 'pcm') {
      await expect.poll(() => page.evaluate(() => aud.currentSrc), { timeout: 15000 }).not.toBe(before.source);
      // A replacement decoder uses two-second readiness, retaining burst excess.
      await expect.poll(() => page.evaluate(() => aud.currentTime), { timeout: 15000 }).toBeGreaterThan(0.7);
      expect(await page.evaluate(() => aud.currentTime)).toBeLessThan(before.clock);
    }
    await expect(page.getByRole('status').filter({ hasText: 'Buffering…' })).toHaveCount(0);
    // The old media clock would now show under 4s after PCM replacement.
    // The session clock must preserve at least the original four seconds.
    const displayed = await page.locator('#timeDisplay').innerText();
    expect(Number(displayed.match(/0:(\d+)/)[1])).toBeGreaterThanOrEqual(3);
    const current = await page.evaluate(() => aud.currentTime);
    await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(current + 1.2);
    await expect(page.locator('#timeDisplay')).not.toHaveText(displayed);
    await page.locator('[data-vis="spectrum"]').click();
    await expect(page.locator('#reserveView')).toBeHidden();
    await expect(page.locator('#waveformContainer')).toBeVisible();
  });
}
