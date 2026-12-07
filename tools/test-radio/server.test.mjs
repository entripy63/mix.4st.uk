import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const source = fs.readFileSync(new URL('./server.mjs', import.meta.url), 'utf8');
const FRAME = 1152 / 44100;
// Identifiable MPEG frames test delivery/framing, not decoder audio quality.
function clip(marker) {
  return Buffer.concat(Array.from({ length: 7 }, (_, i) => {
    const frame = Buffer.alloc(417, marker + i);
    frame.writeUInt32BE(0xfffb9000); return frame;
  }));
}
const tone = clip(32), silence = clip(64);
class Response extends EventEmitter {
  constructor(capture = false) {
    super(); this.statusCode = 200; this.parts = []; this.capture = capture;
    this.bytes = 0; this.writes = 0; this.writable = true; this.destroyed = false;
  }
  writeHead(code, headers = {}) { this.statusCode = code; this.headers = headers; return this; }
  flushHeaders() {}
  write(data) {
    assert.equal(this.destroyed, false);
    this.writes++; this.bytes += data.length;
    if (this.capture) this.parts.push(Buffer.from(data));
    return this.writable;
  }
  end(data = '') { this.body = String(data); this.ended = true; return this; }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('close'); } }
}
function harness() {
  let now = 0;
  const timers = new Set(), handlers = [], listeners = [];
  function timer(fn, ms, repeat) {
    const t = { fn, ms, repeat, at: now + ms, unref() { return this; } }; timers.add(t); return t;
  }
  const context = vm.createContext({ Buffer, URL, process: { env: {} },
    fs: { readFileSync: name => name.endsWith('silence.mp3') ? silence : tone, rmSync() {} },
    http: { createServer(handler) {
      handlers.push(handler); return { listen(...address) { listeners.push(address); } };
    } }, performance: { now: () => now }, Date: { now: () => 1000000 + now },
    setInterval: (fn, ms) => timer(fn, ms, true), setTimeout: (fn, ms) => timer(fn, ms, false),
    clearInterval: t => timers.delete(t), clearTimeout: t => timers.delete(t) });
  vm.runInContext(source.replace(/^import .*;\n/gm, '')
    .replace("const root = fileURLToPath(new URL('.', import.meta.url));", "const root = '/fixture/';"), context);
  function request(which, url, { method = which ? 'POST' : 'GET', headers = {}, capture = false } = {}) {
    const res = new Response(capture); handlers[which]({ url, method, headers }, res); return res;
  }
  function advance(ms, late = false) {
    const end = now + ms;
    if (late) {
      now = end;
      for (const t of [...timers]) if (timers.has(t) && t.at <= now) {
        if (t.repeat) t.at = now + t.ms; else timers.delete(t); t.fn();
      }
    } else {
      while (timers.size) {
        const next = Math.min(...[...timers].map(t => t.at));
        if (next > end) break;
        now = next;
        for (const t of [...timers]) if (timers.has(t) && t.at === now) {
          if (t.repeat) t.at += t.ms; else timers.delete(t); t.fn();
        }
      }
      now = end;
    }
  }
  return { handlers, listeners, advance, stall(ms) { now += ms; },
    control: url => request(1, url),
    stream: (options = {}) => request(0, '/test-radio/endurance.mp3', options),
    request,
    status: () => JSON.parse(request(1, '/status', { method: 'GET' }).body),
    play(seconds) { for (let ms = 0; ms < seconds * 1000; ms += 200) advance(200, true); } };
}
function arm(h, ppm = 0, hours = 168) {
  assert.equal(h.control(`/endurance/arm?hours=${hours}&ppm=${ppm}`).statusCode, 200);
}
function frameCount(res) { assert.equal(res.bytes % 417, 0); return res.bytes / 417; }

