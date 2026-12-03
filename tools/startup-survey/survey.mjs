import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// This origin is intercepted locally, never fetched from p's server. It supplies
// the Origin required by the proxies, not p's profile, storage or collector.
const origin = 'https://p.4st.uk';
const hash = data => createHash('sha256').update(data).digest('hex');

export function options(args) {
  const result = { run: false, includeProtected: false, match: '', thresholds: [3, 5], repeats: 1,
    limit: 5, timeout: 30, observe: 5, gap: 2 };
  const numeric = new Set(['repeats', 'limit', 'timeout', 'observe', 'gap']);
  for (let i = 0; i < args.length; i++) {
    const key = args[i].replace(/^--/, '');
    if (args[i] === '--run') { result.run = true; continue; }
    if (args[i] === '--include-protected') { result.includeProtected = true; continue; }
    if (args[i] === '--all') { result.limit = Infinity; continue; }
    if (!['match', 'thresholds', 'output', 'proxy', ...numeric].includes(key)
      || !args[i].startsWith('--') || !args[i + 1] || args[i + 1].startsWith('--')) {
      throw new Error(`Unknown option or missing value: ${args[i]}`);
    }
    const value = args[++i];
    result[key] = key === 'thresholds' ? value.split(',').map(Number) : numeric.has(key) ? Number(value) : value;
  }
  for (const key of numeric) {
    if (key === 'limit' && result[key] === Infinity) continue;
    if (!Number.isFinite(result[key]) || result[key] < (key === 'gap' ? 0 : 1)
      || result[key] > (key === 'timeout' ? 120 : key === 'limit' ? 1000 : 60)
      || (['limit', 'repeats'].includes(key) && !Number.isInteger(result[key]))) {
      throw new Error(`Invalid --${key}`);
    }
  }
  if (!result.thresholds.length || result.thresholds.some(n => !Number.isFinite(n) || n < 1 || n > 30)) {
    throw new Error('Thresholds must be seconds between 1 and 30');
  }
  if (result.timeout <= Math.max(...result.thresholds) + result.observe) {
    throw new Error('Timeout must exceed the largest threshold plus observation time');
  }
  if (result.run && !result.output) throw new Error('--run requires a new --output directory');
  return result;
}

export function protectedStation(url, names = '') {
  const { hostname, pathname } = new URL(url);
  return /deepvibes|jungletrain|monkey\s*radio/i.test(names)
    || hostname === '88.208.218.19'
    || /(^|\.)jungletrain\.net$/.test(hostname)
    || /(^|\.)live365\.com$/.test(hostname)
    // Known direct Jungletrain endpoints as well as its named playlist.
    || (['178.128.128.44', '107.181.231.154'].includes(hostname) && pathname === '/seb');
}

export async function inventory(directory) {
  const stations = new Map();
  for (const file of (await readdir(directory)).filter(f => f.endsWith('.streams')).sort()) {
    const preset = JSON.parse(await readFile(resolve(directory, file), 'utf8'));
    if (!Array.isArray(preset.streams)) throw new Error(`Invalid preset: ${file}`);
    for (const stream of preset.streams) {
      const parsed = new URL(stream.m3u);
      if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) {
        throw new Error(`Unsupported or credential-bearing URL in ${file}`);
      }
      const url = parsed.href;
      if (!stations.has(url)) stations.set(url, { id: hash(url).slice(0, 12), url, entries: [] });
      stations.get(url).entries.push({ name: stream.name || '(unnamed)', file });
    }
  }
  return [...stations.values()].map(station => ({ ...station,
    protected: protectedStation(station.url, station.entries.map(e => e.name).join(' ')) }));
}

export function plan(stations, config) {
  const matching = stations.filter(s => (config.includeProtected || !s.protected) && (!config.match
    || `${s.id} ${s.entries.map(e => `${e.name} ${e.file}`).join(' ')}`.toLowerCase().includes(config.match.toLowerCase())));
  const selected = matching.slice(0, config.limit);
  return { selected, eligible: matching.length, protected: stations.filter(s => s.protected).length,
    attempts: selected.length * config.thresholds.length * config.repeats };
}

// Read only the range containing the playhead, not the last disconnected range.
// Null means unmeasurable; a genuine zero reserve must not be discarded.
export function reserveAt(currentTime, ranges) {
  const containing = ranges.find(([start, end]) => currentTime >= start && currentTime <= end);
  return containing ? containing[1] - currentTime : null;
}

