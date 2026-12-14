#!/usr/bin/env node
// Reproducible local modification of the checked-in 1.17.13 bundle.
// See docs/STREAM-RECOVERY.md. No downloads, build dependencies or deployment.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const upstreamHash = '56eebcf6564576a8fe312f0efbfcf08280d848131f615f5248e073dc021246dc';
const recoveryHash = '65e0f9685d3c5553be105ac06eda8c6d3197a06246a3c1a0442bffbf9f11f908';
const timingHash = '88ee30a7b00056761ad6abcb90d50f90283dd2c4a95284c99efcedcf23bef352';
const retentionHash = 'd0fb96f3b3494683489a99abf1229a16a2a2bad55aeb82c5db373fcb9d06fae7';
const cleanupHash = 'fc2081233422b446265554a21be2886d966bf35cce278b8510417d933c4a5a17';
const crcSearchHash = 'dfdb130ba104cdfc64a61eca7f04076660fe1484789b8175ef2e80b7d0376cd8';
const attributionHash = 'c0b5f8788e1caaa87ac83709062571cdf52dd43f92fbc3e52287379de9a3d1c0';
const preRefillHash = '66084dccae0b3b95b84675d85408b62e54aef1db7a98b204590cf99fb3dcfa65';
const refillHash = 'aa932a28904fd154768f3c04ae08017b16e83712ae22440da32fc498dc99f230';
const completionHash = '5dc1349a008c73c12c4f27e0c388554097e6cecf5518635099404aeb59697847';
const arrivalHash = 'b83ce13146e40b5d875cfc7400aea3cbc4db3aa77227f9f88d9f85ee27ed26f8';
const playCancellationHash = '2620b9ae849d4c9d228e0c6221d7cbd11713ba51001d1397653c327d77fdbc79';
const recoveryDeadlineHash = '406487b3e5abf6279fef47470758293e55f4167584a07b2fd2415fa11d92f55f';
const reconnectHash = 'b1df0e785e29f597320d002830c42e1f2bf6a78030078c430aee99a4252c2a9f';
const reconnectTwoHash = '3bbd124458d432d573b09c0704014a4b7ea6451729a74136256213ac901ada63';
const endpointSwitchHash = 'dfccdd9f5115f9e45521664d87eed8895f36f872304becafb80fc669221eb9e9';
const patchedHash = '63e7567e932b4a7140bd68f648a4a461737a7f9603455c8e7234e10ddb005118';
const hash = source => createHash('sha256').update(source).digest('hex');

function patchPendingSwitch(source) {
  const before = 'void 0===h||a||(clearTimeout(h),u())';
  assert.equal(source.split(before).length, 2, 'Pending switch cancellation must match once');
  // Ae cancels matching. With no scheduled decoder transition there is nothing
  // to wait for: resolve qe now, rather than waiting for more incoming frames
  // from the very connection the app is trying to abandon. The n flag keeps
  // late sync-state callbacks from applying the cancelled match.
  return source.replace(before, 'void 0===h?r():a||(clearTimeout(h),u())');
}

function patchEndpointSwitch(source) {
  for (const [before, after] of [
    ['async playStream(){return this.fetchStream()',
      'async playStream(){const requestSignal = s.get(this.Es)[R].signal;return this.fetchStream()'],
    ['if(this.Es.state!==i.SWITCHING)throw t',
      'if(this.Es.state!==i.SWITCHING || !requestSignal.aborted)throw t']
  ]) {
    assert.equal(source.split(before).length, 2, 'Endpoint cancellation patch must match once');
    source = source.replace(before, after);
  }
  // A switch aborts the old request. A failure from its new request must still
  // reach the app's bounded recovery, even while audio matching is in progress.
  return source;
}

function patchReconnectBuffer(source) {
  if (hash(source) === reconnectHash) return source.replace('Math.min(o.ci, 3)', 'Math.min(o.ci, 2)');
  const before = 'case k:case D:o.icecastMetadataQueue=c,o.codecUpdateQueue=l,[this.Ls,this.ge]=this.ve(t,s,e),this.Se.push(...o.syncFrames),h=setTimeout(u,Math.max(o.syncDelay,0))';
  assert.equal(source.split(before).length, 2, 'Reconnect buffer patch must match exactly once');
  // Capture the old native decoder before construction changes the shared audio
  // element. Placeholder/never-played startup retains its original threshold.
  // Carry a shorter threshold through subsequent replacements, without changing
  // the instance option or the exact-frame path that retains its decoder.
  return source.replace(before, `case k:case D: {
  const bufferLength = o instanceof it && !this.oi.loop && o.currentTime > 0
    ? Math.min(o.ci, 2) : o.ci;
  o.icecastMetadataQueue=c; o.codecUpdateQueue=l;
  [this.Ls,this.ge]=this.ve(t,s,e);
  if (this.Ls instanceof it) this.Ls.ci = bufferLength;
  this.Se.push(...o.syncFrames); h=setTimeout(u,Math.max(o.syncDelay,0));
}`);
}

