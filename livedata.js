// livedata.js - Live stream data management and parsing
// Dependencies: core.js (storage, state)
// Used by: livestore.js, liveui.js, player.js

// ========== ARCHITECTURE: SINGLE SOURCE OF TRUTH ==========
// 
// CANONICAL (persistent): userStreams in localStorage
//   Structure: [{ name, m3u, genre, website }, ...]
//   Accessed via: getUserStreams(), saveUserStreams()
//
// DERIVED (ephemeral): liveStreams in memory
//   Structure: [{ name, m3u, genre, website, url, available, reason, ... }, ...]
//   Built from userStreams via probeAndAddStream()
//
// PATTERN: All mutations update userStreams first, then keep liveStreams in sync
//   1. Mutate userStreams array
//   2. saveUserStreams(modified)
//   3. Update liveStreams to match
//
// This eliminates sync fragility - liveStreams is always derived from userStreams

// Proxy configuration — loaded from proxy-config.json at init
// Two ordered lists built from config (in preference order):
//   proxiesForRawIP — only "all" proxies (can handle raw IP addresses)
//   proxiesForNamed — all proxies ("all" + "named", can handle named URLs)
let proxiesForRawIP = [];
let proxiesForNamed = [];
const lastResortProxies = new Set();

// Normalise a proxy URL or bare hostname to just its hostname for comparison.
function proxyHostname(s) {
  try {
    return new URL(/:\/\//.test(s) ? s : `https://${s}`).hostname;
  } catch {
    return s;
  }
}

async function loadProxyConfig() {
  if (proxiesForRawIP.length || proxiesForNamed.length) return; // Already loaded
  try {
    const resp = await fetch('/streams/proxy-config.json');
    const proxies = await resp.json();
    for (const p of proxies) {
      if (p.lastResort === true) lastResortProxies.add(p.url);
      if (p.streams === 'all') {
        proxiesForRawIP.push(p.url);
      }
      // Both "all" and "named" proxies can handle named URLs
      proxiesForNamed.push(p.url);
    }

    // Per-browser proxy preference (opt-in, NOT shared with other users).
    // Set it once in this browser's console:
    //   localStorage.preferProxy = 'us.proxy.4st.uk'
    // The matching "all" proxy is then moved to the FRONT of proxiesForRawIP so
    // this browser prefers it first within its ordinary/last-resort group.
    // Matched by hostname, so the value may be a bare host or full URL.
    // Revert at any time with:  delete localStorage.preferProxy
    // Only affects raw-IP routing; named-URL routing is left unchanged.
    const preferProxy = storage.get('preferProxy');
    if (preferProxy) {
      const wanted = proxyHostname(preferProxy);
      const idx = proxiesForRawIP.findIndex(url => proxyHostname(url) === wanted);
      if (idx > 0) {
        proxiesForRawIP.unshift(proxiesForRawIP.splice(idx, 1)[0]);
      }
    }
  } catch (e) {
    console.error('Failed to load proxy-config.json:', e);
  }
}

function getProxyUrls(streamUrl, selectedUrl = null) {
  const list = isRawIPURL(streamUrl) ? proxiesForRawIP : proxiesForNamed;
  const proxies = [...new Set(list)];
  const selected = selectedUrl && new URL(selectedUrl);
  const matches = proxy => {
    const candidate = new URL(proxy);
    return selected && candidate.origin === selected.origin && candidate.pathname === selected.pathname;
  };
  const ordinary = proxies.filter(proxy => !lastResortProxies.has(proxy));
  const preferred = ordinary.find(matches);
  return [ ...(preferred ? [preferred] : []), ...ordinary.filter(proxy => proxy !== preferred),
    ...proxies.filter(proxy => lastResortProxies.has(proxy)) ]
    .map(proxy => `${proxy}?url=${encodeURIComponent(streamUrl)}`);
}

// Preserve direct/unconfigured routes. A configured saved fallback must earn
// its place again on each new start, without re-resolving the station playlist.
function getPlaybackProxyUrls(url) {
  const upstream = unwrapProxiedUrl(url);
  if (!upstream) return [url];
  const candidates = getProxyUrls(upstream, url);
  const current = new URL(url);
  return candidates.some(candidate => {
    const proxy = new URL(candidate);
    return proxy.origin === current.origin && proxy.pathname === current.pathname;
  }) ? candidates : [url];
}

// ========== STALE PROXY DETECTION & REPAIR ==========
//
// Player current-stream and Play History persist fully-proxied URLs
// (https://<proxy-host>/?url=<encoded-endpoint>) to localStorage. If a proxy is
// later removed from proxy-config.json, those stored URLs reference a dead host
// and fail silently on restore. These helpers detect that and re-derive a
// working proxied URL. Cost is zero in the normal case (a string check); a
// re-probe happens only when a proxy was actually removed.

// True if the proxy host embedded in a stored proxied URL is still configured.
// Returns true (assume valid) when the config hasn't loaded yet, so we never
// re-probe on the basis of an empty list.
function isProxyCurrent(proxiedUrl) {
  if (!proxiedUrl || !proxiesForNamed.length) return true;
  // Only proxy-wrapped URLs (…?url=<endpoint>) can reference a removed proxy.
  // Anything else (e.g. a direct stream URL) has no inner endpoint to recover,
  // so leave it untouched and assume it is current.
  if (!unwrapProxiedUrl(proxiedUrl)) return true;
  const host = proxyHostname(proxiedUrl);
  return proxiesForNamed.some(p => proxyHostname(p) === host);
}

// Extract the original (unproxied) stream endpoint from a stored proxied URL.
function unwrapProxiedUrl(proxiedUrl) {
  try {
    return new URL(proxiedUrl).searchParams.get('url');
  } catch {
    return null;
  }
}

// Re-derive a working proxied URL when the stored one references a removed proxy.
// Cheapest path: re-probe the known-good inner endpoint across current proxies
// (getProxyUrls is built from the current lists, so the dead host is never tried).
// Fallback: re-resolve from the raw playlist URL (streamM3u) if the inner
// endpoint can't be recovered. Returns a fresh proxied URL, or null if none work.
async function refreshProxiedUrl(proxiedUrl, streamM3u = null) {
  await loadProxyConfig();
  const inner = unwrapProxiedUrl(proxiedUrl);
  if (inner) {
    for (const candidate of getProxyUrls(inner)) {
      if (await probeStream(candidate)) return candidate;
    }
  }
  if (streamM3u) {
    return await resolveStreamPlaybackUrl(streamM3u);
  }
  return null;
}

// Data storage
let liveStreams = [];
let liveProbeReady = false;
// Resolution retains unprobed alternatives; playback takes its own snapshot.
const streamRouteSnapshots = new Map();

// ========== USER STREAM MANAGEMENT ==========

function getUserStreams() {
  return storage.getJSON('userStreams', []);
}

function saveUserStreams(streams) {
  for (const stream of streams) validateStreamRoute(stream.route, stream.m3u);
  storage.set('userStreams', streams);
}

// Route policy is separate from the last successful URL, including in history.
function validateStreamRoute(route, source) {
  if (route == null) return null;
  if (typeof route !== 'object' || Array.isArray(route) || !['direct', 'relay', 'ordered'].includes(route.mode)) {
    throw new Error('Invalid stream route: expected direct, relay or ordered');
  }
  if (route.mode === 'ordered') {
    if (!Array.isArray(route.routes) || !route.routes.length || route.routes.length > 8) {
      throw new Error('Invalid stream route: expected one to eight routes');
    }
    return { mode: 'ordered', routes: route.routes.map(entry => {
      if (!entry || !['direct', 'relay', 'proxy'].includes(entry.mode)) throw new Error('Invalid stream route entry');
      if (entry.mode !== 'proxy' || entry.url !== undefined) {
        if (entry.mode === 'proxy') {
          let parsed;
          try { parsed = new URL(entry.url); } catch { /* Use the route validation error below. */ }
          if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
            throw new Error('Invalid stream route: proxy upstream requires HTTP(S) without credentials');
          }
        } else requireHttpsStreamUrl(entry.url);
      }
      return { mode: entry.mode, ...(entry.url !== undefined ? { url: entry.url } : {}) };
    }) };
  }
  if (route.mode === 'direct') {
    requireHttpsStreamUrl(source);
    return { mode: 'direct' };
  }
  requireHttpsStreamUrl(route.url);
  return { mode: 'relay', url: route.url };
}

function requireHttpsStreamUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { /* Report the same actionable validation error below. */ }
  if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('Stream route requires an absolute HTTPS URL without credentials');
  }
}

function streamRequestUrl(url, route) {
  if (route?.mode === 'direct' || url === route?.url) return url;
  const current = new URL(url, window.location.href);
  const configured = unwrapProxiedUrl(url) && proxiesForNamed.some(proxy => {
    const candidate = new URL(proxy);
    return candidate.origin === current.origin && candidate.pathname === current.pathname;
  });
  return configured ? url + (url.includes('?') ? '&icy=1' : '?icy=1') : url;
}

async function addUserStream(name, m3u, genre, website, route = null) {
  // Step 1: Update canonical source (userStreams)
  const streams = getUserStreams();
  const config = { name: name || null, m3u, genre, website: website || null };
  const policy = validateStreamRoute(route, m3u);
  if (policy) config.route = policy;
  streams.push(config);
  saveUserStreams(streams);

  // Step 2: Keep liveStreams in sync (probe and add if already initialized)
  if (liveProbeReady) {
    await probeAndAddStream(config);
  }
}

function getLiveStreamConfig() {
  return getUserStreams();
}

// ========== STREAM PROBING & PLAYLIST PARSING ==========

function isRawIPURL(url) {
  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname;
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(hostname)) {
      return true;
    }
    if (hostname.includes(':') || /^[0-9a-f:]+$/i.test(hostname)) {
      return true;
    }
  } catch (e) {
    // Invalid URL, assume not an IP
  }
  return false;
}


