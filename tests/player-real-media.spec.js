import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';

const icecastPlayerStub = `
class IcecastMetadataPlayer extends EventTarget {
  constructor(url, options = {}) {
    super();
    this.url = url;
    this.options = options;
    this.audioElement = options.audioElement || null;
  }

  async play() {
    if (this.audioElement) {
      this.audioElement.src = this.url;
      this.audioElement.load();
      await this.audioElement.play();
    }
    if (typeof this.options.onPlay === 'function') {
      this.options.onPlay();
    }
  }

  async stop() {
    if (this.audioElement) {
      this.audioElement.pause();
      this.audioElement.removeAttribute('src');
      this.audioElement.load();
    }
    if (typeof this.options.onStop === 'function') {
      this.options.onStop();
    }
  }

  detachAudioElement() {
    this.audioElement = null;
  }
}

window.IcecastMetadataPlayer = IcecastMetadataPlayer;
`;

function installRealMediaTestSetup() {
  localStorage.clear();
  localStorage.setItem('streamsEverInitialized', 'true');
  localStorage.setItem('bpmEnabled', 'false');
  localStorage.setItem('visualiserEnabled', 'false');

  const originalCreateMediaElementSource = AudioContext.prototype.createMediaElementSource;
  AudioContext.prototype.createMediaElementSource = function createMediaElementSource(audioElement) {
    try {
      return originalCreateMediaElementSource.call(this, audioElement);
    } catch {
      // Reusing the same media element source can happen in tests after switching modes.
      // For E2E signal checks we only need the playback path, not analyser output.
      return { connect() {} };
    }
  };
}

test.beforeEach(async ({ page }) => {
  await page.route(/\/vendor\/icecast-metadata-player-1\.17\.13\.main\.min\.js(?:\?.*)?$/, route => {
    route.fulfill({
      status: 200,
      contentType: 'application/javascript; charset=utf-8',
      body: icecastPlayerStub
    });
  });

  await page.addInitScript(installRealMediaTestSetup);
});

test('mix playback with real media increases current time', async ({ page }) => {
  await page.goto('/player.html');
  expect(await page.evaluate(() => aud.preservesPitch)).toBe(false);
  await page.evaluate(async () => {
    await playMix({
      name: 'Real Media Mix',
      isLocal: true,
      audioSrc: '/__test__/mix.wav'
    });
  });

  await page.waitForFunction(() => aud.currentTime > 0.1, null, { timeout: 10_000 });
  const start = await page.evaluate(() => aud.currentTime);
  // Audio-device startup in CI can exceed a fixed sampling delay.
  await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(start + 0.3);

  await expect(page.locator('#timeDisplay')).toContainText('/');
  await expect(page.locator('#playPauseBtn')).toHaveClass(/playing/);
  expect(await page.evaluate(() => aud.preservesPitch)).toBe(false);
});

test('stream playback with real media shows live state and advances', async ({ page }) => {
  await page.goto('/player.html');
  await page.evaluate(() => {
    playStream('/__test__/stream.wav', 'Test Real Stream', true);
  });

  await expect(page.locator('#timeDisplay')).toContainText('LIVE');
  await page.waitForFunction(() => aud.currentTime > 0.1, null, { timeout: 10_000 });
  const start = await page.evaluate(() => aud.currentTime);
  await page.waitForTimeout(1500);
  const end = await page.evaluate(() => aud.currentTime);

  expect(end).toBeGreaterThan(start + 0.3);

  await page.click('#playPauseBtn');
  await expect(page.locator('#timeDisplay')).toHaveText(/^PAUSED\s+\d+:\d{2}$/);

  // Model an AudioContext left suspended by blocked startup. Playback must not
  // depend on optional visualiser or tempo features resuming it for us.
  await page.evaluate(() => audioCtx.suspend());
  await page.click('#playPauseBtn');
  await expect(page.locator('#timeDisplay')).toContainText('LIVE');
  await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(0.3);
});

test('stream playback tolerates a cached recorder without the new observer hook', async ({ page }) => {
  await page.goto('/player.html');
  await page.evaluate(() => {
    // A browser can retain the old recorder while fetching the updated wrapper.
    delete playbackDiagnostics.watchPlayer;
    playStream('/__test__/stream.wav', 'Mixed-cache stream', true);
  });
  await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(0.3);
  await expect(page.locator('#timeDisplay')).toContainText('LIVE');
});

