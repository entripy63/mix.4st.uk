import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';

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
      await this.audioElement.play();
    }
    if (typeof this.options.onPlay === 'function') {
      this.options.onPlay();
    }
  }

  async stop() {
    if (this.audioElement) {
      this.audioElement.pause();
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

function installMediaAndAudioContextMocks() {
  const automaticReports = localStorage.getItem('autoPlaybackReports');
  localStorage.clear();
  if (automaticReports !== null) localStorage.setItem('autoPlaybackReports', automaticReports);
  localStorage.setItem('streamsEverInitialized', 'true');
  localStorage.setItem('bpmEnabled', 'false');
  localStorage.setItem('visualiserEnabled', 'false');

  class MockAudioContext {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
      this.destination = {};
    }

    createAnalyser() {
      return {
        fftSize: 128,
        smoothingTimeConstant: 0,
        frequencyBinCount: 64,
        getByteFrequencyData(arr) { arr.fill(0); },
        getByteTimeDomainData(arr) { arr.fill(128); },
        connect() {}
      };
    }

    createGain() {
      return {
        gain: {
          setTargetAtTime() {},
          cancelScheduledValues() {}
        },
        connect() {}
      };
    }

    createMediaElementSource() {
      return {
        connect() {}
      };
    }

    resume() {
      this.state = 'running';
      return Promise.resolve();
    }
  }

  window.AudioContext = MockAudioContext;
  window.webkitAudioContext = MockAudioContext;

  const timers = new WeakMap();

  const applyMockState = (element) => {
    if (element.__mockAudioReady) return;
    element.__mockAudioReady = true;
    element.__mockPaused = true;
    element.__mockCurrentTime = 0;
    element.__mockDuration = 3600;

    Object.defineProperty(element, 'paused', {
      configurable: true,
      get() {
        return this.__mockPaused;
      }
    });

    Object.defineProperty(element, 'currentTime', {
      configurable: true,
      get() {
        return this.__mockCurrentTime;
      },
      set(value) {
        this.__mockCurrentTime = Number.isFinite(value) ? value : 0;
      }
    });

    Object.defineProperty(element, 'duration', {
      configurable: true,
      get() {
        return this.__mockDuration;
      },
      set(value) {
        this.__mockDuration = Number.isFinite(value) ? value : 0;
      }
    });

    Object.defineProperty(element, 'readyState', {
      configurable: true,
      get() {
        return 4;
      }
    });

    Object.defineProperty(element, 'networkState', {
      configurable: true,
      get() {
        return 1;
      }
    });

    Object.defineProperty(element, 'seekable', {
      configurable: true,
      get() {
        return {
          length: 1,
          start: () => 0,
          end: () => this.__mockDuration
        };
      }
    });

    Object.defineProperty(element, 'buffered', {
      configurable: true,
      get() {
        return {
          length: 1,
          start: () => 0,
          end: () => this.__mockDuration
        };
      }
    });
  };

  const stopTimer = (element) => {
    const timer = timers.get(element);
    if (timer) {
      clearInterval(timer);
      timers.delete(element);
    }
  };

  HTMLMediaElement.prototype.load = function load() {
    applyMockState(this);
    this.dispatchEvent(new Event('loadstart'));
    this.dispatchEvent(new Event('loadedmetadata'));
    this.dispatchEvent(new Event('durationchange'));
  };

  HTMLMediaElement.prototype.play = function play() {
    applyMockState(this);
    this.__mockPaused = false;
    this.dispatchEvent(new Event('play'));
    stopTimer(this);

    const timer = setInterval(() => {
      if (this.__mockPaused) return;
      this.__mockCurrentTime += 0.25;
      this.dispatchEvent(new Event('timeupdate'));
    }, 250);

    timers.set(this, timer);
    return Promise.resolve();
  };

  HTMLMediaElement.prototype.pause = function pause() {
    applyMockState(this);
    this.__mockPaused = true;
    stopTimer(this);
    this.dispatchEvent(new Event('pause'));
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

  await page.addInitScript(installMediaAndAudioContextMocks);
  await page.goto('/player.html');
  await expect(page.locator('#playPauseBtn')).toBeVisible();
});

test('autocorrelation half-range icon retains zoom selection and next-action hints', async ({ page }) => {
  await page.evaluate(() => {
    storage.set('visualiserEnabled', true);
    storage.set('bpmEnabled', true);
    updateVisModeButtons();
    setVisualiserMode('autocorr');
  });
  const zoom = page.getByRole('button', { name: 'Autocorrelation half range', exact: true });
  await expect(zoom).toBeVisible();
  await expect(zoom).not.toHaveClass(/active/);
  await expect(zoom).toHaveAttribute('title', 'Half Range');
  await zoom.click();
  await expect(zoom).toHaveClass(/active/);
  await expect(zoom).toHaveAttribute('title', 'Full Range');
  expect(await page.evaluate(() => storage.getBool('visZoomed', false))).toBe(true);
  await page.getByTitle('Waveform', { exact: true }).click();
  await expect(zoom).toBeHidden();
  await page.getByTitle('Autocorrelation', { exact: true }).click();
  await expect(zoom).toBeVisible();
  await expect(zoom).toHaveClass(/active/);
  await expect(zoom).toHaveAttribute('title', 'Full Range');
  await zoom.press('Enter');
  await expect(zoom).not.toHaveClass(/active/);
  await expect(zoom).toHaveAttribute('title', 'Half Range');
  expect(await page.evaluate(() => storage.getBool('visZoomed', true))).toBe(false);
});

test('mix playback advances play position over time', async ({ page }) => {
  await page.evaluate(async () => {
    await playMix({
      name: 'E2E Mix',
      isLocal: true,
      audioSrc: '/tests/fake-mix.mp3'
    });
  });

  const start = await page.evaluate(() => aud.currentTime);
  await page.waitForTimeout(1200);
  const end = await page.evaluate(() => aud.currentTime);

  expect(end).toBeGreaterThan(start + 0.75);
  await expect(page.locator('#timeDisplay')).toContainText('/');
  await expect(page.locator('#playPauseBtn')).toHaveClass(/playing/);
});

test('stream playback enters live mode and supports pause/resume', async ({ page }) => {
  await page.evaluate(() => {
    playStream('https://example.com/live', 'Test Stream', true);
  });

  await expect(page).toHaveTitle('Test Stream');
  await expect(page.locator('#timeDisplay')).toContainText('LIVE');

  const start = await page.evaluate(() => aud.currentTime);
  await page.waitForTimeout(1200);
  const end = await page.evaluate(() => aud.currentTime);
  expect(end).toBeGreaterThan(start + 0.75);

  await page.click('#playPauseBtn');
  await expect(page.locator('#timeDisplay')).toHaveText(/^PAUSED\s+0:0[12]$/);
  await expect(page).toHaveTitle('Test Stream');

  await page.click('#playPauseBtn');
  await expect(page.locator('#timeDisplay')).toContainText('LIVE');
  await expect(page.locator('#playPauseBtn')).toHaveClass(/playing/);
  await expect(page).toHaveTitle('Test Stream');
});

test('station titles follow selection and restoration rather than track metadata', async ({ page }) => {
  await page.evaluate(() => playStream('https://example.com/first', 'Groove Salad', true));
  await expect(page).toHaveTitle('Groove Salad');
  await page.evaluate(() => {
    streamPlayer.options.onMetadata({ StreamTitle: 'Artist - Track' });
    streamPlayer.options.onRetry();
    streamPlayer.options.onPlay();
  });
  await expect(page).toHaveTitle('Groove Salad');

  await page.evaluate(() => playStream('https://example.com/second', 'Radio & <Friends>', true));
  await expect(page).toHaveTitle('Radio & <Friends>');
  await page.click('#playPauseBtn');
  await expect(page.locator('#playPauseBtn')).toHaveClass(/paused/);
  expect(await page.evaluate(async () => {
    document.title = 'Player';
    return restoreStreamPlayer();
  })).toBe(true);
  await expect(page).toHaveTitle('Radio & <Friends>');

  await page.evaluate(() => playStream('https://example.com/unnamed', '', false));
  await expect(page).toHaveTitle('Live');
  await page.evaluate(() => playMix({ name: 'Recorded mix', isLocal: true, audioSrc: '/tests/fake-mix.mp3' }));
  await expect(page).toHaveTitle('Recorded mix - Player');
});

test('console endurance protection blocks playback actions before selection changes and unlocks normally', async ({ page }) => {
  await page.waitForFunction(() => liveProbeReady);
  await page.evaluate(() => {
    playStream('https://example.com/protected', 'Protected station', true);
    state.queue = [{ name: 'Other mix', mixId: 'test/other', queueId: 1, isLocal: true, audioSrc: '/tests/other.mp3' }];
    state.currentQueueIndex = 0; saveQueue(); displayQueue();
    liveStreams = [{ name: 'Other station', m3u: 'https://other.example/list.pls', url: 'https://other.example/live', available: true }];
    displayLiveStreams();
    window._currentBrowsedPreset = { streams: liveStreams };
    window.currentSearchMixes = state.queue;
    window.currentSearchStreams = liveStreams;
    playHistory._entries = [{ type: 'stream', streamUrl: 'https://other.example/history', streamDisplayText: 'History station' }];
    playHistory.display();
  });
  await expect(page.locator('#playPauseBtn')).toHaveClass(/playing/);
  const before = await page.evaluate(() => ({
    url: state.streamUrl, name: state.streamDisplayText, mix: state.currentMix,
    queue: JSON.stringify(state.queue), index: state.currentQueueIndex,
    saved: ['streamUrl', 'streamDisplayText', 'streamM3u', 'currentMixPath', 'queue', 'currentQueueIndex']
      .map(key => storage.get(key)), rate: aud.playbackRate, volume: volume.get(), muted: volume.isMuted()
  }));
  await page.evaluate(() => { window.protectedPlayer = streamPlayer; });
  expect(await page.evaluate(() => enduranceProtection.enable())).toEqual({ enabled: true });
  await expect(page.locator('body')).toHaveClass(/endurance-protected/);
  const clock = await page.evaluate(() => aud.currentTime);
  await page.locator('#playPauseBtn').click();
  await page.keyboard.press('Space');
  await page.keyboard.press('Control+ArrowDown');
  await page.evaluate(async () => {
    await pauseStream(); resumeStream(); stopStream();
    playStream('https://other.example/direct', 'Direct replacement', true);
    await playNow('test/other'); await playFromQueue(0); skipPrev();
    await playMix(state.queue[0]); await playAt('/tests/other.mp3');
    playLiveStream(0); await playPresetStream(0);
    await playSearchResult(0); await playSearchStream(0); await resumeFromHistory(0);
    timedFades._startFade('fadeout', .1);
  });
  expect(await page.evaluate(() => ({
    url: state.streamUrl, name: state.streamDisplayText, mix: state.currentMix,
    queue: JSON.stringify(state.queue), index: state.currentQueueIndex,
    saved: ['streamUrl', 'streamDisplayText', 'streamM3u', 'currentMixPath', 'queue', 'currentQueueIndex']
      .map(key => storage.get(key)), rate: aud.playbackRate, volume: volume.get(), muted: volume.isMuted()
  }))).toEqual(before);
  expect(await page.evaluate(() => streamPlayer === protectedPlayer)).toBe(true);
  await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(clock);
  await expect(page.locator('#playPauseBtn')).toHaveClass(/playing/);
  await page.evaluate(() => enduranceProtection.disable());
  await expect(page.locator('body')).not.toHaveClass(/endurance-protected/);
  await page.locator('#playPauseBtn').click();
  await expect(page.locator('#playPauseBtn')).toHaveClass(/paused/);
  await page.evaluate(() => playLiveStream(0));
  expect(await page.evaluate(() => state.streamUrl)).toBe('https://other.example/live');
});

test('endurance protection is tab-local and preserves observation controls without a banner', async ({ page, context }) => {
  await page.clock.install();
  await page.reload();
  await page.waitForFunction(() => liveProbeReady);
  await page.evaluate(() => {
    playStream('https://example.com/protected', 'Protected station', true);
    enduranceProtection.enable();
    updateVisualiserEnabled(true);
  });
  await page.locator('[data-vis="reserve"]').click();
  await page.selectOption('#reserveHistory', '168');
  await page.selectOption('#reserveScale', '24');
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.evaluate(() => {
    window.protectedSamples = [];
    rateObservationReports.observe = (station, row) => { if (row) protectedSamples.push(row.ms); };
  });
  await page.clock.runFor(16000);
  const samples = await page.evaluate(() => protectedSamples);
  expect(samples.length).toBeGreaterThanOrEqual(3);
  for (let i = 1; i < samples.length; i++) expect(samples[i] - samples[i - 1]).toBe(5000);
  await page.evaluate(() => { state.displayedMixes = [{ name: 'Queued only', mixId: 'test/queued' }]; addAllToQueue(); });
  expect(await page.evaluate(() => state.queue.at(-1).name)).toBe('Queued only');
  const report = await page.evaluate(() => playbackDiagnostics.report());
  expect(report.current).toMatchObject({ userPaused: false });
  expect(await page.evaluate(() => enduranceProtection.status())).toEqual({ enabled: true });
  const other = await context.newPage();
  await other.goto('/player.html');
  expect(await other.evaluate(() => enduranceProtection.status())).toEqual({ enabled: false });
  await other.close();
  await expect(page.locator('body')).toHaveClass(/endurance-protected/);
  await expect(page.locator('#enduranceProtectionBanner')).toHaveCount(0);
  await page.reload();
  expect(await page.evaluate(() => enduranceProtection.status())).toEqual({ enabled: false });
  await expect(page.locator('body')).not.toHaveClass(/endurance-protected/);
});

test('endurance protection skips scheduled fades and refuses to take over an active fade', async ({ page }) => {
  await page.clock.install(); await page.reload();
  await page.waitForFunction(() => liveProbeReady);
  await page.evaluate(() => playStream('https://example.com/protected', 'Protected station', true));
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  const level = await page.evaluate(() => volume.get());
  await page.evaluate(() => {
    storage.set('timedFadesEnabled', true);
    storage.set('tf.fadeout.active', true);
    storage.set('tf.fadeout.mode', 'in');
    storage.set('tf.fadeout.time', '00:01');
    storage.set('tf.fadeout.duration', 59);
    timedFades.schedule('fadeout');
    enduranceProtection.enable();
  });
  await page.clock.runFor(2000);
  expect(await page.evaluate(() => ({ level: volume.get(), paused: aud.paused })))
    .toEqual({ level, paused: false });
  await page.evaluate(() => {
    enduranceProtection.disable();
    storage.set('tf.fadeout.active', true);
    timedFades.schedule('fadeout');
  });
  await page.clock.runFor(2000);
  const fadingLevel = await page.evaluate(() => volume.get());
  expect(fadingLevel).toBeLessThan(level);
  await expect(page.evaluate(() => enduranceProtection.enable())).rejects.toThrow('active timed fade');
  expect(await page.evaluate(() => volume.get())).toBe(fadingLevel);
  expect(await page.evaluate(() => enduranceProtection.status())).toEqual({ enabled: false });
  await page.evaluate(() => timedFades.cancel('fadeout'));
  expect(await page.evaluate(() => enduranceProtection.enable())).toEqual({ enabled: true });
});

test('enabling endurance protection during pending station resolution prevents the delayed switch', async ({ page }) => {
  await page.waitForFunction(() => liveProbeReady);
  await page.evaluate(() => playStream('https://example.com/protected', 'Original station', true));
  await expect.poll(() => page.evaluate(() => aud.currentTime)).toBeGreaterThan(.5);
  await page.evaluate(() => {
    resolveStreamPlaybackUrl = () => new Promise(resolve => { window.finishConnecting = resolve; });
    window._currentBrowsedPreset = { streams: [{ name: 'Pending station', m3u: 'https://other.example/list.pls' }] };
    void playPresetStream(0);
    enduranceProtection.enable();
    finishConnecting('https://other.example/live');
  });
  await expect(page.getByRole('status').filter({ hasText: 'Connecting to stream…' })).toHaveCount(0);
  expect(await page.evaluate(() => state.streamUrl)).toBe('https://example.com/protected');
  await expect(page.locator('#nowPlaying')).toContainText('Original station');
});

test('stream startup feedback survives callback-only playback and clears on pause or terminal stop', async ({ page }) => {
  await page.waitForFunction(() => liveProbeReady);
  await page.clock.install();
  await page.evaluate(() => {
    IcecastMetadataPlayer.prototype.play = function () {};
    resolveStreamPlaybackUrl = () => new Promise(resolve => { window.finishConnecting = resolve; });
    window._currentBrowsedPreset = { streams: [{ name: 'Feedback test station', m3u: 'https://radio.example/listen.pls' }] };
    void playPresetStream(0);
  });
  const connecting = page.getByRole('status').filter({ hasText: 'Connecting to stream…' });
  await expect(connecting).toBeVisible();
  await page.clock.runFor(6000);
  await expect(connecting).toBeVisible();
  await page.evaluate(() => finishConnecting('https://proxy.example/?url=https%3A%2F%2Fradio.example%2Flive'));
  await expect(connecting).toBeVisible();
  await page.evaluate(() => {
    window.firstStartupPlayer = streamPlayer;
    streamPlayer.options.onBuffer(0.5);
  });
  const buffering = page.getByRole('status').filter({ hasText: 'Buffering…' });
  await expect(buffering).toBeVisible();
  await page.clock.runFor(6000);
  await expect(buffering).toBeVisible();
  await page.evaluate(() => streamPlayer.options.onPlay());
  // A stub/library callback is not programme-clock progress.
  await expect(buffering).toHaveCount(1);
  // Internal decoder replacement reuses this player's callbacks after startup.
  await page.evaluate(() => streamPlayer.options.onBuffer(2));
  await expect(buffering).toBeVisible();
  await page.evaluate(() => streamPlayer.options.onBuffer(4));
  await expect(buffering).toHaveCount(1);
  await page.evaluate(() => streamPlayer.options.onPlay());
  await expect(buffering).toHaveCount(1);

  // A pending preset owns feedback before its new player has been constructed.
  await page.evaluate(() => { void playPresetStream(0); firstStartupPlayer.options.onBuffer(1); });
  await expect(connecting).toBeVisible();
  await expect(buffering).toHaveCount(0);

  await page.evaluate(() => playStream('https://radio.example/second', 'Second station', true));
  await expect(connecting).toBeVisible();
  // Late callbacks from the old player cannot replace or dismiss newer feedback.
  await page.evaluate(() => { firstStartupPlayer.options.onBuffer(1); firstStartupPlayer.options.onPlay(); });
  await expect(connecting).toBeVisible();
  await expect(buffering).toHaveCount(0);
  await page.evaluate(() => { window.secondStartupPlayer = streamPlayer; });
  await page.click('#playPauseBtn');
  await expect(connecting).toHaveCount(0);
  await page.evaluate(() => secondStartupPlayer.options.onBuffer(1));
  await expect(buffering).toHaveCount(0);

  await page.evaluate(() => playStream('https://radio.example/third', 'Third station', true));
  await expect(connecting).toBeVisible();
  await page.evaluate(() => { streamPlayer.options.onStop(); streamPlayer.options.onBuffer(1); });
  await expect(connecting).toHaveCount(0);
  await expect(buffering).toHaveCount(0);
});

test('failed or superseded preset resolution cannot leave stale startup feedback or start an abandoned station', async ({ page }) => {
  await page.waitForFunction(() => liveProbeReady);
  await page.evaluate(() => {
    resolveStreamPlaybackUrl = () => new Promise(resolve => { window.finishConnecting = resolve; });
    window._currentBrowsedPreset = { streams: [{ name: 'Pending station', m3u: 'https://radio.example/listen.pls' }] };
    void playPresetStream(0);
  });
  const connecting = page.getByRole('status').filter({ hasText: 'Connecting to stream…' });
  await expect(connecting).toBeVisible();
  await page.evaluate(() => finishConnecting(null));
  await expect(connecting).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: 'Stream unavailable' })).toBeVisible();

  await page.evaluate(() => { void playPresetStream(0); });
  await expect(connecting).toBeVisible();
  await page.evaluate(async () => {
    await load('/__test__/mix.wav');
    finishConnecting('https://radio.example/abandoned');
  });
  await expect(connecting).toHaveCount(0);
  expect(await page.evaluate(() => state.isStream)).toBe(false);
});

