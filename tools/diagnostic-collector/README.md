# Local endurance diagnostic collector

Opt-in console tool for a Chromium player. It saves the existing
`playbackDiagnostics.report()` export and a separate passive rate/buffer study,
without reloading, changing playback, using the clipboard, fetching streams or
submitting reports. It is not loaded by the app and requires no deployment.
Firefox does not support this folder picker. Repository changes do not update
an installed collector or authorise replacing it in a listening tab. Use the
[rollout handover](../../docs/ROLLOUT.md#hand-over-a-listener-only-at-the-agreed-pause)
at the separately agreed start/reload; leave other sessions alone.

## Reconnection timing summaries

The app recorder includes a `reconnections` section in ordinary MR exports.
It retains four episodes, each with eight requests, eight matching results and
eight native waiting intervals, with explicit dropped counters. The existing
128 KiB report ceiling and 24-hour expiry still apply. A request receives its
numeric identity before fetch, so failure before headers remains visible.
Each episode retains its own monotonic `timeOrigin`; reloads do not turn an
unfinished episode into a success. Existing incident persistence also retains
these summaries, while ordinary MR saves include them without collector changes.

Requests record start, headers, first/last nonempty bytes and parsed frames,
observed failure/cancellation and reason, reserve at start and the header timeout
actually selected. `timeoutReason` is `reserve-based`, `reserve-unavailable` or
`not-armed`; a null timeout means the existing header timer was not armed.
`overlapRemainingMs` stays null with `overlapEvidence: "unknown"`: neither
startup reserve nor a previous match establishes the next request's overlap
budget. Cancelled requests cannot tell us when they would otherwise have replied.

Episodes retain the last old-request delivery, minimum **observed** contiguous
reserve, observed programme decoder changes, matching category/time and verified
exact-frame overlap seconds (also added to RS sync markers). PCM/failed matches
do not supply overlap duration. Matching, first verified buffer-extending append
after matching/replacement, native waiting and advancing playback remain separate
observations. Ambiguous request associations stay null, including append request
identity because queued appends cannot be attributed safely. `waitingMs` totals
closed observed intervals; an unfinished interval keeps a null end. Missing
callbacks or scheduling gaps cannot prove uninterrupted playback. Progress hooks
only update bounded in-memory numbers, never serialize reports or write storage
per audio chunk. None of this changes timeouts or recovery decisions.

## Start once in each test tab

1. Open DevTools → Console in the intended player tab. Paste the entire contents
   of `tools/diagnostic-collector/collector.js` and execute it. Review pasted code;
   do not disable browser self-XSS protections just to paste unfamiliar code.
2. Execute `await diagnosticCollector.start()`. Collector **6** defaults to **12-hour reports and arrivals enabled**. The installed script prints this command and its optional overrides.
3. Choose `/home/st/Documents/diagnostics/` and permit changes to that folder.
   Each site requires its own permission. This grants that site access to the
   selected directory, not just permission to create diagnostic files. Do not
   choose the whole Documents folder or a directory containing secrets.
4. Check the returned status and that both an initial `MR-...txt` and an
   `RS-...json` file exist. Close DevTools if desired; collection continues.
   Start once in each intended tab. Reloading discards the installed script;
   the startup-buffer app change and this console tool are independent.

The first capture is immediate, then one is due every 12 hours after a successful
save. Change `hours` at start to use another fault-report interval; it does not
change study sampling. A five-second timer checks the deadline; background
scheduling can delay it. A late capture has its actual timestamp, with no
invented backfill. A manual fault-report save resets that deadline.

Files are ordinary diagnostic JSON, with no extra collector payload, named like
`MR-261106-153012-123-t.4st.uk.txt`. Names use local time (including seconds and
milliseconds) and the full actual hostname. JSON timestamps remain UTC. Sorting
by name is chronological except across a backward local-clock/DST change.
Existing fault-report names are refused, not intentionally overwritten. Avoid multiple
collectors on the same site: the existence check is not an atomic exclusive create.

## Passive rate/buffer study

Approximately every five seconds the collector reads the native media clock,
the end of the **buffered range containing that clock**, the resulting forward
reserve, actual playbackRate and readiness/pause/visibility state. A later,
disconnected range is not reserve. Missing reserve is null, not zero. No audio
samples, levels or track metadata are collected by the study; ordinary MR reports
retain their existing fields.

Native waiting/playing/pause/seek/reset/rate events and library retry/matching
events mark segment boundaries, with a small event-time clock/reserve snapshot.
This can catch a short waiting episode between five-second samples. Sync warnings
retain only frame/PCM/failed categories and known reserve-exhaustion/no-match
reasons, never arbitrary warning text. Unknown reasons remain null. Source/backend
changes, observed player/media-source replacements, visibility changes, backward
or implausibly large media-clock jumps, wall-clock changes and scheduling gaps
over 15 seconds also establish boundaries. IDs identify **observed** instances,
not an exhaustive count of internal decoders. A new outer player is discovered
at the next sample, so events before discovery can be missed; native events still
mark discontinuities. No browser event stream proves every audible dropout.

The collector saves minute packets of full-precision numeric samples and markers
approximately once a minute into its current `RS-...json` study file. It creates
a new part after about an hour. A file is initially required not to exist; only
that run's own handle is subsequently rewritten, committed by `createWritable()`
and `close()`. A random session UUID plus hostname and part number separate runs
and sites. Completed parts and ordinary reports are never deleted or rewritten.
On prolonged write failure a truncated packet moves to a new part rather than
erasing previously saved history.

Memory is bounded to 60 completed minute packets plus the current packet, and
120 markers per packet. Unwritten minutes discarded after a prolonged disk
failure and excess markers have explicit cumulative `lostMinutes`/`lostEvents`
counters. Successful saved history remains on disk. There is **no automatic
disk pruning or total collection-duration limit**. Purple-only/paired-only
sessions produce a few MB over 75 hours; richer geometry can instead use tens of
MB. Extrapolating the short synthetic rich captures at one row per five seconds
suggests about 27–34 MB over 75 hours, excluding ordinary MR reports and extra
markers; this is not a measured endurance total. Frequent events increase this.
Closing/crashing/reloading can lose the last unsaved minute or more if
background scheduling or I/O was delayed. Gaps are never filled with invented
samples. Do not infer a browser crash solely from a sample gap.

Each file contains its schema and column names, session/page identity, initial
redacted source, loaded wrapper/vendor script versions, browser identity and
monotonic time origin. Changed diagnostic attempts include a redacted source
marker. `ms` is `performance.now()` in milliseconds; media/end/reserve are seconds.
Each packet also has an actual UTC wall timestamp. Adjacent parts may share a
partial boundary packet: merge by session and monotonic sample time, retaining
the fuller/later packet rather than double counting it.

For offline analysis, `eligible = 1` requires active native MSE stream playback,
not the silent startup placeholder, with a range containing the playhead. It is
a candidate filter, not a continuity guarantee. Compare samples only within the
same segment/player/decoder/attempt and unchanged rate; reject marker/gap boundaries,
startup/catch-up transients and intervals with dropped history. Inspect the raw
reserve trajectory, not just endpoints. In a continuous valid timeline the
effective delivered/consumed-media ratio is `Δend / Δmedia`, equivalently
`1 + Δreserve / Δmedia`. Long intervals and block/phase sensitivity checks are
needed because chunk delivery is bursty. A falling reserve **does not identify
the broadcaster's physical clock** independently of missing content or changing
transport delay. No rate estimate or playback correction runs in the page.
WebAudio/HTML5 samples remain available but are not marked eligible for this
native MSE-reserve analysis.

### Paired amber/purple capture (prepared locally; not installed)

Collector version **3**, study schema **2**, introduced six columns after the
original 13, whose order and meaning are unchanged. Version **4**, schema **3**,
retained all 19 and appended a `refill` summary described below. The locally
prepared version **5**, schema **4**, retains these 20 and adds the separately
opt-in `arrival` summary; see Passive arrival capture below.
Ordinary MR fault reports are unchanged. Read RS rows using each file's `columns`
array. Existing schema-1 studies remain valid purple-only evidence; missing amber
columns cannot be reconstructed as zero. Schema-2 studies retain their paired
amber/purple evidence but cannot supply the new refill geometry.

| Column | Meaning |
| --- | --- |
| `appendReserve` | Minimum verified pre-append forward reserve in this collector sampling interval, seconds. This is the amber measurement, not the newest or largest append. |
| `appendMs` | `performance.now()` timestamp at the start of the append supplying that minimum, milliseconds. |
| `appendMedia` | Native media time at that same pre-append observation, seconds. |
| `appendCount` | Number of accepted verified observations in the interval; zero when no amber value is exported. |
| `appendCompletionMs` | Largest append-to-completion callback delay among those observations, milliseconds, not just the delay of the selected minimum. |
| `appendSinceMs` | Start of the clean aggregation interval, milliseconds: the preceding collector sample or a later boundary marker. |

The existing `reserve`/`ms`/`media` columns remain the purple native snapshot.
Amber is paired with that snapshot **by interval, not by simultaneous measurement**.
Use `appendMs` for amber fitting, `ms - appendMs` for its age, and `timeOrigin`
plus either timestamp for wall-clock alignment. The minimum is chosen only among
verified appends observed in that interval, not every possible buffer trough.
The collector listens independently of the Reserve view; their five-second timer
phases and event boundaries need not match. It neither reads nor clears the view's
history and works when another visualisation is selected.

Capture uses the vendored player's existing passive `reserveappend` event after
successful append verification. It stores only one bounded numeric summary per
sample, not per-packet records, source/blob URLs or audio. No new player callbacks,
stream requests, timers, playback writes or rate-control decisions are added.
Older libraries without that event still yield purple-only rows.

All five nullable amber fields are null and `appendCount` is zero if no usable
observation was obtained. A real zero reserve remains **0**, not null. Missing
amber is never carried forward or interpolated. Observations must belong to the
current native-MSE player/source/attempt/rate, active playback and this interval;
ones started before its boundary or older than 15 seconds are excluded. All study
markers clear the pending summary, even if the marker count limit omits the event.
Sample-detected source/rate/clock/gap changes also clear it. Missing or invalid
purple reserve prevents exporting an amber pair. Stopping, failed startup and a
new collector run remove/reset the listener and pending summary.

Preparation does **not** change any running collector. Install this version only
at a separately agreed handover, preserving the old run's files first; running
exports will not gain these fields merely because this local file changed.

### Richer refill geometry (local preparation only)

Schema 3's twentieth column, `refill`, is null without usable richer observations.
Otherwise it is one bounded object per sampling interval, not an append history:

- `count`: observations with complete validated geometry.
- `missingCount`: accepted amber observations without usable richer geometry,
  including older observers and rejected partial/incoherent geometry. This is
  **not** a count of all missed appends or delivery cycles.
- `first`, `last`, `lowestPre`, `lowestPost`, `highestPost`: at most five retained
  tuples. Each tuple's order is given by the file's `refillColumns`:
  `[ms, media, end, completedMs, completedMedia, completedEnd]`.
  Times are monotonic milliseconds; media clocks and buffered endpoints are seconds.
- `endAdvanceSeconds`: sum of positive endpoint extensions over the complete
  observations, not a measure of total incoming bytes or a producer-clock estimate.
- `largestGapMs`: largest gap between successive complete observations' pre-append
  timestamps **within this interval**; null with only one observation. It neither
  spans sampling boundaries nor establishes the longest transport interruption.

Pre-reserve is `end - media`; completion-observed post-reserve is
`completedEnd - completedMedia`. The three extrema retain their own corresponding
clocks/endpoints: a minimum pre-reserve and minimum post-reserve need not come
from the same append. Counts/endpoint advance cover all complete observations,
not just those retained tuples. Dense batches therefore do not grow the summary.
The existing boundary clearing and no-held-values rules also apply to `refill`.
No burst segmentation, reconstructed cycle or control-quality decision is made.

The locally extended vendor observer supplies the three additional fields `end`,
`completedMedia` and `completedEnd` through the same passive event. Completion
is when JavaScript observes the finished append, **not the exact browser refill
instant**. A blocked event loop can delay it; retain `appendCompletionMs` when
judging post-reserve. Phase consistency does not itself prove clock-rate evidence.

The corrected local observer also requires an observed `updateend`, no abort/error
and a no-longer-updating buffer before reporting. An early return from the original
player wait, without terminal-event evidence, yields no observation rather than
inferred success. This fixes the isolated Firefox abort race without adding a
playback wait or changing queue/error policy. Such omitted appends do not enter
`appendCount` or `missingCount`; those counters describe received observations,
not every native append. The richer schema and collector version are unchanged.

This needs both a separately approved vendor-bundle deployment/reload and a
collector handover. Installing the collector alone in an older tab still collects
its available amber/purple, but cannot manufacture richer observations. Neither
this local preparation nor tests alter existing players or installed collectors.

### Passive arrival capture (version 5 / schema 4; p runtime deployed)

**The matching runtime was deployed to p.4st.uk only on 19 November 2026 for
Steve's approved Jungletrain handover. Its old collector is stopped and its
49-part final study is preserved. The tab is reloaded with vendor token
`4f3af5be2c`. New version-5 collector session
`6fe3744a-92e7-4b0e-91ae-dcea5b06c1d7` started at 19:58:09 UTC. Its 20:00:37
checkpoint confirms arrivals requested, both producers available, actual MSE
playback and progressing bytes/frames/appends without observed append failures
or study losses. Steve confirms normal audio; the handover is complete.
The initial playing checkpoint is at 0ppm, before compensation is reapplied.
Do not replace DVR/MR collectors or reload their players as part of this work.**
Version 5 retains the preceding 20 columns and appends nullable `arrival`.
Version 5 left arrivals off unless explicitly requested. **Version 6 enables arrivals by default**, retaining schema 4 and all 21 columns. Use plain `start()` for current handovers; `start({ hours: 3, arrivals: false })` explicitly overrides defaults for an agreed older/no-arrivals trial.
It requires the matching local `playback-diagnostics.js`, `stream-player.js` and
vendor main bundle. Firefox still lacks this tool's directory picker; successful
isolated Firefox producer tests do not constitute Firefox file-save support.

Each five-second `arrival` snapshot retains numeric summaries even during
Waiting, startup, retries and other intervals where `eligible` is zero. These
are pipeline observations, **not additional samples qualified for trend fitting**.
They do not clear on Waiting or rate/decoder markers; use the recorded identities,
`sinceMs`, event boundaries and timestamps to interpret them.

- `producers.fetch` / `producers.vendor`: observed producer versions; **0 means
  unavailable**, not measured zero traffic. A missing row is null, not no data.
- `requests`: up to four numeric fetch IDs, distinct even for retries in the
  same diagnostic `attempt`. `headers`, `bytes`, `read-start`, `read-end`,
  `read-error` and `frames` hold `calls`, `total`, `firstMs`, `lastMs` and
  `largestGapMs`. `bytes.total` counts browser-exposed body bytes, including ICY
  framing; `frames.total` counts parsed codec frames, flattening Ogg pages.
  Calls and totals are cumulative since that lane's `sinceMs`, not per sample.
  `endedMs` marks observed body EOF and `failedMs` a rejected body read.
- `read-start` minus `read-end` minus `read-error` calls identifies an outstanding
  **existing parser body read** when its complete history is available. No
  outstanding read can mean downstream processing/backpressure, not a silent
  network. Starting capture mid-read or evicting its lane makes that accounting
  incomplete; do not infer a negative or absent read from incomplete history.
- `decoders`: up to four numeric MediaSource identities, separate from the
  collector's sampled decoder IDs. `append-start` counts calls/bytes passed to
  the existing append; `append-return` counts exits from its existing append/wait
  block, including thrown exits. Their latest `position` includes media time,
  the **containing** range end (null in a gap), readyState and buffer updating.
  `verifiedReturns` requires observed updateend, no error/abort and updating
  false; `failedReturns` counts observed failure/throw. A return without either
  is unverified, not successful. It is not necessarily a delivered terminal
  event: the earlier abort/event-delivery race remains explicitly qualified.
- `droppedRequests` / `droppedDecoders` count evicted lane entries. A reappearing
  identity gets a fresh `sinceMs`; never difference counters across that reset.
  Stage timestamps use the same monotonic clock as the existing study.

No payload, metadata text, URL, source/blob identity string or raw error is added
to these summaries. MediaSource objects are only weak-map keys. Four request and
four decoder lanes bound live memory; a whole minute/hour does not retain every
chunk. The existing minute saves and file rotation remain unchanged. Added disk
volume depends on active lanes and event frequency; it is **not covered by the
older 27–34MB/75h richer-refill estimate**. There is no automatic disk pruning.

Interpretation: bytes progressing without parsed frames suggests a parser/framing
stage; frames progressing without append progress suggests a downstream stage;
an outstanding read with no new bytes places the stall before the parser's next
body chunk. None proves station versus proxy versus local network. A transform
observes consumer-visible chunks under normal backpressure, **not NIC packet
arrival**. It does not tee, clone, independently drain, poll or fetch a stream.
The disabled body-read path returns the original promise; the enabled path adds
one promise observation while preserving values, EOF and rejection. This is
passive instrumentation, not a claim of literally zero timing overhead.

Stopping/failed startup disables and clears this collector's arrival capture.
An old pending read cannot populate a newly started capture. Capture does not
change rate, startup thresholds, buffering policy, retries or playback methods.
Existing installed pages/collectors acquire nothing from these local edits.

### Later-frame CRC attribution (t deployment; collector installation required)

The updated collector preserves `sync: "frames"` and adds `crcPath: "later"`
and `skippedFrames` to an RS `library:sync` marker only when the instrumented
vendor library reports a **completed** later-frame recovery. The count describes
the discarded retry prefix, not missing programme audio. PCM, failed searches,
pending anchors and ordinary CRC success receive no later-path fields. Older
libraries/collectors lack attribution, so absence alone is not a negative result.
The playback flight recorder independently retains the same fields in its
transitions and incident recovery; MR fault reports copy that recorder as usual.
Raw warnings remain excluded. See [STREAM-RECOVERY.md](../../docs/STREAM-RECOVERY.md#successful-later-crc-attribution).

Historically, the instrumented library/recorder was deployed to t only on
15 November 2026. That handover did not change DVR on m. This records that
deployment, not current per-site versions; installing a collector still requires
the separately agreed handover.

## Check or stop

```js copy Copy Collector Controls
diagnosticCollector.status()
await diagnosticCollector.save()
await diagnosticCollector.stop()
```

Status includes the page, options, arrival producer versions, controller state, last saved filenames/times, next deadline, errors and loss counters. The returned startup/checkpoint status makes missing arrivals or recovery visible without separate console commands. `save()` waits for a pending write, saves MR and RS, then returns status; the separate `saveNow()` and `saveStudy()` methods remain available.

Ordinary MR reports now include bounded `rateControl` status/events. After a baseline refinement, the running collector requests an extra MR+RS save on its next five-second callback, preserving that event without a manual report export. A failed automatic save remains pending and retries no sooner than a minute later; background scheduling can delay it. Existing 12-hour reporting and minute study saves continue.

**Version 6 `stop()` is asynchronous and saves before stopping.** Pause the intended listener first if its final pause marker is needed, then await `stop()`. It waits for an in-progress write and saves MR plus the latest RS tail before removing listeners and releasing the directory. It never pauses playback itself. If either final save fails, it rejects and leaves collection running for retry; do not reload and lose the unsaved tail. Restore folder permission or fix the storage failure before retrying; no unsolicited permission prompt is opened. Version 5 and earlier do not flush on stop: save both exports before their one-time upgrade.

A scheduled failure is logged and remains visible in status; an error marker survives sampling failures. Stopping does not revoke browser folder permission; revoke that through site permissions if required. Reloading, closing the tab or restarting Chromium removes the collector; start it again manually. No promise of uninterrupted collection across updates.

Full diagnostics can contain stream addresses and browser details. Files stay
local, are not deleted automatically, and are not covered merely by
existing backups of other Documents files. A periodic export is a snapshot of the
recorder's bounded history, not a complete log of the preceding 12 hours.

## Checks

Run the contract checks with `node --test tools/diagnostic-collector/*.test.mjs`.
Actual browser/folder-picker validation must use an isolated browser and scratch
directory before introducing the collector into an endurance tab.

Paired-capture preparation was checked on 17 November 2026 without installing it
in any running session:

- All **nine collector contract tests** pass, including timed minima versus the
  last append, true zero versus absent amber, stale/wrong-source/rate observations,
  boundary rejection, stop/restart and the existing failure/privacy checks.
- The compressed **76-hour** rotation test retains all 54,721 native sample times
  and 76 injected paired observations across hourly parts with no reported loss.
  This is a simulated clock, not real-time endurance evidence.
- An isolated system Chromium decoded the shipped synthetic MP3 through the
  actual vendored MSE player. Four native samples included three paired samples,
  each summarising five verified appends. One loopback audio request and no page
  errors were recorded. External requests were blocked, and only this browser
  used a private null sink. Directory writes/picker were in-memory doubles in
  this check; the real folder-picker integration was not repeated.
- Targeted collector ESLint, syntax, app lint and whitespace checks passed.
  Numeric browser evidence, contract-test log and source hashes are under
  `.amp/in/artifacts/paired-capture/`. The temporary browser harness was removed.

Validated on Tantour on 10 November 2026 against the actual local app and
vendored MSE library, using a new Chromium profile, Xvfb, a deliberately invalid
private-session D-Bus address and `--disable-features=UsePortalFilePicker`.
Playwright's default `--deny-permission-prompts` argument was omitted so the real
folder picker and edit-permission prompt could be accepted in the virtual display.
Only loopback page requests were allowed, and a per-test null sink plus app mute
kept the synthetic MP3/ICY output silent. Personal browser sessions were not
attached or controlled.

- The initial and scheduled ordinary reports parsed correctly; the study retained
  17 actual samples over about 80 seconds of media progress, with script versions
  and no lost-minute/event counts.
- During the first 65 seconds of collection, no waiting, pause, seek, rate-change,
  emptied or ended event occurred. Then deliberately withholding this synthetic
  source caused a native waiting event: the collector recorded readyState 2 and
  **0.011994 seconds** of forward reserve between periodic samples. Resuming supply
  advanced the same media source, with playbackRate still 1 and no new request.
- Exactly one synthetic stream request was made across the test. Stop returned
  inactive status. The synchronous sampling/timer section measured 0–0.5 ms per
  tick in this short run; this excludes asynchronous save work and is not a
  general CPU or long-run noninterference guarantee.
- Seven contract tests cover a known 200 ppm net deficit, a no-deficit bursty
  control, disconnected ranges, event-time reserve, recovery/source/backend/rate
  boundaries, privacy filtering, clock jumps/gaps, failures and stopping. An
  accelerated 76-hour clock with 54,721 samples covered part rotation without
  missing sample times; prolonged disk failure and event flooding checked bounds
  and explicit losses. This is not real-time 76-hour playback evidence.
- Collector ESLint, app ESLint, vendor patch verification and whitespace checks
  passed. Evidence is under `.amp/in/artifacts/rate-collector-validation.json`
  and `rate-collector-synthetic-study.json`; temporary harnesses were removed.

### Earlier collector validation

Validated on Tantour on 6 November 2026 using isolated system Chromium on a
virtual display, the local app and a looping local WAV. The real directory picker
and edit-permission prompt were accepted for a scratch folder. The initial save
and the next scheduled save (60 seconds later, with a shortened interval) produced
valid diagnostic JSON with the correct page/hostname, active playback and non-zero
input readings. No pause, emptied or ended events occurred after collection was
introduced into the running test playback. Stop returned an inactive status.
No endurance tab was accessed and no report mail was sent. The 12-hour boundaries,
late wake-up, distinct m/t names, permission loss, disk errors, retry, wrong-page
rejection, duplicate-file protection and cancellation were checked separately
with controlled clocks and file-system doubles, not a 12-hour browser run.