function patchRecoveryDeadline(source) {
  // Both startup's silent play and programme PLAY_READY must check the current
  // decoder owner before touching the shared audio element, not after play().
  for (const before of ['  const audio = s.get(this)[u];',
    '    const audio = this.audioElement, source = audio.src;']) {
    assert.equal(source.split(before).length, 2, 'Recovery play guard must match exactly once');
    const indent = before.match(/^ */)[0];
    source = source.replace(before, before + `\n${indent}if (typeof streamRecoveryAllowed === 'function' && !streamRecoveryAllowed(this)) return;`);
  }
  return source;
}

function patchPlayCancellation(source) {
  const before = 'this.audioElement.play();const h=';
  assert.equal(source.split(before).length, 2, 'Initial play patch must match once');
  return source.replace(before, `(() => {
    const audio = this.audioElement, source = audio.src;
    audio.play().catch(error => {
      // A source replacement or explicit stop can cancel the silent startup play.
      // Do not hide autoplay denial or an abort of the still-current source.
      if (error.name === "AbortError" &&
          (audio.src !== source || this.state === i.STOPPING || this.state === i.STOPPED)) return;
      s.get(this)[dt](error);
    });
  })();const h=`);
}

function patchBufferRetention(source) {
  // ci = startup bufferLength; oi = audioElement. Cap cleanup's contribution
  // at the upstream one-second default, independently of larger startup reserves.
  // This retains four seconds behind the playhead immediately after removal.
  if (hash(source) === retentionHash) source = source.replaceAll('Math.min(this.ci,3)', 'this.ci');
  for (const before of ['this.oi.currentTime>5+this.ci', 'this.oi.currentTime-5+this.ci']) {
    assert.equal(source.split(before).length, 2, 'Buffer retention patch must match exactly once');
    source = source.replace(before, before.replace('this.ci', 'Math.min(this.ci,1)'));
  }
  return source;
}

function patchTiming(source) {
  const before = 'async t=>this.Gi(B(t.map(t=>t.data)))';
  assert.equal(source.split(before).length, 2, 'Raw append patch must match exactly once');
  // Ni's s = codec; Ii = MediaSource; Yi = waitForSourceBuffer;
  // Gi = appendSourceBuffer; B = concatBuffers. Other raw codecs stay unchanged.
  return source.replace(before, `(s === "mpeg" ? (() => {
  let sampleRate = 0, samples = 0, baseTime = 0;
  return async frames => {
    const start = baseTime + (sampleRate ? samples / sampleRate : 0);
    for (const frame of frames) {
      if (frame.header.sampleRate !== sampleRate) {
        baseTime += sampleRate ? samples / sampleRate : 0;
        sampleRate = frame.header.sampleRate;
        samples = 0;
      }
      samples += frame.samples;
    }
    await this.Yi();
    const buffer = this.Ii.sourceBuffers[0];
    // Anchor each append to the sample clock, not the rounded previous end.
    if (buffer) buffer.timestampOffset = start;
    await this.Gi(B(frames.map(frame => frame.data)));
  };
})() : async frames => this.Gi(B(frames.map(frame => frame.data))))`);
}