function probeStream(url, timeoutMs = 5000) {
  return new Promise(resolve => {
    const audio = new Audio();
    audio.crossOrigin = 'anonymous';
    const cleanup = () => {
      audio.pause();
      audio.src = '';
      audio.removeAttribute('src');
      audio.load();
    };
    const timer = setTimeout(() => {
      console.log(`Probe timeout (${timeoutMs}ms): ${safeDecodeURIComponent(url)}`);
      cleanup();
      resolve(false);
    }, timeoutMs);

    audio.addEventListener('canplay', () => {
      clearTimeout(timer);
      cleanup();
      resolve(true);
    }, { once: true });

    audio.addEventListener('error', () => {
      clearTimeout(timer);
      const code = audio.error ? audio.error.code : 'unknown';
      const msg = audio.error ? audio.error.message : '';
      console.log(`Probe error (code=${code}${msg ? ', ' + msg : ''}): ${safeDecodeURIComponent(url)}`);
      resolve(false);
    }, { once: true });

    audio.src = url;
    audio.load();
  });
}

function parsePLS(text) {
  const entries = [];
  const lines = text.split('\n');
  const files = {};
  const titles = {};
  const MAX_ENTRIES = 500; // Reasonable limit for any real playlist

  for (const line of lines) {
    const fileMatch = line.match(/^File(\d+)=(.+)$/i);
    if (fileMatch && Object.keys(files).length < MAX_ENTRIES) {
      files[fileMatch[1]] = fileMatch[2].trim();
    }
    const titleMatch = line.match(/^Title(\d+)=(.+)$/i);
    if (titleMatch) {
      titles[titleMatch[1]] = titleMatch[2].trim();
    }
  }

  for (const num of Object.keys(files).sort((a, b) => a - b)) {
    entries.push({ url: files[num], title: titles[num] || null });
  }
  return entries;
}

function parseM3U(text) {
  const entries = [];
  const lines = text.split('\n').map(line => line.trim());
  let pendingTitle = null;
  const MAX_ENTRIES = 500; // Reasonable limit for any real playlist

  for (const line of lines) {
    if (entries.length >= MAX_ENTRIES) break; // Stop if too many entries

    if (line.startsWith('#EXTINF:')) {
      const commaIndex = line.indexOf(',');
      if (commaIndex !== -1) {
        pendingTitle = line.substring(commaIndex + 1).trim();
      }
    } else if (line && !line.startsWith('#')) {
      // Validate line looks like a URL or at least starts with common protocols
      if (line.startsWith('http://') || line.startsWith('https://') || line.startsWith('mms://') || line.startsWith('rtmp://')) {
        entries.push({ url: line, title: pendingTitle });
        pendingTitle = null;
      }
    }
  }
  return entries;
}

