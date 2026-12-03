import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assets, networkAllowed } from '../startup-survey/survey.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const origin = 'https://p.4st.uk'; // Entire page is fulfilled locally, not fetched.
const playlist = 'http://88.208.218.19:9106/listen.pls';

export function options(args) {
  const config = { run: false, hours: 6, output: null };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--run') { config.run = true; continue; }
    if (!['--hours', '--output'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) {
      throw new Error(`Unknown option or missing value: ${args[i]}`);
    }
    const key = args[i].slice(2), value = args[++i];
    config[key] = key === 'hours' ? Number(value) : value;
  }
  if (!Number.isFinite(config.hours) || config.hours <= 0 || config.hours > 12) {
    throw new Error('--hours must be greater than zero and at most 12');
  }
  if (config.run && !config.output) throw new Error('--run requires a new --output directory');
  return config;
}

export function allowed(request, proxy) {
  if (!networkAllowed(request, proxy, true)) return false;
  const upstream = new URL(new URL(request.url()).searchParams.get('url'));
  return upstream.hostname === '88.208.218.19' && upstream.port === '9106'
    && ['/listen.pls', '/stream'].includes(upstream.pathname);
}

// Runs only in a new isolated page after --run. No existing profile or CDP access.
export async function record({ hours }) {
  // The intercepted p origin now opts into control; this experiment must not.
  streamRateControl.disable();
  const started = performance.now();
  let firstPlaying = null, issue = null, last = null, timer, deadline, finishTimer;
  let finished = false, busy = false, lost = 0, playerNumber = 0, sourceNumber = 0;
  let previousSource = null, queue = [], lastFlush = 0, writeError = null;
  const ms = () => performance.now() - started;
  function point(kind, extra = {}) {
    const ranges = Array.from({ length: aud.buffered.length }, (_, i) => [aud.buffered.start(i), aud.buffered.end(i)]);
    const current = aud.currentTime;
    const range = ranges.find(([start, end]) => current >= start && current <= end);
    const source = aud.currentSrc;
    if (source !== previousSource) { previousSource = source; sourceNumber++; }
    const row = { kind, ms: ms(), wall: Date.now(), media: current, ranges,
      reserve: range ? range[1] - current : null, paused: aud.paused, seeking: aud.seeking,
      readyState: aud.readyState, rate: aud.playbackRate, defaultRate: aud.defaultPlaybackRate,
      backend: streamPlayer?.playbackMethod || null, sourceNumber, playerNumber,
      visibility: document.visibilityState, contextState: audioCtx?.state || null,
      contextSampleRate: audioCtx?.sampleRate || null, ...extra };
    if (queue.length < 10000) queue.push(row); else lost++;
    return row;
  }
  async function flush() {
    if (busy || !queue.length) return;
    busy = true;
    const rows = queue; queue = [];
    try { await window.saveReserveBatch(rows); }
    catch (error) { lost += rows.length; writeError = String(error); throw error; }
    finally { busy = false; }
  }
  let done;
  const result = new Promise(resolve => { done = resolve; });
  async function finish(reason) {
    if (finished) return;
    finished = true;
    clearInterval(timer); clearTimeout(deadline); clearTimeout(finishTimer);
    point('finish', { reason, lost });
    // Wait for the one outstanding write before flushing the final batch.
    while (busy) await new Promise(resolve => setTimeout(resolve, 10));
    try { await flush(); done({ reason, firstPlaying, issue, lost, writeError, elapsedMs: ms(),
      diagnostics: playbackDiagnostics.report() }); }
    catch (error) { done({ reason: 'recording-error', error: String(error), lost, firstPlaying, issue }); }
  }
  function boundary(reason, row) {
    if (firstPlaying === null || issue) return;
    issue = { reason, ...row };
    point('first-boundary', { reason });
    // Preserve recovery evidence but never deliberately hold playback starved.
    finishTimer = setTimeout(() => { void finish('boundary-observed'); }, 15000);
  }
  const Original = window.IcecastMetadataPlayer;
  window.IcecastMetadataPlayer = class extends Original {
    constructor(url, opts) {
      playerNumber++;
      // Only this new page overrides DVR's normal ten-second startup threshold.
      super(url, { ...opts, bufferLength: 3 });
      const row = point('construction', { appBufferLength: opts.bufferLength, trialBufferLength: 3 });
      if (playerNumber > 1) boundary('player-replaced', row);
      for (const type of ['retrying', 'retry', 'retrytimeout', 'streamstart', 'streamend', 'warn', 'error', 'playbackerror']) {
        this.addEventListener(type, event => {
          point(`library:${type}`, { detail: Array.from(event.detail || [], item =>
            typeof item === 'string' ? item.slice(0, 2000) : item instanceof Error ? item.message.slice(0, 2000) : null) });
        });
      }
    }
  };
  for (const type of ['playing', 'waiting', 'stalled', 'pause', 'seeking', 'seeked', 'emptied', 'error', 'ended', 'ratechange']) {
    aud.addEventListener(type, () => {
      const row = point(`native:${type}`, { errorCode: aud.error?.code || null });
      const real = aud.currentSrc && !aud.currentSrc.startsWith('data:') && !aud.srcObject;
      if (type === 'playing' && firstPlaying === null && real) { firstPlaying = row.ms; last = null; }
      if (['waiting', 'emptied', 'error', 'ended', 'seeking', 'pause'].includes(type)) boundary(type, row);
      if (type === 'ratechange' && row.rate !== 1) boundary('rate-changed', row);
    });
  }
  aud.addEventListener('reserveappend', ({ detail: d }) => {
    if (d.source !== aud.currentSrc || d.rate !== aud.playbackRate) return;
    point('pre-append', { observationMs: d.ms - started, observationMedia: d.media,
      preAppendReserve: d.reserve, completionMs: d.completionMs });
  });
  document.addEventListener('visibilitychange', () => boundary('visibility-change', point('visibility')));
  timer = setInterval(() => {
    const row = point('sample');
    if (firstPlaying === null && row.ms > 60000) { void finish('startup-timeout'); return; }
    if (firstPlaying !== null) {
      if (row.backend !== 'mediasource') boundary('unsupported-backend', row);
      if (row.rate !== 1 || row.defaultRate !== 1 || streamRateControl.status().phase !== 'off') boundary('rate-changed', row);
      if (last && row.ms - last.ms > 1000) boundary('sampling-gap', row);
      if (last && row.media < last.media - 0.1) boundary('media-clock-reset', row);
      if (last && row.media - last.media > (row.ms - last.ms) / 1000 + 1) boundary('media-clock-jump', row);
      if (last && row.sourceNumber !== last.sourceNumber) boundary('source-replaced', row);
    }
    last = row;
    if (lost) { void finish('recording-loss'); return; }
    if (row.ms - lastFlush >= 5000 && !busy) {
      lastFlush = row.ms;
      void flush().catch(() => finish('recording-error'));
    }
  }, 100);
  deadline = setTimeout(() => { void finish('duration-limit'); }, hours * 3600000);
  // Keep output non-silent so Chromium retains the physical audio sink.
  // Attenuate only this browser's output in the OS mixer, never in the app.
  volume.set(1);
  point('environment', { userAgent: navigator.userAgent, timeOrigin: performance.timeOrigin });
  // The recording deadline must still resolve if playlist resolution hangs.
  void (async () => {
    try {
      const url = await resolveStreamPlaybackUrl('http://88.208.218.19:9106/listen.pls');
      if (finished) return;
      if (!url) throw new Error('DVR endpoint could not be resolved');
      setCurrentStream(url, 'DVR minimum-reserve trial', 'http://88.208.218.19:9106/listen.pls');
      playStream(url, 'DVR minimum-reserve trial', true);
    } catch (error) {
      point('startup-error', { error: String(error) });
      void finish('startup-error');
    }
  })();
  return result;
}