test('listening time accumulates across clock resets, pauses and proxy changes, not stalls or placeholders', async ({ page }) => {
  await page.waitForFunction(() => liveProbeReady);
  await page.clock.install();
  await page.evaluate(() => {
    setCurrentStream('https://proxy.example/?url=https%3A%2F%2Fradio.example%2Flive', 'Station', 'https://radio.example/station.pls');
    playStream(state.streamUrl, 'Station', true);
  });
  await page.clock.runFor(6000);
  await expect(page.locator('#timeDisplay')).toHaveText('LIVE  0:06');
  await page.evaluate(() => {
    // A reconnect replaces the decoder timeline without changing the station.
    aud.currentTime = 0;
    aud.dispatchEvent(new Event('emptied'));
  });
  await page.clock.runFor(3250);
  await expect(page.locator('#timeDisplay')).toHaveText('LIVE  0:09');
  await page.click('#playPauseBtn');
  await page.clock.runFor(60000);
  await expect(page.locator('#timeDisplay')).toHaveText('PAUSED  0:09');
  await page.click('#playPauseBtn');
  await page.clock.runFor(2000);
  await expect(page.locator('#timeDisplay')).toHaveText('LIVE  0:11');

  await page.evaluate(() => {
    // Same playlist through another proxy is still the same listening session.
    setCurrentStream('https://other-proxy.example/?url=https%3A%2F%2Fradio.example%2Fnew-endpoint', 'Renamed station', 'https://radio.example/station.pls');
    playStream(state.streamUrl, 'Renamed station', true);
  });
  await page.clock.runFor(1000);
  await expect(page.locator('#timeDisplay')).toHaveText('LIVE  0:12');
  await page.evaluate(() => {
    // Real library startup loops a silent data URL. Its clock must not count.
    Object.defineProperty(aud, 'currentSrc', { configurable: true, value: 'data:audio/mpeg;base64,placeholder' });
  });
  await page.clock.runFor(10000);
  await expect(page.locator('#timeDisplay')).toHaveText('LIVE  0:12');
  await page.evaluate(() => {
    Object.defineProperty(aud, 'currentSrc', { configurable: true, value: 'blob:decoded-stream' });
    aud.currentTime = 0;
  });
  await page.clock.runFor(3250);
  await expect(page.locator('#timeDisplay')).toHaveText('LIVE  0:15');
  await page.evaluate(() => { aud.currentTime += 7200; });
  await page.clock.runFor(1000);
  await expect(page.locator('#timeDisplay')).toHaveText('LIVE  0:15');
  await page.evaluate(() => aud.pause()); // Unexpected stall, not user Pause.
  await page.clock.runFor(60000);
  await expect(page.locator('#timeDisplay')).toHaveText('LIVE  0:15');
  await page.evaluate(() => aud.play());
  await page.click('#muteBtn');
  await page.clock.runFor(2000);
  await expect(page.locator('#timeDisplay')).toHaveText('LIVE  0:17');

  await page.evaluate(() => {
    setCurrentStream('https://radio.example/second', 'Different station');
    playStream(state.streamUrl, 'Different station', true);
  });
  await page.clock.runFor(2000);
  await expect(page.locator('#timeDisplay')).toHaveText('LIVE  0:02');
  await page.evaluate(() => {
    setCurrentStream('https://radio.example/live', 'Original station', 'https://radio.example/station.pls');
    playStream(state.streamUrl, 'Original station', true);
  });
  await expect(page.locator('#timeDisplay')).toHaveText('LIVE  0:00');
  await page.clock.runFor(2000);
  await page.reload();
  await page.waitForFunction(() => liveProbeReady);
  await page.evaluate(() => playStream('https://radio.example/live', 'Original station', true));
  await expect(page.locator('#timeDisplay')).toHaveText('LIVE  0:00');
});