async function fetchPlaylist(playlistUrl, direct = false, allowed = () => true) {
  // Try each proxy in the raw IP list (all proxies that can handle any URL)
  // We use proxiesForRawIP because we don't know the stream IPs until after parsing
  for (const url of direct ? [playlistUrl] : proxiesForRawIP.map(proxy => `${proxy}?url=${encodeURIComponent(playlistUrl)}`)) {
    if (!allowed()) return null;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const resp = await fetch(url, { signal: controller.signal });
      if (!allowed()) { controller.abort(); return null; }
      if (direct && resp.url) requireHttpsStreamUrl(resp.url);
      if (!resp.ok) { controller.abort(); continue; }

      const contentType = resp.headers.get('content-type') || '';
      const playlistFormats = ['scpls', 'mpegurl', 'vnd.apple.mpegurl', 'x-mpegurl'];
      const isPlaylistFormat = playlistFormats.some(fmt => contentType.includes(fmt));
      const isAudioStream = contentType.includes('audio/') && !isPlaylistFormat;
      const audioExts = ['.mp3', '.aac', '.flac', '.wav', '.ogg', '.opus', '.m4a', '.wma'];
      const hasAudioExt = audioExts.some(ext => playlistUrl.toLowerCase().includes(ext));

      if (isAudioStream || hasAudioExt) {
        controller.abort();
        return null; // Not a playlist — caller should try as direct stream
      }

      const text = await resp.text();
      controller.abort();
      if (text.trim().toLowerCase().startsWith('[playlist]')) {
        return parsePLS(text);
      }
      return parseM3U(text);
    } catch (e) {
      controller.abort();
      if (direct) throw e;
      // Try next proxy on failure
      continue;
    } finally {
      clearTimeout(timeout);
    }
  }
  // All proxies failed or none configured — unknown, try as direct stream
  return null;
}

async function streamEntries(streamM3u, direct = false, allowed = () => true) {
  // Check if it's a direct audio file URL, not a playlist
  const audioExtensions = ['.mp3', '.aac', '.flac', '.wav', '.ogg', '.opus', '.m4a'];
  const path = new URL(streamM3u, window.location.href).pathname.toLowerCase();
  const isDirectAudio = audioExtensions.some(ext => path.endsWith(ext));

  let entries;
  if (isDirectAudio) {
    entries = [{ url: streamM3u, title: null }];
  } else {
    entries = await fetchPlaylist(streamM3u, direct, allowed);
    // A valid empty playlist is distinct from an unknown/audio URL.
    if (entries === null) {
      entries = [{ url: streamM3u, title: null }];
    }
  }

  return entries;
}

// Expand policy into concrete connections without probing audio. A proxy group
// keeps home behind every ordinary endpoint/proxy pair in that group.
async function resolveStreamCandidates(source, route, allowed = () => true, sourceEntries = null) {
  const policy = route?.mode === 'ordered' ? route.routes : route?.mode === 'relay'
    ? [route, { mode: 'proxy' }] : [{ mode: route?.mode || 'proxy' }];
  const candidates = [], seen = new Set(), playlists = new Map();
  for (const [group, entry] of policy.entries()) {
    if (!allowed()) break;
    const direct = entry.mode === 'direct';
    if (!entry.url && !playlists.has(direct)) {
      playlists.set(direct, sourceEntries || await streamEntries(source, direct, allowed));
    }
    const entries = entry.url ? [{ url: entry.url }] : playlists.get(direct);
    const endpoints = [...new Set(entries.map(item => item.url))].slice(0, 8);
    const expanded = [];
    for (const endpoint of endpoints) {
      if (entry.mode !== 'proxy') {
        try { requireHttpsStreamUrl(endpoint); } catch { continue; }
        expanded.push({ url: endpoint, endpoint, mode: entry.mode, group, home: false, proxy: null,
          title: entries.find(item => item.url === endpoint)?.title });
      } else for (const url of getProxyUrls(endpoint)) {
        const proxy = url.slice(0, url.indexOf('?url='));
        expanded.push({ url, endpoint, mode: 'proxy', group, proxy, home: lastResortProxies.has(proxy),
          title: entries.find(item => item.url === endpoint)?.title });
      }
    }
    expanded.sort((a, b) => Number(a.home) - Number(b.home));
    for (const candidate of expanded) if (!seen.has(candidate.url)) {
      seen.add(candidate.url); candidates.push(candidate);
    }
  }
  return candidates;
}

