# mix.4st.uk
website

For ordinary current-working-set test deployment to m, p, t or f, follow the [rollout guide](docs/ROLLOUT.md), which owns the procedure and the separate browser/collector handover.

## Playback requirements

The app's main playback requirements are:

1. Audio must be able to play for as long as the listener wants.
2. There should be as few audible interruptions as possible.
3. Any audible interruptions should be as short as possible.
4. The app should be able to restart a problematic stream faster than the user
   could restart it manually.

These are design requirements, not a claim that every stream or unlimited
playback duration has been verified. Reserve building, critical/emergency
rebuilding, recovery and bounded retries cooperate to protect playback across
different timescales. Their purpose is continuity, rather than perfect balance.

Refinement is an optimisation of inherent rate imbalance. Exact balance and the
fewest possible recoveries are desirable, but are not hard requirements. A
repeatable representative daily phase is not assumed to exist. Further
refinement optimisation is set aside unless a concrete playback problem
justifies revisiting it; the current bounded bidirectional strategy remains.
Deployment of the latest changes waits until the current endurance tests have
completed and still requires separate approval and a browser/collector handover.

## Stream recovery

This README describes repository behaviour, not the version currently served by
each site or loaded in each listening tab. Historical deployments and validation
are recorded separately in [STREAM-RECOVERY.md](docs/STREAM-RECOVERY.md).
Deployment does not update existing tabs or collectors; those require a separately
agreed handover. No deployment or session change accompanies these commits.

The vendored Icecast player includes a local retry/handoff fix. See
[STREAM-RECOVERY.md](docs/STREAM-RECOVERY.md) for its recovery policy,
reproducible patch, regression tests and runtime dependencies.

For controlled real-stream tests, player.opt9 has an isolated synthetic MP3
source at `https://t.4st.uk/test-radio/tone.mp3`, disabled between tests. Its
SSH-only tone/silence/hold controls and safety limits are documented in
[tools/test-radio/README.md](tools/test-radio/README.md). It uses the ordinary
Add stream path without app or live-proxy modifications.

## Console protection for endurance tests

After setting up playback and cancelling any active timed fade, enable a
tab-local playback lock from the console:

```js copy Copy Endurance Protection
enduranceProtection.enable()
enduranceProtection.status()
// Deliberately unlock before changing playback:
enduranceProtection.disable()
```

The protected tab shows a persistent amber banner and a background tint.
App pause/resume/stop, Play Now, station/mix/history playback, queue navigation
and scheduled playback fades are blocked before changing selection or playback.
Pending station resolution also rechecks protection before switching players.
Automatic stream reconnection, rate control, sampling and diagnostics continue;
graph controls, volume controls, browsing and non-playing list edits remain usable.
Protection never mutes audio or changes volume, and enabling during an active
timed fade is refused rather than silently cancelling or finishing that fade.

Protection is off by default, is not stored or shared with other tabs, and is
lost on reload. It does not intercept browser-owned media controls, tab closure,
reload, crashes, suspension or direct low-level console calls. Enable only once
the intended playback is established, not during a playback transition. Loaded
test tabs do not acquire this feature without a separately agreed reload.

## Stream startup feedback