test('reserve zoom icon supports keyboard activation without toggling playback', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1400, height: 800 });
  await page.waitForFunction(() => liveProbeReady);
  await page.evaluate(() => {
    playStream('https://radio.example/live', 'Station', true);
    storage.set('visualiserEnabled', true);
    updateVisModeButtons();
    setVisualiserMode('reserve');
  });
  const tabs = await page.locator('#middleTabs').boundingBox();
  const controls = await page.locator('.reserve-controls').boundingBox();
  expect(controls.y).toBeCloseTo(tabs.y, 0);
  if (testInfo.project.name === 'chromium') {
    await page.screenshot({ path: '.amp/in/artifacts/reserve-column-alignment.png',
      clip: { x: 0, y: 0, width: 1400, height: 220 } });
  }
  await page.selectOption('#reserveScale', '36');
  const zoom = page.getByRole('button', { name: 'Top half of reserve scale', exact: true });
  const axis = page.locator('#reserveGraph text.reserve-axis');
  await expect(zoom).toHaveAttribute('aria-pressed', 'false');
  await zoom.press('Space');
  await expect(zoom).toHaveAttribute('aria-pressed', 'true');
  await expect(zoom).toHaveClass(/active/);
  await expect(zoom).toHaveAttribute('title', 'Show full reserve scale');
  await expect(axis).toHaveText(['Reserve low (s)', '18', '21', '24', '27', '30', '33', '36']);
  await expect(page.locator('#playPauseBtn')).toHaveClass(/playing/);
  await page.evaluate(() => { setVisualiserMode('waveform'); setVisualiserMode('reserve'); });
  await expect(zoom).toHaveClass(/active/);
  await zoom.press('Enter');
  await expect(zoom).toHaveAttribute('aria-pressed', 'false');
  await expect(zoom).not.toHaveClass(/active/);
  await expect(axis).toHaveText(['Reserve low (s)', '0', '6', '12', '18', '24', '30', '36']);
  await expect(page.locator('#playPauseBtn')).toHaveClass(/playing/);
});

test('listening time shows days across midnight without overflowing into media timing', async ({ page }) => {
  await page.waitForFunction(() => liveProbeReady);
  await page.clock.install();
  await page.evaluate(() => playStream('https://radio.example/live', 'Long session', true));
  // Advance both independent inputs: elapsed wall time and decoded media time.
  // fastForward fires the mock's 250ms media timer once, not once per interval.
  await page.evaluate(() => { aud.currentTime = 86399 - 0.25; });
  await page.clock.fastForward(86399000);
  await expect(page.locator('#timeDisplay')).toHaveText('LIVE  23:59:59');
  await page.clock.runFor(1000);
  await expect(page.locator('#timeDisplay')).toHaveText('LIVE  1d 00:00:00');
  const total = 23 * 86400 + 17 * 3600 + 23 * 60 + 4;
  await page.evaluate(total => { aud.currentTime = total - 0.25; }, total);
  await page.clock.fastForward((total - 86400) * 1000);
  await expect(page.locator('#timeDisplay')).toHaveText('LIVE  23d 17:23:04');
  await page.click('#playPauseBtn');
  await expect(page.locator('#timeDisplay')).toHaveText('PAUSED  23d 17:23:04');
});

test('listening time reset requires confirmation and never restarts playback', async ({ page }) => {
  await page.waitForFunction(() => liveProbeReady);
  await page.clock.install();
  // Only explicit runFor calls should advance playback during UI interactions.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.evaluate(() => playStream('https://radio.example/live', 'Station', true));
  await page.clock.runFor(7000);
  const timer = page.locator('#timeDisplay');
  const dialog = page.getByRole('dialog', { name: 'Reset listening time?' });
  await expect(timer).toHaveAttribute('title', /click to reset\nhttps:\/\/radio.example\/live/);
  // Enter must open the dialog, not also confirm it in the same key event.
  await timer.focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).press('Enter');
  await expect(timer).toHaveText('LIVE  0:07');
  await expect(timer).toBeFocused();
  await page.keyboard.press('Space');
  await page.clock.runFor(20); // Let the pause declick fade settle.
  await expect(dialog).toBeHidden();
  await expect(timer).toHaveText('PAUSED  0:07');
  await expect(page.locator('#playPauseBtn')).toHaveClass(/paused/);
  await expect(timer).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page.locator('#playPauseBtn')).toHaveClass(/playing/);
  await expect(dialog).toBeHidden();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await expect(page.locator('#playPauseBtn')).toHaveClass(/playing/);
  await dialog.getByRole('button', { name: 'Reset time' }).press('Space');
  await expect(dialog).toBeHidden();
  await expect(timer).toHaveText('LIVE  0:00');
  expect(await page.evaluate(() => aud.currentTime)).toBe(7);
  await expect(timer).toBeFocused();
  await page.keyboard.press('Space');
  await page.clock.runFor(20);
  await expect(timer).toHaveText('PAUSED  0:00');
  await expect(dialog).toBeHidden();
  await page.keyboard.press('Space');
  await page.clock.runFor(3000);
  await expect(timer).toHaveText('LIVE  0:03');
  expect(await page.evaluate(() => aud.currentTime)).toBe(10);
  await page.click('#playPauseBtn');
  await page.clock.runFor(20);
  await timer.click();
  await dialog.getByRole('button', { name: 'Reset time' }).click();
  await expect(timer).toHaveText('PAUSED  0:00');
  await page.clock.runFor(60000);
  await expect(timer).toHaveText('PAUSED  0:00');

  await page.click('#playPauseBtn');
  await page.clock.runFor(4000);
  await timer.click();
  await page.evaluate(() => {
    setCurrentStream('https://radio.example/new', 'New station');
    playStream(state.streamUrl, 'New station', true);
  });
  await page.clock.runFor(2000);
  await dialog.getByRole('button', { name: 'Reset time' }).click();
  await expect(timer).toHaveText('LIVE  0:02');
  await page.evaluate(async () => {
    await playMix({ name: 'Mix', isLocal: true, audioSrc: '/__test__/mix.wav' });
  });
  await page.clock.runFor(20); // Loading ordinary media also waits for declick.
  await expect(timer).not.toHaveAttribute('role');
  await timer.click();
  await expect(dialog).toBeHidden();
  await expect(timer).toContainText('/');
});