test('stream teardown errors do not reconnect while the page unloads', async ({ page }) => {
  // The real library can report a decoder error when navigation closes its input.
  // Use finite local audio to count connections without contacting a radio station.
  await page.route(/\/vendor\/icecast-metadata-player-1\.17\.13\.main\.min\.js(?:\?.*)?$/, route => route.fulfill({
    contentType: 'application/javascript',
    body: icecastPlayerStub + `
      IcecastMetadataPlayer = class extends IcecastMetadataPlayer {
        constructor(url, options) {
          super(url, options);
          window.addEventListener('beforeunload', () => {
            options.onError('Error in input stream', new TypeError('Input closed during navigation'));
          });
        }
        async play() {
          const response = await fetch(this.url);
          this.audioElement.src = URL.createObjectURL(await response.blob());
          await this.audioElement.play();
          this.options.onPlay();
        }
      };
    `
  }));
  let connections = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/__test__/mix.wav') connections++;
  });
  await page.goto('/player.html');
  await page.mouse.click(1, 1);
  await page.evaluate(() => {
    playStream('/__test__/mix.wav', 'Reload test', true);
  });
  await page.waitForFunction(() => aud.currentTime > 0.1);
  expect(connections).toBe(1);

  // Keep the document alive to observe any connection started by its teardown.
  await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
  await page.waitForFunction(() => aud.currentTime > 0.8);
  await expect(page.locator('#timeDisplay')).toContainText('LIVE');
  expect(connections).toBe(1);
});

test('decoded MediaStream audio follows volume, mute, pause and source changes', async ({ page }, testInfo) => {
  // Tap audio sent to Web Audio's output, rather than just checking gain values.
  await page.addInitScript(() => {
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function(destination, ...args) {
      const result = connect.call(this, destination, ...args);
      if (destination === this.context.destination) {
        // A single analyser downmixes stereo, conflating level with phase
        // cancellation. Check each channel without summing their waveforms.
        const splitter = this.context.createChannelSplitter(2);
        connect.call(this, splitter);
        const analysers = [0, 1].map(channel => {
          const analyser = this.context.createAnalyser();
          connect.call(splitter, analyser, channel);
          return analyser;
        });
        window.readOutputRms = () => analysers.map(analyser => {
          const samples = new Float32Array(analyser.fftSize);
          analyser.getFloatTimeDomainData(samples);
          return Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
        });
      }
      return result;
    };
  });
  await page.goto('/player.html');
  await test.step('Resume the test decoder AudioContext from a user gesture', async () => {
    await page.evaluate(() => {
      document.addEventListener('click', () => {
        window.decoderContext = new AudioContext();
        window.decoderReady = decoderContext.resume();
      }, { once: true });
    });
    await page.mouse.click(1, 1);
    await page.evaluate(() => decoderReady);
  });
  await test.step('Start ordinary media playback', () => page.evaluate(async () => {
    await playMix({ name: 'Routing test', isLocal: true, audioSrc: '/__test__/mix.wav' });
  }));
  await test.step('Play the decoded MediaStream', () => page.evaluate(async () => {
    window.receivedSignalProbe = audioCtx.createAnalyser();
    analyserNode.connect(receivedSignalProbe);
    window.replaceDecodedStream = async (amplitude = 0.04) => {
      const source = decoderContext.createOscillator();
      const level = decoderContext.createGain();
      level.gain.value = amplitude;
      const destination = decoderContext.createMediaStreamDestination();
      source.connect(level).connect(destination);
      // Side taps leave the signal path and assertion values unchanged.
      window.generatedSignalProbe = decoderContext.createAnalyser();
      level.connect(generatedSignalProbe);
      source.start();
      aud.srcObject = destination.stream;
      await aud.play();
    };
    await replaceDecodedStream();
  }));
  const samples = [];
  const output = async () => {
    // Sample only when the existing assertions poll; no extra timer or wait.
    const sample = await page.evaluate(() => {
      const input = new Float32Array(analyserNode.fftSize);
      analyserNode.getFloatTimeDomainData(input);
      const signal = probe => {
        const values = new Float32Array(probe.fftSize);
        probe.getFloatTimeDomainData(values);
        return {
          rms: Math.sqrt(values.reduce((sum, value) => sum + value * value, 0) / values.length),
          peak: values.reduce((peak, value) => Math.max(peak, Math.abs(value)), 0),
          zeroSamples: values.filter(value => value === 0).length,
          sampleCount: values.length
        };
      };
      return {
        ms: performance.now(), outputRms: readOutputRms(),
        inputRms: Math.sqrt(input.reduce((sum, value) => sum + value * value, 0) / input.length),
        generatedSignal: signal(generatedSignalProbe), receivedSignal: signal(receivedSignalProbe),
        decodedTrack: aud.srcObject?.getAudioTracks().map(track => ({
          enabled: track.enabled, muted: track.muted, readyState: track.readyState,
          settings: track.getSettings()
        })),
        slider: volumeSlider.value, volume: volume.get(), volumeMuted: volume.isMuted(),
        gain: gainNode.gain.value, declickGain: declickNode.gain.value,
        elementVolume: aud.volume, elementMuted: aud.muted, paused: aud.paused,
        readyState: aud.readyState, mediaTime: aud.currentTime,
        hasDecodedStream: Boolean(aud.srcObject),
        context: { state: audioCtx.state, time: audioCtx.currentTime, sampleRate: audioCtx.sampleRate },
        decoder: { state: decoderContext.state, time: decoderContext.currentTime, sampleRate: decoderContext.sampleRate }
      };
    });
    samples.push(sample);
    if (samples.length > 120) samples.shift();
    return sample.outputRms;
  };
  const expectStereoLevel = (level, precision) => expect.poll(output).toEqual([
    expect.closeTo(level, precision), expect.closeTo(level, precision)
  ]);
  const loudestChannel = async () => Math.max(...await output());
  try {
    await page.locator('#volumeSlider').fill('100');
    await expectStereoLevel(0.04 / Math.sqrt(2), 3);
    await page.locator('#volumeSlider').fill('20');
    await expectStereoLevel(0.04 / Math.sqrt(2) * 0.14, 4);
    await page.click('#muteBtn');
    await expect.poll(loudestChannel).toBeLessThan(0.00001);
    await page.click('#muteBtn');
    await expectStereoLevel(0.04 / Math.sqrt(2) * 0.14, 4);
    await page.click('#playPauseBtn');
    await expect.poll(loudestChannel).toBeLessThan(0.00001);
    await page.click('#playPauseBtn');
    await expectStereoLevel(0.04 / Math.sqrt(2) * 0.14, 4);
    // A distinct level proves we hear the replacement, not the old stream.
    await page.evaluate(() => replaceDecodedStream(0.06));
    await expectStereoLevel(0.06 / Math.sqrt(2) * 0.14, 4);
    await page.evaluate(async () => {
      aud.srcObject = null;
      await playMix({ name: 'Ordinary media again', isLocal: true, audioSrc: '/__test__/mix.wav' });
      await decoderContext.close();
    });
    await expect.poll(loudestChannel).toBeGreaterThan(0.02);
    await page.click('#muteBtn');
    await expect.poll(loudestChannel).toBeLessThan(0.00001);
  } catch (error) {
    const path = testInfo.outputPath('decoded-audio-state.json');
    await writeFile(path, JSON.stringify({ project: testInfo.project.name, samples }, null, 2));
    await testInfo.attach('decoded-audio-state', {
      path,
      contentType: 'application/json'
    });
    throw error;
  }
});