export async function main(args) {
  const config = options(args);
  const proxies = JSON.parse(await readFile(resolve(root, 'streams/proxy-config.json'), 'utf8'));
  const proxy = 'https://c2.proxy.4st.uk';
  if (!proxies.some(p => p.url === proxy && p.streams === 'all')) throw new Error('Configured c2 all-streams proxy required');
  console.log(JSON.stringify({ mode: config.run ? 'RUN' : 'PLAN ONLY — no browser or network',
    station: playlist, proxy, startupSeconds: 3, playbackRate: 1, maxHours: config.hours,
    samplingMs: 100, flushSeconds: 5, aftermathSeconds: 15,
    output: 'Normal audio device, app volume 100%; user may mute only this browser in the OS mixer',
    stop: 'First waiting/reset/validity boundary plus aftermath, or duration/startup limit',
    existingSessions: 'Never attached, reloaded or controlled' }, null, 2));
  if (!config.run) return;
  const output = resolve(config.output);
  await mkdir(output, { mode: 0o700 });
  const source = await assets();
  const save = (name, value) => writeFile(resolve(output, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await save('plan.json', { schema: 1, config, proxy, playlist, startedAt: new Date().toISOString(),
    sourceSha256: Object.fromEntries([...source].map(([name, data]) => [name, createHash('sha256').update(data).digest('hex')])) });
  // Persist every batch; Node filesystem errors reject the binding and end the trial.
  const append = (name, value) => appendFile(resolve(output, name), JSON.stringify(value) + '\n', { mode: 0o600 });
  const { chromium } = await import('@playwright/test');
  let browser, interrupted = false;
  const stop = () => { interrupted = true; void browser?.close(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  const watchdog = setTimeout(stop, (config.hours * 3600 + 90) * 1000);
  try {
    // Fresh temporary profile; normal output device, not the survey's null sink.
    browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: false,
      args: ['--autoplay-policy=no-user-gesture-required'] });
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.exposeBinding('saveReserveBatch', async (_source, rows) => {
      await appendFile(resolve(output, 'observations.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
    });
    await context.route('**/*', route => {
      const req = route.request(), url = new URL(req.url()), path = url.pathname.slice(1);
      if (url.origin === origin && req.method() === 'GET') {
        if (path === 'streams/proxy-config.json') return route.fulfill({ json: [{ url: proxy, streams: 'all' }] });
        if (source.has(path)) return route.fulfill({ body: source.get(path), contentType:
          ({ '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css' })[extname(path)] });
        if (path.endsWith('.json')) return route.fulfill({ json: path.endsWith('mixes-config.json') ? { mixesBaseUrls: ['/mixes/'] } : [] });
      }
      return allowed(req, proxy) ? route.continue() : route.abort('blockedbyclient');
    });
    await context.addInitScript(() => {
      localStorage.setItem('streamsEverInitialized', 'true');
      navigator.sendBeacon = () => false;
    });
    const page = await context.newPage();
    let logWrites = Promise.resolve(), logError = null;
    function log(name, row) {
      logWrites = logWrites.then(() => append(name, row)).catch(error => {
        logError = error; void browser.close();
      });
    }
    page.on('console', msg => { if (['error', 'warning'].includes(msg.type())) log('console.jsonl', { at: Date.now(), type: msg.type(), text: msg.text().slice(0, 4000) }); });
    page.on('pageerror', error => log('console.jsonl', { at: Date.now(), type: 'pageerror', text: String(error) }));
    page.on('response', response => { if (new URL(response.url()).origin === proxy) log('network.jsonl', { at: Date.now(), status: response.status(), url: response.url() }); });
    page.on('requestfailed', req => log('network.jsonl', { at: Date.now(), failure: req.failure(), url: req.url() }));
    await page.goto(`${origin}/player.html`, { waitUntil: 'load', timeout: 15000 });
    const outcome = await page.evaluate(record, { hours: config.hours });
    await logWrites;
    if (logError) throw logError;
    await save('outcome.json', outcome);
  } catch (error) {
    await save('outcome.json', { reason: interrupted ? 'interrupted-or-watchdog' : 'harness-error', error: String(error) });
    throw error;
  } finally {
    clearTimeout(watchdog);
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    await browser?.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