// Stable diversity-first ordering within each declared route group. Cover fresh
// endpoints while alternating ordinary proxies, then fill untried pairs.
function orderStreamRecoveryCandidates(candidates, currentUrl) {
  const currentEndpoint = unwrapProxiedUrl(currentUrl) || currentUrl;
  const current = candidates.find(candidate => candidate.url === currentUrl);
  let previousProxy = current?.proxy;
  if (!previousProxy && unwrapProxiedUrl(currentUrl)) previousProxy = currentUrl.split('?url=')[0];
  const seenEndpoints = new Set([currentEndpoint]);
  const remaining = candidates.filter(candidate => candidate.url !== currentUrl);
  const ordered = [];
  while (remaining.length) {
    const group = remaining[0].group;
    const eligible = remaining.filter(candidate => candidate.group === group && !candidate.home);
    const pool = eligible.length ? eligible : remaining.filter(candidate => candidate.group === group)
      .sort((a, b) => Number(a.endpoint === currentEndpoint) - Number(b.endpoint === currentEndpoint));
    const best = pool.find(candidate => !seenEndpoints.has(candidate.endpoint) && candidate.proxy !== previousProxy)
      || pool.find(candidate => !seenEndpoints.has(candidate.endpoint))
      || pool.find(candidate => !candidate.home && candidate.endpoint === currentEndpoint)
      || pool.find(candidate => candidate.proxy !== previousProxy) || pool[0];
    ordered.push(best); remaining.splice(remaining.indexOf(best), 1);
    seenEndpoints.add(best.endpoint); previousProxy = best.proxy;
  }
  return ordered;
}

async function probeStreamRoute(source, route = null, emptyFallback = false) {
  route = validateStreamRoute(route, source);
  await loadProxyConfig();
  if (route?.mode === 'ordered') {
    const candidates = await resolveStreamCandidates(source, route);
    streamRouteSnapshots.set(JSON.stringify([source, route]), candidates);
    for (const candidate of candidates) if (await probeStream(candidate.url)) return { url: candidate.url };
    return null;
  }
  if (route?.mode === 'relay' && await probeStream(route.url)) {
    streamRouteSnapshots.delete(JSON.stringify([source, route]));
    return { url: route.url };
  }
  const direct = route?.mode === 'direct';
  const entries = await streamEntries(source, direct);
  if (emptyFallback && !entries.length) entries.push({ url: source });
  // Use the already fetched entries, never fetch or probe them again here.
  const snapshot = await resolveStreamCandidates(source, route, () => true, entries);
  streamRouteSnapshots.set(JSON.stringify([source, route]), snapshot);
  for (const candidate of snapshot) {
    if (route?.mode === 'relay' && candidate.url === route.url) continue;
    if (await probeStream(candidate.url)) return { url: candidate.url, title: candidate.title };
  }

  return null;
}

async function resolveStreamPlaybackUrl(streamM3u, route = null) {
  return (await probeStreamRoute(streamM3u, route, true))?.url || null;
}

// ========== STREAM PROBING & ADDITION ==========

async function probeAndAddStream(config, initConfig = {}) {
  const stream = {
    m3u: config.m3u,
    name: config.name,
    genre: config.genre,
    website: config.website || null,
    url: null,
    available: false,
    reason: null
  };
  try {
    const route = validateStreamRoute(config.route, config.m3u);
    if (route) stream.route = route;
  } catch (error) {
    stream.reason = error.message;
    liveStreams.push(stream);
    window.onStreamAdded?.(initConfig);
    return stream;
  }

  // Skip probing if this stream is currently playing (single-stream-per-IP constraint)
  // Just mark it as available since it's clearly working
  if (state.streamM3u && config.m3u === state.streamM3u && !aud.paused) {
    stream.url = state.streamUrl;
    stream.available = true;
    stream.reason = null;
    // Set fallback name if not provided
    if (!stream.name) {
      stream.name = config.m3u || 'Unknown Stream';
    }
    liveStreams.push(stream);
    // Call redisplay callback
    if (window.onStreamAdded) {
      window.onStreamAdded(initConfig);
    }
    return stream;
  }

  try {
    const result = await probeStreamRoute(config.m3u, stream.route);
    if (result) {
      stream.url = result.url;
      stream.playlistTitle = result.title;
      stream.available = true;
    }
  } catch (error) {
    stream.reason = error.message;
  }

  if (!stream.available && !stream.reason) {
    stream.reason = `No working stream found (playlist: ${config.m3u})`;
  }
  // Track if name was resolved from playlist before setting fallback
  let nameWasResolved = false;
  if (!stream.name && stream.playlistTitle) {
    nameWasResolved = true;
    const parsed = parseSomaFMStream(stream.playlistTitle, stream.genre);
    stream.name = parsed.name;
    if (!stream.genre) {
      stream.genre = parsed.genre;
    }
  }

  // Set fallback if still no name
  if (!stream.name) {
    stream.name = config.m3u || 'Unknown Stream';
  }

  // Update the saved config with resolved name/genre if they were null
  // Only persist if name was actually resolved from playlist, not auto-generated
  if (!config.name && nameWasResolved) {
    config.name = stream.name;
    const configs = getUserStreams();
    const idx = configs.findIndex(c => c.m3u === config.m3u);
    if (idx >= 0) {
      configs[idx] = config;
      saveUserStreams(configs);
    }
  }
  if (!config.genre && stream.genre) {
    config.genre = stream.genre;
    const configs = getUserStreams();
    const idx = configs.findIndex(c => c.m3u === config.m3u);
    if (idx >= 0) {
      configs[idx] = config;
      saveUserStreams(configs);
    }
  }

  liveStreams.push(stream);

  // Call redisplay callback (liveui.js will decide whether to actually redisplay)
  if (window.onStreamAdded) {
    window.onStreamAdded(initConfig);
  }
}