test('playback diagnostics retain a redacted fault through switching and reload, with explicit attachment', async ({ page }) => {
  const reports = [];
  await page.route('**/report.php', route => {
    reports.push(route.request().postDataJSON());
    return route.fulfill({ status: 204 });
  });
  await page.evaluate(() => {
    const upstream = 'https://alice:secret-password@radio.example/live?token=secret-token#secret-fragment';
    playStream(`/__test__/stream.wav?url=${encodeURIComponent(upstream)}&auth=secret-outer`, 'Station', true);
  });
  await expect(page.locator('#timeDisplay')).toContainText('LIVE');
  await page.evaluate(() => {
    const oldStreamError = streamPlayer.options.onError;
    oldStreamError('network error: secret-error-text', new TypeError('secret-error-text'));
    playStream('/__test__/mix.wav', 'Next station', true);
    // An old player's late callback must retain its own source identity.
    oldStreamError('network error: secret-error-text', new TypeError('secret-error-text'));
  });
  await page.reload();
  await page.evaluate(() => showReport());
  await expect(page.locator('#diagnosticsSummary')).toContainText('stream error');
  const diagnosticText = await page.locator('#diagnosticsText').inputValue();
  const diagnostics = JSON.parse(diagnosticText);
  expect(diagnostics.incident.category).toBe('network');
  expect(diagnostics.incident.source.upstream).toBe('https://radio.example/live');
  expect(diagnostics.incident.firstError.playback.requested.upstream).toBe('https://radio.example/live');
  expect(diagnostics.incident.errors[0].count).toBe(2);
  expect(diagnostics.incidents).toHaveLength(1);
  expect(diagnostics.incident.events.some(event => event.type === 'source-selected')).toBe(true);
  expect(diagnostics.recent.some(event => event.playback.requested?.address.endsWith('/__test__/mix.wav'))).toBe(true);
  expect(diagnosticText).not.toMatch(/alice|secret-/);
  expect(Buffer.byteLength(JSON.stringify(diagnostics))).toBeLessThanOrEqual(131072);
  await expect(page.locator('#autoPlaybackReports')).toBeChecked();
  await expect(page.locator('#reportIncludeDiagnostics')).not.toBeChecked();
  expect(reports).toHaveLength(0);

  const [guide] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByRole('link', { name: 'Reporting & privacy details (new tab)' }).click()
  ]);
  await expect(guide.getByRole('heading', { level: 1 })).toHaveText('Playback reporting & privacy');
  await expect(guide.locator('#exampleReport')).toBeHidden();
  await guide.getByText('See an example automatic report', { exact: true }).click();
  await expect(guide.locator('#exampleReport')).toBeVisible();
  await expect(page.locator('#reportModal')).toBeVisible();
  await guide.close();

  // Clipboard denial must leave a usable manual-copy path.
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: () => Promise.reject(new Error('denied')) }
  }));
  await page.getByRole('button', { name: 'Copy diagnostics' }).click();
  await expect(page.locator('#diagnosticsText')).toBeVisible();
  await expect(page.locator('#diagnosticsCopyStatus')).toContainText('Copy the selected text');

  await page.getByLabel('Issue or suggestion').fill('The stream stopped playing.');
  await page.getByRole('button', { name: 'Send report', exact: true }).click();
  await expect(page.locator('#reportStatus')).toContainText('your report was sent');
  expect(reports[0]).not.toHaveProperty('diagnostics');
  await page.getByLabel('Include diagnostics with this report').check();
  await page.getByLabel('Issue or suggestion').fill('Attaching the saved playback fault.');
  await page.getByRole('button', { name: 'Send report', exact: true }).click();
  await expect.poll(() => reports.length).toBe(2);
  expect(reports[1].diagnostics).toEqual(diagnostics);
  await page.getByRole('button', { name: 'Clear saved data' }).click();
  await expect(page.locator('#diagnosticsSummary')).toContainText('No saved playback problem');
  await page.reload();
  await page.evaluate(() => showReport());
  await expect(page.locator('#diagnosticsSummary')).toContainText('No saved playback problem');
});

test('diagnostic export bounds preserve decisions, UTF-8 accounting and source histories', async ({ page }) => {
  await page.clock.install();
  await page.reload();
  const { before, after, cases } = await page.evaluate(() => {
    playbackDiagnostics.clear();
    for (let attempt = 0; attempt < 3; attempt++) {
      playbackDiagnostics.begin();
      for (let i = 0; i < 16; i++) aud.dispatchEvent(new Event('waiting'));
      playbackDiagnostics.problem('stream-error', { category: 'network' });
    }
    const originalReport = streamRateControl.report;
    const before = playbackDiagnostics.report();
    const cases = [];
    try {
      for (const [count, repeats] of [[3, 2], [512, 200], [32, 1200]]) {
        const source = {
          discardedEvents: 239,
          events: Array.from({ length: count }, (_, i) => ({
            sequence: i, type: i % 64 === 0 ? 'future-decision' : 'rate',
            reason: '🎵"\\'.repeat(repeats)
          }))
        };
        streamRateControl.report = () => structuredClone(source);
        const report = playbackDiagnostics.report();
        cases.push({ source, report });
      }
    } finally {
      streamRateControl.report = originalReport;
    }
    return { before, after: playbackDiagnostics.report(), cases };
  });
  expect(after.incidents).toEqual(before.incidents);
  expect(after.recent).toEqual(before.recent);
  expect(after.transitions).toEqual(before.transitions);
  expect(after.rateControl).toEqual(before.rateControl);
  for (const { source, report } of cases) {
    const rate = report.rateControl;
    const removed = source.events.length - rate.events.length;
    expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThanOrEqual(131072);
    expect(rate.controllerDiscardedEvents).toBe(239);
    expect(rate.exportDiscardedEvents).toBe(removed);
    expect(rate.discardedEvents).toBe(239 + removed);
    expect(report.incidents[0].firstError).toEqual(before.incidents[0].firstError);
    expect(report.incident.firstError).toEqual(before.incident.firstError);
    // Within each category, the newest evidence survives; unknown event types
    // count as decisions rather than disposable ramp writes.
    for (const type of ['rate', 'future-decision']) {
      const retained = rate.events.filter(event => event.type === type);
      const category = source.events.filter(event => event.type === type);
      expect(retained).toEqual(retained.length ? category.slice(-retained.length) : []);
    }
  }
  const [small, large, lastResort] = cases;
  expect(small.report.rateControl.events).toEqual(small.source.events);
  expect(small.report.rateControl.exportDiscardedEvents).toBe(0);
  expect(large.report.rateControl.exportDiscardedEvents).toBeGreaterThan(300);
  expect(large.report.rateControl.events.filter(event => event.type === 'future-decision'))
    .toEqual(large.source.events.filter(event => event.type === 'future-decision'));
  expect(large.report.rateControl.protectedTailDiscardedEvents).toBe(0);
  expect(lastResort.report.rateControl.protectedTailDiscardedEvents).toBeGreaterThan(0);
  expect(lastResort.report.rateControl.events.length).toBeLessThan(32);
  expect(lastResort.report.recent).toEqual([]);
  expect(lastResort.report.incidents.every(incident => incident.events.length === 0)).toBe(true);
});

test('diagnostics preserve separate HTTP failures and the first fault through placeholder seeks and retries', async ({ page, baseURL }) => {
  await page.route('**/__test__/failure*', route => route.fulfill({
    status: route.request().url().includes('first') ? 503 : 415,
    contentType: 'text/plain', body: 'secret-response-body'
  }));
  await page.clock.install();
  await page.reload();
  await page.evaluate(async () => {
    // Unrelated failed requests must not be attributed to the playing station.
    await fetch('/__test__/failure-unrelated');
    showReport();
  });
  await expect(page.locator('#diagnosticsSummary')).toContainText('No saved playback problem');
  await page.evaluate(async () => {
    playStream('/__test__/failure-first?secret=hidden', 'First station');
    await streamPlay(state.streamUrl, 'First station');
    window.firstStreamError = streamPlayer.options.onError;
    window.firstStreamUrl = streamPlayer.url;
    await fetch(new Request(streamPlayer.url));
    showReport();
  });
  await expect(page.locator('#timeDisplay')).toContainText('PAUSED');
  const firstFault = JSON.parse(await page.locator('#diagnosticsText').inputValue());
  expect(firstFault.incident.firstError.httpStatus).toBe(503);
  // Initial HTTP refusal is now terminal. Exercise the separate placeholder
  // stall on a new, non-refused startup rather than pretending it kept playing.
  await page.evaluate(async () => {
    playStream('/__test__/stream.wav', 'Placeholder station');
    await streamPlay(state.streamUrl, 'Placeholder station');
    aud.pause();
    Object.defineProperty(aud, 'currentSrc', { configurable: true, value: 'data:audio/mpeg;base64,secret-audio' });
  });
  // The real library loops a short silent placeholder during startup. Its seeks
  // must neither flood the report nor postpone detection of stalled playback.
  for (let i = 0; i < 7; i++) {
    await page.evaluate(round => {
      for (let j = 0; j < 100; j++) {
        aud.currentTime = j % 2 ? 0.01 : 0.04;
        aud.dispatchEvent(new Event('seeking'));
        aud.dispatchEvent(new Event('seeked'));
      }
      // A different position in the 52ms loop is not actual stream progress.
      aud.currentTime = round % 2 ? 0 : 0.052;
    }, i);
    await page.clock.runFor(5000);
  }
  await page.evaluate(() => showReport());
  await expect(page.locator('#diagnosticsSummary')).toContainText('2 saved problems');
  const stalled = JSON.parse(await page.locator('#diagnosticsText').inputValue());
  expect(stalled.incident.firstError.reason).toBe('stalled-playback');
  expect(firstFault.incident.events.some(event => event.type === 'source-selected')).toBe(true);
  expect(stalled.recent.filter(event => event.type === 'seek').length).toBeLessThanOrEqual(7);
  expect(stalled.recent.some(event => event.type === 'seek' && event.count >= 200)).toBe(true);

  await page.evaluate(async () => {
    playStream('/__test__/failure-second?secret=hidden', 'Second station');
    await streamPlay(state.streamUrl, 'Second station');
    const current = streamPlayer;
    // Even a request launched now for an old watched URL belongs to its old
    // attempt, not the currently installed HTTP-recovery owner.
    await fetch(firstStreamUrl);
    if (streamPlayer !== current) throw new Error('Old HTTP failure stopped the new station');
    const response = await fetch(new URL(streamPlayer.url, location.href));
    if (response.status !== 415 || await response.text() !== 'secret-response-body') throw new Error('Fetch behavior changed');
    firstStreamError('network error: secret-message', new TypeError('secret-message'));
    showReport();
  });
  await expect(page.locator('#diagnosticsSummary')).toContainText('3 saved problems');
  const separate = JSON.parse(await page.locator('#diagnosticsText').inputValue());
  expect(separate.incidents.map(item => item.firstError.httpStatus)).toEqual([503, null, 415]);
  expect(separate.incidents[0].errors.some(error => error.category === 'network')).toBe(true);
  expect(separate.incident.httpStatus).toBe(415);
  expect(separate.actions.filter(action => action.type === 'source-selected').map(action => action.source.address))
    .toEqual(['/__test__/failure-first', '/__test__/stream.wav', '/__test__/failure-second']
      .map(path => new URL(path, baseURL).href));

  await page.evaluate(async () => {
    for (let i = 0; i < 9; i++) {
      const path = `/__test__/failure-${'long-path-'.repeat(40)}${i}?secret=hidden`;
      playStream(path, 'Retry station');
      await streamPlay(state.streamUrl, 'Retry station');
      await fetch(streamPlayer.url);
    }
    // A new successful startup follows the bounded initial-denial stops.
    playStream('/__test__/stream.wav', 'Recovered station');
    await streamPlay(state.streamUrl, 'Recovered station');
    Object.defineProperty(aud, 'currentSrc', { configurable: true, value: 'blob:recovered-stream' });
    aud.dispatchEvent(new Event('playing'));
  });
  // A report prepared two minutes after recovery must not lose that transition
  // just because twenty subsequent five-second samples have been collected.
  await page.clock.runFor(125000);
  await page.evaluate(() => showReport());
  const recovered = JSON.parse(await page.locator('#diagnosticsText').inputValue());
  expect(recovered.recent.some(event => event.type === 'playing' && event.playback.media.address === 'blob:')).toBe(true);
  expect(recovered.recent.filter(event => event.type === 'sample').length).toBeGreaterThan(20);
  await page.reload();
  await page.evaluate(() => showReport());
  const text = await page.locator('#diagnosticsText').inputValue();
  const retained = JSON.parse(text);
  expect(retained.incidents.length).toBeLessThanOrEqual(6);
  expect(retained.startups.length).toBeLessThanOrEqual(6);
  expect(retained.startups[0].source.address).toBe(new URL('/__test__/failure-first', baseURL).href);
  expect(retained.incidents[0].firstError).toEqual(firstFault.incident.firstError);
  expect(retained.incident.firstError.httpStatus).toBe(415);
  expect(retained.recent.some(event => event.type === 'playing' && event.playback.media.address === 'blob:')).toBe(true);
  expect(retained.transitions.some(event => event.type === 'media:playing' && event.playback.media.address === 'blob:')).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(retained))).toBeLessThanOrEqual(131072);
  expect(text).not.toMatch(/secret-|secret=/);
});

