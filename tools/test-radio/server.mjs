// Isolated synthetic radio source. No changes to the application or live proxy.
import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const frameSeconds = 1152 / 44100;
function frames(name) {
  const data = fs.readFileSync(root + name);
  const result = [];
  for (let offset = 0; offset + 4 <= data.length;) {
    const header = data.readUInt32BE(offset);
    // Generator supplies MPEG-1 Layer III, 128 kbps, 44100 Hz, no tags/reservoir.
    if ((header >>> 21) !== 0x7ff || (header >>> 17 & 15) !== 13
        || (header >>> 12 & 15) !== 9 || (header >>> 10 & 3) !== 0) {
      throw new Error(`Unexpected MP3 header in ${name} at ${offset}`);
    }
    const size = Math.floor(144000 * 128 / 44100) + (header >>> 9 & 1);
    if (offset + size > data.length) throw new Error(`Truncated MP3 in ${name}`);
    result.push(data.subarray(offset, offset + size));
    offset += size;
    if (offset === data.length) return result;
  }
  throw new Error(`Empty or trailing MP3 data in ${name}`);
}
const audio = { tone: frames('tone.mp3'), silence: frames('silence.mp3') };
let mode = 'off';
let expires = 0;
const clients = new Set();
const shortClients = new Set();
let endurance = null, enduranceClient = null;
function disable() {
  mode = 'off';
  expires = 0;
  for (const client of shortClients) client.destroy();
}
function stopEndurance(reason) {
  if (!endurance?.enabled) return;
  endurance.enabled = false; endurance.reason = reason;
  enduranceClient?.destroy();
}
function expireEndurance() {
  if (endurance?.enabled && performance.now() >= endurance.expires) stopEndurance('expired');
}
function enduranceStatus() {
  if (!endurance) return null;
  const r = endurance;
  return { enabled: r.enabled, reason: r.reason, ppm: r.ppm, clients: enduranceClient ? 1 : 0,
    elapsedSeconds: (performance.now() - r.started) / 1000,
    remainingSeconds: r.enabled ? Math.max(0, (r.expires - performance.now()) / 1000) : 0,
    frames: r.frames, audioSeconds: r.frames * frameSeconds,
    connectedSeconds: r.connectedSeconds + (r.connectedAt === null ? 0 : (Math.min(performance.now(), r.expires) - r.connectedAt) / 1000),
    pacingLostSeconds: r.pacingLostSeconds, burstRequestedSeconds: r.burstRequestedSeconds,
    burstRemainingSeconds: r.burstRemaining, burstDeliveredSeconds: r.burstDeliveredSeconds,
    disconnects: r.disconnects, lastDisconnect: r.lastDisconnect };
}
setInterval(() => {
  if (expires && Date.now() >= expires) disable();
  expireEndurance();
}, 250).unref();

const stream = http.createServer((req, res) => {
  // The app appends this proxy compatibility flag, including on CORS preflight.
  // Accept only that exact optional query; metadata still follows its header.
  const path = req.url.replace(/\?icy=1$/, '');
  const long = path === '/test-radio/endurance.mp3';
  if (!long && path !== '/test-radio/tone.mp3') { res.writeHead(404).end(); return; }
  expireEndurance();
  const run = long ? endurance : null;
  const headers = {
    'Content-Type': 'audio/mpeg',
    'Cache-Control': 'no-store, no-transform',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, Icy-MetaData',
    'Access-Control-Expose-Headers': 'icy-metaint, icy-name',
    'icy-name': 'Controlled synthetic test radio'
  };
  if (req.method === 'OPTIONS') { res.writeHead(204, headers).end(); return; }
  if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405).end(); return; }
  if (long ? !run?.enabled : mode === 'off' || Date.now() >= expires) {
    res.writeHead(503, { ...headers, 'Retry-After': '60' }).end(); return;
  }
  if (req.method === 'HEAD') { res.writeHead(200, headers).end(); return; }
  if (clients.size >= 4 || long && enduranceClient) { res.writeHead(503, headers).end(); return; }
  const icy = req.headers['icy-metadata'] === '1';
  if (icy) headers['icy-metaint'] = '16384';
  res.writeHead(200, headers);
  res.flushHeaders();
  clients.add(res);
  if (long) { enduranceClient = res; run.connectedAt = performance.now(); }
  else shortClients.add(res);
  let index = 0;
  let metadataRemaining = 16384;
  let last = performance.now();
  let pending = 0;
  let burstPending = 0, blockedAt = null, closeReason = 'client-closed';
  function close(reason) { closeReason = reason; res.destroy(); }
  function drained() {
    const now = performance.now();
    run.pacingLostSeconds += (now - last) / 1000 * (1 + run.ppm / 1e6);
    last = now;
    if (now - blockedAt >= 10000) { close('drain-timeout'); return; }
    blockedAt = null;
  }
  function pump() {
    const now = performance.now();
    const elapsed = (now - last) / 1000;
    last = now;
    if (long) {
      if (!run.enabled || now >= run.expires) { expireEndurance(); return; }
      const rate = 1 + run.ppm / 1e6;
      if (blockedAt !== null) {
        run.pacingLostSeconds += elapsed * rate;
        if (now - blockedAt >= 10000) close('drain-timeout');
        return;
      }
      const supported = Math.min(elapsed, .25);
      run.pacingLostSeconds += (elapsed - supported) * rate;
      pending += supported * rate;
      const extra = Math.min(run.burstRemaining, supported * (20 - rate));
      run.burstRemaining -= extra; burstPending += extra;
    } else {
      // A hold sends no bytes and does not accumulate a catch-up burst.
      if (mode === 'hold' || mode === 'off') { pending = 0; return; }
      pending = Math.min(pending + elapsed, 0.25);
    }
    while (pending + burstPending >= frameSeconds) {
      const normal = Math.min(pending, frameSeconds), extra = frameSeconds - normal;
      pending -= normal; burstPending -= extra;
      const source = audio[long ? 'tone' : mode];
      let data = source[index++ % source.length];
      const chunks = [];
      if (icy) {
        while (data.length) {
          const size = Math.min(metadataRemaining, data.length);
          chunks.push(data.subarray(0, size));
          data = data.subarray(size);
          metadataRemaining -= size;
          if (!metadataRemaining) {
            chunks.push(Buffer.from([0]));
            metadataRemaining = 16384;
          }
        }
      } else chunks.push(data);
      const writable = res.write(Buffer.concat(chunks)); // false still accepted this frame.
      if (long) { run.frames++; run.burstDeliveredSeconds += extra; }
      if (!writable) {
        if (!long) { res.destroy(); return; }
        // Keep no byte queue. Refund unsent burst credit, discard normal catch-up
        // credit, and pause burst delivery until a bounded drain wait completes.
        run.burstRemaining += burstPending; burstPending = 0;
        run.pacingLostSeconds += pending; pending = 0;
        blockedAt = now; res.once('drain', drained); return;
      }
    }
  }
  if (long) run.pump = pump;
  const timer = setInterval(pump, 25);
  const limit = long ? null : setTimeout(() => res.destroy(), 10 * 60 * 1000);
  res.on('close', () => {
    clearInterval(timer); if (limit !== null) clearTimeout(limit);
    clients.delete(res); shortClients.delete(res);
    if (long) {
      res.off('drain', drained);
      run.connectedSeconds += (Math.min(performance.now(), run.expires) - run.connectedAt) / 1000;
      run.connectedAt = null;
      run.pacingLostSeconds += pending;
      // A disconnected probe/retry must not replay any part of a requested burst.
      run.burstRemaining = 0; run.pump = null;
      run.disconnects++; run.lastDisconnect = run.enabled ? closeReason : run.reason;
      if (enduranceClient === res) enduranceClient = null;
    }
  });
});
stream.listen(8090, '127.0.0.1');

