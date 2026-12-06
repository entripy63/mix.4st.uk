# AGENTS.md

## Documentation
- **[ASSETS.md](ASSETS.md)** — Comprehensive asset documentation (HTML, CSS, JavaScript modules, data files)
- **[PROXY.md](PROXY.md)** — Stream proxy architecture, deployment, and configuration
- This file — Development instructions and architecture overview

## Build/Test/Deploy Commands
- No build system - static HTML/CSS website
- DON'T USE `python3 -m http.server 8000` to test locally, too flakey
- **ESLint**: `npm run lint` — syntax checking, `npm run lint:fix` — auto-fix formatting
- **Playwright tests (local)**: `npx playwright test --project=chromium --project=firefox` — only Chromium and Firefox work locally; WebKit/iPhone projects require libraries only available on GitHub CI
- **Verification**: Hooks run quick lint only. Automatic CI runs offline estimator/controller tests, full Chromium/Firefox suites and focused WebKit smoke checks; manual **Actions → Verify → Run workflow** runs the full four-browser compatibility matrix. See the README's Recommended Workflow Gates.
- **Secondary-browser failures**: Make one focused diagnostic attempt for WebKit/iPhone-only failures; report unresolved findings and ask before widening compatibility work. Do not turn these failures into an open-ended investigation.
- ./tools/deploy.sh [target]
- [ROLLOUT.md](ROLLOUT.md) owns the ordinary current-working-set test-deployment procedure, its approval boundaries and the separate browser/collector handover. Follow it rather than maintaining another procedure here.
- Targets: `prod` (AXC production), `home-test` (m.4st.uk, remote `html/`; default target), `home-test-p` (p.4st.uk, remote `test-p/`), `home-test-t` (isolated t.4st.uk on the same home server, remote `test-t/`), `namecrane` (player.4st.uk backup candidate, SFTP/53667, remote `domains/toot.org.uk/public_html`).
- `all-prod` is also accepted, but currently deploys only to `prod`; it is not a separate destination.
- Deployment destinations and paths are defined in `tools/deploy-config.sh`; accepted target names are defined in `tools/deploy.sh`.
- `home-test-f` (f.4st.uk, remote `test-f/`) is provisioned and app-deployed with LAN HTTPS verified; browser handover remains separate. Its exclusions match p/t. See the README's fourth-test-site section.
- All targets deploy the canonical `streams/proxy-config.json` (normal v2 → US v2 → home). Temporary site-specific lists are replaced by the next normal deployment.
- `home-test-t` preserves its ACME directory, media, logs and secrets. It never selects `home-test` implicitly. See README.md for the one-time server setup and initial deployment boundary; do not use a whole dirty-checkout mirror for initial setup.
- NameCrane uses the existing SSH key and preserves `.well-known/` for ACME alongside the shared media/log/secret exclusions. Preparation is not deployment approval; see README.md and tools/cloudflare-v2/README.md for routing and deployment prerequisites.

## Architecture
- Static website with a single SPA (player.html)