test('startup diagnostics distinguish delayed headers from delayed decoding and survive reload', async ({ page }) => {
  let pendingResponse;
  await page.route('**/__test__/startup*', route => { pendingResponse = route; });
  // Playwright's virtual clock replaces the Resource Timing API with empty lists.
  await page.evaluate(() => showReport());
  const initial = JSON.parse(await page.locator('#diagnosticsText').inputValue());
  expect(initial.playerResources.some(item => item.path.endsWith('.main.min.js'))).toBe(true);
  await page.clock.install();
  await page.reload();
  await page.evaluate(() => {
    window.decoderGate = new Promise(resolve => { window.releaseDecoder = resolve; });
    IcecastMetadataPlayer.prototype.play = async function() {
      window.startupCallbacks = this.options;
      this.options.onLoad();
      const response = await fetch(this.url);
      this.options.onStreamStart();
      window.startupBody = await response.text();
      this.options.onStream(new TextEncoder().encode(startupBody));
      this.options.onBuffer(1.25);
      window.fixtureBuffered = true;
      await decoderGate;
      await this.audioElement.play();
      this.options.onPlay();
    };
    playStream('/__test__/startup?token=secret-url', 'Delayed station', true);
  });
  await expect.poll(() => Boolean(pendingResponse)).toBe(true);
  await page.clock.runFor(40000);
  await page.evaluate(() => showReport());
  const waiting = JSON.parse(await page.locator('#diagnosticsText').inputValue());
  expect(waiting.incident.reason).toBe('stalled-playback');
  expect(waiting.startups[0].milestones.map(item => item.phase)).toContain('fetch-start');
  expect(waiting.startups[0].milestones.map(item => item.phase)).not.toContain('fetch-headers');

  await pendingResponse.fulfill({
    status: 200, headers: { 'Content-Type': 'audio/mpeg; private=secret-header', 'Content-Length': '17' },
    body: 'secret-audio-body'
  });
  await expect.poll(() => page.evaluate(() => window.fixtureBuffered)).toBe(true);
  expect(await page.evaluate(() => startupBody)).toBe('secret-audio-body');
  const buffering = JSON.parse(await page.locator('#diagnosticsText').inputValue());
  const phases = buffering.startups[0].milestones;
  const headers = phases.find(item => item.phase === 'fetch-headers');
  expect(headers).toMatchObject({ httpStatus: 200, mediaType: 'audio/mpeg' });
  expect(headers.elapsedMs - phases.find(item => item.phase === 'fetch-start').elapsedMs).toBeGreaterThanOrEqual(40000);
  expect(phases.find(item => item.phase === 'fetch-first-byte').elapsedMs).toBeGreaterThanOrEqual(headers.elapsedMs);
  expect(phases.find(item => item.phase === 'buffering').bufferSeconds).toBe(1.25);
  expect(phases.map(item => item.phase)).not.toContain('playback-start');

  await page.clock.runFor(20000);
  await page.evaluate(() => releaseDecoder());
  await expect.poll(async () => JSON.parse(await page.locator('#diagnosticsText').inputValue())
    .startups[0].milestones.some(item => item.phase === 'playback-start')).toBe(true);
  await page.evaluate(() => {
    playStream('/__test__/mix.wav', 'Next station');
    startupCallbacks.onRetry(); // Late callback still belongs to the first attempt.
    showReport();
  });
  const completed = JSON.parse(await page.locator('#diagnosticsText').inputValue());
  const startup = completed.startups[0];
  expect(startup.milestones.find(item => item.phase === 'playback-start').elapsedMs - headers.elapsedMs).toBeGreaterThanOrEqual(20000);
  expect(startup.milestones.map(item => item.phase)).toContain('retry');
  expect(completed.startups[1].milestones).toEqual([]);
  await page.reload();
  await page.evaluate(() => showReport());
  const text = await page.locator('#diagnosticsText').inputValue();
  expect(JSON.parse(text).startups[0]).toEqual(startup);
  expect(text).not.toMatch(/secret-|"clock"/);
});

test('owned player reconnections annotate the reserve graph with the live sync classification', async ({ page }) => {
  await page.clock.install();
  await page.reload();
  await page.waitForFunction(() => liveProbeReady);
  await page.evaluate(() => playStream('https://radio.example/live', 'Reconnection fixture', true));
  await page.waitForFunction(() => streamPlayer !== null);
  await page.evaluate(() => {
    streamRateControl.disable();
    streamPlayer.state = 'playing'; streamPlayer.playbackMethod = 'mediasource';
    Object.defineProperty(aud, 'currentSrc', { configurable: true, value: 'blob:reconnection-fixture' });
    Object.defineProperty(aud, 'currentTime', { configurable: true, get: () => 100 + performance.now() / 1000 });
    Object.defineProperty(aud, 'buffered', { configurable: true, get: () => ({
      length: 1, start: () => 0, end: () => aud.currentTime + 30
    }) });
    reserveView.show(true);
  });
  await page.clock.runFor(10000);
  for (const sync of ['frames', 'later frames', 'pcm', 'failed']) {
    await page.evaluate(() => { streamPlayer.state = 'retrying'; streamPlayer.options.onRetry(); });
    await page.clock.runFor(1500);
    await page.evaluate(sync => {
      const detail = sync === 'pcm' ? ['Synchronized old and new request with 98.76% confidence.']
        : sync === 'failed' ? ['Unable to sync old and new request.']
          : ['Synchronized old and new request.', ...(sync === 'later frames' ? ['Later-frame CRC recovery skipped 48 incoming frames.'] : [])];
      streamPlayer.dispatchEvent(new CustomEvent('warn', { detail }));
      streamPlayer.dispatchEvent(new Event('playing')); streamPlayer.state = 'playing';
    }, sync);
    await page.clock.runFor(5000);
    const graph = page.locator('#reserveGraph'), box = await graph.boundingBox();
    await graph.click({ position: { x: box.width - 44 - (box.width - 76) * 6 / 900, y: 28 } });
    await expect(page.locator('#reserveEventInfo')).toContainText({ frames: 'frame-matched',
      'later frames': 'later-frame sync', pcm: 'PCM sync', failed: 'sync failed' }[sync]);
    await expect(page.locator('#reserveEventInfo')).toContainText('1.5s, resumed');
    await page.keyboard.press('Escape');
    await page.clock.runFor(30000);
  }
});

test('diagnostics retain a later reconnection handoff through samples, event floods and reload', async ({ page }) => {
  await page.clock.install();
  await page.reload();
  await page.waitForFunction(() => liveProbeReady);
  await page.evaluate(() => playStream('https://radio.example/live?token=secret-url', 'Reconnecting station', true));
  await page.waitForFunction(() => streamPlayer !== null);
  await page.evaluate(() => {
    playbackDiagnostics.milestone('patience-restart', {
      trigger: 'short-waits', waitCount: 7, waitingMs: 2345.6, windowMs: 15000,
      starvationMs: 123.4, bufferSeconds: .024
    });
    playbackDiagnostics.milestone('http-retry-scheduled', {
      httpStatus: 401, retryCount: 1, retryDelayMs: 2000, recoveryMs: 0, outcome: 'secret-not-an-outcome'
    });
    window.originalPlayer = streamPlayer;
    streamPlayer.state = 'playing';
    streamPlayer.playbackMethod = 'mediasource';
    streamPlayer.options.onError('network error', new Error('secret-error'));
    streamPlayer.dispatchEvent(new Event('retry'));
    streamPlayer.dispatchEvent(new CustomEvent('warn', { detail: [
      'Synchronized old and new request.', 'secret-warning'
    ] }));
    streamPlayer.dispatchEvent(new Event('playing'));
  });
  // A second reconnection hours later must not be discarded as a duplicate
  // startup milestone, or retain only the first network error's old context.
  await page.clock.fastForward(5 * 3600000);
  await page.evaluate(() => {
    playbackDiagnostics.milestone('http-retry-scheduled', {
      httpStatus: 503, retryCount: 2, retryDelayMs: 5000, recoveryMs: 2345.6
    });
    streamPlayer.state = 'retrying';
    streamPlayer.dispatchEvent(new Event('retry'));
    streamPlayer.dispatchEvent(new Event('streamstart'));
    streamPlayer.dispatchEvent(new CustomEvent('warn', { detail: [
      'Synchronized old and new request.',
      'Later-frame CRC recovery skipped 48 incoming frames.', 'secret-warning'
    ] }));
    for (const count of ['0', '8193', '-1', '8.5', '8 incoming frames. secret-warning']) {
      streamPlayer.dispatchEvent(new CustomEvent('warn', { detail: [
        'Synchronized old and new request.', `Later-frame CRC recovery skipped ${count} incoming frames.`
      ] }));
    }
    streamPlayer.dispatchEvent(new CustomEvent('warn', { detail: [
      'Reconnected successfully after retrying.',
      'Synchronized old and new request with 98.76% confidence.',
      'Later-frame CRC recovery skipped 48 incoming frames.', 'secret-warning'
    ] }));
    // The real library may emit this without calling the application's onError.
    streamPlayer.dispatchEvent(new CustomEvent('playbackerror', { detail: ['secret-error'] }));
    streamPlayer.dispatchEvent(new Event('stopping'));
    streamPlayer.state = 'stopping';
    aud.pause();
    Object.defineProperty(aud, 'currentSrc', { configurable: true, value: 'data:audio/mpeg;base64,secret-audio' });
    streamPlayer.dispatchEvent(new Event('stop'));
    streamPlayer.dispatchEvent(new Event('stopped'));
    streamPlayer.state = 'stopped';
    // A terminal media failure retains this later recovery context. A stopped
    // player must not manufacture another stalled-playback fault afterwards.
    aud.dispatchEvent(new Event('error'));
  });
  await page.clock.runFor(40000);
  await page.evaluate(() => showReport());
  const stalled = JSON.parse(await page.locator('#diagnosticsText').inputValue());
  expect(stalled.incident.reason).toBe('media-error');
  expect(stalled.incident.firstError.reason).toBe('stream-error');
  expect(stalled.current).toMatchObject({ libraryState: 'stopped', playbackMethod: 'mediasource', userPaused: false });
  expect(stalled.transitions.filter(item => item.type === 'library:retry')).toHaveLength(2);
  expect(stalled.incident.recovery.find(item => item.sync === 'pcm')).toMatchObject({ confidence: 98.76 });
  expect(stalled.incident.recovery.filter(item => item.crcPath)).toEqual([
    expect.objectContaining({ sync: 'frames', crcPath: 'later', skippedFrames: 48 })
  ]);
  expect(stalled.incident.recovery.filter(item => item.crcPath !== 'later')
    .every(item => !('skippedFrames' in item))).toBe(true);
  expect(stalled.incident.recovery.map(item => item.type)).toEqual(expect.arrayContaining([
    'library:playbackerror', 'library:stopping', 'media:pause', 'library:stop', 'library:stopped'
  ]));
  const retries = stalled.transitions.filter(item => item.type === 'library:retry');
  expect(Date.parse(retries[1].at) - Date.parse(retries[0].at)).toBeGreaterThanOrEqual(5 * 3600000);
  expect(await page.evaluate(() => streamPlayer === originalPlayer && streamPlayer.state === 'stopped')).toBe(true);

  await page.clock.runFor(8 * 60000);
  await page.evaluate(async () => {
    for (let i = 0; i < 80; i++) originalPlayer.dispatchEvent(new CustomEvent('warn', { detail: ['secret-warning'] }));
    playStream('/__test__/stream.wav', 'Next station', true);
    await Promise.resolve();
    originalPlayer.dispatchEvent(new Event('retrytimeout')); // Late event belongs to the old player/attempt.
    showReport();
  });
  const later = JSON.parse(await page.locator('#diagnosticsText').inputValue());
  expect(later.incidents[0].recovery).toEqual(stalled.incident.recovery);
  expect(later.transitions.length).toBeLessThanOrEqual(48);
  const late = later.transitions.find(item => item.type === 'library:retrytimeout');
  expect(late.attempt).toBe(stalled.attempt);
  expect(late.playerId).toBe(retries[0].playerId);
  expect(later.attempt).toBeGreaterThan(late.attempt);
  await page.reload();
  await page.evaluate(() => showReport());
  const text = await page.locator('#diagnosticsText').inputValue();
  const restored = JSON.parse(text);
  expect(restored.incidents[0].recovery).toEqual(stalled.incident.recovery);
  expect(restored.startups[0].milestones.find(item => item.phase === 'patience-restart')).toMatchObject({
    trigger: 'short-waits', waitCount: 7, waitingMs: 2346, windowMs: 15000,
    starvationMs: 123, bufferSeconds: .024
  });
  expect(restored.startups[0].milestones.find(item => item.phase === 'http-retry-scheduled')).toMatchObject({
    httpStatus: 401, retryCount: 1, retryDelayMs: 2000, recoveryMs: 0
  });
  expect(restored.incidents[0].recovery.findLast(item => item.type === 'http-retry-scheduled')).toMatchObject({
    httpStatus: 503, retryCount: 2, retryDelayMs: 5000, recoveryMs: 2346
  });
  expect(restored.transitions.some(item => item.type === 'library:retrytimeout')).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(restored))).toBeLessThanOrEqual(131072);
  expect(text).not.toMatch(/secret-/);
});