function patchCrcSearch(source) {
  const reset = 'this.Ns=!0,this.js=[]';
  assert.equal(source.split(reset).length, 2, 'CRC search reset must match once');
  source = source.replace(reset, 'this.Ns=!0,this._crcSearchDeadline=null,this._crcSearchWork=0,this.js=[]');
  const method = 'ei(){if(!this.js.length)';
  assert.equal(source.split(method).length, 2, 'CRC fast path must match once');
  // Keep upstream's first-frame matcher verbatim. Extra searching is deliberately
  // conservative: bound prefix, work and time, and require an unambiguous tail.
  return source.replace(method, `ei() {
  const fast = this._crcFirstFrame();
  if (fast) return fast;
  const now = performance.now();
  const reserveMs = this.buffered * 1000;
  if (this._crcSearchDeadline === null) {
    this._crcSearchDeadline = now + Math.max(0,
      Math.min(500, reserveMs / 10, reserveMs - 1000));
  }
  if (reserveMs <= 1000 || now >= this._crcSearchDeadline) return;
  let alignment, match;
  for (let start = 1; start <= 64 && start < this.js.length; start++) {
    if (++this._crcSearchWork > 8192) return;
    for (const absolute of this.Js[this.js[start].crc32] || []) {
      if (++this._crcSearchWork > 8192) return;
      const old = absolute - (this.Vs - this.Ks.length);
      if (alignment !== undefined && old - start === alignment) continue;
      let length = 0, duration = 0;
      while (start + length < this.js.length && old + length < this.Ks.length) {
        if (++this._crcSearchWork > 8192) return;
        if (this.js[start + length].crc32 !== this.Ks[old + length].crc32) break;
        duration += this.Ks[old + length].duration;
        length++;
      }
      if (length < 8 || duration < 250) continue;
      // A mismatch inside the overlap is not a usable alignment. A partial
      // match can still make another alignment ambiguous: do not guess.
      if (start + length < this.js.length && old + length < this.Ks.length) continue;
      if (alignment !== undefined && alignment !== old - start) return;
      alignment = old - start;
      match = { start, length };
    }
  }
  if (match) {
    // The prefix precedes a verified old-audio alignment. Drop it from the
    // retry queue only, then let the unchanged fast path wait for / append
    // the continuation. Never skip an unmatched section after the old tail.
    this.Ws -= this.js.slice(0, match.start).reduce((sum, frame) => sum + frame.duration, 0);
    this.js = this.js.slice(match.start);
    return this._crcFirstFrame();
  }
  // A subsequent input batch may contain the exact overlap or its continuation.
  // Existing reserve-exhaustion cancellation still bounds a silent connection.
  return [[], O];
}
_crcFirstFrame(){if(!this.js.length)`);
}

function patchCrcAttribution(source) {
  const replace = (before, after) => {
    assert.equal(source.split(before).length, 2, 'CRC attribution patch must match once');
    source = source.replace(before, after);
  };
  replace('this._crcSearchWork=0,this.js=[]', 'this._crcSearchWork=0,this._crcSkippedFrames=0,this.js=[]');
  replace('this.Ws -= this.js.slice(0, match.start)',
    'this._crcSkippedFrames += match.start;\n    this.Ws -= this.js.slice(0, match.start)');
  // An anchor can still end in PCM or cancellation. Attribute only the final
  // CRC success, retaining its existing warning and event category unchanged.
  replace('"Synchronized old and new request."),[this.js.slice(t),$]',
    '"Synchronized old and new request.",...(this._crcSkippedFrames ? [`Later-frame CRC recovery skipped ${this._crcSkippedFrames} incoming frames.`] : [])),[this.js.slice(t),$]');
  return source;
}

function patchReserveCompletion(source) {
  // Yi can return before queued abort/updateend delivery when updating is false.
  // Keep playback's wait unchanged; omit an observation without terminal evidence.
  for (const [before, after] of [
    ['let failed = false;', 'let failed = false, completed = false;'],
    ['const invalid = () => { failed = true; };',
      'const invalid = () => { failed = true; };\n  const complete = () => { completed = true; };'],
    ['buffer.addEventListener("abort", invalid, { once: true });',
      'buffer.addEventListener("abort", invalid, { once: true });\n  buffer.addEventListener("updateend", complete, { once: true });'],
    ['buffer.removeEventListener("abort", invalid);',
      'buffer.removeEventListener("abort", invalid);\n    buffer.removeEventListener("updateend", complete);'],
    ['if (end !== null && !failed && this.Ii === source',
      'if (end !== null && completed && !buffer.updating && !failed && this.Ii === source']
  ]) {
    assert.equal(source.split(before).length, 2, 'Completion qualification must match exactly once');
    source = source.replace(before, after);
  }
  return source;
}

