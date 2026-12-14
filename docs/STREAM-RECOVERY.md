# Local Icecast player recovery patch

This document describes repository behaviour and retains historical rollout
evidence. Dated deployments below do not establish the current version on a site
or in a loaded tab. For current rate-control semantics use the
[manual-rate guide](../tools/manual-stream-rate/README.md); for separately
authorised deployment and browser handover use [ROLLOUT.md](ROLLOUT.md).

## Historical rollout evidence

**Historical rollout, 19 November 2026:** Steve authorised applying passive arrival
capture and the ten-second startup request to Jungletrain. Seven explicit files
were published to **p.4st.uk only**, HTML last: core, diagnostics, stream wrapper,
player, reserve renderer, vendor main and HTML. This includes replacement-decoder
Buffering feedback and the deferred clipping/0–18s fixes, not unrelated local
changes. All 127 static checks and 28 HTML cache tokens passed after upload;
all 40 selected files on each of m/t remained byte-identical. m retains its
18 November corrected richer-refill bundle. No proxy/service changes occurred.
**Jungletrain's p-only handover is complete:** Steve confirms normal audio after
reload with vendor token `4f3af5be2c`. All 49 old study parts are preserved under
`final-tail/`, with zero reported losses. New collector session
`6fe3744a-92e7-4b0e-91ae-dcea5b06c1d7` started at 19:58:09 UTC; saved
schema-4/version-5 evidence confirms arrivals requested and both producers
available. The 20:00:37 checkpoint confirms actual MSE playback, advancing
bytes/frames/appends, 669 verified append returns without observed failures,
and zero study losses. The real-decoder playing event had 9.98458s reserve.
The checkpoint is at unit rate (0ppm); compensation has not yet been reapplied.
DVR and MR remain excluded from this handover.
The frozen candidate, original rollback files, 49-part preliminary Jungletrain
study snapshot, collector-v5 copy and validation are under
`.amp/in/artifacts/jungletrain-arrival-rollout-20261119/`. Targeted candidate tests:
15 passed, one Chromium-only actuator case skipped in Firefox; synthetic streams
only. The collector remains separately installed and must explicitly opt into
arrivals before the next playback starts.

**Historical 15 November deployment:** the full candidate described here went to
**t.4st.uk only**, with seven explicit uploads, HTML last.
All 29 compared HTML-referenced assets matched the candidate over verified HTTPS;
all 29 m assets remained byte-identical to their pre-update baseline. No service
restart, proxy change or personal browser reload occurred. The original MR run
was archived with checksums under
`~/Documents/diagnostics/archive/MR-original-run-20261115T134645Z/` (52 study
parts, seven reports and the console log; no reported lost minutes/events).
Its `final-tail/manifest.json` selects the final copies through 13:54:19 UTC;
the earlier snapshot remains preserved. This is local preservation, not an
independent backup. Payload, rollback copies and verification are in
`.amp/in/artifacts/mr-update-20261115/`.
Steve reloaded MR; its new collector run began at 13:56:35 UTC, session
`47b020e1-6290-45c2-bc3b-e672bc0a28f9`. Saved observations confirm the deployed
script versions, media-clock progress at 1× and no reported lost minutes/events.
At that 15 November handover m remained on the 13 November build and p was not
yet provisioned. Neither DVR nor its collector was changed by that handover.

The checked-in `vendor/icecast-metadata-player-1.17.13.main.min.js` has layered
local recovery, timing and observation patches. Other vendor chunks and proxy
configuration are unchanged. The local wrapper now also contains the bounded
starvation-recovery candidate below; this is not a deployment statement.

## Terminal-stop UI

A retained player object no longer counts as active once its library state is
`stopping` or `stopped`. A terminal retry timeout therefore exposes Play and
PAUSED, while loading, buffering and retries still expose Pause. Play reconnects
the selected station normally. The reserve graph closes an outstanding Waiting
interval on the next sample after terminal stop instead of accumulating stopped
time. No retry allowance, automatic restart policy or compensation is changed.
Synthetic Chromium/Firefox regression coverage exercises timeout, restart and
successful CRC/PCM recovery; personal sessions are not used for these checks.

## Poor-playback recovery and shared deadline

Native programme Waiting now shows **Playback issues detected…** immediately,
without promising a restart. Three wait starts with at least five seconds of
Waiting in a rolling thirty-second window qualify for the existing single
replacement, even if reserve refills during the wait. A continuously Waiting,
stationary programme clock also qualifies after twenty seconds regardless of
reserve. The older ten-second near-empty and six-near-empty-short-wait triggers
remain; broadening the event history does not broaden those near-empty rules.
Moving programme audio cancels a stall; a Playing label alone does not establish
healthy playback. Startup placeholders are excluded. Evidence is bounded to 64
waits and discarded on observation gaps or decoder continuity changes.

The first programme interruption anchors one monotonic **two-minute outer
budget** for automatic recovery. Replacement cleanup, buffering, HTTP handoff,
backoff and retries all share it. The existing thirty-second replacement and
sixty-second HTTP limits still apply when earlier. Expiry is checked before
requests, after asynchronous cleanup, on response headers/body delivery and at
playback callbacks as well as the watchdog. The reproducible vendor patch also
checks the owned deadline immediately before placeholder/programme `audio.play()`;
a buffered decoder cannot start after expiry between watchdog ticks. A late
successful response cannot grant another start. Ordinary library recovery does
not gain another outer budget. Suspension can delay execution, not renew authority.

Genuine advancing playback ends active recovery and clears feedback, but only
sixty uninterrupted healthy seconds clear the episode and rearm the allowance.
Already-resumed healthy audio is not stopped when the old deadline passes;
a further qualifying failure before rearm still spends that original budget.
An isolated unqualified wait does not become a two-minute automatic stop.
Manual pause/station changes cancel ownership; deliberate new playback starts
a separate attempt. This is a bounded recovery policy, not a guarantee that an
unavailable station will resume, or that every sparse pattern will qualify.

The single owned playback toast changes to **Reconnecting…** for actual recovery
and **Buffering…** on buffering updates. It clears only on programme-clock
progress, cancellation or terminal stop; placeholder/library Playing alone is
insufficient. Old decoder callbacks cannot replace a newer player's feedback.
Diagnostics include `repeated-waits` / `stalled-wait`, episode elapsed/remaining
milliseconds and `episode-deadline` separately from local-deadline failures.
Loaded pages retain their own implementation until an approved handover.

## Bounded HTTP recovery