for (const format of ['pls', 'm3u']) {
  test(`resolves a finite ${format} audio-MIME playlist without Content-Length`, async ({ page, baseURL }) => {
    const proxy = new URL('/__test__/playlist-proxy', baseURL).href;
    await page.route('**/streams/proxy-config.json', route => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify([{ url: proxy, streams: 'all' }])
    }));
    await page.goto('/player.html');
    const resolved = await page.evaluate(format =>
      resolveStreamPlaybackUrl(`https://station.example/live.${format}`), format);
    expect(resolved).toBe(`${proxy}?url=https%3A%2F%2Fstation.example%2Faudio`);
  });
}

test('audio MIME normalization preserves codecs, other parameters and response bytes', async ({ page }) => {
  const cases = [
    ['audio/mpeg; charset=UTF-8', 'audio/mpeg'],
    ['audio/ogg; codecs=opus', 'audio/ogg; codecs="opus"'],
    ['audio/ogg; codecs="opus"; charset="UTF-8"', 'audio/ogg; codecs="opus"'],
    ['audio/ogg; codecs=opus,vorbis', 'audio/ogg; codecs="opus,vorbis"'],
    ['audio/ogg; CODECS = "opus"; Charset = UTF-8', 'audio/ogg; codecs="opus"'],
    ['audio/mp4; codecs="mp4a.40.2"; profile="a;charset=UTF-8"; CHARSET="UTF-8"',
      'audio/mp4; codecs="mp4a.40.2"; profile="a;charset=UTF-8"'],
    ['audio/x-scpls; charset=UTF-8', 'audio/x-scpls; charset=UTF-8'],
    ['audio/x-mpegurl; charset=UTF-8', 'audio/x-mpegurl; charset=UTF-8'],
    ['text/plain; charset=UTF-8', 'text/plain; charset=UTF-8']
  ];
  // Use real HTTP headers: WebKit's route.fulfill strips MIME parameters.
  await page.goto('/player.html');
  const results = await page.evaluate(async cases => {
    const results = [];
    for (const [type] of cases) {
      const response = await fetch(`/__test__/mime-response?type=${encodeURIComponent(type)}`);
      results.push({
        type: response.headers.get('content-type'),
        bytes: [...new Uint8Array(await response.arrayBuffer())]
      });
    }
    return results;
  }, cases);
  expect(results).toEqual(cases.map(([, type]) => ({ type, bytes: [0, 127, 128, 255] })));
});