export function summarize(result) {
  const first = result.samples.find(s => s.kind === 'playing');
  const playing = result.samples.filter(s => first && s.ms >= first.ms && !s.paused);
  const reserves = playing.map(s => reserveAt(s.currentTime, s.buffered)).filter(n => n !== null);
  const advanced = playing.find(s => s.currentTime > first.currentTime + 0.01);
  const signal = playing.find(s => s.inputRms !== null && s.inputRms >= 0.00001);
  return {
    status: !first ? result.error ? 'failed' : 'timeout-before-playing'
      : !advanced ? 'no-media-progress' : result.reason === 'observation-complete' ? 'observed' : 'incomplete-observation',
    firstPlayingMs: first?.ms ?? null,
    firstMediaProgressMs: advanced?.ms ?? null,
    firstNonSilentSampleMs: signal?.ms ?? null,
    reserveAtPlaying: first ? reserveAt(first.currentTime, first.buffered) : null,
    earlyReserveMin: reserves.length ? Math.min(...reserves) : null,
    earlyReserveMax: reserves.length ? Math.max(...reserves) : null,
    earlyReserveLast: reserves.at(-1) ?? null,
    playbackMethod: first?.playbackMethod ?? null,
    mseComparable: first?.playbackMethod === 'mediasource',
    measurementMs: result.samples.at(-1)?.ms ?? null
  };
}

// Serialized into the isolated page by Playwright. No production source edits.
async function measure({ station, threshold, timeout, observe }) {
  const started = performance.now();
  const elapsed = () => performance.now() - started;
  const result = { samples: [], constructors: [], events: [], resolvedUrl: null, error: null };
  let firstPlaying = null;
  let finished = false;
  function sample(kind = 'sample') {
    let inputRms = null;
    if (analyserNode && audioCtx?.state === 'running') {
      const data = new Float32Array(analyserNode.fftSize);
      analyserNode.getFloatTimeDomainData(data);
      inputRms = Math.sqrt(data.reduce((sum, n) => sum + n * n, 0) / data.length);
    }
    const ranges = aud.buffered;
    result.samples.push({ kind, ms: elapsed(), currentTime: aud.currentTime,
      buffered: Array.from({ length: ranges.length }, (_, i) => [ranges.start(i), ranges.end(i)]),
      paused: aud.paused, inputRms, playbackMethod: streamPlayer?.playbackMethod || null });
  }
  const Original = window.IcecastMetadataPlayer;
  window.IcecastMetadataPlayer = class extends Original {
    constructor(url, opts) {
      result.constructors.push({ ms: elapsed(), appBufferLength: opts.bufferLength, surveyBufferLength: threshold });
      super(url, { ...opts, bufferLength: threshold });
    }
  };
  return await new Promise(done => {
    function finish(reason) {
      if (finished) return;
      finished = true;
      clearInterval(tick);
      clearTimeout(deadline);
      sample();
      done({ ...result, reason });
    }
    // Ignore the library's initial silent data-URL warm-up playing event.
    aud.addEventListener('playing', () => {
      if (firstPlaying !== null || !((aud.currentSrc && !aud.currentSrc.startsWith('data:')) || aud.srcObject)) return;
      firstPlaying = elapsed();
      sample('playing');
    });
    for (const type of ['waiting', 'stalled', 'error', 'ended']) {
      aud.addEventListener(type, () => result.events.push({ type, ms: elapsed(), errorCode: aud.error?.code || null }));
    }
    const tick = setInterval(() => {
      sample();
      if (firstPlaying !== null && elapsed() - firstPlaying >= observe * 1000) finish('observation-complete');
    }, 100);
    const deadline = setTimeout(() => finish('deadline'), timeout * 1000);
    (async () => {
      result.resolvedUrl = await resolveStreamPlaybackUrl(station.url);
      result.resolvedMs = elapsed();
      if (!result.resolvedUrl) throw new Error('No playable endpoint found by app resolver');
      setCurrentStream(result.resolvedUrl, station.entries[0].name, station.url);
      playStream(result.resolvedUrl, station.entries[0].name, true);
    })().catch(error => { result.error = String(error); finish('error'); });
  });
}

export function networkAllowed(request, proxy, includeProtected = false) {
  try {
    const url = new URL(request.url());
    const upstream = new URL(url.searchParams.get('url'));
    return ['GET', 'OPTIONS'].includes(request.method()) && url.origin === new URL(proxy).origin
      && url.pathname === new URL(proxy).pathname && /^https?:$/.test(upstream.protocol)
      && !upstream.username && !upstream.password && (includeProtected || !protectedStation(upstream.href));
  } catch { return false; }
}

export async function assets() {
  const files = (await readdir(root)).filter(f => /\.(js|css)$/.test(f));
  files.push('player.html');
  for (const f of await readdir(resolve(root, 'vendor'))) if (f.endsWith('.js')) files.push(`vendor/${f}`);
  return new Map(await Promise.all(files.map(async f => [f, await readFile(resolve(root, f))])));
}