test('minimal automatic reports default on, respect pause, opt-out and the cooldown', async ({ page }) => {
  const reports = [];
  const reportHeaders = [];
  await page.context().addCookies([{ name: 'privateSession', value: 'secret-cookie', url: 'http://127.0.0.1:4173' }]);
  await page.route('**/report.php', async route => {
    reportHeaders.push(await route.request().allHeaders());
    reports.push(route.request().postDataJSON());
    // Failed uploads must also be throttled, without deleting the evidence.
    return route.fulfill({ status: 503 });
  });
  await page.clock.install();
  await page.reload();
  await page.evaluate(() => {
    setBeaconNick('secret-nickname');
    playStream('/__test__/stream.wav?private=secret-stream', 'secret-station', true);
  });
  await page.click('#playPauseBtn');
  await page.clock.runFor(40000);
  await page.evaluate(() => showReport());
  await expect(page.locator('#diagnosticsSummary')).toContainText('No saved playback problem');
  await page.evaluate(() => hideReport());
  await page.click('#playPauseBtn');
  // Model an unexpected stop while the user still intends to listen.
  await page.evaluate(() => aud.pause());
  await page.clock.runFor(25000);
  await page.evaluate(() => showReport());
  await expect(page.locator('#diagnosticsSummary')).toContainText('No saved playback problem');
  expect(reports).toHaveLength(0);
  await page.clock.runFor(10000);
  await expect(page.locator('#diagnosticsSummary')).toContainText('stalled playback');
  await expect.poll(() => reports.length).toBe(1);
  expect(Object.keys(reports[0]).sort()).toEqual(['automatic', 'elapsed', 'fault']);
  expect(JSON.stringify(reports[0])).not.toContain('secret-');
  expect(reportHeaders[0].cookie).toBeUndefined();
  expect(reportHeaders[0].referer).toBeUndefined();
  expect(reports[0].fault.reason).toBe('stalled-playback');
  expect(Object.keys(reports[0].fault).sort()).toEqual([
    'assets', 'browser', 'current', 'failure', 'httpStatuses', 'reason', 'schemaVersion', 'sessionId', 'streamFingerprint'
  ]);
  expect(Object.keys(reports[0].fault.failure).sort()).toEqual([
    'bufferSeconds', 'contextState', 'errorCode', 'hidden', 'inputSilent', 'libraryState',
    'mode', 'muted', 'networkState', 'online', 'paused', 'playbackMethod', 'readyState'
  ]);
  expect(Object.keys(reports[0].fault.current).sort()).toEqual(Object.keys(reports[0].fault.failure).sort());
  const guideResponse = await page.request.get('/reporting.html');
  const example = JSON.parse((await guideResponse.text()).match(/id="exampleReport">([\s\S]*?)<\/code>/)[1]);
  expect(Object.keys(example).sort()).toEqual(Object.keys(reports[0]).sort());
  expect(Object.keys(example.fault).sort()).toEqual(Object.keys(reports[0].fault).sort());
  for (const phase of ['failure', 'current']) {
    expect(Object.keys(example.fault[phase]).sort()).toEqual(Object.keys(reports[0].fault[phase]).sort());
  }
  expect(reports[0].fault.browser).toMatch(/^(Firefox|Chrome|Safari) \d+$|^Other$/);
  expect(reports[0].fault.failure.mode).toBe('stream');
  expect(reports[0].fault.failure.paused).toBe(true);
  expect(reports[0].fault.current.paused).toBe(true);
  await expect(page.locator('#diagnosticsAutoStatus')).toContainText('did not send');
  await page.clock.runFor(65000);
  expect(reports).toHaveLength(1);
  await page.getByLabel('Automatically send minimal persistent-fault reports').uncheck();
  await page.clock.fastForward(3600000);
  await page.clock.runFor(40000);
  expect(reports).toHaveLength(1);
  await expect(page.locator('#diagnosticsSummary')).toContainText('stalled playback');
  await page.reload();
  await page.evaluate(() => showReport());
  await expect(page.getByLabel('Automatically send minimal persistent-fault reports')).not.toBeChecked();
});

test('fault reports correlate upstream streams and page sessions without saving listener identifiers', async ({ page }) => {
  const reports = [];
  await page.route('**/report.php', route => {
    reports.push(route.request().postDataJSON().fault);
    return route.fulfill({ status: 204 });
  });
  // No remote stream request is needed to exercise the recorder's public fault API.
  await page.route('https://*.example/**', route => route.fulfill({ body: '' }));
  await page.clock.install();
  await page.reload();
  await page.clock.runFor(4000);
  const emit = source => page.evaluate(url => {
    playStream(url, 'secret-station', true);
    playbackDiagnostics.problem('http-error', { source: url, httpStatus: 401 });
    playbackDiagnostics.problem('restart-limit', { source: url, priority: 2, persistent: true });
  }, source);
  const upstream = 'https://radio.example/live';
  const expected = createHash('sha256').update(upstream).digest('hex');
  await emit(`https://proxy-a.example/?url=${encodeURIComponent('https://alice:secret@RADIO.example:443/live?token=secret#private')}`);
  await expect.poll(() => reports.length).toBe(1);
  expect(reports[0].streamFingerprint).toBe(expected);
  expect(reports[0].sessionId).toMatch(/^[a-f0-9]{32}$/);
  expect(reports[0].httpStatuses).toEqual([401]);
  await page.clock.fastForward(3600001);
  await emit(`https://proxy-b.example/?url=${encodeURIComponent(upstream + '?token=different')}`);
  await expect.poll(() => reports.length).toBe(2);
  expect(reports[1].streamFingerprint).toBe(expected);
  expect(reports[1].sessionId).toBe(reports[0].sessionId);
  await page.clock.fastForward(3600001);
  await emit('https://radio.example/another-stream');
  await expect.poll(() => reports.length).toBe(3);
  expect(reports[2].streamFingerprint).toBe(createHash('sha256').update('https://radio.example/another-stream').digest('hex'));
  expect(reports[2].sessionId).toBe(reports[0].sessionId);
  const saved = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(saved).not.toContain(reports[0].sessionId);
  await page.reload();
  await page.clock.runFor(4000);
  await emit(upstream);
  await expect.poll(() => reports.length).toBe(4);
  expect(reports[3].streamFingerprint).toBe(expected);
  expect(reports[3].sessionId).not.toBe(reports[0].sessionId);
  expect(JSON.stringify(reports)).not.toMatch(/secret|radio\.example|proxy-[ab]\.example/);
  await page.clock.fastForward(3600001);
  await page.evaluate(() => {
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    crypto.subtle.digest = (...args) => digest(...args).then(value => new Promise(resolve => {
      window.finishReportHash = () => resolve(value);
    }));
  });
  await emit(upstream);
  await page.waitForFunction(() => typeof finishReportHash === 'function');
  await page.evaluate(() => { storage.set('autoPlaybackReports', false); finishReportHash(); });
  await expect(page.locator('#diagnosticsAutoStatus')).toHaveText('Automatic reporting is off.');
  expect(reports).toHaveLength(4);
});