test('endurance is off by default, private-only, strictly bounded and isolated from old controls', () => {
  const h = harness();
  assert.deepEqual(h.listeners, [[8090, '127.0.0.1'], ['/run/test-radio/control.sock']]);
  assert.equal(h.stream().statusCode, 503);
  for (const endpoint of ['/endurance/arm?hours=168', '/endurance/burst', '/test-radio/endurance.mp3?ppm=500']) {
    assert.equal(h.request(0, endpoint).statusCode, 404);
  }
  for (const query of ['', '?hours=', '?hours=0', '?hours=169', '?hours=NaN', '?hours=Infinity',
    '?hours=1&ppm=1001', '?hours=1&ppm=-1001', '?hours=1&ppm=', '?hours=1&extra=2', '?hours=1&hours=2']) {
    assert.equal(h.control(`/endurance/arm${query}`).statusCode, 400, query);
    assert.equal(h.status().endurance, null);
  }
  assert.equal(h.control('/endurance/__proto__').statusCode, 404);
  arm(h, 175);
  const client = h.stream();
  assert.equal(h.stream().statusCode, 503);
  assert.equal(h.control('/endurance/arm?hours=168').statusCode, 409);
  for (const query of ['?value=', '?value=-1001', '?value=1001', '?value=Infinity', '?value=1&value=2']) {
    assert.equal(h.control(`/endurance/ppm${query}`).statusCode, 400);
  }
  for (const query of ['?seconds=0', '?seconds=-1', '?seconds=361', '?seconds=NaN', '?seconds=']) {
    assert.equal(h.control(`/endurance/burst${query}`).statusCode, 400);
  }
  h.control('/mode/tone'); const old = h.request(0, '/test-radio/tone.mp3');
  h.control('/mode/hold'); h.play(1); assert.equal(old.bytes, 0); assert.ok(client.bytes > 0);
  h.control('/mode/off'); assert.equal(old.destroyed, true); assert.equal(client.destroyed, false);
  assert.equal(h.status().endurance.ppm, 175);
  h.control('/endurance/off'); assert.equal(client.destroyed, true);
  assert.equal(h.status().endurance.lastDisconnect, 'off');
  assert.equal(h.stream().statusCode, 503);
  assert.equal(harness().stream().statusCode, 503, 'A new process must not restore a run');
});

test('direct playback accepts only the optional icy=1 query, including CORS preflight without consuming a client or burst', () => {
  const h = harness(); arm(h); h.control('/mode/tone');
  for (const path of ['/test-radio/tone.mp3', '/test-radio/endurance.mp3']) {
    for (const query of ['', '?icy=1']) {
      const url = path + query;
      for (const method of ['OPTIONS', 'HEAD']) {
        const response = h.request(0, url, { method, headers: {
          origin: 'https://m.4st.uk',
          'access-control-request-method': 'GET',
          'access-control-request-headers': 'icy-metadata'
        } });
        assert.equal(response.statusCode, method === 'OPTIONS' ? 204 : 200, url);
        assert.equal(response.headers['Access-Control-Allow-Origin'], '*');
        assert.equal(response.headers['Access-Control-Allow-Methods'], 'GET, HEAD, OPTIONS');
        assert.equal(response.headers['Access-Control-Allow-Headers'], 'Range, Icy-MetaData');
        assert.ok(response.ended);
        assert.equal(response.bytes, 0);
        assert.equal(h.status().clients, 0);
        assert.equal(h.status().endurance.burstRequestedSeconds, 0);
      }
      const client = h.request(0, url, { capture: true });
      assert.equal(client.statusCode, 200);
      assert.equal(client.headers['Access-Control-Allow-Origin'], '*');
      assert.equal(client.headers['icy-metaint'], undefined, 'Query alone must not enable metadata framing');
      h.play(2);
      const data = Buffer.concat(client.parts);
      assert.ok(data.length > 16384, 'Cross a metadata boundary to detect unwanted framing');
      assert.equal(data.length % 417, 0);
      for (let offset = 0, i = 0; offset < data.length; offset += 417, i++) {
        assert.deepEqual(data.subarray(offset, offset + 417), tone.subarray(i % 7 * 417, (i % 7 + 1) * 417));
      }
      client.destroy();
    }
    for (const query of ['?icy=0', '?icy=', '?ICY=1', '?icy=1&icy=1', '?icy=1&ppm=500', '?other=1']) {
      for (const method of ['GET', 'HEAD', 'OPTIONS']) {
        assert.equal(h.request(0, path + query, { method }).statusCode, 404, `${method} ${path}${query}`);
      }
    }
  }
  assert.equal(h.status().clients, 0);
  assert.equal(h.status().endurance.burstRequestedSeconds, 0);
});