After observed native MSE programme-clock progress, an HTTP 4xx/5xx response can
start one bounded recovery episode. The wrapper permits at most five further
requests across every endpoint, proxy and explicit route. Resolution retains up
to eight distinct playlist endpoints, including unprobed alternatives. Recovery
first changes endpoint and ordinary proxy together where possible, covers fresh
endpoints while alternating proxies, then fills untried pairs. Explicit ordered
route groups retain their declared preference. Connection URLs are deduplicated
and each alternative is selected once per episode. Available alternatives are
tried immediately, including after non-502 HTTP errors or a network failure
within the episode. Routes with no untried alternative retain same-route retries.
Those retries use the
2, 5, 10, 20 and 20 second delays indexed by the shared further-start count, so
proxy switches also spend the request allowance. A monotonic 60-second
absolute deadline from the first HTTP failure includes teardown, backoff,
headers and buffering; the watchdog checks it before permitting another start.
A slow or background-suspended event loop cannot promise exact wall-clock
execution, but cannot grant a new start after observing an expired deadline.
This recovery does not change credentials or proxy configuration. It can select
another retained upstream. A successful ordinary route is retained for pause/resume and restoration;
a saved last-resort route retries ordinary routes on the next new start. Healthy
uninterrupted playback is never migrated just to leave a last-resort proxy.
Initial HTTP failures use the separate startup fallback below.

An eligible last-resort home candidate reserves the fifth request allowance.
Home is tried earlier if preceding candidates are exhausted. The watchdog also
advances to home when the remaining deadline reaches its reserve-dependent
5–10-second header allowance, even if the current request supplied headers but
its body stalled. Header waits are shortened when necessary to protect that
opportunity. Home's own wait is capped by the unchanged absolute deadline; a
suspended browser cannot guarantee wall-clock time or a successful match.
After choosing home, recovery does not return to ordinary routes in that episode.
`recovery-route-selected` records the sanitized endpoint, proxy, route type,
request count and `diversity-order` or `reserved-home` decision. URL query values
and credentials are not added to diagnostics.

An established-playback reconnection through a configured proxy also has a
reserve-dependent response-header deadline when an untried alternative remains.
Each request reads the current native MSE buffer, subtracts ten seconds for
delivery/matching overhead, and allocates half the remainder to waiting, bounded
to **5–10 seconds**. Reserve at or below 20 seconds gets five seconds; 25 seconds
gets 7.5 seconds; 30 seconds or more gets ten seconds. Missing, non-finite or
unusable observations retain five seconds. The configured building target and
analysis estimates are not inputs. This is a waiting policy, not a guarantee of
seamless recovery: headers do not establish timely audio or successful matching.
The allowance is fixed when that request starts, with a fresh reading for each
subsequent request; buffer changes never extend an outstanding wait. Existing
absolute recovery deadlines and request limits remain authoritative.
Expiry cancels that request and tries the next proxy through the same bounded
recovery episode and further-start allowance. Diagnostics record reserve and the
chosen allowance in `reconnect-header-wait`, including requests whose headers
arrive successfully, and in `reconnect-header-timeout` on expiry. Fallback uses
a `header-timeout` trigger, not a synthetic
HTTP status. Explicit ordered routes and bounded HTTP episodes use this wait too;
ordinary initial startup and standalone routes outside an episode retain their
existing policy. Headers arriving within the
deadline cancel the timer; subsequent body stalls use existing recovery. Pause,
station changes and teardown cancel pending header waits. The Worker retains its
own fifteen-second upstream-header deadline; no Worker change accompanies this.

For established MSE playback, these alternate-proxy requests use the current
player's `switchEndpoint` API. Old buffered programme audio remains available
while the new route connects and the existing CRC/PCM matching runs. An exact
frame match retains the decoder, correction and reserve-analysis continuity;
PCM or unsuccessful matching can replace the decoder, using the existing
two-second reconnect buffer and correction-restoration path. Matching does not
guarantee seamless playback, particularly with low PCM confidence or exhausted
reserve. No matching thresholds change with this integration.

Header-timeout fallback lets endpoint switching claim and cancel the old library
request before cancelling that request's header-wait controller. Switching may
yield while the library is retrying; cancelling first can otherwise escape as a
terminal `AbortError` and pause still-buffered audio before the next proxy is
requested. The delayed cancellation remains scoped to the old request and cannot
cancel the new endpoint. Nominal timeout values and recovery budgets are
unchanged; later failures continue through retained alternatives toward home.

The app still selects one route at a time, keeps home last, and owns the original
request allowance and deadlines. Returning from `switchEndpoint` is not recovery
success: the library must complete its handover and native programme time must
advance. Playing old buffered audio while switching does not rearm recovery or
clear its pending deadline. Same-route retries after route alternatives are
exhausted retain buffered MSE audio through the request gate when a handover is
pending or an explicit relay/ordered policy applies. Standalone streams and
ordinary streams without a handover, initial startup and decoder error restarts
retain stop-and-replace behaviour; unsupported backends also use
that fallback. Pause, station change and navigation cancel the handover.

The existing fetch wrapper observes real response statuses, capturing the decoder
owner and abort signal at request start. A cancelled request cannot act on a
later request within the same retained player. This is essential because the
library can suppress its HTTP error callback while already retrying a network
error. The reproducible vendor patch suppresses switching errors only for an
aborted old request, not a genuine failure of the new route. Cancelling an
unfinished match with no scheduled decoder transition also resolves its pending
switch immediately; it must not wait for more frames from the abandoned source.
The fetch gate waits for endpoint-switch setup before allowing another request,
so a woken retry cannot connect using the about-to-be-aborted old controller.
Match thresholds and decoder-transition timing are unchanged. Network/decoder
failures during this bounded episode still spend the remaining attempts
rather than start another uncontrolled loop. Diagnostics retain the player ID
across endpoint switches and record switching, matching and resumed playback.
Ordinary network recovery outside an HTTP episode remains unchanged. Pause,
station selection and page teardown invalidate pending retries and late replies.
Reconnecting/Buffering feedback remains cancellable with Pause between decoders;
exhaustion clears feedback and exposes Play/PAUSED, not a permanent Waiting state.
The last applied same-station correction is retained, not an unfinished target.

Real programme progress marks recovery, but only sixty continuous healthy seconds
rearm the allowance. A brief recovery retains the original count/deadline and
remaining proxy candidates; subsequent failures use its remaining budget.
HTTP recovery supersedes an active 30-second patience-replacement deadline,
not a second stacked patience restart; both paths share the healthy-playback
rearm. Diagnostic transitions retain HTTP
status, retry count/delay, elapsed recovery time, resumption and terminal outcome.
`http-proxy-fallback` records a planned route switch and `http-proxy-start` records
the new route after teardown; their playback snapshots identify the routes.
The minimal automatic-report schema admits `http-recovery-failed` without adding
raw URLs or messages. Local synthetic tests cover request spacing/caps, genuine
MSE recovery, correction retention, absent headers/body, initial denial,
cancellation and healthy rearming. These tests do not establish deployment state.