function patchReserveObservation(source) {
  if (hash(source) === refillHash) return source;
  const fields = `source: url, ms, media, end, reserve: end - media, rate,
          completedMedia: current, completedEnd: ranges.end(n),`;
  if (hash(source) === preRefillHash) {
    const previous = 'source: url, ms, media, reserve: end - media, rate,';
    assert.equal(source.split(previous).length, 2, 'Refill fields must extend the existing observer once');
    return source.replace(previous, fields);
  }
  const before = 'for(;this.Oi.length;)this.Ii.sourceBuffers[0].appendBuffer(this.Oi.shift()),await this.Yi()';
  assert.equal(source.split(before).length, 2, 'Reserve observation must wrap the actual append once');
  return source.replace(before, `for (; this.Oi.length;) {
  const audio = this.oi, source = this.Ii, url = audio.currentSrc;
  const ms = performance.now(), media = audio.currentTime, rate = audio.playbackRate;
  let end = null;
  if (!audio.paused && !audio.seeking && !audio.ended && audio.readyState >= 3) {
    const ranges = audio.buffered;
    for (let n = 0; n < ranges.length; n++) {
      if (ranges.start(n) <= media && media <= ranges.end(n)) { end = ranges.end(n); break; }
    }
  }
  // Observation only: retain the original append, wait, queue and error policy.
  const buffer = source.sourceBuffers[0];
  let failed = false;
  const invalid = () => { failed = true; };
  buffer.addEventListener("error", invalid, { once: true });
  buffer.addEventListener("abort", invalid, { once: true });
  try {
    buffer.appendBuffer(this.Oi.shift());
    await this.Yi();
  } finally {
    buffer.removeEventListener("error", invalid);
    buffer.removeEventListener("abort", invalid);
  }
  const completedMs = performance.now(), current = audio.currentTime;
  if (end !== null && !failed && this.Ii === source && audio.currentSrc === url
      && this.Es.state !== i.STOPPING && this.Es.state !== i.STOPPED
      && !audio.paused && !audio.seeking && !audio.ended && current >= media && audio.playbackRate === rate) {
    const ranges = audio.buffered;
    for (let n = 0; n < ranges.length; n++) {
      if (ranges.start(n) <= media && current <= ranges.end(n) && ranges.end(n) > end + 0.000001) {
        // Bypass fireEvent's fixed callback table. No audio, URL or metadata is retained by the view.
        audio.dispatchEvent(new CustomEvent("reserveappend", { detail: {
          ${fields}
          completedMs, completionMs: completedMs - ms
        } }));
        break;
      }
    }
  }
}`);
}

export function patchArrivalObservation(source) {
  const replace = (before, after) => {
    assert.equal(source.split(before).length, 2, 'Arrival observation must match exactly once');
    source = source.replace(before, after);
  };
  // Observe the existing body read; never read ahead or tee a response. The
  // second argument is absent for the internal metadata-output stream.
  replace('V.asyncIterator(t.body)', 'V.asyncIterator(t.body,t[Symbol.for("mix.streamArrivalRequest")])');
  replace('static asyncIterator(t){const s=t.getReader();return{[Symbol.asyncIterator]:()=>({next:()=>s.read()})}}',
    'static asyncIterator(t,request){const s=t.getReader();return{[Symbol.asyncIterator]:()=>({next:()=>typeof playbackDiagnostics!=="undefined"&&playbackDiagnostics.arrivalRead?playbackDiagnostics.arrivalRead(s,request):s.read()})}}');
  replace('async readIcecastResponse(t){const i=',
    'async readIcecastResponse(t){const arrivalRequest=t[Symbol.for("mix.streamArrivalRequest")];const i=');
  replace('const s=[...this.I.parseChunk(t)];', `const s=[...this.I.parseChunk(t)];
    if (typeof playbackDiagnostics !== "undefined") playbackDiagnostics.arrival?.("frames", {
      request: arrivalRequest, count: s.reduce((n, frame) => n + (frame.codecFrames?.length ?? 1), 0)
    });`);
  replace('  try {\n    buffer.appendBuffer(this.Oi.shift());', `  let arrivalReturned = false;
  if (typeof playbackDiagnostics !== "undefined") playbackDiagnostics.arrival?.("append-start", {
    source, audio, buffer, count: this.Oi[0].byteLength
  });
  try {
    buffer.appendBuffer(this.Oi.shift());`);
  replace('    await this.Yi();\n  } finally {', '    await this.Yi();\n    arrivalReturned = true;\n  } finally {');
  replace('    buffer.removeEventListener("updateend", complete);', `    buffer.removeEventListener("updateend", complete);
    if (typeof playbackDiagnostics !== "undefined") playbackDiagnostics.arrival?.("append-return", {
      source, audio, buffer, failed: failed || !arrivalReturned,
      verified: arrivalReturned && completed && !buffer.updating && !failed
    });`);
  return 'if (typeof playbackDiagnostics !== "undefined") playbackDiagnostics.arrivalProducer?.("vendor", 1);\n' + source;
}