test('complete-frame delivery preserves fractional ppm under nonuniform callbacks and a direction change', () => {
  for (const ppm of [0, -1000, 1000, -175, 175, -25, 25]) {
    const h = harness(); arm(h, ppm); const client = h.stream();
    for (let i = 0; i < 10000; i++) { h.advance(173, true); h.advance(227, true); }
    const expected = Math.floor(4000 * (1 + ppm / 1e6) * 44100 / 1152);
    assert.ok(Math.abs(frameCount(client) - expected) <= 1, String(ppm));
    assert.equal(h.status().endurance.pacingLostSeconds, 0);
    h.control(`/endurance/ppm?value=${-ppm}`);
    h.play(4000);
    assert.ok(Math.abs(frameCount(client) - Math.floor(8000 * 44100 / 1152)) <= 1, String(ppm));
    assert.equal(h.status().endurance.disconnects, 0);
  }
});

test('one private burst adds its finite allowance at at most 20x and cannot be consumed by a probe or replayed', () => {
  const h = harness(); arm(h, 1000);
  assert.equal(h.control('/endurance/burst').statusCode, 409, 'No disconnected/queued burst');
  for (const method of ['HEAD', 'OPTIONS']) assert.ok(h.stream({ method }).ended);
  const probe = h.stream(); h.play(.2); probe.destroy();
  assert.equal(h.status().endurance.burstRequestedSeconds, 0);
  const client = h.stream({ capture: true });
  const startFrames = h.status().endurance.frames;
  assert.equal(h.control('/endurance/burst').statusCode, 200);
  for (let i = 0; i < 80; i++) {
    const before = frameCount(client); h.advance(250, true);
    assert.ok((frameCount(client) - before) * FRAME <= 5 + FRAME);
  }
  const expected = Math.floor((20 * 1.001 + 330) * 44100 / 1152);
  assert.ok(Math.abs(frameCount(client) - expected) <= 1);
  assert.ok(Math.abs(h.status().endurance.burstDeliveredSeconds - 330) < FRAME);
  assert.equal(h.status().endurance.frames - startFrames, frameCount(client));
  const data = Buffer.concat(client.parts);
  for (let offset = 0, i = 0; offset < data.length; offset += 417, i++) {
    assert.deepEqual(data.subarray(offset, offset + 417), tone.subarray(i % 7 * 417, (i % 7 + 1) * 417));
  }
  const before = frameCount(client); h.play(10);
  assert.ok(Math.abs((frameCount(client) - before) * FRAME - 10.01) < FRAME);
  assert.equal(h.control('/endurance/burst?seconds=1').statusCode, 409);
  client.destroy(); const retry = h.stream(); h.play(1);
  assert.ok(frameCount(retry) * FRAME < 1.03);
  assert.equal(h.control('/endurance/burst').statusCode, 409);
});