### HTTP failure before programme playback

For a selected, currently configured proxy URL, an HTTP 4xx/5xx response before
qualified programme-clock progress tries retained endpoint/route alternatives
with the same diversity ordering and reserved home allowance as established
recovery. At most five further requests are permitted.
It uses the actual playback request, not another probe, and awaits the existing decoder teardown before
starting the next route. No route is revisited within startup fallback; duplicate
connection URLs are removed. Standalone streams, removed/unconfigured proxies and
selections with no alternative retain the immediate initial-denial stop.

Fallback shares one 60-second budget measured from the original playback start
(after previous-player teardown), not from each HTTP failure. Once fallback is
activated, the watchdog and fetch guards enforce that budget through subsequent
headers, body delivery, buffering and teardown. A late first HTTP error cannot
grant a fresh budget. This does not add a timeout or fallback for an original
request that has not returned an HTTP error, except for explicitly configured
relay/ordered routes, which can advance on network failure or header timeout too.
Exhaustion ends genuinely paused using the existing HTTP-failure report.

Pause, station selection and page teardown invalidate pending fallback. The
silent startup placeholder and library Playing callback cannot finish it;
observed advancing programme audio does. Subsequent HTTP errors then use the
established-playback recovery above, on the successful route.
Station name, playlist identity and volume settings are retained; the selected
route is updated for pause/resume and restoration. Diagnostic transitions record
`startup-proxy-fallback`, `startup-proxy-start` and `startup-proxy-resumed`, with
route snapshots and bounded numeric status/count/timing fields.

## Limited-patience recovery

The wrapper can now abandon error-free MSE starvation after ten seconds of
repeated observations of a stationary programme clock and at most 0.12s playable
reserve in the range containing the playhead. It must already have observed
real programme playback; the silent startup placeholder, initial/replacement
buffering, intentional pause/seek, non-MSE backends and ordinary library retries
are excluded. Observation intervals over 1.5s reset the starvation measurement;
background throttling can postpone action rather than establish an observed wait.
This is an automatic recovery experiment, not a change to passive arrival capture.

**Additional short-wait trigger:** six genuine programme Waiting
starts and at least two seconds accumulated Waiting within fifteen seconds can
also request replacement, but only during a current wait with at most 0.12s
playable reserve. Native Waiting/Playing events measure sub-250ms interruptions;
a Playing callback alone never establishes healthy progress. History expires
outside the window, is capped at 64 episodes (overflow conservatively drops the
oldest), and clears on replacement, pause/seek, source changes, ordinary retry or
an observation gap over 1.5s. Initial placeholders and replacement startup are
excluded. A count alone, a single short wait or parser warnings cannot trigger it.
This is the narrow dense-stuttering rule, not a general cumulative-delay policy.

Both triggers share one restart allowance and the same replacement deadline.
Even a sub-tick native wait breaks the sixty-second healthy-progress period
needed to rearm; a different trigger cannot bypass an already used allowance.
Another qualifying short-wait cluster before rearming therefore stops playback,
just as repeated sustained starvation does. Existing personal sessions retain
their loaded code independently of the repository version.

One fresh player uses the same station/proxy and existing ten-second startup
request. The station's remembered compensation survives the decoder replacement.
Reconnecting… appears immediately, then Buffering… as audio arrives. Thirty seconds
from the forced-restart decision bounds replacement startup, including pending
headers and old-player cleanup. A further ten-second starvation stops playback
unless sixty seconds of uninterrupted, observed progressing playback have rearmed
the allowance. Isolated short waits and already-running library retries keep
their existing behaviour. A failed replacement exposes Play/PAUSED instead of
looping indefinitely.

Pause, source selection and navigation invalidate the recovery owner. Old-player
cleanup is serialized before a new player can touch the shared audio element;
late callbacks cannot restart an obsolete station or clear newer feedback.
The vendor also handles rejection of its previously unawaited initial silent
`play()`: only AbortError from a superseded source or a stopping/stopped player
is ignored. Autoplay denial and errors for the current source remain failures.
This is reproducible through `tools/patch-icecast-player.mjs`.

The normal diagnostic report retains bounded `patience-restart`,
`patience-resumed` and `patience-timeout` transitions, with elapsed starvation
and containing-range reserve where available. The local extension also records
`trigger` (`continuous` / `short-waits`) and, for churn, `waitCount`, `waitingMs`
and `windowMs` on restart/resumption/timeout. The first startup milestones retain
that summary even after the last-48 transition list rolls over; later attempts
still require prompt ordinary exports. `report.php` admits the three new
failure reasons without expanding the minimal payload, consent or cooldown rules;
the normal working-set test deployment includes that allow-list update with the wrapper,
diagnostics and vendor, and the deployment script updates HTML cache tokens. See [ROLLOUT.md](ROLLOUT.md). A restart is not proof of a new
physical transport connection, successful station access, thirty seconds reserve,
or seamless audio. It can skip/repeat content and encounter the same outage.
Qualification uses loopback synthetic MP3/MSE, isolated Chromium/Firefox profiles
and a test-only audio sink. It does not establish success rates on real stations,
other codecs/backends or every browser autoplay/background policy. No deployment,
personal-session reload, collector change or extra station connection accompanies
this local preparation. Evidence and pre-candidate copies are in
`.amp/in/artifacts/limited-patience-candidate-20261120/`.

## Recovery contract

- Start the existing retry allowance at the first audio `waiting` event, rather
  than consuming it while old buffered audio is still playing. Production's
  allowance remains 30 seconds. This can extend a retry's total wall-clock time;
  it does not deliberately pause audio for 30 seconds, nor guarantee recovery.
- Cancel the waiting listener and timer on successful playback or stopping.
  Invalidate queued promise continuations too, so an earlier retry cannot stop
  a later one.
- Ignore a successful `audio.play()` completion from an aborted playback
  session. Otherwise a late completion can report PLAYING after stop has
  installed the silent placeholder, leaving a misleading LIVE display.
- For raw MP3, anchor each MSE append's `timestampOffset` to the cumulative
  decoded sample count instead of inheriting the preceding append's rounded
  end. Count integer samples at the current sample rate, carrying elapsed time
  forward if the rate changes. The counter belongs to the MediaSource session:
  encoded-frame reconnections retain it; a new decoder session starts at zero.
  Other codecs and container selection are unchanged. This prevents cumulative
  timestamp drift without extending buffer retention or periodically seeking.
