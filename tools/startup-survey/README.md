# Startup reserve survey

Local, manual experiment preparation. **Do not run live attempts without Steve's
approval.** Preparing this tool does not authorise a survey, deployment, player
reload, collector change or change to production buffering. It has no timer.

The question is whether 5s startup buffering can retain prompt starts for stations
with burst-like delivery. This experiment predates the universal ten-second app
startup request. It compares 3s and 5s by default, explicitly overriding the
current threshold only in its disposable test page, never in listening sessions.

## Plan first — no browser, audio sink or network

From the repository root:

```sh
node tools/startup-survey/survey.mjs
node tools/startup-survey/survey.mjs --match Sleepbot
node tools/startup-survey/survey.mjs --all
```

Without `--run`, these only read local presets/configuration and print a plan.
URLs are deduplicated across `streams/*.streams`, retaining preset names and
aliases. `--match` is a case-insensitive substring of station names, preset file
names or the printed URL hash ID. The default is at most five eligible URLs,
not a random sample. Ordering follows sorted preset files and their saved entries.
`--all` removes that limit; check the printed attempt count and time budget first.
Different playlists can resolve to the same endpoint: deduplication cannot know
that without fetching them, so this remains possible.

DVR, MR, Jungletrain and other Live365 URLs are protected by default, including
known direct endpoints and matching preset names. This avoids an additional
connection to the currently studied stations and casual licensing-service tests.
Sleepbot is eligible. `--include-protected` permits these only when deliberately
selected for a separately approved test. **Do not use it while the current runs
must remain undisturbed.** Unknown aliases are not guaranteed to be recognised;
review the selection. Protection is also checked against proxy request targets
when a playlist resolves to a known protected endpoint.

## Future execution — not performed during preparation

After approval, start with a small pilot, for example:

```sh
node tools/startup-survey/survey.mjs --run --match Sleepbot --repeats 2 \
  --output .amp/in/artifacts/startup-survey-sleepbot-01
```

The output directory must not already exist and its parent must exist. Files are
private local results (directory 0700, files 0600); they contain stream addresses,
including any query strings. Do not publish them wholesale. Completed attempts
are appended immediately to `attempts.jsonl`, so an interrupted run retains them.
`plan.json` records selection, configuration and SHA-256 hashes of the source
assets frozen in memory for that run. This tests the **local working tree**, not
necessarily the version currently deployed on a site.

Requirements: installed Node dependencies, `/usr/bin/chromium`, and the local
PulseAudio/PipeWire server plus `pactl`. The existing `tools/playwright-audio.js`
helper creates a private null sink for this process's Chromium only; it does not
change the default sink or move/mute any listening sessions. Browser and sink
are cleaned up on normal completion/errors and handled Ctrl-C/SIGTERM. SIGKILL
cannot run cleanup. There is no connection to an existing browser/CDP endpoint,
profile, collector or deployed site. No files on m, t or p are changed.

Each attempt gets a fresh Chromium context and closes it, including outstanding
requests, before the next attempt. A two-second gap separates attempts. This
avoids concurrent survey attempts, but one attempt includes the app's sequential
playlist-resolution and native-audio probing requests before the actual player
connection. It is not a single bare HTTP fetch.

The page and scripts are fulfilled from local assets under the synthetic origin
`https://p.4st.uk`; p's server is not fetched. That origin satisfies existing proxy
origin policy. Fresh empty storage and empty local catalogues prevent automatic
background station probing. Reports/beacons and non-approved network requests
are blocked. Only the selected proxy is allowed for stream requests, with **no
fallback**. The default is the first canonical proxy (currently c2); `--proxy`
accepts an exact `url` from an `all` entry in `streams/proxy-config.json`. Testing
the home proxy consumes home bandwidth and needs an appropriate test decision.
Isolation does not remove shared CPU/network load or upstream connection limits.

Other controls:

| Option | Default | Meaning |
| --- | --- | --- |
| `--thresholds 3,5` | 3,5 seconds | Test-only constructor override of library `bufferLength` |
| `--repeats 2` | 1 | Fresh attempts per threshold per URL |
| `--limit 5` / `--all` | 5 | Maximum eligible URLs / all eligible URLs |
| `--timeout 30` | 30 seconds | Stream-resolution/playback observation deadline |
| `--observe 5` | 5 seconds | Observation after first real `playing` event |
| `--gap 2` | 2 seconds | Quiet gap between attempts |

Allow up to 20s extra per attempt for local page preparation/watchdog overhead,
plus browser startup/cleanup. A whole-portfolio comparison can take much longer
than a quick individual startup: defaults require two attempts per URL, and
unavailable streams can consume their full deadlines. The printed budget is a
planning allowance, not an exact runtime guarantee. A harness error stops the run
rather than retrying every station with broken test machinery. Station failures
are retained and the survey moves on.

## Measurements and interpretation

`attempts.jsonl` contains one JSON object per attempt, with:

- Source playlist, all preset aliases, selected proxy, threshold and repetition.
- Resolution time and resolved playback URL; proxy request timestamps/URLs.
- Each library construction's normal app threshold and survey threshold. This
  makes the test-only override visible against the current universal 10s request.
- Time from simulated Play (before resolution) to first real `playing` and first
  observed media-time advance; the initial silent data-URL warm-up is ignored.
- Reserve at `playing`, then early minimum, maximum and last valid reserve.
  Samples are taken every 100ms for five seconds by default, including ranges,
  playhead, paused state, playback backend and input RMS. The range containing
  the playhead is used, not a disconnected future range. Missing reserve is null,
  not zero.
- First non-near-silent input sample, when observed. No such sample is **not** a
  failed station: legitimate silence is possible. RMS sampling can miss brief
  sound, and `playing`/media advancement do not prove audibly correct output.
- Waiting/error events and raw samples, including partial observations/timeouts.
  `observed` means media advanced and the observation completed, not a clean bill
  of health. Check events and repeated constructions for retries/rebuffering.

`mseComparable` distinguishes MediaSource playback from fallback backends. Inspect
fallback attempts separately: their buffering may not obey the same library
threshold or expose meaningful `audio.buffered` reserve.

The threshold is a readiness minimum, not a cap. More reserve at first playback
can result from batching and burst-like delivery. Browser measurements alone do
not prove a server-originated startup burst, measure live-edge latency, establish
long-term clock drift, or justify compensation. Native probing may already fetch
some audio before playback. Repeated attempts and later review are needed before
choosing a different default; one 3s-versus-5s pair can be affected by network and
programme changes. The survey never adjusts playback rate or app defaults.

## Offline verification

```sh
node --check tools/startup-survey/survey.mjs
node --test tools/startup-survey/survey.test.mjs
```

Tests use synthetic preset files and measurements only. They check default
no-execution selection, explicit execution requirements, deduplication/protected
stations, request policy, timeouts and reserve/timing calculations. **No browser,
proxy request or survey attempt was run during preparation.** A subsequently
approved Sleepbot pilot on 16 November 2026 completed one attempt each at 3s and
5s through c2, exercising the real app resolver, MediaSource decoding, threshold
override, sampling and cleanup. Both started in about 1.8s and reached roughly
37s reserve after five seconds of playback, with no post-start waiting/errors.
Results are in `.amp/in/artifacts/startup-survey-sleepbot-20261116-pilot-01/`.
This validates that narrow pilot, not other stations, backends or repeated-run
reliability.