test('an interrupted burst is cancelled, and reconnects and controls never renew the armed deadline', () => {
  const h = harness(); arm(h, 0, 1);
  const client = h.stream(); h.control('/endurance/burst'); h.play(1);
  assert.ok(h.status().endurance.burstRemainingSeconds > 300);
  client.destroy();
  assert.equal(h.status().endurance.burstRemainingSeconds, 0);
  h.play(10);
  const retry = h.stream(); h.play(1);
  assert.ok(Math.abs(frameCount(retry) * FRAME - 1) < FRAME);
  assert.equal(h.control('/endurance/burst').statusCode, 409);
  h.control('/endurance/ppm?value=1000');
  assert.equal(h.status().endurance.remainingSeconds, 3588);
  assert.equal(h.status().endurance.connectedSeconds, 2);
  h.advance(3588000, true);
  assert.equal(retry.destroyed, true);
  assert.equal(h.status().endurance.reason, 'expired');
  assert.equal(h.status().endurance.connectedSeconds, 3590);
});

test('endurance shares the four-connection ceiling but its off control leaves legacy clients alone', () => {
  const h = harness(); arm(h); h.control('/mode/tone');
  const old = Array.from({ length: 3 }, () => h.request(0, '/test-radio/tone.mp3'));
  const long = h.stream(); assert.equal(long.statusCode, 200);
  assert.equal(h.status().clients, 4);
  assert.equal(h.request(0, '/test-radio/tone.mp3').statusCode, 503);
  h.control('/endurance/off');
  assert.equal(long.destroyed, true);
  h.play(1);
  for (const client of old) { assert.equal(client.destroyed, false); assert.ok(client.bytes > 0); }
  assert.equal(h.request(0, '/test-radio/tone.mp3').statusCode, 200);
  assert.equal(h.request(0, '/test-radio/tone.mp3').statusCode, 503);
});

test('backpressure waits for drain without duplicate frames, runaway catch-up or repeated burst credit', () => {
  const h = harness(); arm(h); const client = h.stream({ capture: true });
  h.control('/endurance/burst?seconds=3'); client.writable = false;
  h.advance(200, true); assert.equal(client.writes, 1);
  h.play(1); assert.equal(client.writes, 1); assert.equal(client.destroyed, false);
  assert.ok(h.status().endurance.pacingLostSeconds >= 1);
  client.writable = true; client.emit('drain');
  h.play(2);
  assert.ok(Math.abs(h.status().endurance.burstDeliveredSeconds - 3) < FRAME);
  const data = Buffer.concat(client.parts);
  for (let i = 0; i < client.writes; i++) assert.equal(data[i * 417 + 4], 32 + i % 7);
  client.writable = false; h.advance(200, true); const writes = client.writes;
  h.play(10); assert.equal(client.destroyed, true); assert.equal(client.writes, writes);
  assert.equal(h.status().endurance.lastDisconnect, 'drain-timeout');
  const retry = h.stream(); h.play(1); assert.ok(frameCount(retry) * FRAME < 1.03);
  assert.equal(h.control('/endurance/burst').statusCode, 409);
});

test('late clocks expose pacing losses, do not backfill outages, and cannot evade drain or run deadlines', () => {
  const h = harness(); arm(h); const client = h.stream();
  h.advance(100000, true);
  assert.ok(frameCount(client) * FRAME <= .25);
  assert.ok(Math.abs(h.status().endurance.pacingLostSeconds - 99.75) < 1e-9);
  client.writable = false; h.advance(200, true);
  // Simulate a late drain arriving before the regular timer can enforce its limit.
  h.stall(11000); client.emit('drain'); h.advance(0, true);
  assert.equal(client.destroyed, true);
  assert.equal(h.status().endurance.lastDisconnect, 'drain-timeout');
  const next = h.stream();
  const remaining = h.status().endurance.remainingSeconds;
  h.advance(remaining * 1000 - 1, true); assert.equal(next.destroyed, false);
  assert.equal(h.control('/endurance/arm?hours=168').statusCode, 409);
  h.advance(1); assert.equal(h.stream().statusCode, 503);
  assert.equal(next.destroyed, true);
  assert.equal(h.status().endurance.reason, 'expired');
});