- Cap the startup threshold's contribution to MSE cleanup at one second, the
  upstream default. At each cleanup this retains approximately four seconds
  behind the playhead, rather than two with the previously deployed three-second
  cap. The cleanup eligibility threshold also changes from eight to six seconds
  for startup thresholds of at least three seconds; the five-second cleanup interval is unchanged.
  Startup thresholds below one second retain their existing behavior. Larger
  startup reserves must never move removal into unplayed audio; unpatched, ten
  seconds would remove through five seconds ahead of the playhead.

The one-second cleanup cap retains about two
additional seconds of played browser-buffer audio, not two more seconds of forward
reserve. PCM matching uses a separate approximately 60-second encoded-frame cache
(and CRC matching a five-minute cache); SourceBuffer removal does not prune those
queues. PCM confidence reports waveform correlation, not join timing accuracy or
missing-content duration. A successful PCM match still constructs a new decoder
and resets its media clock. This retention experiment is not a demonstrated fix
for MR's PCM handoff or any audible discontinuity.

## Bounded later-frame CRC search

The original first-frame CRC matcher remains the first and
unchanged fast path. If it cannot align the requests, the new fallback may skip
up to 64 incoming frames to find a later exact overlap. It requires at least eight
consecutive matching frames spanning 250ms, no mismatch in the available overlap,
and a unique alignment among qualifying candidates. Ambiguous alignment falls
back to PCM rather than guessing. This is frame equality, not PCM correlation.

The additional opportunity lasts at most 500ms from the first failed fast-path
attempt, reduced to 10% of the observed forward reserve and never deliberately
using its last second. At or below one second of reserve it goes directly to PCM.
The extra search is also capped at 8192 counted steps per reconnection. Incoming
batches drive retry attempts; no new background timer or watchdog is added. If
no more data arrives, the existing reserve-exhaustion timeout still applies.

Once an exact anchor is established, only the incoming prefix preceding that
anchor is discarded, with its duration removed from the sync queue total. The
unchanged CRC matcher then verifies the continuation through the old received
tail, waits normally if new frames have not arrived, and appends only genuinely
new frames. Its existing wait for an established overlap can exceed the short
additional-search budget. A later mismatch can still fall back to PCM. The old
browser buffer and CRC/PCM history queues are not truncated by the new search.

This helps when changed initial frames conceal later byte-identical audio. It
cannot recreate missing programme content or turn a completely re-encoded stream
into an exact-frame match. The local synthetic cases are not evidence that MR's
real PCM recoveries had such a prefix, nor proof of universal gapless recovery.

### Successful later-CRC attribution

A completed recovery using a later incoming anchor adds a warning line such as
`Later-frame CRC recovery skipped 8 incoming frames.` to the existing
`Synchronized old and new request.` event. The count is the incoming prefix
removed from the retry queue, **not missing audio or the overlap length**. It is
accumulated during that reconnection and reset before the next one. Merely
finding an anchor, waiting for continuation, PCM fallback or cancellation does
not emit a success marker. Ordinary first-frame CRC messages remain unchanged.

The playback flight recorder retains `sync: "frames"` for compatibility and adds
`crcPath: "later"` and numeric `skippedFrames` to the corresponding
`library:warn` transition and retained incident recovery. The updated standalone
collector records the same fields on its RS study's `library:sync` marker.
Neither recorder retains arbitrary warning text; counts are strictly parsed and
bounded by the search work budget (8192). Missing attribution means ordinary CRC
**or older uninstrumented code**, not proof that a later search was never used.

These attribution changes were deployed to t at the historical 15 November handover.
Existing pages and installed collectors cannot acquire them without the agreed
reload/reinstallation. That handover left DVR on m unchanged. Attribution demonstrates path
use, not audible improvement.

## Passive pre-append reserve comparison

The native-MSE queue-draining append path observes
playhead, containing buffered endpoint, monotonic time, source and rate immediately
before `appendBuffer`. After completion it emits an audio-element `reserveappend`
event only if the append succeeded and extends contiguous playable coverage,
without source replacement, stop, seek, pause or rate change across the operation.
Headers/no-op appends, aborts and errors are not reported as replenishment.
The original queue, append, wait and error handling remain in place.

`stream-reserve.js` retains only a bounded minimum/count/maximum completion interval
between sampling boundaries. Every five seconds it adds the amber dashed
**Reserve low** trace; current reserve remains an independent numerical readout.
A burst's later, fuller appends cannot overwrite its minimum. Missing new appends
produce a gap, not a carried value. Observations older than 15s, arriving from
before a sampling/interruption boundary, or belonging to another source/rate are
excluded. Waits, seeks, pauses, source changes and sampling discontinuities clear
pending observations. The popup reports count, observation age and maximum
completion-callback interval. Only numeric summaries enter retained history;
no audio, metadata or source URL is added to it. There is no extra network I/O.