Startup feedback keeps **Connecting to stream…** visible during preset
resolution and connection, then shows **Buffering…** when the player reports
buffering. It stays until the native programme clock advances, or is cleared by
pause, stop, source replacement or terminal player stop; a library Playing
callback or startup placeholder alone cannot clear it. Programme interruptions
show **Playback issues detected…**, replaced by **Reconnecting…** only when
recovery begins, then **Buffering…** as appropriate. Recovery paths share an
episode-onset two-minute outer budget; see [the recovery policy](docs/STREAM-RECOVERY.md#poor-playback-recovery-and-shared-deadline).
Unavailable presets receive the existing failure toast. Obsolete resolution
results and old player callbacks cannot take over newer startup feedback. This is informational only: startup thresholds,
playback rates, reserve targets and retry policy are unchanged by that feedback.

Every station requests a ten-second startup
buffer, replacing the DVR-only ten-second / other-stations three-second split.
After established playback, replacement decoders use a two-second minimum;
startup proxy fallback and a newly selected station still use ten seconds.
Neither minimum caps reserve or refills an already-playing decoder. Startup
bursts can satisfy either immediately; otherwise the Buffering message stays
while the missing audio arrives. A local feedback fix also restores that message
when an internal replacement decoder buffers, and clears it on resumed playback
or stop without letting superseded players overwrite newer connection feedback.
Timed fades use the same ten-second startup
allowance. See [startup reserve details](docs/STREAM-RECOVERY.md#dvr-startup-reserve-trial).

The opt-in [startup reserve survey](tools/startup-survey/README.md) compares
alternative thresholds in disposable pages. Its default command prints a local
plan only; live attempts require separate approval and never attach to listeners.

## Live listening time

The live timer accumulates media-clock progress for the loaded station, retaining
the total across pauses, reconnections and decoder handoffs. Paused/stalled time
and the library's silent startup placeholder do not count; mute does not stop it.
Different stations, leaving live playback and page reloads start a new session.
There is no persistence or per-station history. Long sessions display days.

Click/tap the elapsed time, or focus it and press Enter, to confirm a reset
without interrupting playback. Space still toggles Play/Pause with the timer
focused; inside confirmation it activates the focused dialog button instead.
Cancel preserves the total. A station change while
confirmation is open cannot reset the new station. The hover hint retains the
stream URL; Help explains the rules and What's New announces the feature.

The total is approximate, not evidence of uninterrupted audio. Source changes,
seeks and clock resets establish a new sampling baseline without resetting the
total. Large forward jumps are rejected against elapsed wall time; small amounts
around timeline boundaries may be lost. Playback/retry policy and the underlying
media clock used by diagnostics are unchanged. Tests cover controlled long
durations and full-app reconnections with real local MP3/ICY decoding in Chromium
and Firefox; this is not a claim of weeks-long endurance testing.

## Forward reserve visualiser

Choose **Reserve** in the visualiser mode bar (with visualisation enabled).
One shared-timeline plot shows native MSE forward reserve on the left seconds
axis and the audio element's playback rate on the right ppm axis relative to 1×.
Negative ppm slows playback. There is no separate target trace;
rate-control targets and ramp behaviour are unchanged.
This passive view never arms the trial, changes playback or closes the loop.

A pink **Remaining correction** trace records the
fresh estimated additional correction every five seconds on the shared ppm axis,
including during reserve recovery, normalized relative to the normal baseline.
Unavailable estimates still leave gaps; earlier points remain visible and
contribute to ppm scaling when in view. The checkbox choice is retained, and the
Remaining correction headline stays visible with its normal fresh/previous indication.
It is not the absolute balance target. Collection continues with the panel or
trace hidden; unavailable/relearning periods leave gaps instead of plotting the
remembered previous readout. Display and refinement share a growing four-hour
estimate; there is no separate Trend window control. Earlier estimates are not
rewritten. History shares the existing age/count bounds and station/reload reset.
For extended testing, `reserveView.averagingHours()` reads the shared window;
`reserveView.averagingHours(6)` changes it for this tab (numeric 2, 3, 4 or 6).
Reload restores four hours. Increasing cannot recover discarded history.
A change clears unfinished refinement settling/approval, not learned correction,
reserve references or recovery. Saved graph points keep their original window;
the slope traces break at changes rather than joining unlike estimates.
Dashed blue **Rate imbalance** records the same
estimate's absolute balance target relative to 1×, independently of applied
correction. For example, −200ppm imbalance with a −100ppm learned baseline
leaves −100ppm Remaining correction. It remains valid during recovery and
shares correction history's gaps, provenance and retention; cursor inspection
shows its value. Neither trace changes analysis or control.
Four colour-matched checkboxes independently show/hide Reserve low,
element rate, remaining correction and
rate imbalance.
All default visible; choices last until reload and change drawing and the ppm
axis range, not collection, estimation or playback. Waiting/reset markers stay visible.

Displayed/manual estimates fit one normalized slope
with a separate level for each accepted section, using only amber Reserve low
(no current-reserve or missing-input fallback). Confirmed level-only
steps and known controller rate changes preserve mature history rather than
restarting averaging. Actual rate writes, including ramps, are normalized using
the media clock; free section levels avoid accumulated step-height error.

A **180-second receipt hold** and dependency
barrier allow bounded returning-dip confirmation before the existing two-sided
median/MAD detector quarantines ±30s around real/ambiguous edges. Confirmed
negative excursions returning within thirty seconds, with matching one-minute
flanks, are omitted without inventing samples. The estimator fits accepted
observations directly, without display averaging. Supported same-station retries
and owned buffer resets now retain confirmed history with independent levels and clock origins.
Successive owned buffer replacements also retain it when a failed replacement
has not yet selected its MSE backend; an empty backend outside an existing
automatic replacement gap does not qualify. Each attempt restarts readiness
without renewing the gap's original start or counting downtime as observations.
Missing-input gaps retain evidence provisionally for at most 120s, without
renewing that deadline on repeated samples. Validated resumption, a 60s named-event
quarantine, normal lookahead and one newly confirmed minute are required before
reuse. No outage/refill samples or made-up gap data enter the fit. Deliberate
pause/stop, unowned source changes and unexplained clock/rate faults still clear it.
History ages during outages and expires after four real hours by default. Small/noisy
discontinuities can be missed; patient averaging can lag a genuine slope change.
At least ten minutes of within-section support are required from a fresh start.
The shared estimate caps retained history at the selected averaging window. Reserve low collection
continues while hidden; graph controls do not change the estimate.

Refinement checks every fifteen minutes independently of reserve recovery and
building. It acts only during healthy, advancing playback at the accepted settled
baseline, with no active reserve correction, ramp or pending reserve entry.
Both directions use the shared amber estimate and the same qualification:
thirty observed minutes, twenty-three supported minutes across a twenty-nine-minute
envelope in the last thirty minutes and at most 50ppm spread. Remaining correction
strictly beyond ±300/150/75/25ppm requests 200/100/50/25ppm toward balance, within
the existing slowdown authority and normal-speed ceiling. Completion never learns;
there is no provisional approval cache. Rebuild replaces an active recovery and
returns to baseline without resurrecting the displaced episode.

After an accepted change settles, the residual fixes a minimum cooldown:
three hours above 75ppm, four above 25ppm, otherwise six. Smaller later residuals
can lengthen it; reversals always require six hours. Failed checks do not reset it.
A supported 24-hour guard holds ordinary refinement when hourly means bracket
both sides of balance beyond ±25ppm and their weighted mean is within ±50ppm.
It requires twenty supported hours, four per six-hour quarter, and qualified
half-hour coverage; missing or held estimates earn no support. Nominal history
survives known baseline changes and is compared with the new baseline. Changed
analysis identity discards it. This accepts modest drift rather than chasing a
daily cycle, but cannot protect the first day or reliably identify a 48-hour cycle.
Existing reserve thresholds, slew, learning limits and evidence safeguards remain.

With refinement permission, a patient surplus safeguard can release existing
slowdown, never accelerate beyond normal speed. It checks at eligible scheduled
opportunities, at most hourly after 48 hours,
requiring 42 supported hours (20 in each half), mean Remaining correction above
+5ppm and fresh Reserve low above 300s. It releases half the positive mean,
rounded down to 25ppm steps, with a 25–200ppm request and a cap at normal speed.
Gaps earn no support; baseline/evidence identity changes discard old qualification.
Each release uses the existing slew and starts a fresh 48-hour qualification
after settling. Reserve references, initial baseline and ordinary recovery are
retained. This is not a 300s reserve target or protection against every possible
source of growth. It shares ordinary refinement's owner, cooldown and reversal
protection; its stronger evidence may pass a daily-cycle hold. One opportunity
applies at most one change, preferring a qualified ordinary decision.
Status and diagnostic exports record support and decisions.
See the [rate-control guide](tools/manual-stream-rate/README.md).

The separate [minimum-reserve experiment](tools/minimum-reserve/README.md)
observes uncompensated DVR playback in a disposable page, with automatic rate
control disabled there. Its default command only prints a plan; live execution
requires separate approval and does not use an endurance session.

Choose a 15-minute, 1-hour, 2-hour, 3-hour, 6-hour, 12-hour, **1d, 2d, 3d, 5d or 7d** history
and a **0–3s, 0–6s, 0–9s, 0–12s, 0–24s, 0–36s, 0–48s or Auto** reserve scale (default Auto).
The **◓ Top half** icon button shows the upper half of the
selected reserve range (for example 18–36s), doubling vertical resolution without
changing the ppm axis, sampling, readouts, estimates or playback. It defaults off,
uses the shared icon-button highlight when selected and exposes its next action
on hover (Show top half / Show full reserve scale). Enter and Space also toggle it.
Auto continues to choose its upper limit from the visible data. Below-range
reserve is hidden with a clipping notice, not flattened at the bottom; switching
Top half off reveals it again. Waiting and reset markers remain visible.
Boundary clipping preserves the visible part
of a trace crossing either scale edge, rather than dropping the whole connecting
line. Both reserve traces are cropped to the plot; out-of-range values are not
flattened onto its edges. Missing data, source/reset boundaries and interruptions
still break the line; the rate trace and all measurements are unchanged.
Display ranges do not change the shared estimate or rate control.
Both axes share six horizontal intervals; Auto
rounds up in six-second increments. **Rate scale**
selects a fixed ±150, ±300, ±600 or ±900ppm range around zero, or **Auto** (default).
Auto uses only visible element-rate/correction/imbalance traces in the displayed
history and spans ±300, ±600 or at most ±900ppm (±300 when all three are hidden).
Fixed scales stay selected across recovery, visibility and History changes;
choices last until reload and do not change collection, estimates or playback. Out-of-range
portions are clipped with a notice; original values remain available in readouts
and cursor inspection. These are display scales, not actuator limits. Fixed scales
flag clipping and show the window's maximum. The graph
hides above-scale portions of both reserve traces instead of
flattening them at the top; wider scales reveal the retained values, without
changing sampling, estimates or rate control. Hover, tap or focus the chart and
use Left/Right to inspect all traces at the same recorded time. Fewer timeline
labels are shown at narrow widths to avoid overlap.
The cursor readout uses short `low` and
`rate` labels, leaving append counts in the information popup. The cursor readout
keeps two fixed lines; event details instead appear in a floating popup near the
marker on hover, tap or graph-arrow inspection, without moving the app. The
selected event and popup position stay latched while Latest scrolls or the cursor
crosses ordinary data; pointing near another event switches the selection.
Leaving the graph and popup, Escape or tapping outside dismisses it. Tab from the
graph accesses longer popup text, which scrolls within the viewport.

**Waiting and buffer-reset markers:** quiet shaded
bands show observed native `waiting` → `playing` intervals after playback has
begun; outlined diamonds mark native `emptied` events, labelled **Buffer reset**.
Neither proves an audible dropout or a particular internal decoder change.
A wait can span a reset. Hover/tap near a marker or use the cursor's arrow keys
for local event times, waiting duration and its outcome (resumed, ongoing,
paused, seek or termination). Very short waits remain visible; crowded bands
and same-column reset symbols merge visually, not in the event record. Zoom
in for individual events. Pauses/seeks/terminal events end pending waits without
claiming recovery; station changes clear history and initial loading is not
marked. No events are inferred from low reserve, sampling gaps or retries.
Markers retain the same seven-day/sample window, bounded to 2,000 events;
if that count cap drops events, the graph status discloses the omission.
Existing traces, discontinuity breaks, estimator and playback are unchanged.

The top row groups Half/Full with Reserve scale on the left, History between
the scale controls, and Rate scale with Info on the right, including when wrapped.
The **ⓘ**
button opens fit details and explanations without using permanent panel height;
click/tap or keyboard activation opens it, and Close, Escape or clicking outside
closes it. Current values and clipping/availability warnings remain visible.
The displayed estimates and automatic refinement use growing confirmed history
capped at four hours by default; History changes only the plotted timespan. Reserve slope
is shown in seconds/hour. The main **Remaining correction** readout shows the estimated
additional rate change from the normal learned baseline while recovery is enabled
(otherwise the fitted element rate), approaching zero when
compensation balances depletion. The **ⓘ** details retain the absolute **Balance
target** relative to 1×. For example, −200ppm applied with a −217.8ppm balance
target leaves −17.8ppm remaining. Negative remaining correction means slower,
positive means faster; neither estimate adds a reserve-rebuilding margin.
The actuator's absolute `nominalRate` contract is unchanged. Locally, estimation
requires at least ten minutes of confirmed within-section support, not four hours
of waiting. A joint slope with independent section levels retains history through
confirmed steps and known rate ramps without deriving slope from step amplitudes.
Supported automatic same-station interruptions retain confirmed history only
after validated resumption; unavailable/refill data earn no fitted support.
Deliberate pause/stop, seeks, unsupported source changes and unexplained
clocks/rates invalidate analysis. Visibility alone is not a boundary.
Freshness and current source/rate/readiness are rechecked on every
console estimate request.

While a fresh estimate is unavailable, the last
shown slope and remaining correction stay dimmed with a **(previous)** label.
They retain the original measurement rate, rather than being rebased after a
correction. Hover either value, or open ⓘ, for its age and original element rate.
A fresh fit replaces them automatically; changing station clears
the remembered display. This is display memory only: the estimator remains
unavailable during qualification and rate control cannot use the retained value.

The nominal rate is the current element rate multiplied by the ratio of observed
supply-clock slope to media-clock slope (supply = media progress + reserve).
For example, at .99985×, losing .432s/hour with media progress at .99985s/s
suggests .99973×. This assumes locally linear rate actuation and similar future
supply, not a measured producer clock or a guarantee of zero drift. The information
panel gives clean duration, observation count and confirmation delay, not a statistical
confidence claim: burst timing, missed edges, changing supply and browser clocks can
still bias the result. The view itself never acts.
See [manual rate control](tools/manual-stream-rate/README.md) for explicit console
inspection and immediate manual corrections with ±500ppm bounds and gentle
ramps. `correct(ppm)` adjusts the settled correction
relatively; `compensate()` uses a fresh estimate as an absolute target. Both
refuse overlapping ramps. Nudge-size controls, slower/faster, auto/rebuild and
cancel are removed, including all five-minute rate-control scheduling.
A reserve-recovery controller
captures the settled baseline and a healthy startup-minute reserve
reference for each measurement. Five minutes below max(5s, S−2s, 0.75S) targets
−500ppm total; 30 seconds at/above max(10s, S) permits returning to that baseline
through the hybrid low/fallback rules described below. Measured references are
not clamped at acquisition. After successful recovery, valid references below
10s are promoted to 10s, establishing an 8–10s band for later recoveries; original
measurements remain in diagnostics. `streamRateControl.recovery()` enables it;
arming/manual correction alone does not. Exact m/p/t/f hostnames automatically
enable recovery with refinement and 60/50-second reserve building on supported
healthy playback, initially at 0ppm. The building preference and custom thresholds
persist per site, including explicit opt-out; attempts and learning do not.
Configuration can be saved before playback without arming or changing the rate.
Production and other hosts remain opt-in. Ordinary recovery does not use the slope estimator,
change connection recovery or persist settings. See the manual-rate guide for
reference retention, manual override and suspension semantics.
Pitch preservation is fixed off at app startup. Manual arming accepts stopped
or healthy unit-rate native-MSE playback without a browser-family/version gate;
media capability/safety checks remain. The console API is `streamRateControl`,
without an alias for the former trial name. The separate diagnostic collector
must be reinstalled after reload. Existing pages retain their loaded behaviour
until a separately approved deployment and handover.

Sampling continues every five seconds regardless of the selected visualisation.
The local update adds **5d** and **7d** History ranges and retains up to
**seven days / 126,000 observations** in memory (120,960 periodic samples over
168 hours at the normal five-second cadence, with
headroom for event observations). The count bound can shorten retained history
under an event flood. There is no persistence, export, RS import or extra network
request; keeping the page open is sufficient to accumulate the longer history.
Back/forward buttons
move by half the selected History span, plus **Latest** to resume following.
Browsing holds a fixed historical window while sampling continues. Changing
History while browsing zooms around the window's centre; in Latest mode it keeps
the right edge at now. The readouts above the graph and the shared
estimate remain live. Navigation stops at the oldest retained sample; expiry or a
larger span can shift the window to fit available history. Reaching now resumes
Latest mode.
Station changes return to Latest. Cursor inspection shows the observation's
local date and clock time (including seconds and timezone), alongside its age
relative to now. Each observation retains its recorded wall-clock timestamp even
if the system clock is subsequently corrected; history positioning and relative
ages still use the monotonic clock. Timeline labels remain relative to now.

Display compression preserves each trace's extrema. Native waits and pauses break traces; sampling
gaps over 15 seconds, decoder changes and clock jumps are not joined. Background
throttling can leave gaps, not reconstructed data. Station changes, leaving stream
mode and reloads clear history; proxy changes for the same upstream retain it.
Reserve means the buffered range containing the playhead, not a later disconnected
range or total end-to-end latency. Missing reserve and non-MSE backends show **—**,
not zero. A five-second observation can miss a shorter minimum or audible gap;
this view supplements rather than replaces the endurance diagnostics.

An amber dashed **Reserve low** trace records contiguous headroom.
The native-MSE append path records it
immediately before each actual append, then accepts it only after successful
completion extends that coverage. Each five-second window shows the minimum
verified pre-append reading, not the last/fullest append in a burst. No new
qualifying append means **—** and a trace gap, never a repeated held value.
The information popup gives observation count, age and largest completion-callback
interval; seeks, waits, source/rate changes and stale completions invalidate pending
readings. This is a consistently phased observation, not the browser's exact
internal trough. Current reserve remains an independent numerical readout and
hybrid recovery entry guard/completion fallback, not a plotted trace or
alternative estimate source. Routine recovery thresholds use fresh Reserve low,
with independently acquired references and persistence; current-only completion
requires thirty continuous seconds while low is unusable. Returning usable low
cancels fallback credit. Neither graph settings nor slope estimates control
these reserve-level thresholds.
Reserve low is the sole estimator and refinement source; missing low observations
leave gaps. See
[implementation and validation](docs/STREAM-RECOVERY.md#passive-pre-append-reserve-comparison).

## Sparse rate observations

On HTTPS player sites under `.4st.uk`, the existing automatic-reporting choice
also permits one small observation after twelve active hours of same-station
native MSE playback, once the shared estimate is fresh and available. Pauses,
stalls, non-advancing clocks and sampling gaps over fifteen seconds earn no time;
automatic retries keep accumulated time. A station change or reload starts again.
Collection reuses the reserve sampler's row and estimate; no extra timer or fit.

Reports contain schema/asset versions, active seconds, Reserve low/current reserve
(0.1s), normal baseline/actual correction and absolute imbalance (whole ppm),
recovery mode, averaging cap and observed support minutes. They omit station
URLs/fingerprints, session IDs, nicknames, UA and diagnostics. After the baseline,
new Reserve low >200s or absolute imbalance >100ppm conditions need thirty
minutes of fresh supporting samples. The baseline counts any current outlier as
already reported. An unchanged outlier does not repeat; departures and fresh
re-entry can qualify again, subject to twelve hours since the latest attempt and
two attempts per UTC day per tab, including retries. A network failure or HTTP
5xx permits one retry of the identical observation after thirty minutes, only
while playback progresses and no later than two hours after the original attempt.
This retry alone bypasses twelve-hour spacing; other HTTP responses do not retry.
Pending retries stay in memory and are discarded on station change, reload or
reporting opt-out. Requests never overlap. A lost response can cause a duplicate;
delivery remains best-effort, without cookies or referrers.
This is a long-session sample, not a population survey or playback guarantee.

`rate-observation.php` accepts only the bounded numeric schema (2 KiB maximum),
adds receipt time and does not store IPs or send mail. It writes to the private
sibling `../rate-observations-<12-character SHA-256 prefix of the app directory>/`,
mode 0700 with 0600 daily JSONL files, capped at 1 MiB/day. Valid arrivals prune
days older than today plus six preceding UTC days; no scheduled purge is installed.
Before deployment, verify PHP can write that sibling and that no other vhost or
alias serves it. The endpoint refuses storage under the configured document root
and returns 503 on unwritable/full storage. No public viewer or new provisioning
is included. Hosting access logs can still retain IPs/headers independently.

Focused checks: `node --test tools/rate-observation.test.mjs`. Endpoint checks
require PHP CLI (`PHP_BINARY=/path/to/php` if not on PATH); they run a disposable
loopback server, never a listening session or a deployed endpoint.

## Playback diagnostics

Open **Settings → Playback diagnostics / Report an issue**, or **Help → Report an Issue**.
The dialog links to the public [reporting and privacy guide](reporting.html) in a
new tab, keeping the controls brief without navigating away from playback.
Errors are captured before recovery, with a bounded history of playback events and
five-second state samples. Thirty seconds without media-clock progress, or sixty
seconds of apparently silent input while the clock advances, also saves a snapshot.
These checks do not restart or otherwise change playback; genuine station silence can
therefore appear as a suspected silent-audio problem.

Qualifying silence episodes retain the first silent
probe time, last observation, elapsed milliseconds and either the first observed
return of sound or an explicit ongoing/observation-ended outcome. Timing is
sampled approximately every five seconds, not an exact audio-boundary measurement.
Pause, mute, missing measurements, a sampling gap, decoder reset, station change
or reload ends observation without claiming recovery or counting unobserved time.
Reload/unload persistence is best-effort: the last unsaved observations can be lost,
so a restored episode uses its last saved observation as a lower bound.
Each incident retains its first qualifying episode and up to five latest ones;
old reports without these optional fields remain readable. Automatic reports add
only the latest episode's elapsed duration and outcome, not its timestamps or
history. The initial email normally says ongoing; later diagnostic exports retain
recovery timing. Recovery does not send another email or bypass the cooldown.
Deploy the matching report.php validator with report.js so the new optional
compact field is accepted; the validator still accepts older clients.

Saved problems survive pause/resume, station changes and reloads in the same tab.
The recorder retains the first failed playback attempt and up to five recent ones,
including each attempt's first error, distinct error counts and any HTTP failure
status observed by the stream fetch path. Late callbacks retain their original
attempt identity. Repetitive seek events are grouped, and a compact station/control
timeline preserves the beginning and latest steps of a recovery attempt. The
stream library's looping silent startup clip does not count as playback progress.
Browser-saved evidence expires after 24 hours, or can be removed with **Clear saved
data**. Storage is optional: if session storage is unavailable, capture still works
in memory. Exports are capped at 128 KiB and include up to 60 recent events. Under
size pressure, rate-control events older than the newest 32 are trimmed first,
then frozen fault-event histories before the recent timeline. The protected
rate-control tail shrinks only as a last resort through the existing size budget.
Trimming removes routine rate-ramp updates before decision events, retaining
chronological order among the remaining events.
Within `rateControl`, `controllerDiscardedEvents` counts prior controller-history
loss, `exportDiscardedEvents` counts export-only omissions, and
`protectedTailDiscardedEvents` identifies loss from the protected tail.
`discardedEvents` remains their controller-plus-export total for compatibility;
event order, timestamps, current status and `timeOrigin` are retained, and
the first and primary failure snapshots are preserved. A sustained problem
takes precedence over routine retry errors within its own playback attempt, not
over failures on another station. Capturing HTTP status adds no network requests.

Stream startup timings record the first occurrence of each stage: stopping the
previous player, starting the new player, requesting the stream, receiving headers,
passing the first response bytes to the reader, receiving parsed audio, buffering
and actual playback. A retry is also marked. Timings are milliseconds since that
attempt was selected, not evidence that every retry reached the same stage. The
first startup and up to five recent startups are retained, including across reloads
after a fault. Completed same-origin Icecast player script loads include their
start time, duration and transfer size to help distinguish network waits from
optional player-module loading. These observations reuse existing requests; no
audio or response body is retained, and playback/retry policy is unchanged.

A separate timeline retains up to 48 recent library/media transitions and stream
fetch stages, including repeated reconnections hours after startup. It records
library state, playback method, player-instance identity, stops, retry timeouts
and playback errors even when the library suppresses its ordinary error callback.
Synchronisation warnings retain only the matching method (encoded frames or
decoded audio) and any confidence percentage, never their raw messages. State
event names identify the new state; the library's state getter still reports the
previous state during that event. Five-second samples do not displace this timeline.
When a retry escalates into a sustained problem, up to 24 relevant transitions
are frozen alongside it, while the original first error remains preserved. This
evidence survives reloads after a fault. The same 128 KiB export limit applies;
under size pressure, older transition entries may also be trimmed.

Use **Copy diagnostics** (with a selectable-text fallback), or check **Include
diagnostics with this report** before sending an issue. Both sharing options can
be reviewed first. **Automatically send minimal persistent-fault reports** is a
separate preference, on by default. Uncheck it to opt out for this browser profile
and site; an existing explicit choice is preserved. Automatic attempts are limited to
one per hour, including failed attempts; short recovered errors are not uploaded
automatically. The existing server limit of three reports per IP per hour applies
to manual and automatic reports combined. Failures leave the local data intact.

Automatic reports use a separate, server-validated allowlist: fault type (stall,
suspected silence or exhausted decoder restarts), browser family/major version,
app asset versions, observed HTTP failure codes and compact playback state at detection
and sending (mode, pause/mute, connectivity/visibility, media/context/library state,
playback method, rounded remaining buffer and suspected input silence). They omit
nicknames, contact details, full user agents, URLs, audio, track metadata, playback
positions and listening/event timelines. Correlation uses two additional fields:

- A SHA-256 stream fingerprint of the recorder's bounded upstream origin/path,
  not the proxy address. Credentials, queries and fragments are excluded. It is
  null for non-stream sources or unavailable hashing. Query-selected variants
  can therefore group together; aliases for the same stream can remain separate.
  This is not encryption: known station addresses can be matched to fingerprints.
- A cryptographically random 128-bit page-session ID, held only in memory. It
  links fault reports across reconnections/station changes in that page, but is
  replaced on reload/new pages and is never saved to browser storage. Distinct
  IDs count page sessions, not unique people, devices or IPs.

The report log and email omit IPs too;
the server still sees IPs for the existing rate limiter (whose filenames contain
an IP hash), and ordinary hosting access logs may retain connection information.
Automatic requests omit cookies and referrers. This is data minimisation and
temporary session correlation, not a guarantee of anonymity. The pre-existing
nickname-based usage beacon is separate and unchanged by this reporting setting.
Old detailed automatic uploads are rejected; deploy the endpoint before or with
the updated client. The local recorder and manual attachment remain unchanged.

Detailed manual diagnostics contain playback/buffer/context/gain state, input level (not audio),
timestamps, browser information and asset versions. Stream/proxy server names and
paths are included, but URL credentials, query strings and fragments are removed;
local-file and blob URLs are reduced to their scheme. Track metadata, console
messages and audio samples are not saved. Server paths can still identify a private
stream, so review the data before sharing. Manual reports include the usual
nickname/browser information and connection IP. Both report types use the existing
`report.php` endpoint and are
stored in the private report log and emailed to the site operator. Submitted reports
have no built-in expiry and are not removed by clearing local data or disabling
automatic sending. The endpoint accepts up to 192 KiB of diagnostics in a 256 KiB
request body, allowing headroom around the browser's export limit.

## Automated Playback Basics Tests

This repository includes Playwright end-to-end tests for core player behavior.

Run the suite with:

```bash
npm run test:e2e
```

On Linux, Playwright creates a temporary virtual audio output and routes only
its test browsers there, so generated tones and sweeps are inaudible. Real
decoding and audio-level assertions remain enabled; existing music sessions,
volumes and the default output are unchanged. This requires `pactl` and a running
PulseAudio/PipeWire audio server. Setup fails rather than falling back to speakers
if that output cannot be created, and removes it when the run finishes. This also
applies to direct `npx playwright test` runs.

Quick/full verification commands:

```bash
npm run verify:quick
npm run test:unit
npm run verify:full
npm run verify:sensitivity
```

`test:unit` runs the offline reserve-estimator and rate-controller tests without
launching browsers. `verify:full` and `verify:sensitivity` retain the full local
Chromium/Firefox suites for explicit use; hooks do not run them automatically.

Full compatibility commands (Chromium + Firefox + WebKit + iPhone WebKit;
WebKit requires the CI runner's system libraries):

```bash
npm run verify:full:ci
npm run verify:sensitivity:ci
```

The focused desktop WebKit check is `npm run test:e2e:webkit-smoke`. It reuses
three existing Reserve tests for popup/keyboard dismissal, retained event
inspection and compact controls; it does not replace the full compatibility
suite or change its assertions.

What is covered:

1. DJ mix playback starts and `currentTime` increases while playing.
2. Live stream playback path is exercised (`playStream`), including pause/resume UI states (`LIVE` / `PAUSED`).
3. A second E2E tier uses real browser media decode with controlled local test endpoints for both mix and stream playback.
4. Sensitivity checks inject controlled playback faults at runtime and verify that core invariants fail (proving tests can detect regressions).

Notes:

1. Tests run against `player.html` via `tools/test-server.js`.
2. Browser media and audio context are mocked in the tests for deterministic, low-flake checks.
3. Local real-media endpoints are available at `/__test__/mix.wav` and `/__test__/stream.wav` for integration-level playback checks.
4. Playwright projects run on Chromium, Firefox, WebKit, and an iPhone-emulated WebKit profile.

## Recommended Workflow Gates

1. Install local hooks once per clone: `npm run hooks:install`.
2. Both `pre-commit` and `pre-push` run `npm run verify:quick` (lint only). Run relevant tests during development rather than repeating the entire browser suite at upload time.
3. For pull requests and pushes to `main`, [Verify](.github/workflows/verify.yml) runs lint and offline estimator/controller tests once, full Chromium and Firefox suites (including sensitivity checks) in independent parallel jobs, and the three-test desktop WebKit smoke check.
4. For the full compatibility matrix, open GitHub **Actions → Verify → Run workflow** and select the branch. A manual run executes the full main and sensitivity suites on all four existing browser projects, including desktop WebKit and iPhone-emulated WebKit. All existing tests remain available; comprehensive secondary-browser checks are less frequent, not removed.
5. Newer runs cancel superseded runs for the same branch or pull request. Manual compatibility runs have a separate concurrency group, so an ordinary push does not cancel one. Let CI finish unattended and use its result rather than repeatedly polling or rerunning it.
6. `./tools/deploy.sh` now enforces checks before deploy: test targets run quick checks, production runs full checks.
   Use `./tools/deploy.sh all-test` for m → t → p → f in one run; it stops at the first failed transfer. Production and NameCrane are excluded. See [ROLLOUT.md](docs/ROLLOUT.md).
7. Emergency bypass for deploy checks is available with `SKIP_DEPLOY_CHECKS=1 ./tools/deploy.sh <target>`.

## Shared proxy routing

All deployment targets upload the canonical `streams/proxy-config.json`:
`https://c2.proxy.4st.uk` → `https://us.proxy.4st.uk` → `https://h.proxy.4st.uk`,
each supporting named and raw-IP streams. A site-specific list can be uploaded
for an explicitly approved experiment; the next normal deployment replaces it
with the repository default. Changing this file locally does not change any site
until that site is deployed. The workers.dev `backupUrl` fields are manual
recovery references, not automatic failover.

An existing per-browser console preference, `localStorage.preferProxy`, can
prioritise a configured proxy for **raw-IP streams only** after reload; it does
not override named-stream routing or add a proxy. See `livedata.js`.

## NameCrane backup candidate

The explicit deployment target `namecrane` serves `https://player.4st.uk` through
an alias pointer to toot.org.uk. It uses key-authenticated SFTP on
uk-shared02.dapanel.net:53667 as tootorgu78, with remote directory
`domains/toot.org.uk/public_html` relative to the account home. No lftp bookmark
or stored password is required. The default target remains `home-test`, and
`all-prod` still selects only AXC production; neither includes NameCrane.

Once deployment is separately approved, `./tools/deploy.sh namecrane` runs quick
verification and the existing manifest/cache-busting steps before mirroring,
including the shared repository proxy list. The v2 Workers permit
HTTPS apex/subdomain origins under 4st.uk, including player.4st.uk. See
`tools/cloudflare-v2/README.md` for the list, deployment verification and rollback
instructions. Deployment selects only the requested site.
Existing media, logs and `secret-config.php` are excluded from
replacement/deletion, as is NameCrane's `.well-known/` directory
for ACME. Other remote-only files, including the provider's default index.html,
can be deleted by the mirror. Do not run it merely to test the connection.

Before first deployment, verify DNS and HTTPS for player.4st.uk, confirm its HTTPS
document root matches the SFTP directory, and review the intended checkout (the
script deploys working files, not just committed files). Check PHP/.htaccess
compatibility, configure the per-site `secret-config.php` separately, and decide
the report-mail setup before exercising reports: deployment never provisions
credentials or sends a test report. Verify the live proxies accept the new
origin, then test playback after an approved deployment. Sites are deployed
individually; there is no automatic deployment synchronisation with production.

## Provisioning another home test site

`tools/setup-home-test.sh NAME` prepares a new `NAME.4st.uk` site on player.opt9.
`NAME` must be one lowercase DNS label (1–63 letters/digits, with hyphens only
inside the label), not a full hostname. For example, `preview` selects
`preview.4st.uk`, document root `/var/www/test-preview`, and remote SFTP directory
`test-preview/` through the existing `home-test` connection. This is prepared
local tooling, not authorisation to provision a site during an endurance test.

After separate approval, copy the script to player.opt9 and run it there with
interactive sudo, for example `sudo bash setup-home-test.sh preview`. Do not run
it on Tantour. The script refuses existing site paths, certificate lineages and
hostnames already present in Apache's vhost listing, including aliases. It
checks the existing SSH chroot, protected Certbot credential readability and
Apache configuration before requesting a certificate. It creates only the new
site's document root, empty logs, vhost and certificate-scoped renewal hook,
configtests, then gracefully reloads Apache and verifies unchanged Apache/Node
main PIDs. It never restarts either service or edits existing vhosts. If a step
fails, inspect the reported stage and partial state before retrying; it is not
an automatic rollback tool.

Provisioning changes shared Apache state and obtains a real certificate; use
the agreed pause between endurance tests. Arrange the hostname's DNS routing
separately: DNS-01 creates certificate-validation TXT records, not the site's
address record. No firewall, SSH or sudo-policy changes are made. No app files,
mail credentials or `secret-config.php` are copied. Registering a new target in
`tools/deploy-config.sh` / `tools/deploy.sh`, reviewing proxy-origin permissions,
and deploying the app remain separate work; a provisioned name is not
automatically accepted by `deploy.sh`.

Local verification: `bash -n tools/setup-home-test.sh tools/setup-home-test-t.sh`
and `node --test tools/setup-home-test.test.mjs`. The latter requires Linux and
bubblewrap; it executes the actual scripts in a network-isolated disposable
filesystem with mocked certificate/service commands, never against the NUC.
It checks generated vhost/hook paths, renewal scoping, input and collision
refusals, failed-configuration handling and PID verification. Ownership changes
are mocked; real certificate issuance and server integration still require the
later approved provisioning run.

## Fourth test site: f.4st.uk

`home-test-f` is locally configured for `https://f.4st.uk`, using the existing
`home-test` connection and remote `test-f/`, with the same media/log/secret and
ACME exclusions as p/t. Its document root is `/var/www/test-f` on
player.opt9. The existing default target remains m, and `all-prod` remains prod
only. Exact f-hostname playback opts into the same automatic rate control,
reserve recovery and refinement as m/p/t; this does not update loaded pages.

Provisioned on 4 December 2026 with `tools/setup-home-test.sh f`: separate
Let's Encrypt certificate, vhost and scoped renewal hook, with a graceful Apache
reload. Apache/stream-proxy main PIDs and all 13 pre-existing enabled/available
vhost-file checksums remained unchanged. Provisioning initially created only empty beacon
and report logs; no app, mail secrets or session changes accompanied setup.
Direct HTTPS to `192.168.9.73` with the f hostname passed certificate validation
and returned the expected 403 for an empty, non-indexed document root.

Public DNS points to `95.172.226.14`, as confirmed by the supplied zone export.
Steve added f as an alias of m's Unbound host override to `192.168.9.73`, checked
in the 4 December 2026 11:55:23 pfSense export. Tantour's normal resolution now
returns that LAN address. Following the first app deployment, ordinary HTTPS
validates and serves the app with HTTP 200. No TLS bypass was used. External
HTTPS access has not been verified.

The first app deployment completed on 4 December 2026 at 12:07 through
`all-test` (m → t → p → f), with lint passing and HTTPS delivery of app HTML,
player code and canonical proxy configuration verified on all four sites.
No playback sessions or collectors were changed. Browser handover remains
separate and requires approval. Do not copy another site's mail secrets; report-mail
configuration remains separate. The new HTTPS origin provides independent
browser-local station/settings/history storage, not an automatic migration from
existing tabs. Provisioning evidence is under
`.amp/in/artifacts/f-provision-20261204/`.

## Breadth-test site: p.4st.uk

`home-test-p` targets `https://p.4st.uk`, using the existing `home-test` SFTP
connection with remote `test-p/` and independent document root
`/var/www/test-p` on player.opt9. The default deployment remains `home-test`
(m.4st.uk); `home-test-t` and production destinations are unchanged.

Provisioned on 16 November 2026 with `tools/setup-home-test.sh p`: separate
DNS-01 certificate, vhost and scoped renewal hook, followed by a graceful Apache
reload with unchanged Apache/stream-proxy main PIDs and existing vhost contents.
The initial isolated payload uses the tested t runtime, including the Reserve
Top half/event-popup improvements, 60-second near-silence qualification and
Autocorrelation SVG icon, plus reviewed committed app files and required
vendor/preset/mix metadata. No audio, logs or another site's secrets were copied.
The canonical normal-v2 → US-v2 → home proxy list is included. Existing m/t
assets and proxy lists were verified unchanged; neither listening page nor
collector was accessed or changed by provisioning/deployment.

For future app deployments to p, follow the [rollout guide](docs/ROLLOUT.md).
The script mirrors working files and may delete
remote-only files other than its media/log/secret/ACME exclusions. Initial
provisioning/deployment does not start a personal browser endurance run; install
the local diagnostic collector in p and choose its output folder separately.
Per-site statistics/report-viewer credentials remain unconfigured; they are not
copied from m or t. No test report email was sent. Deployment evidence is in
`.amp/in/artifacts/p-provision-20261116/`.

## Isolated home test site: t.4st.uk

`home-test-t` targets `https://t.4st.uk`, using the existing `home-test` lftp/SFTP
connection but remote `test-t/` rather than `html/`. Its independent document root
is `/var/www/test-t` on player.opt9, not a symlink/alias to m.4st.uk. The default
target remains `home-test` (m.4st.uk); `all-prod` remains production only.

One-time server preparation remains `tools/setup-home-test-t.sh`, now a
compatibility entry point for `setup-home-test.sh t`. Copy **both scripts into
the same directory** on player.opt9 and run the t entry point there with
interactive sudo, or use the generic script directly. It refuses existing
new-site paths and uses the protected Certbot DNS-01 configuration for a separate
t.4st.uk certificate,
adds only `/etc/apache2/sites-available/t.4st.uk.conf` and a certificate-scoped
renewal hook, configtests and gracefully reloads Apache. It does not restart
Apache/Node, edit existing vhosts, change firewall/DNS routing, or change sudo
policy. This privileged step requires Steve's terminal authentication; SSH key
access alone does not authorise sudo. Completion must be verified, not inferred
from the uploaded script. Port 80 is deliberately not opened; the new HTTP
redirect only applies where port 80 is already reachable.

The shared repository `streams/proxy-config.json` uses
`https://c2.proxy.4st.uk` → `https://us.proxy.4st.uk` → `https://h.proxy.4st.uk`.
These accept the t origin without changing any proxy. The t target deploys this
list and excludes `.well-known/` from replacement/deletion, alongside the shared
media/log/secret exclusions. Other remote-only files can be deleted by a mirror.
For future app deployments to t, follow the [rollout guide](docs/ROLLOUT.md). The script mirrors working files, not just a commit.

Initial setup must use a reviewed isolated payload, not mirror a dirty shared
checkout wholesale: export the intended committed app, add its required ignored
vendor/data/metadata assets (without audio/logs/secrets), cache-bust that copy,
and upload only into `test-t/`, including the canonical proxy list. Do not
copy another site's `secret-config.php`; the protected statistics/report viewers
remain unavailable until a separate per-site configuration is provisioned.
No test reports/mail are part of setup. Existing browser sessions, site routing
files and the home Node proxy must be left alone.

Deployed baseline: 2 November 2026, committed app `539846f` plus the required
local vendor/data/metadata assets, cache-busted in an isolated copy. All 1,502
payload files passed remote SHA-256 verification. The t proxy list was uploaded
separately, without deleting remote files. HTTPS, PHP/access controls and a fresh
Chromium DOM/data check passed directly against the NUC; an external HTTPS fetch
also served the app. No playback/endurance or report-mail test was performed.
The documented startup proxy-list duplication race remains unchanged.

Public DNS for t and m both points to `95.172.226.14`; both also have LAN DNS
overrides to `192.168.9.73`. Tantour's normal t resolution and HTTPS access were
verified after Steve added the override, with HTTP 200 and successful certificate
validation. Preserve the local override: the public-IP path from Tantour reached
pfSense rather than the NUC. Do not work around routing problems by disabling
TLS validation or changing existing sites.