### player.html
- **Location**: https://mixes.4st.uk
- **Layout**: Player, Queue/User Streams (tabbed), Browser columns, responsive design
- **Stylesheets**: `common.css`, `player.css`
- **JavaScript modules** (no bundler, simple script loading):
  - `core.js` - Shared utilities, global state, DOM references
  - `ping.js` - Lightweight usage tracking (sendBeacon to ping.php)
  - `mixes.js` - Loads mix data from `manifest.json` files
  - `queue.js` - Queue management, drag-drop, queue operations
  - `queuestore.js` - Queue collection persistence (save/load to .mixes files)
  - `stream-player.js` - IcecastMetadataPlayer wrapper for stream playback (MSE)
  - `player.js` - Playback controls, waveform rendering, audio handling
  - `tempo.js` - BPM detection via spectral flux autocorrelation (main thread)
  - `tempo-worker.js` - Web Worker for BPM autocorrelation and subharmonic summation
  - `reserve-analysis.js` - Confirmed sections and shared normalized slope estimation (four-hour default)
  - `stream-reserve.js` - Passive reserve sampling, retained history, graph and read-only estimate API
  - `visualiser.js` - Audio visualisation overlay (spectrum/waveform/flux/autocorrelation)
  - `meter.js` - EBU R128 output level meter (post volume control)
  - `meter-processor.js` - AudioWorklet for K-weighted LUFS metering
  - `loudness-protection.js` - Volume Ceiling: auto-reduce volume when loudness exceeds threshold
  - `player-mix.js` - Mix-specific playback logic
  - `history.js` - Play history tracking, resume from history, periodic position saving
  - `livedata.js` - Live stream data management, probing, persistence
  - `modals.js` - Modal dialogs, settings, help, playlists
  - `livestore.js` - Stream collection persistence (save/load/clear)
  - `liveui.js` - Live stream UI rendering, preset browser, middle column tab switching
  - `search.js` - Search functionality and results display
  - `tips.js` - Data-driven tip popover system with auto-injected 💡 icons
  - `settings.js` - Settings and Help modal UI, timed fades, What's New
  - `browser.js` - DJ/All/Live/Favorites browser modes, mode switching, keyboard shortcuts
  - `restore.js` - Page state restoration on load

### Stylesheets
- `common.css` - Shared colors, layout, modals, buttons
- `player.css` - Waveform, queue, browser columns, responsive layout

### Data & Configuration
- All DJ content organized under `mixes/` container directory
- `mixes/trip/`, `mixes/izmar/`, `mixes/aboo/`, `mixes/jx3p/`, `mixes/gmanual/`, `mixes/haze/`, `mixes/rpfr/` - Main DJ folders
- `mixes/moreDJs/` - Additional DJ folders (estimulo, claptone, etc.)
- DJ folders contain `manifest.json`, `.tracks.txt` files, `.peaks.json` files, and cover images
- `mixes/audio-source-config.json` - External audio source configuration
- `mixes/search-index.json` - Generated search index
- `.htaccess` - DirectoryIndex and MP3 download forcing

**For complete asset documentation, see [ASSETS.md](ASSETS.md)**

## Python Scripts
⚠️ **Performance Tip**: By passing DJ folder names to the scripts, you only process new content. Processing the entire collection takes 7-10+ hours.
Generate covers and peaks before manifest so it can reference them.
- `generate-covers.py` - Run after adding audio files to extract embedded cover art images
- `generate-peaks.py` - Run after adding audio files to generate `.peaks.json` waveform data
- `generate-manifest.py` - Run after adding/updating audio files to regenerate `manifest.json` in each DJ folder
- `generate-search-index.py` - Run after manifest changes to regenerate `search-index.json` for search mode
- `generate-streams-manifest.py` - Run after uploading streams to `/streams/` directory to regenerate `manifest.json` for stream presets

## Important Design Principles
- **Guard Callbacks**: When stream operations could interfere with other browser tabs, use `shouldRedisplayStreams()` guard to prevent unwanted redisplays
- **Simple Module Loading**: No bundler — script order matters. Check player.html `<script>` tags for load order
- **Callback Pattern**: Use callbacks (not monkey-patching) for cross-module behavior (see livedata.js `shouldRedisplayAfterProbe` pattern)

## UI Conventions
- **No browser alerts**: Never use `alert()` — use `showAlertDialog(title, message)` from core.js for informational messages and `showConfirmDialog(title, message)` for destructive confirmations. Both use the in-app modal styling.

## Code Style
- HTML: HTML5 doctype, UTF-8, 2-space indent, external stylesheet
- JavaScript: ESLint configured, run `npm run lint` before pushing
- Track lists: `.tracks.txt` CSV files with format `time,title,artist[,remixer]`

## Git
- Remote: git@github.com:entripy63/mix.4st.uk.git
- Push: `git push origin main`