This observes a consistent **pre-submission phase**, not the browser's exact
internal refill instant or true minimum. Processing/callback delay, browser clock
quantisation, missing appends and delivery patterns still matter. The amber
**Reserve low** trace is the sole estimate/refinement source. Missing low readings
leave gaps; the original purple trace and its optional estimate source have been
removed. The independent current-reserve readout and threshold controller remain
separate from slope-based refinement. Reserve-level control now uses its own
pre-append-low summary for routine recovery decisions, with the independent
current-reserve entry guard and bounded missing-low completion fallback described
in the [rate-control guide](../tools/manual-stream-rate/README.md#reserve-only-recovery).

Local tests use the actual shipped vendor bundle, synthetic MP3 and disposable
loopback Chromium/Firefox sessions with private null-sink audio. They compare the
event against an independent observation at the native append boundary, verify
buffer extension and uninterrupted normal playback, and exclude paused/aborted
appends. The isolated panel tests cover minimum-of-burst selection, independent
current reserve, no held values, stale/replaced sources, sampling boundaries,
unsupported backends and unchanged slope estimation. The old bundle fails the
new native test because it emits no observation. Synthetic panel renders cover
normal comparison, narrow width, missing appends and the information popup.
Evidence: `.amp/in/artifacts/reserve-phase/implementation/`.

### Richer refill diagnostics

The local observer additionally exports pre-append `end` and completion-observed
`completedMedia`/`completedEnd`. Existing fields are unchanged, while terminal-event
qualification is tightened as described below; there are no new timers, requests
or playback/rate writes. This lets
offline analysis distinguish pre-submission reserve from post-completion reserve
and compare endpoint extension with callback delay. Completion remains a
JavaScript observation, not the exact native replenishment instant.

Collector version 4/schema 3 preserves its original 19 sample columns and adds
one bounded `refill` object: first/last, independent pre-low/post-low/post-high
observations, count/missing-geometry count, total positive endpoint advance and
largest within-interval pre-append gap. At most five six-number tuples are kept
per sample, regardless of append density. Boundaries clear this summary just as
they clear amber; older observers still produce their available amber/purple,
with null richer geometry rather than invented values. See the
[collector format](../tools/diagnostic-collector/README.md#richer-refill-geometry-local-preparation-only).
This does not select a universal measurement phase, qualify evidence for control
or change the graph/estimator/controller.

Use requires a separately approved bundle deployment/reload **and** collector
handover; local preparation changes neither existing tabs nor their collectors.
Native Chromium/Firefox tests compare the added endpoints/clocks against
independent append/updateend observations. An isolated native-to-collector probe
also checks saved tuples and deliberately delays an append callback by 250ms.
Collector contracts cover asymmetric pre/post extrema, legacy/partial geometry,
2,000-observation bounded aggregation and boundary clearing. Evidence is under
`.amp/in/artifacts/refill-diagnostics-20261118/`.

The first richer candidate exposed an abort-qualification race in isolated
Firefox playback: `abort()` clears `updating` before queued abort/updateend
notifications arrive. The original wait can consequently return immediately;
the observer removed its invalidation listeners and reported extended coverage
before learning of the abort. A controlled 50ms event-delivery delay reproduces
this against the earlier bundle, including an independently observed native abort.

The corrected observer additionally records `updateend` and requires that it was
observed, with no error/abort and no still-updating buffer, before publishing.
All listeners are removed through the existing `finally`. The original append,
wait call, queue and error handling are unchanged. If that wait returns without
terminal evidence, the diagnostic observation is omitted: no extra wait, timer,
held value or inferred success is introduced. This favours missing evidence over
premature evidence; the collector cannot count all omitted native appends.
The corrected isolated candidate/evidence is under
`.amp/in/artifacts/dvr-refill-corrected-20261118/`; the rejected first package is
retained separately under `dvr-refill-prepared-20261118/`.

## DVR startup-reserve trial

On 10 November 2026, the trial was narrowly deployed to `m.4st.uk`: the main
vendor bundle and `stream-player.js`, with only their two script queries changed
in the existing live HTML. HTTPS downloads byte-matched the prepared files;
m's proxy list and t's HTML/vendor bundle were verified unchanged. No running
tab was reloaded. Existing tabs retain their loaded code until reloaded; the
rest of the repository, including accumulated listening time, was not deployed
at that point. On 13 November, Steve authorised the pending app changes on both
m and t: both then served the same cache-busted candidate, including this startup
trial, accumulated listening time and the reserve/rate tools below. All 47
compared app/server files on each site byte-matched the candidate. No personal
tab was reloaded, stream requested, service restarted or proxy routing changed.
Deployment manifest and pre-update backups are retained under
`.amp/in/artifacts/rate-trial-deploy-20261113/`.

That historical trial selected ten seconds only for the known DVR upstream
`88.208.218.19:9106/stream`, directly or wrapped in a proxy's `url` parameter;
other endpoints request three seconds.

The repository initial-startup request is ten seconds for every
station, regardless of endpoint, proxy or display name. The shared
`STREAM_STARTUP_BUFFER_SECONDS` value in `core.js` supplies the player option
and timed-fade startup allowance. This replaces the DVR-specific endpoint test.
A source burst already supplying ten seconds need not add a buffering wait;
otherwise playback waits for the missing audio. A usual 7.5-second burst might
need about another 2.5 seconds at real-time delivery, but network/decoder timing
and burst size can vary. This is a minimum readiness threshold, not an exact
reserve cap or an additional fixed ten-second delay.

A companion feedback fix re-shows Buffering when a replacement
decoder emits buffer events after initial playback removed the original toast.
Resumed playback or stop clears it; late callbacks from stopped/superseded players
cannot resurrect it or overwrite a newer connection's message. This uses the
existing library callbacks and does not add buffering waits or alter recovery.

After established programme playback, a native-MSE replacement uses a
two-second readiness minimum, both for app-managed recovery and internal
failed/PCM-match handoffs. The library captures the old native decoder's
threshold before construction changes the shared audio element, lowering it
only after programme time has advanced (not during the looping placeholder).
Subsequent replacements retain that shorter threshold. Initial buffering,
startup proxy fallback and a new user-selected station retain ten seconds.
Encoded-frame matching keeps the existing decoder and its reserve unchanged.
Neither minimum caps reserve: a source burst may supply substantially more.
No station classification, new handoff scheduling or retry-policy change is added.

A replacement can therefore acquire a control reference below five seconds.
The existing healthy-minute acquisition, five-minute entry persistence and
5s/10s threshold floors remain unchanged. Recovery can take hours to rebuild
ten seconds; successful completion promotes low references to ten seconds for
the subsequent 8–10s band. Learned correction is retained, but fresh buffering
does not earn observation support. Shorter waits do not guarantee gapless joins.
Startup/replacement can take longer; a source burst can fill the reserve faster
than real time. More reserve can bridge short delivery gaps but cannot guarantee
75 hours on one decoder or repair different/missing programme content.
The historical timed-fade feature estimated startup at three seconds.
The universal-startup implementation uses the shared ten-second allowance for
initial/repeated fade-in scheduling and the pre-fade delay. It remains a fixed
estimate, not a promise of exact audible start time.

The larger threshold requires the updated vendor cleanup patch, not only the app
wrapper. Deployment elsewhere or changes to existing listening sessions require
separate approval.

## Manual playback-rate control

The console API is `streamRateControl`, documented in the
[manual-rate guide](../tools/manual-stream-rate/README.md). Pitch preservation is
fixed off at startup; MediaSource, pitch capability and healthy native-MSE gates
remain, without browser-family/version restrictions. `arm()` accepts stopped or
healthy unit-rate playback and does not itself enable recovery. Exact m/p/t/f
hostnames automatically arm and enable reserve recovery with refinement on
supported healthy playback, initially at 0ppm; other hosts remain opt-in.

`correct(ppm)` adjusts the settled actual rate relatively; `compensate()` uses a
fresh absolute balance estimate. Both refuse overlapping corrections and begin
on the next one-second tick, within ±500ppm and nominal 4.9ppm/s slew. There is no
manual nudge queue, five-minute rate schedule, `auto()` or `rebuild()` API.
Same-station interruptions retain the last applied correction, not an unfinished
target. Healthy supported playback restores it. Station changes/reload discard
it; normal/disable releases it. No cross-station or persistent presets are added.

## Reserve-only rate recovery

A separately enabled `streamRateControl.recovery()` now captures the user's
settled manual baseline and independent first-healthy-minute medians for current
reserve and Reserve low. It uses no slope estimate: either measurement below
its own max(5s, S−2s, 0.75S) for five continuous minutes requests −500ppm total.
Thirty continuous seconds of usable low at or above its own max(10s, S) requests baseline
again. Current reserve can finish recovery only while low is unusable throughout
its own thirty-second qualification at or above max(10s, S); returning usable low cancels fallback.
Acquisition retains the measured reference. After successful completion,
each acquired current-source reference below 10s is
promoted to 10s, establishing the ordinary 8–10s band for later recoveries.
Higher, missing and obsolete-source references are unchanged. Diagnostics retain
the acquired median and acquisition time separately from the control reference.
Neither floor nor promotion adds an immediate trigger, forced restart or
additional refinement permission.
References and qualifying time are never shared. The existing slow slew and authority bound
apply. Explicit manual overrides suspend automatic startup for that loaded page.
See [test-site defaults](../tools/manual-stream-rate/README.md#current-local-test-site-defaults).
Collector 6 defaults to 12-hour MR reports with arrivals enabled, includes
controller evidence in MR exports and requests an extra MR+RS save after refinement.
Repository defaults do not change already loaded pages.

Reference and mode survive same-station pauses, retries, HTTP/decoder failures
and replacements; invalid or stale observations reset persistence. Visibility alone no longer suspends control: healthy hidden playback with advancing clocks and sample gaps no larger than 15 seconds can acquire, recover and refine. Missing reserve, non-advancing clocks and actual gaps still clear unfinished evidence. Rate callbacks retain their one-second slew-credit cap. Station
change/reload clears reference and ownership. Manual rate commands suspend
automatic ownership without rebasing S. No additional stream request, reconnect,
startup policy, visual control or collector format is introduced. Existing
bounded connection recovery remains responsible for unhealthy playback.

See the [recovery guide](../tools/manual-stream-rate/README.md#reserve-only-recovery)
for enable/suspend semantics, status/report evidence, reference rules and limits.
Tests use synthetic inputs and isolated local encoded streams, not personal
sessions. Local preparation is not deployment or live endurance acceptance.

## Feedback-path ownership and evidence invalidation

Connection recovery and reserve recovery address different problems on different
timescales. Baseline refinement is a third, slower path, enabled by automatic
m/p/t/f startup and opt-in elsewhere. It uses the shared four-hour amber estimate by default,
normalized to the normal learned baseline even during recovery, not the
superseded pre-entry ten-minute amber direction veto.

Every fifteen minutes fresh, settled evidence can request 200/100/50/25ppm
toward balance for residual magnitudes strictly above 300/150/75/25ppm. Both signs
use one scheduled learner, independently of reserve episodes. Qualification requires thirty
observed minutes, at least twenty-three supported minutes over a twenty-nine-minute
envelope in the last thirty minutes, recent advancing updates and at most 50ppm
spread. Only healthy settled-baseline playback can apply a change; active building,
recovery, ramps and pending reserve entry take precedence. Neither completion
learns or clears valid settling records. There is no provisional approval cache
or catch-up backlog. Rebuild displaces recovery, starts from the actual rate and
returns to baseline without restoring the displaced episode.
See the [refinement guide](../tools/manual-stream-rate/README.md#experimental-recovery-baseline-refinement)
for qualification and status. Learning is capped at 300ppm below the initial
baseline and −475ppm absolute, preserving 25ppm recovery headroom. Positive
adjustments remove slowdown only, stopping at normal speed. There is no reload
persistence; stability is not an accuracy guarantee.

An applied change starts cooldown when its baseline actually settles. Its residual
sets a frozen minimum of three hours above 75ppm, four above 25ppm, otherwise six;
a smaller later residual may extend it. Direction reversals require six hours.
Blocked checks do not renew cooldown. A supported daily bracket can hold ordinary
learning: 24-hour age, twenty supported hours, four per six-hour quarter, hourly
means beyond both ±25ppm and weighted mean within ±50ppm of the current baseline.
Hourly coverage needs 45 minutes, twenty in each half. Missing/held intervals earn
no support. Known baseline changes rebase nominal history; changed analysis identity
resets it. Re-evaluation releases a hold when these conditions cease, without
granting an adjustment. The patient 48-hour surplus safeguard shares the same
owner/cooldown but its stronger evidence can pass a cycle hold. Reserve safety
remains available. The guard does not protect the first day or identify every
longer cycle.

| Path | Responsibility | Action |
| --- | --- | --- |
| Connection recovery | Qualified stalls, dense short waits or bounded HTTP/network failures; low reserve alone is insufficient. | Reconnect or replace the failing decoder within the existing budgets. |
| Reserve recovery | Sustained low reserve during healthy, observable playback. | Temporarily slow consumption, then return to the captured nominal baseline. |
| Reserve building | Early building or persisted emergency deficit with building enabled. | Replace recovery, build reserve and return to the accepted baseline. |
| Experimental baseline refinement | A scheduled opportunity with learning enabled, fresh settled evidence and no competing reserve correction. | Apply one bounded bidirectional step, subject to cooldown and daily-cycle protection. |

**A faster intervention invalidates the slower path's unfinished evidence.** A
wait, reconnect or decoder replacement breaks reserve persistence; unhealthy or
unobserved time earns no entry/exit credit. Healthy resumption must establish
fresh persistence, rather than inherit time accumulated before the interruption.
This is distinct from confirmed slope history and settling support. Supported
same-station retries, owned decoder replacements and missing-data gaps can retain
those records while earning no support during unavailable/refill time. Resumption
requires validated native programme playback, sixty seconds of stable readiness,
the normal 180s confirmation hold and one newly confirmed minute. Candidate
observations during readiness overlap the analyser's first-minute exclusion.
The missing-input deadline is non-renewable (120s for unclassified gaps); repeated
interruptions discard candidate tails rather than extending it. History ages
through outages and expires after six real hours. Deliberate pause/stop, unowned
source changes and unexplained clocks/rates discard analysis support.
The refinement schedule and cooldown survive same-station interruptions, but
fresh exit persistence and learning evidence are always required.
Manual ownership, refinement opt-out, station changes and reload prevent learning.
Already loaded pages retain their own code until separately reloaded; this local
change does not alter them. Unknown evidence at a scheduled check means no
refinement; a later scheduled check requires its own qualification.
A reconnect-associated loss is not proof
of clock drift. Known controller ramps are normalized using actual media-clock
rate writes, and accepted sections have independent fitted levels. Outage/refill
data never enter the fit. Display controls cannot change the fixed amber
refinement source or its shared averaging cap. The tab-local console override is
documented in the rate-control guide; changing it invalidates unfinished
settling and guard evidence, not learned correction or reserve recovery.

Invalidating evidence does not mean discarding every accepted reference. The
recovery mode and last actually applied correction survive applicable
same-station pauses/retries/replacements; an unfinished rate target is not
treated as applied. Reserve reference S is
retained for the same native MSE buffer source, including seamless retries and
ordinary reserve steps. A new MSE blob source reacquires S from a fresh healthy
minute at the settled mode target, replacing it upward or downward. The old S
remains visible during acquisition but earns no timing credit. During active
recovery, max(10s, new S) becomes that channel's
completion target; completion still requires a fresh 30 seconds at/above it,
obeys the hybrid fallback rules and does not refine.
See the [rate-control reference contract](../tools/manual-stream-rate/README.md#reserve-only-recovery).
Pending observations and timing credit are cleared. Station changes and reloads clear ownership/reference,
and manual commands suspend automatic ownership as described above. Any future
learner needs its own explicit retention and requalification rules; persistence
or transfer of learned balance between playback paths is not implied here.

These are coordination boundaries, not additional restart triggers, retry
allowances or a new controller. Faster fault handling takes precedence while
playback is unhealthy; slower control resumes only from fresh qualified evidence.

## MP3 timing and long-session stalls

In Chromium 156, raw MP3 append boundaries lose fractions of a microsecond when
the browser derives the next start from the previous rounded end. Encoded and
decoded timestamps can consequently diverge over a long session. The existing
buffer cleanup can then remove audio the decoder still needs, leaving a frozen
clock despite incoming data and a growing buffer. More retained history would
postpone, rather than prevent, cumulative drift.

The sample-clock correction addresses that reproduced mechanism, not every
possible stall. A short synthetic test using the real shipped library and native
MSE reproduced the frozen clock with deliberately amplified rounding: the old
bundle stalled at 78.44 seconds, whereas the corrected bundle and the normal-
rounding control both advanced past 109 seconds. Buffer cleanup was unchanged.
The stress is artificial acceleration, not a measurement of production's drift
rate. A subsequent DVR run reached a media-clock age of 55h48m before reserve
exhaustion during reconnection replaced its decoder on 13 November. It did not
reach the original approximately 75-hour failure boundary, so real-stream
validation beyond that boundary remains outstanding.

Simply preferring the existing MP4 wrapper did not fix the rounding: its fragment
decode times reset to zero and sequence mode still inherits the rounded end.
That approach was discarded; the patch retains the existing raw MP3 path.

## Reproducibility and maintenance

`tools/patch-icecast-player.mjs` contains the readable replacement code and the
bundle-symbol explanations. It applies only to the exact pristine 1.17.13 bundle,
checks each replacement occurs once and verifies the generated checksum. Running
it again checks the result without rewriting it. No package download or webpack
build is required. Upgrading the library requires reviewing these changes against
the new upstream code; do not carry the string replacements forward blindly.

SHA-256 of the main bundle:

- Pristine: `56eebcf6564576a8fe312f0efbfcf08280d848131f615f5248e073dc021246dc`
- Retry/handoff-only version: `65e0f9685d3c5553be105ac06eda8c6d3197a06246a3c1a0442bffbf9f11f908`
- Sample-clock version: `88ee30a7b00056761ad6abcb90d50f90283dd2c4a95284c99efcedcf23bef352`
- Deployed three-second cleanup cap: `d0fb96f3b3494683489a99abf1229a16a2a2bad55aeb82c5db373fcb9d06fae7`
- One-second cleanup cap before CRC search: `fc2081233422b446265554a21be2886d966bf35cce278b8510417d933c4a5a17`
- Bounded CRC search before attribution: `dfdb130ba104cdfc64a61eca7f04076660fe1484789b8175ef2e80b7d0376cd8`
- Bounded CRC search with success attribution: `c0b5f8788e1caaa87ac83709062571cdf52dd43f92fbc3e52287379de9a3d1c0`
- Passive pre-append observer before richer geometry: `66084dccae0b3b95b84675d85408b62e54aef1db7a98b204590cf99fb3dcfa65`
- Richer observer before abort qualification (rejected candidate): `aa932a28904fd154768f3c04ae08017b16e83712ae22440da32fc498dc99f230`
- Richer observer with terminal-event qualification (before arrival capture): `5dc1349a008c73c12c4f27e0c388554097e6cecf5518635099404aeb59697847`
- Local passive-arrival observer: `b83ce13146e40b5d875cfc7400aea3cbc4db3aa77227f9f88d9f85ee27ed26f8`
- Startup-play cancellation: `2620b9ae849d4c9d228e0c6221d7cbd11713ba51001d1397653c327d77fdbc79`
- Pre-play recovery deadline guard: `406487b3e5abf6279fef47470758293e55f4167584a07b2fd2415fa11d92f55f`
- Three-second native reconnect minimum: `b1df0e785e29f597320d002830c42e1f2bf6a78030078c430aee99a4252c2a9f`
- Two-second native reconnect minimum: `3bbd124458d432d573b09c0704014a4b7ea6451729a74136256213ac901ada63`
- Endpoint-switch failure attribution: `dfccdd9f5115f9e45521664d87eed8895f36f872304becafb80fc669221eb9e9`
- Current local pending-switch cancellation: `63e7567e932b4a7140bd68f648a4a461737a7f9603455c8e7234e10ddb005118`

Verify with `node tools/patch-icecast-player.mjs --check`. To regenerate from a
separately preserved pristine bundle, put that file at its original vendor path
and run `node tools/patch-icecast-player.mjs`. The exact retry/handoff-only,
sample-clock, three-second-cap, one-second-cap, pre-attribution bounded-search,
attribution-only, pre-refill-observer, first richer-observer and startup-play
cancellation bundles, plus the three-second native reconnect version, are also
accepted as upgrade inputs. Existing copyright/license notices are retained. The obsolete
upstream source-map reference is removed; its map does not describe the modified
bundle. Local HTML retains the earlier cache tokens `d6ed388f20` for the vendor
and `ba41c7f0ca` for the recorder. Richer-diagnostics preparation deliberately does
not change HTML/cache tokens: any separately approved deployment must recompute
them from its exact runtime payload.

The DVR trial's runtime files are the modified main bundle, `stream-player.js`
and `player.html` with both new script queries. This is not permission to deploy.
All three files belong to the normal working-set test deployment; the script updates cache tokens. Follow [ROLLOUT.md](ROLLOUT.md) for ordinary deployment and the separate browser/collector handover. A deliberately selective operational fix or rollback must keep the vendor, wrapper and HTML references compatible; that is not a requirement to assemble a selective package or preserve deployed-file backups for ordinary test deployment.

## Regression coverage

`tests/stream-recovery.spec.js` runs against the shipped bundle in isolated
Chromium and Firefox processes, using only an ephemeral loopback server. Browser
requests outside that server are blocked. Synthetic MP3 fixtures exercise actual
decoding, PCM matching, MSE handoff, advancing media clocks and nonzero analyser
output; output gain is zero. No real stream or personal browser is involved.

The four cases cover delayed PCM handoff beyond the old deadline, late successful
play completion after stop, a real outage's timeout, and encoded-frame overlap
followed by another outage (checking stale-retry cancellation). The late-completion
case deliberately holds JS settlement of a genuinely successful native play
promise; this is a controlled scheduling regression, not proof that a particular
browser naturally schedules that race every time. Tests use a one-second retry
allowance to keep them short; prior isolated validation also exercised 30 seconds.
Firefox can complete the delayed handoff without the waiting event seen in
Chromium. WebKit is explicitly skipped here, not claimed as validated.

The DVR reserve cases use local synthetic audio even when the app is given the
real station address: browser routing rewrites those requests to loopback before
any network access. They check direct/two-proxy paths, different endpoints
with the same display label and a named station, ten-second CRC/PCM recovery,
and advancing decoded audio across multiple cleanup passes plus a six-second
delivery gap. Eight seconds of supplied audio must not start any of the app
cases; adding three more permits playback, with Buffering feedback while waiting.
These are short local regressions, not real-stream or 75-hour endurance evidence.

The later-CRC cases re-encode eight frames at the prefix or inside the old overlap.
They require the original decoder/timeline, no new wait, nonzero decoded output,
and byte-identical contiguous MP3 payload across all actual SourceBuffer appends.
The split-prefix case fails on the previous bundle in Chromium and Firefox.
Separate cases retain PCM fallback for a 750ms-delayed overlap or a prefix beyond
64 frames, and verify that stopping during a pending search cannot revive playback.
Actual-bundle boundary probes and non-repeating programme waveform captures are
under `.amp/in/artifacts/bounded-crc/`; these are local qualification evidence,
not extra permanent tests or real-station captures. The broader run excludes the
four pre-existing app-listening-time cases that still select obsolete Reserve
scale `4`; their stale selectors are unrelated to CRC searching and unchanged.

The attribution assertions check the exact skipped-prefix count for successful
batched, fragmented and mid-overlap recovery in both browsers, and absence for
ordinary CRC, PCM fallback and cancellation. Recorder tests cover bounded fields,
privacy and retention through event floods/reload; collector tests verify saved
RS markers, malformed counts and PCM/failure controls. An actual-bundle scratch
probe verifies that an anchor alone is unlabelled, delayed CRC success emits once,
a later mismatch emits no success, and the next reconnection clears attribution.
Attribution evidence is under `.amp/in/artifacts/crc-attribution/`.

The append-boundary regression supplies about 51 seconds of synthetic MP3 in
small writes, counts samples in the bytes actually appended (raw frames or MP4
sample tables), and compares their duration with native MSE's buffered end. The
allowed error is 10 microseconds, not a tolerance which grows with stream length.
On the old Chromium path it measured about 879 microseconds of drift and failed;
the corrected path passes. Firefox's existing wrapped-MP3 path also passes as an
unchanged control. The full-app PCM/encoded-frame reconnection cases additionally
check that listening time continues across both handoff paths.

### Passive arrival diagnostics — local preparation only

The existing study cannot explain whether a long native Waiting interval has
stopped receiving browser body chunks, stopped parsing frames, or stopped
appending them. Its amber/refill evidence is deliberately ineligible during
Waiting. The new opt-in arrival summaries do **not** change that qualification:
they are saved separately during Waiting as well as normal playback.

`playback-diagnostics.js` owns bounded numeric summaries for four physical fetch
requests and four MediaSource identities. `stream-player.js` observes the existing
body transform and attaches a numeric response identity. The reproducible vendor
patch passes that identity through existing parser reads, observes codec-frame
progress, and records append entry/return. Return is only verified success after
observed updateend without abort/error; an unqualified return stays unknown.
The earlier abort/event-delivery safeguard is preserved.

This does not independently drain a response, clone/tee a body, fetch a station,
change buffering/retry/rate policy, or add a timer. Enabled body-read observation
adds a promise settlement observer; disabled reads return their original promise.
These are browser-consumed chunks under normal backpressure, **not wire packet
arrivals**. An outstanding read helps distinguish missing next body data from
processing elsewhere; it cannot by itself distinguish station, proxy or network.
No payload, metadata text, URLs or blob strings enter the new summaries.

Collector version 5/schema 4 appends `arrival` after the existing 20 columns.
Capture is off unless a future session explicitly starts with `arrivals: true`.
Producer availability, capture/lane start times and eviction counts disclose
missing/partial history. See `tools/diagnostic-collector/README.md` for exact fields,
interpretation, file volume caveats and lifecycle. Stopping capture discards live
summaries; an old pending read cannot contaminate a subsequent capture.

The local changes comprise three runtime files (diagnostics, stream wrapper and
vendor main bundle) plus the separately installed collector. No HTML/cache token
has been changed for this preparation. Ordinary test deployment uses the current working set and the script's cache-busting step, as described in [ROLLOUT.md](ROLLOUT.md).
No running browser, collector or playback session acquires these local changes.

The native-Waiting integration test uses isolated Chromium and Firefox with only
synthetic loopback MP3/ICY. It checks body demand during starvation, saved arrival
evidence while trend evidence is ineligible, parsed frames and native append
progress on resumption, actual audio recovery, unchanged 1x rate, privacy and
capture shutdown. Firefox serialisation uses an in-memory directory double;
it does not claim Firefox supports the collector's real folder picker. Unit
contracts additionally cover bounded lanes, containing-range geometry, detached
snapshots, unchanged payload/EOF/rejection, disabled promise identity, and capture
restart isolation. Evidence lives under `.amp/in/artifacts/arrival-diagnostics-tests/`
and `.amp/in/artifacts/arrival-diagnostics-regression/`. These synthetic checks do
not establish the cause of Jungletrain's real roughly 30-second Waiting episodes.
Regeneration from the preserved pristine upstream commit also matches the local
vendor bundle byte for byte.

Run `npx playwright test tests/stream-recovery.spec.js --project=chromium
--project=firefox` (on one line), or the normal `npm run test:e2e` suite.
`tests/fixtures/recovery-128.mp3` and `recovery-160.mp3` encode the same synthetic
20-second signal at different bitrates. They are checked in so tests need no
encoder. Optional regeneration uses `python3 tools/generate-recovery-fixtures.py`
and the system `libmp3lame.so.0`; different encoder versions may change bytes.

Before the fix, Chromium reproduced the premature stop, late false PLAYING,
immediate outage timeout and stale-retry timeout. The patch addresses these
reproduced mechanisms; extended real-stream listening is still needed to assess
whether every observed field failure has been eliminated.