export function patchIcecastPlayer(source) {
  assert.equal(hash(source), upstreamHash, 'Expected the pristine checked-in IcecastMetadataPlayer 1.17.13 bundle');
  const replace = (before, after) => {
    assert.equal(source.split(before).length, 2, 'Patch must match exactly once');
    source = source.replace(before, after);
  };
  // Bundle symbols: s = instance WeakMap; i = states; R = abortController;
  // x = playerState; u = audioElement; ut = onPlayReady; dt = onAudioError.
  replace('[ut]:()=>{const t=s.get(this)[u];(this.state===i.LOADING||!t.loop&&this.state!==i.STOPPING&&this.state!==i.STOPPED)&&t.play().then(()=>{this[x]=i.PLAYING}).catch(t=>{s.get(this)[dt](t)})}', `[ut]: () => {
  const audio = s.get(this)[u];
  if (this.state === i.LOADING || (!audio.loop && this.state !== i.STOPPING && this.state !== i.STOPPED)) {
    const controller = s.get(this)[R];
    audio.play().then(() => {
      // Ignore a successful play completion from an aborted playback session.
      if (!controller.signal.aborted) this[x] = i.PLAYING;
    }).catch(error => s.get(this)[dt](error));
  }
}`);
  // h = first audio waiting promise; wt = retryTimeoutId; S = retryTimeout;
  // yt = onAudioWaiting; e = event names; P = fireEvent; pt = retryAttempt.
  replace('s.get(this)[wt]=setTimeout(()=>{h.then(()=>{s.get(this)[x]===i.RETRYING&&(this[P](e.RETRY_TIMEOUT),this.stop())})},1e3*s.get(this)[S]),s.get(this)[pt]=0', `(() => {
  // Do not spend the retry allowance playing old buffered audio. Start it at
  // the first wait, and never let a finished retry time out a subsequent one.
  let retryActive = true;
  const cancelRetry = () => {
    retryActive = false;
    clearTimeout(s.get(this)[wt]);
    this.removeEventListener(i.PLAYING, cancelRetry);
    this.removeEventListener(i.STOPPING, cancelRetry);
    s.get(this)[u].removeEventListener("waiting", s.get(this)[yt]);
  };
  this.addEventListener(i.PLAYING, cancelRetry, { once: true });
  this.addEventListener(i.STOPPING, cancelRetry, { once: true });
  h.then(() => {
    if (!retryActive) return;
    s.get(this)[wt] = setTimeout(() => {
      if (retryActive && s.get(this)[x] === i.RETRYING) {
        this[P](e.RETRY_TIMEOUT);
        this.stop();
      }
    }, 1000 * s.get(this)[S]);
  });
})(),s.get(this)[pt]=0`);
  // The upstream mapping no longer describes this modified file.
  source = source.replace(/\/\/# sourceMappingURL=icecast-metadata-player-1\.17\.13\.main\.min\.js\.map\s*$/, '');
  return patchPendingSwitch(patchEndpointSwitch(patchReconnectBuffer(patchRecoveryDeadline(patchPlayCancellation(patchArrivalObservation(patchReserveCompletion(patchReserveObservation(patchCrcAttribution(patchCrcSearch(patchBufferRetention(patchTiming('// Local recovery patch: see tools/patch-icecast-player.mjs and docs/STREAM-RECOVERY.md\n' + source))))))))))));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = new URL('../vendor/icecast-metadata-player-1.17.13.main.min.js', import.meta.url);
  const source = await readFile(file, 'utf8');
  if (hash(source) === patchedHash) {
    console.log('Icecast recovery patch verified; no changes');
  } else {
    assert.ok(!process.argv.includes('--check'), 'Bundle is not the reviewed patched version');
    const result = hash(source) === upstreamHash ? patchIcecastPlayer(source) : patchPendingSwitch(hash(source) === endpointSwitchHash ? source : patchEndpointSwitch(hash(source) === reconnectTwoHash ? source
      : [recoveryDeadlineHash, reconnectHash].includes(hash(source)) ? patchReconnectBuffer(source)
      : patchReconnectBuffer(patchRecoveryDeadline(hash(source) === playCancellationHash ? source
      : patchPlayCancellation(hash(source) === arrivalHash ? source
      : hash(source) === completionHash ? patchArrivalObservation(source) : patchArrivalObservation(patchReserveCompletion(patchReserveObservation(
      [refillHash, preRefillHash, attributionHash].includes(hash(source)) ? source
        : hash(source) === crcSearchHash ? patchCrcAttribution(source)
        : hash(source) === cleanupHash ? patchCrcAttribution(patchCrcSearch(source))
        : [timingHash, retentionHash].includes(hash(source)) ? patchCrcAttribution(patchCrcSearch(patchBufferRetention(source)))
        : hash(source) === recoveryHash ? patchCrcAttribution(patchCrcSearch(patchBufferRetention(patchTiming(source))))
        : assert.fail('Unrecognised vendor bundle')))))))));
    assert.equal(hash(result), patchedHash, 'Generated patch must match the reviewed bundle');
    await writeFile(file, result);
    console.log(`Patched IcecastMetadataPlayer: ${hash(result)}`);
  }
}