export async function main(args) {
  const config = options(args);
  const stations = await inventory(resolve(root, 'streams'));
  const selected = plan(stations, config);
  const proxies = JSON.parse(await readFile(resolve(root, 'streams/proxy-config.json'), 'utf8'));
  const proxy = config.proxy || proxies[0].url;
  if (!proxies.some(p => p.url === proxy && p.streams === 'all')) throw new Error('--proxy must name a configured all-streams proxy');
  console.log(JSON.stringify({ mode: config.run ? 'RUN' : 'PLAN ONLY — no browser or network', proxy,
    thresholds: config.thresholds, repeats: config.repeats, ...selected,
    selected: selected.selected.map(({ id, entries }) => ({ id, entries })),
    maximumStreamSeconds: config.timeout, pageSetupAllowanceSeconds: 20,
    budgetMinutes: selected.attempts * (config.timeout + 20 + config.gap) / 60 }, null, 2));
  if (!config.run) return;
  if (!selected.attempts) throw new Error('No eligible stations selected');

  // Fail if the directory already exists; never overwrite a previous survey.
  const output = resolve(config.output);
  await mkdir(output, { mode: 0o700 });
  const source = await assets();
  await writeFile(resolve(output, 'plan.json'), JSON.stringify({ version: 1, startedAt: new Date().toISOString(),
    config: { ...config, limit: Number.isFinite(config.limit) ? config.limit : 'all', proxy }, stations: selected.selected,
    sourceSha256: Object.fromEntries([...source].map(([name, data]) => [name, hash(data)])) }, null, 2), { mode: 0o600 });
  const { chromium } = await import('@playwright/test');
  const { default: setupAudio } = await import('../playwright-audio.js');
  const originalSink = process.env.PULSE_SINK;
  const cleanupAudio = setupAudio();
  let browser;
  let interrupted = false;
  const stop = () => { interrupted = true; void browser?.close(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: true,
      args: ['--autoplay-policy=no-user-gesture-required'] });
    for (const station of selected.selected) {
      for (let repeat = 1; repeat <= config.repeats; repeat++) {
        for (const threshold of config.thresholds) {
          if (interrupted) throw new Error('Survey interrupted');
          const context = await browser.newContext({ serviceWorkers: 'block' });
          // Independent watchdog also closes a page whose main-thread timer stalls.
          const watchdog = setTimeout(() => { void context.close(); }, (config.timeout + 20) * 1000);
          const network = [];
          let result;
          const at = new Date().toISOString();
          try {
            await context.route('**/*', async route => {
              const req = route.request();
              const url = new URL(req.url());
              if (url.origin === origin && req.method() === 'GET') {
                const path = url.pathname.slice(1);
                if (path === 'streams/proxy-config.json') {
                  return route.fulfill({ json: [{ url: proxy, streams: 'all' }] });
                }
                const body = source.get(path);
                if (body) return route.fulfill({ body,
                  contentType: ({ '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css' })[extname(path)] });
                // Empty local inventories prevent background discovery/probing.
                if (path.endsWith('.json')) return route.fulfill({ json: path.endsWith('mixes-config.json') ? { mixesBaseUrls: ['/mixes/'] } : [] });
              }
              if (networkAllowed(req, proxy, config.includeProtected)) {
                network.push({ at: new Date().toISOString(), url: req.url() });
                return route.continue();
              }
              return route.abort('blockedbyclient');
            });
            await context.addInitScript(() => {
              localStorage.setItem('streamsEverInitialized', 'true');
              navigator.sendBeacon = () => false;
            });
            const page = await context.newPage();
            await page.goto(`${origin}/player.html`, { waitUntil: 'load', timeout: 15000 });
            result = await page.evaluate(measure, { station, threshold, timeout: config.timeout, observe: config.observe });
          } catch (error) {
            result = { samples: [], error: String(error), reason: 'harness-error' };
          } finally {
            clearTimeout(watchdog);
            await context.close(); // Also cancels pending playlist/probe/player fetches.
          }
          const summary = summarize(result);
          await appendFile(resolve(output, 'attempts.jsonl'), JSON.stringify({ at, station, threshold, repeat,
            proxy, ...summary, network, raw: result }) + '\n', { mode: 0o600 });
          console.log(`${station.entries[0].name} / ${threshold}s / ${repeat}: ${summary.status}`);
          if (interrupted || result.reason === 'harness-error') throw new Error(result.error || 'Survey interrupted');
          await new Promise(done => setTimeout(done, config.gap * 1000));
        }
      }
    }
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    try { await browser?.close(); }
    finally {
      if (originalSink === undefined) delete process.env.PULSE_SINK;
      else process.env.PULSE_SINK = originalSink;
      cleanupAudio?.();
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