// ========== SOMA FM STREAM PARSING ==========

function parseSomaFMStream(title, genre) {
  // Parse SomaFM stream names like "Groovesalad;LC 128k aac;http://..."
  // Returns { name: 'Human readable name', genre: 'genre' }

  const parts = title.split(';').map(s => s.trim());
  let name = parts[0] || 'SomaFM Stream';
  let detectedGenre = genre;

  // Clean up the name if it has quality info
  if (parts[1]) {
    name = parts[0];
    if (parts[1].match(/\b(128|192|256|320)k\b/i)) {
      // Keep quality info if it's useful
    }
  }

  return { name, genre: detectedGenre };
}

// ========== INITIALIZATION ==========

async function loadDefaultStreamsOnFirstRun() {
  const userStreams = getUserStreams();
  // Only load default preset if user has NEVER initialized streams
  // Check if user has explicitly cleared streams (persisted flag)
  const hasEverInitialized = storage.getBool('streamsEverInitialized', false);

  if (userStreams.length === 0 && !hasEverInitialized) {
    try {
      const response = await fetch('/streams/Default.streams');
      const preset = await response.json();
      if (preset.name && Array.isArray(preset.streams)) {
        for (const stream of preset.streams) {
          await addUserStream(stream.name || null, stream.m3u, stream.genre || null, stream.website || null, stream.route);
        }
      }
    } catch (e) {
      // Default preset not available, start with empty list
      console.log('Default preset not found, starting with empty stream list');
    }
  }

  // Mark that streams have been initialized (prevents reloading defaults on future reloads)
  storage.set('streamsEverInitialized', true);
}

async function initLiveStreams(config = {}) {
  if (liveProbeReady) return;

  liveProbeReady = true;
  liveStreams = [];
  const configs = getLiveStreamConfig();

  for (const streamConfig of configs) {
    await probeAndAddStream(streamConfig, config);
  }
}

async function restoreStreamPlayer() {
  await loadProxyConfig();
  try {
    const savedUrl = storage.get('streamUrl');
    const savedM3u = storage.get('streamM3u');
    const savedText = storage.get('streamDisplayText');
    const savedRoute = validateStreamRoute(storage.getJSON('streamRoute', null), savedM3u);

    if (savedUrl && savedText) {
      let urlToPlay = savedUrl;
      // Repair a stored URL whose proxy has been removed from the config.
      if (!savedRoute && !isProxyCurrent(savedUrl)) {
        const fresh = await refreshProxiedUrl(savedUrl, savedM3u || null);
        if (!fresh) {
          showToast('Saved stream is no longer reachable');
          return false;
        }
        urlToPlay = fresh;
      }
      state.isRestoring = true;
      setCurrentStream(urlToPlay, savedText, savedM3u || null, savedRoute);
      const wasPlaying = storage.getBool('wasPlaying', false);
      playStream(urlToPlay, savedText, wasPlaying);
      // Keep isRestoring true until after playStream's async setup
      setTimeout(() => {
        state.isRestoring = false;
      }, 200);
      return true; // Restored stream (caller handles tab switch + stream init)
    }
  } catch (e) {
    console.error('Error restoring stream:', e);
    showToast(e.message);
  }
  return false; // Did not restore
}

// Pre-load proxy config eagerly (fast, no side effects)
// Actual stream initialization is triggered by restore.js after all scripts are loaded,
// ensuring window.onStreamAdded callback is registered before probing begins.
loadProxyConfig();