test('ICY boundaries and original ten/fifteen-minute limits remain intact alongside endurance', () => {
  const h = harness(); arm(h);
  const long = h.request(0, '/test-radio/endurance.mp3?icy=1', { headers: { 'icy-metadata': '1' }, capture: true });
  h.control('/mode/tone'); const old = h.request(0, '/test-radio/tone.mp3');
  h.play(2);
  const data = Buffer.concat(long.parts);
  assert.equal(long.headers['icy-metaint'], '16384');
  assert.equal(data[16384], 0);
  const expected = Buffer.concat(Array.from({ length: h.status().endurance.frames },
    (_, i) => tone.subarray(i % 7 * 417, (i % 7 + 1) * 417)));
  assert.deepEqual(Buffer.concat([data.subarray(0, 16384), data.subarray(16385)]), expected);
  h.advance(598000, true); assert.equal(old.destroyed, true); assert.equal(long.destroyed, false);
  assert.equal(h.status().mode, 'tone');
  h.advance(300000, true); assert.equal(h.status().mode, 'off'); assert.equal(long.destroyed, false);
  h.control('/mode/tone'); const held = h.request(0, '/test-radio/tone.mp3');
  h.control('/mode/hold'); h.play(3); assert.equal(held.bytes, 0);
  h.control('/mode/silence'); h.advance(200, true);
  assert.ok(held.bytes > 0 && held.bytes / 417 * FRAME <= .2);
});

test('real loopback HTTP and private Unix-socket controls deliver only a bounded local stream', async t => {
  const h = harness(), directory = fs.mkdtempSync(path.join(os.tmpdir(), 'test-radio-'));
  const audioServer = http.createServer(h.handlers[0]), controls = http.createServer(h.handlers[1]);
  const socketPath = path.join(directory, 'control.sock');
  t.after(async () => {
    h.control('/endurance/off');
    audioServer.closeAllConnections(); controls.closeAllConnections();
    await Promise.all([new Promise(resolve => audioServer.close(resolve)), new Promise(resolve => controls.close(resolve))]);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  audioServer.listen(0, '127.0.0.1'); await once(audioServer, 'listening');
  controls.listen(socketPath); await once(controls, 'listening');
  function control(url) {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath, path: url, method: 'POST', agent: false }, res => {
        const parts = []; res.on('data', data => parts.push(data));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(parts)) }));
      }); req.on('error', reject); req.end();
    });
  }
  assert.equal((await control('/endurance/arm?hours=1&ppm=175')).status, 200);
  const preflight = await new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: audioServer.address().port,
      path: '/test-radio/endurance.mp3?icy=1', method: 'OPTIONS', agent: false,
      headers: { Origin: 'https://m.4st.uk', 'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'icy-metadata' } }, res => {
      res.resume(); res.on('end', () => resolve(res));
    });
    req.on('error', reject); req.end();
  });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], '*');
  assert.equal(preflight.headers['access-control-allow-headers'], 'Range, Icy-MetaData');
  assert.equal(h.status().clients, 0);
  assert.equal(h.status().endurance.burstRequestedSeconds, 0);
  const response = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${audioServer.address().port}/test-radio/endurance.mp3?icy=1`, { agent: false }, resolve).on('error', reject);
  });
  const parts = []; response.on('data', data => parts.push(data));
  response.on('error', () => {}); // Closing an intentionally endless source aborts the HTTP response.
  const closed = new Promise(resolve => response.once('close', resolve));
  assert.equal(response.statusCode, 200); assert.equal(response.headers['content-type'], 'audio/mpeg');
  assert.equal((await control('/endurance/burst?seconds=3')).status, 200);
  for (let i = 0; i < 40; i++) { h.advance(25); await new Promise(resolve => setImmediate(resolve)); }
  await control('/endurance/off'); await closed;
  const received = Buffer.concat(parts);
  assert.ok(received.length > 3 * 16000);
  assert.equal(received.length % 417, 0);
  assert.equal(h.status().endurance.frames, received.length / 417);
  assert.ok(h.status().endurance.burstDeliveredSeconds <= 3);
});