test('silent-audio diagnostics are bounded, preserve the original fault and expire', async ({ page }) => {
  // Multiple clock-driven episodes and two reloads can exceed the default 30s.
  test.setTimeout(60000);
  const automatic = [];
  await page.route('**/report.php', route => {
    automatic.push(route.request().postDataJSON().fault);
    return route.fulfill({ status: 204 });
  });
  await page.clock.install();
  await page.reload();
  // Let initial restoration finish before selecting the test stream.
  await page.waitForFunction(() => liveProbeReady);
  await page.evaluate(() => {
    playStream('/__test__/stream.wav', 'Silent stream', true);
    // Only the diagnostic level probe is controlled; the media clock advances.
    window.testInputLevel = 0.02;
    analyserNode.getFloatTimeDomainData = samples => samples.fill(testInputLevel);
  });
  await page.clock.runFor(40000);
  await page.evaluate(() => showReport());
  await expect(page.locator('#diagnosticsSummary')).toContainText('No saved playback problem');
  await page.evaluate(() => { testInputLevel = 0; volume.mute(); });
  await page.clock.runFor(75000);
  await page.evaluate(() => showReport());
  await expect(page.locator('#diagnosticsSummary')).toContainText('No saved playback problem');
  await page.evaluate(() => volume.unmute());
  // The first silent probe arrives within 5s: not yet 60s of observed silence.
  await page.clock.runFor(60000);
  await page.evaluate(() => showReport());
  await expect(page.locator('#diagnosticsSummary')).toContainText('No saved playback problem');
  await page.clock.runFor(5000);
  await page.evaluate(() => {
    showReport();
    streamPlayer.options.onError('network error', new TypeError('fetch failed'));
  });
  await expect(page.locator('#diagnosticsSummary')).toContainText('silent audio');
  const initial = JSON.parse(await page.locator('#diagnosticsText').inputValue());
  expect(initial.incident.playback.currentTime).toBeGreaterThan(20);
  expect(initial.incident.playback.inputRms).toBe(0);
  const episode = initial.incident.silenceEpisodes[0];
  expect(episode).toMatchObject({ durationMs: 60000, endedAt: null, outcome: 'ongoing' });
  expect(Date.parse(episode.lastObservedAt) - Date.parse(episode.startedAt)).toBe(60000);
  await expect.poll(() => automatic.length).toBe(1);
  expect(automatic[0].silence).toEqual({ durationMs: 60000, outcome: 'ongoing' });
  await page.evaluate(() => { testInputLevel = 0.02; });
  await page.clock.runFor(10000);
  const recovered = await page.evaluate(() => playbackDiagnostics.report().incident.silenceEpisodes[0]);
  expect(recovered).toMatchObject({ startedAt: episode.startedAt, durationMs: 65000, outcome: 'recovered' });
  expect(Date.parse(recovered.endedAt) - Date.parse(recovered.startedAt)).toBe(65000);
  expect(automatic).toHaveLength(1); // Recovery updates local evidence, not another email.
  // Retain the original episode and the five latest ones, not an unbounded diary.
  for (let i = 0; i < 7; i++) {
    await page.evaluate(() => { testInputLevel = 0; });
    await page.clock.runFor(65000);
    await page.evaluate(() => { testInputLevel = 0.02; });
    await page.clock.runFor(5000);
  }
  const episodes = await page.evaluate(() => playbackDiagnostics.report().incident.silenceEpisodes);
  expect(episodes).toHaveLength(6);
  expect(episodes[0]).toEqual(recovered);
  expect(episodes.slice(1).every(item => item.outcome === 'recovered' && item.durationMs === 65000)).toBe(true);
  // Plenty of subsequent events must not displace the saved fault or grow it without bound.
  await page.evaluate(() => {
    for (let i = 0; i < 100; i++) {
      playStream(`https://radio.example/${'long-path-'.repeat(50)}${i}?secret=hidden`, 'Station');
    }
    showReport();
  });
  const later = JSON.parse(await page.locator('#diagnosticsText').inputValue());
  expect(later.incident.at).toBe(initial.incident.at);
  expect(Buffer.byteLength(JSON.stringify(later))).toBeLessThanOrEqual(131072);
  expect(JSON.stringify(later)).not.toContain('secret=hidden');
  await page.clock.fastForward(24 * 3600000);
  await page.reload();
  await page.evaluate(() => showReport());
  await expect(page.locator('#diagnosticsSummary')).toContainText('No saved playback problem');
});

for (const interruption of ['mute', 'pause', 'buffer reset', 'reload', 'sampling gap']) {
  test(`silence observation ends without claiming recovery on ${interruption}`, async ({ page }) => {
    await page.route('**/report.php', route => route.fulfill({ status: 204 }));
    await page.clock.install();
    await page.reload();
    await page.waitForFunction(() => liveProbeReady);
    await page.evaluate(() => {
      playStream('/__test__/stream.wav', 'Silent stream', true);
      analyserNode.getFloatTimeDomainData = samples => samples.fill(0);
    });
    await page.clock.runFor(75000);
    const before = await page.evaluate(() => playbackDiagnostics.report().incident.silenceEpisodes[0]);
    expect(before.outcome).toBe('ongoing');
    if (interruption === 'reload') await page.reload();
    else if (interruption === 'sampling gap') await page.clock.fastForward(20000);
    else {
      await page.evaluate(kind => {
        if (kind === 'mute') volume.mute();
        else if (kind === 'pause') aud.pause();
        else aud.dispatchEvent(new Event('emptied'));
      }, interruption);
      await page.clock.runFor(5000);
    }
    const after = await page.evaluate(() => playbackDiagnostics.report().incidents[0].silenceEpisodes[0]);
    if (interruption === 'reload') {
      // Unload persistence is best-effort; only the last saved observation is known.
      expect(after).toMatchObject({ startedAt: before.startedAt, endedAt: null, outcome: 'observation-ended' });
      expect(after.durationMs).toBeGreaterThanOrEqual(60000);
      expect(after.durationMs).toBeLessThanOrEqual(before.durationMs);
      expect(Date.parse(after.lastObservedAt) - Date.parse(after.startedAt)).toBe(after.durationMs);
    } else expect(after).toEqual({ ...before, outcome: 'observation-ended' });
    expect(after.endedAt).toBeNull();
  });
}

test('search jungletrain stream uses proxy fallback and not direct http playback', async ({ page }) => {
  await page.route('**/mixes/search-index.json', route => {
    route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify([
        {
          dj: 'trip',
          file: 'jungletrain-01',
          name: 'Jungletrain Mix One',
          artist: 'Trip',
          genre: 'Jungle',
          comment: '',
          duration: '60:00'
        },
        {
          dj: 'haze',
          file: 'jungletrain-02',
          name: 'Jungletrain Mix Two',
          artist: 'Haze',
          genre: 'Drum & Bass',
          comment: '',
          duration: '58:00'
        }
      ])
    });
  });

  await page.route('**/streams/search-index.json', route => {
    route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify([
        {
          name: 'Jungletrain.net',
          genre: 'Jungle/Drum & Bass',
          url: 'https://jungletrain.net/static/256kbps.m3u',
          preset: 'Default',
          presetLabel: 'Default'
        }
      ])
    });
  });

  await page.evaluate(() => {
    const encodedStream = encodeURIComponent('http://123.45.67.89:8000/stream');
    window.__probeCalls = [];

    fetchPlaylist = async () => [{
      url: 'http://123.45.67.89:8000/stream',
      title: 'Jungletrain Source'
    }];

    let probeAttempt = 0;
    probeStream = async (url) => {
      window.__probeCalls.push(url);
      probeAttempt += 1;
      // First proxy fails, second succeeds
      return probeAttempt === 2;
    };

    window.__encodedStream = encodedStream;
  });

  await page.click('.mode-btn[data-mode="search"]');
  await page.fill('#searchInput', 'jungletrain');

  await expect(page.locator('#searchInfo')).toContainText('3 results');
  await expect(page.locator('#mixList .mix-item')).toHaveCount(3);

  const mixRows = page.locator('#mixList .mix-item');
  await expect(mixRows.nth(0).locator('.mix-name')).toContainText('Jungletrain Mix One');
  await expect(mixRows.nth(1).locator('.mix-name')).toContainText('Jungletrain Mix Two');
  await expect(mixRows.nth(2).locator('.mix-name')).toContainText('Jungletrain.net');

  await mixRows.nth(2).locator('[data-action="search-play-stream"]').click();

  await page.waitForFunction(() => state.isStream && !!state.streamUrl);

  const playbackState = await page.evaluate(() => ({
    isStream: state.isStream,
    streamUrl: state.streamUrl,
    streamM3u: state.streamM3u,
    probeCalls: window.__probeCalls,
    encodedStream: window.__encodedStream
  }));

  expect(playbackState.isStream).toBe(true);
  expect(playbackState.streamM3u).toBe('https://jungletrain.net/static/256kbps.m3u');
  expect(playbackState.probeCalls.length).toBeGreaterThanOrEqual(2);
  expect(playbackState.streamUrl).toBe(playbackState.probeCalls[1]);
  expect(playbackState.streamUrl).toContain(`url=${playbackState.encodedStream}`);
  expect(playbackState.streamUrl).not.toContain('http://123.45.67.89:8000/stream');
});

test('search estimulo mix playback falls back to remote mixes source', async ({ page }) => {
  const headAttempts = [];

  await page.route('**/mixes/mixes-config.json', route => {
    route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({
        mixesBaseUrls: [
          '/mixes/',
          'https://stream-proxy.round-bar-e93e.workers.dev/?url=https://mixes.4st.uk/mixes/',
          'https://m.4st.uk/'
        ]
      })
    });
  });

  await page.route('**/mixes/search-index.json', route => {
    route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify([
        {
          dj: 'moreDJs/estimulo',
          file: '2011-10-20-estimulo',
          name: '20 October 2011 estimulo',
          artist: 'estimulo',
          genre: 'Drum & Bass',
          comment: '',
          duration: '60:00',
          audioFile: '2011-10-20-estimulo.mp3'
        },
        {
          dj: 'moreDJs/estimulo',
          file: '2011-10-13-estimulo',
          name: '13 October 2011 estimulo',
          artist: 'estimulo',
          genre: 'Drum & Bass',
          comment: '',
          duration: '60:00',
          audioFile: '2011-10-13-estimulo.mp3'
        },
        {
          dj: 'moreDJs/estimulo',
          file: '2011-10-06-estimulo',
          name: '6 October 2011 estimulo',
          artist: 'estimulo',
          genre: 'Drum & Bass',
          comment: '',
          duration: '60:00',
          audioFile: '2011-10-06-estimulo.mp3'
        }
      ])
    });
  });

  await page.route('**/streams/search-index.json', route => {
    route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: '[]'
    });
  });

  await page.route('**/mixes/moreDJs/estimulo/*.mp3', route => {
    if (route.request().method() === 'HEAD') {
      headAttempts.push(route.request().url());
      route.fulfill({ status: 404 });
      return;
    }
    route.continue();
  });

  await page.route('https://stream-proxy.round-bar-e93e.workers.dev/**', route => {
    if (route.request().method() === 'HEAD') {
      headAttempts.push(route.request().url());
      route.fulfill({ status: 404 });
      return;
    }
    route.continue();
  });

  await page.route('https://m.4st.uk/**', route => {
    if (route.request().method() === 'HEAD') {
      headAttempts.push(route.request().url());
      route.fulfill({ status: 200 });
      return;
    }
    route.continue();
  });

  await page.evaluate(async () => {
    await loadMixesConfig();
  });

  await page.click('.mode-btn[data-mode="search"]');
  await page.fill('#searchInput', '20 October 2011 estimulo');

  await expect(page.locator('#searchInfo')).toContainText('3 results');

  const targetRow = page.locator('#mixList .mix-item').filter({ hasText: '20 October 2011 estimulo' }).first();
  await expect(targetRow).toBeVisible();
  await targetRow.locator('[data-action="search-play-now"]').click();

  await page.waitForFunction(() => state.currentMix?.name === '20 October 2011 estimulo' && !!aud.src);

  const playbackState = await page.evaluate(() => ({
    currentMixName: state.currentMix?.name,
    audioSrc: aud.src
  }));

  expect(playbackState.currentMixName).toBe('20 October 2011 estimulo');
  expect(playbackState.audioSrc).toContain('https://m.4st.uk/moreDJs/estimulo/2011-10-20-estimulo.mp3');
  expect(playbackState.audioSrc).not.toContain('/mixes/moreDJs/estimulo/2011-10-20-estimulo.mp3');
  expect(playbackState.audioSrc).not.toContain('stream-proxy.round-bar-e93e.workers.dev');

  expect(headAttempts.length).toBeGreaterThanOrEqual(3);
  expect(headAttempts[0]).toContain('/mixes/moreDJs/estimulo/2011-10-20-estimulo.mp3');
  expect(headAttempts[1]).toContain('stream-proxy.round-bar-e93e.workers.dev');
  expect(headAttempts[2]).toContain('https://m.4st.uk/moreDJs/estimulo/2011-10-20-estimulo.mp3');
});