// Unix socket inside a mode-0700 systemd runtime directory: never reverse-proxied.
const control = http.createServer((req, res) => {
  expireEndurance();
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'POST' && url.pathname.startsWith('/endurance/')) {
    let status = 200;
    try {
      const action = url.pathname.slice('/endurance/'.length);
      const actions = { arm: ['hours', 'ppm'], ppm: ['value'], burst: ['seconds'], off: [] };
      const allowed = Object.hasOwn(actions, action) ? actions[action] : null;
      if (!allowed) { res.writeHead(404).end(); return; }
      if ([...url.searchParams.keys()].some(key => !allowed.includes(key) || url.searchParams.getAll(key).length !== 1)) {
        throw new RangeError('Unexpected or repeated parameter.');
      }
      function number(key, fallback, min, max) {
        const raw = url.searchParams.get(key);
        const value = raw === null ? fallback : raw.trim() ? Number(raw) : NaN;
        if (!Number.isFinite(value) || value < min || value > max) throw new RangeError(`Invalid ${key}.`);
        return value;
      }
      if (action === 'arm') {
        const hours = number('hours', NaN, 1 / 60, 168), ppm = number('ppm', 0, -1000, 1000);
        if (endurance?.enabled || enduranceClient) status = 409;
        else endurance = { enabled: true, reason: null, ppm, started: performance.now(),
          expires: performance.now() + hours * 3600000, frames: 0, connectedSeconds: 0, connectedAt: null,
          pacingLostSeconds: 0, burstRequestedSeconds: 0, burstRemaining: 0,
          burstDeliveredSeconds: 0, disconnects: 0, lastDisconnect: null, pump: null };
      } else if (action === 'off') stopEndurance('off');
      else {
        const value = action === 'ppm' ? number('value', NaN, -1000, 1000) : number('seconds', 330, .001, 360);
        if (!endurance?.enabled || action === 'burst' && (!enduranceClient || endurance.burstRequestedSeconds)) status = 409;
        else {
          // Account for the preceding interval under its old supply settings.
          endurance.pump?.();
          if (!endurance.enabled || action === 'burst' && (!enduranceClient || enduranceClient.destroyed)) status = 409;
          else if (action === 'ppm') endurance.ppm = value;
          else { endurance.burstRequestedSeconds = value; endurance.burstRemaining = value; }
        }
      }
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }) + '\n'); return;
    }
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(enduranceStatus()) + '\n'); return;
  }
  const selected = /^\/mode\/(tone|silence|hold|off)$/.exec(req.url);
  if (req.method === 'POST' && selected) {
    if (selected[1] === 'off') disable();
    else { mode = selected[1]; expires = Date.now() + 15 * 60 * 1000; }
  } else if (req.method !== 'GET' || req.url !== '/status') {
    res.writeHead(404).end(); return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ mode, clients: clients.size,
    remainingSeconds: Math.max(0, Math.ceil((expires - Date.now()) / 1000)),
    endurance: enduranceStatus() }) + '\n');
});
const socket = process.env.CONTROL_SOCKET || '/run/test-radio/control.sock';
fs.rmSync(socket, { force: true });
control.listen(socket);