test('direct-only playback preserves signed URLs and never falls back to a proxy', async ({ page }) => {
  await page.route('https://station.example/**', route => route.fulfill({
    status: 302, headers: {
      Location: 'http://127.0.0.1:4173/__test__/mime-response', 'Access-Control-Allow-Origin': '*'
    }
  }));
  await page.evaluate(() => {
    const url = 'https://station.example/live.mp3?signature=unchanged';
    setCurrentStream(url, 'Direct route', url, { mode: 'direct' });
    playStream(url, 'Direct route', true);
  });
  await expect.poll(() => page.evaluate(() => streamPlayer?.url)).toBe('https://station.example/live.mp3?signature=unchanged');
  expect(await page.evaluate(async () => {
    try { await fetch(streamPlayer.url); return 'accepted insecure redirect'; }
    catch (error) { return error.message; }
  })).toMatch(/non-HTTPS/);
  await page.evaluate(() => {
    const error = new Error('502 received from station');
    error.name = 'HTTP Response Error';
    streamPlayer.options.onError('Failed', error);
  });
  await expect.poll(() => page.evaluate(() => state.userPausedStream)).toBe(true);
  expect(await page.evaluate(() => playbackDiagnostics.report().transitions.some(event => event.type.includes('proxy-fallback')))).toBe(false);
});

for (const failure of ['network', 'http', 'headers', 'established']) {
  test(`relay playback falls back to the original station after ${failure} failure`, async ({ page }) => {
    await page.clock.install();
    await page.evaluate(() => {
      proxiesForNamed = proxiesForRawIP = ['https://first.example', 'https://second.example', 'https://home.example'];
      lastResortProxies.add('https://home.example');
      fetchPlaylist = async () => [{ url: 'http://station.example/original', title: 'Original' }];
      setCurrentStream('https://relay.example/trial/a', 'Relay route', 'https://station.example/list.pls',
        { mode: 'relay', url: 'https://relay.example/trial/a' });
      playStream(state.streamUrl, 'Relay route', true);
    });
    await expect.poll(() => page.evaluate(() => streamPlayer?.url)).toBe('https://relay.example/trial/a');
    if (failure === 'established') {
      await page.evaluate(() => {
        aud.src = 'blob:http://127.0.0.1/route-fixture';
        Object.defineProperty(aud, 'currentSrc', { configurable: true, get: () => aud.src });
        Object.defineProperty(aud, 'error', { configurable: true, get: () => null });
        streamPlayer.state = 'playing';
        streamPlayer.playbackMethod = 'mediasource';
      });
      await page.clock.runFor(1500);
    }
    if (failure === 'headers') {
      await page.route('https://relay.example/**', () => {});
      await page.evaluate(() => { fetch('https://relay.example/trial/a').catch(() => {}); });
      await page.clock.runFor(5000);
    } else await page.evaluate(failure => {
      const error = new Error(failure === 'http' ? '503 received from relay' : 'network error');
      if (failure === 'http') error.name = 'HTTP Response Error';
      streamPlayer.options.onError('Failed', error);
    }, failure);
    await expect.poll(() => page.evaluate(() => streamPlayer?.url)).toBe('https://first.example?url=http%3A%2F%2Fstation.example%2Foriginal&icy=1');
    expect(await page.evaluate(() => ({ route: state.streamRoute, source: state.streamM3u }))).toEqual({
      route: { mode: 'relay', url: 'https://relay.example/trial/a' }, source: 'https://station.example/list.pls'
    });
    const selected = await page.evaluate(() => playbackDiagnostics.report().transitions.find(event => event.type === 'recovery-route-selected'));
    expect(selected).toMatchObject({ routeType: 'proxy', reason: 'diversity-order', retryCount: 1 });
    const fallback = await page.evaluate(type => playbackDiagnostics.report().transitions.find(event => event.type === type),
      failure === 'established' ? 'http-proxy-fallback' : 'startup-proxy-fallback');
    expect(fallback).toMatchObject({ retryCount: 1, ...(failure === 'http' ? { httpStatus: 503 } : {}) });
    // A second failed proxy continues the same sequence, not another relay attempt.
    await page.evaluate(() => {
      const error = new Error('502 received from proxy'); error.name = 'HTTP Response Error';
      streamPlayer.options.onError('Failed', error);
    });
    await expect.poll(() => page.evaluate(() => streamPlayer?.url)).toBe('https://second.example?url=http%3A%2F%2Fstation.example%2Foriginal&icy=1');
  });
}

for (const established of [false, true]) {
  test(`relay fallback cleanup cannot extend ${established ? 'recovery' : 'startup'} deadline or take over a newer station`, async ({ page }) => {
    await page.clock.install();
    await page.evaluate(() => {
      proxiesForNamed = proxiesForRawIP = ['https://first.example'];
      fetchPlaylist = async () => [{ url: 'http://station.example/original' }];
      setCurrentStream('https://relay.example/trial/a', 'Expiring relay', 'https://station.example/list.pls',
        { mode: 'relay', url: 'https://relay.example/trial/a' });
      playStream(state.streamUrl, 'Expiring relay', true);
    });
    await expect.poll(() => page.evaluate(() => streamPlayer?.url)).toBe('https://relay.example/trial/a');
    if (established) {
      await page.evaluate(() => {
        aud.src = 'blob:http://127.0.0.1/route-fixture';
        Object.defineProperty(aud, 'currentSrc', { configurable: true, get: () => aud.src });
        Object.defineProperty(aud, 'error', { configurable: true, get: () => null });
        streamPlayer.state = 'playing';
        streamPlayer.playbackMethod = 'mediasource';
      });
      await page.clock.runFor(1500);
    }
    await page.clock.runFor(55000);
    // Once the error occurs, no more programme audio is available to revive it.
    await page.evaluate(() => {
      const clock = aud.currentTime;
      Object.defineProperty(aud, 'currentTime', { configurable: true, get: () => clock });
      const player = streamPlayer, stop = player.stop.bind(player);
      let pending = true;
      player.stop = async () => {
        if (pending) {
          pending = false;
          await new Promise(resolve => { window.finishRouteStop = resolve; });
        }
        await stop();
      };
    });
    await page.evaluate(() => streamPlayer.options.onError('network error', new TypeError('Failed to fetch')));
    await expect.poll(() => page.evaluate(() => typeof finishRouteStop)).toBe('function');
    await page.clock.runFor(established ? 61000 : 6000);
    expect(await page.evaluate(() => state.userPausedStream)).toBe(true);
    await page.evaluate(() => {
      clearCurrentStream();
      playStream('/__test__/new-stream.wav', 'New station', true);
      finishRouteStop();
    });
    await expect.poll(() => page.evaluate(() => streamPlayer?.url)).toBe('/__test__/new-stream.wav');
    expect(await page.evaluate(() => state.streamRoute)).toBeNull();
  });
}

test('fresh preset fallback is played once while saved relay starts prefer the relay again', async ({ page }) => {
  await page.evaluate(async () => {
    proxiesForNamed = proxiesForRawIP = ['https://first.example'];
    fetchPlaylist = async () => [{ url: 'http://station.example/original' }];
    probeStream = async url => url.startsWith('https://first.example');
    window._currentBrowsedPreset = { streams: [{ name: 'Relayed preset', m3u: 'https://station.example/list.pls',
      route: { mode: 'relay', url: 'https://relay.example/trial/a' } }] };
    await playPresetStream(0);
  });
  await expect.poll(() => page.evaluate(() => streamPlayer?.url)).toBe('https://first.example?url=http%3A%2F%2Fstation.example%2Foriginal&icy=1');
  await page.evaluate(async () => {
    playHistory.record();
    await streamStop();
    await resumeFromHistory(0);
  });
  await expect.poll(() => page.evaluate(() => streamPlayer?.url)).toBe('https://relay.example/trial/a');
});

test('stream collection import and export preserve routing tags', async ({ page }) => {
  await page.evaluate(async () => {
    probeStream = async () => true;
    await addStreamsFromPreset({ streams: [
      { name: 'Direct', m3u: 'https://station.example/direct.mp3', route: { mode: 'direct' } },
      { name: 'Relay', m3u: 'http://station.example/original.mp3', route: { mode: 'relay', url: 'https://relay.example/trial/a' } }
    ] });
    await saveCollectionToFile();
  });
  await expect(page.locator('#collectionMetadataModal')).toBeVisible();
  await page.locator('#metadataName').fill('Routing fixtures');
  const downloaded = page.waitForEvent('download');
  await page.locator('#collectionMetadataModal button', { hasText: 'Save' }).click();
  const stream = await (await downloaded).createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const collection = JSON.parse(Buffer.concat(chunks).toString());
  expect(collection.streams.map(stream => stream.route)).toEqual([
    { mode: 'direct' }, { mode: 'relay', url: 'https://relay.example/trial/a' }
  ]);
  await page.evaluate(() => { saveUserStreams([]); liveStreams = []; });
  const chooser = page.waitForEvent('filechooser');
  await page.evaluate(() => loadCollectionFromFile());
  await (await chooser).setFiles({ name: 'routing.streams', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(collection)) });
  await expect.poll(() => page.evaluate(() => getUserStreams().map(stream => stream.route))).toEqual(collection.streams.map(stream => stream.route));
});
