# Manual MSE rate control

This guide describes repository behaviour, not the version deployed or loaded
in a listening tab. Use [ROLLOUT.md](../../docs/ROLLOUT.md) for a separately
authorised deployment and handover. Historical trial notes are not instructions
for current sessions.

## Current local test-site defaults

On exact hostnames **m.4st.uk, p.4st.uk, t.4st.uk and f.4st.uk**, new supported native-MSE playback automatically arms rate control and enables **reserve recovery with refinement and 60/50-second reserve building**, unless building was explicitly disabled. It starts at 0ppm; it does not assume −200ppm or restore a learned baseline across reload. Capability, pitch-off, unit-rate, health and observation-continuity guards remain. Visibility is diagnostic context, not a control interlock; healthy background playback can acquire its reference, recover and refine. Production, backup, localhost and other hosts stay opt-in. Already loaded pages retain their own implementation.

Manual `arm()`, successful `correct()`/`compensate()`, `normal()`, `disable()` or `recovery(false)` disable automatic startup for the loaded page. An explicit override is not silently undone on the next station or restart. See [ROLLOUT.md](../../docs/ROLLOUT.md) for the simplified default handover; the console instructions below describe deliberate manual operation.

Collector 6 uses plain `await diagnosticCollector.start()` for 12-hour reports with arrivals enabled. MR reports include controller status/events; each accepted refinement requests an extra MR+RS save without a separate manual controller export. `await diagnosticCollector.save()` checkpoints both, and `await diagnosticCollector.stop()` saves both before stopping collection. Neither controls playback.

The console API is `streamRateControl`, without an alias for the former trial
name. Arming requires MediaSource, `preservesPitch` capability and healthy
native-MSE activation, not a browser-family/version check. Pitch preservation
is fixed off before playback; arming never toggles it during playback.

Same-station waits, pauses, reconnections and decoder replacements retain the
last applied correction. Another station or reload clears it; unfinished ramp
targets are not treated as applied. There is no `halve()`, `double()`, `slower()`,
`faster()`, `auto()`, `rebuild()` or `cancel()` API, nudge queue or five-minute
manual-correction schedule.

The actuator in `stream-player.js` supports automatic test-site startup and explicit manual operation elsewhere. The passive reserve visualiser supplies a slope/nominal-balance estimate for manual compensation. Reserve recovery uses reserve level for entry/exit; a qualified balance estimate can size its temporary slowdown.
There is no command queue, silence detector, metadata rescheduling, extra stream
request or listener settings UI. Only the reserve-building enabled preference and
its two thresholds persist; learned correction and session evidence do not.
The universal ten-second startup request is independent of rate control.

> **For manual operation outside automatic test-site startup:** call `streamRateControl.arm()` either
> while fully stopped before startup, or during healthy native-MSE
> playback at 1× with pitch preservation already off. Arming does not queue a
> correction or enable automation. Check for `phase: "active"` before issuing
> control commands. Paused, starved, seeking, incompatible or non-unit playback
> is refused; do not bypass the guard or change pitch mode during playback.

## Default gradual reserve building

Reserve building is **enabled by default**, with a **60-second destination and
50-second lower threshold**. It operates only during qualified playback with
reserve recovery enabled; saving the preference never arms rate control, starts
playback or changes the rate. Automatic controller startup remains limited to the
four test hosts above. The console controls work before playback too:

```js copy Copy Reserve Building Controls
streamRateControl.reserveBuilding(true)
streamRateControl.status().buildingPreference
// Per-stream attempt, present only after recovery is initialized:
streamRateControl.status().recovery.building
// Opt out without stopping playback:
streamRateControl.reserveBuilding(false)
```

To configure the thresholds together, or update either setting between
episodes:

```js copy Copy Configurable Reserve Building
streamRateControl.reserveBuilding(true, { targetSeconds: 40, emergencyBelowSeconds: 25 })
streamRateControl.status().recovery.building
```

Both settings must be finite numbers. The target accepts **10–60 seconds**,
including fractions; the emergency threshold must be **at least 5 seconds and
strictly below target minus 2 seconds**. Partial updates retain the other setting,
so lowering a target may require lowering the threshold in the same call.
Unknown options, invalid values and options supplied with `false` are rejected
without changing settings or recording an event. No-options calls retain the
current settings, including across disable/enable calls.

Changed settings require either idle configuration or healthy playback at the
settled baseline, with neither building nor ordinary recovery active. A paused
unfinished episode still prevents changing its band. Identical settings remain harmless during
ramps. Raising the destination reconsiders early building but cannot grant an
unearned maintenance reference. Lowering removes the old builder floor while
preserving naturally higher references, including those reacquired after a
same-station replacement; it discards no audio and causes no rate jump. A settings
change clears pending threshold and promotion timers, not analysis history or
learned correction. The three-field preference is saved per site in localStorage
and retained across station changes and reload. Other loaded tabs do not adopt
changes mid-session. Invalid saved preferences fall back to enabled 60/50. A new
station or reload creates fresh attempts, references and learning, not restored
controller state.

Early building starts after the existing
first healthy minute/reference acquisition, without waiting for balance evidence.
Startup reserve already at or above the destination skips the early build. Afterward,
either current or low reserve below the emergency threshold **for one healthy minute** starts
emergency rebuilding, including during ordinary recovery. Exactly the threshold
does not qualify. Successful handback clears entry credit, so another emergency
requires a new sustained crossing. Each episode freezes the accepted baseline and allows
up to **10000ppm extra slowdown** below it: a −260ppm baseline gives a −10260ppm
temporary target. Manual corrections and ordinary recovery keep their own limits.

**Critical reserve bypasses entry patience.** During enabled, healthy native-MSE
control, current reserve or an accepted Reserve-low observation strictly below
**5 seconds** selects fast rebuilding on the next one-second actuator tick,
before that tick's rate step. Exactly five seconds does not qualify. The trigger
requires fresh programme-clock progress, but no acquired reference, settled-rate
wait, estimate qualification or sustained threshold crossing. It can therefore
take over an ordinary recovery ramp or a fresh replacement's low reserve.
The existing reference acquisition and post-return promotion must still qualify;
urgent entry does not manufacture a reference or refine the baseline.

A brief accepted low is consumed once at the next tick even if current reserve
has replenished. Source/rate identity, timestamp and health guards still apply;
interruptions, source changes and disable clear pending critical evidence.
Missing current buffers, a stalled clock or an observation gap over fifteen
seconds cannot start urgent building. No additional timer or connection is used.
An active fast build is not restarted; withdrawal resumes fast building in the
same attempt immediately. An explicitly aborted withdrawal cannot be revived,
and builder opt-out or master/manual suspension remains authoritative. Diagnostics
record `reserve-building-critical` with the triggering measurement and reserve.

Full-range withdrawal and application each take five minutes, at approximately
33.33ppm per second. Smaller excursions take proportionately less time. Late
callbacks get at most one second of slew credit. Critical entry changes the
target promptly, never jumps the applied rate or accelerates this slew. With qualified thirty-minute
settling evidence and a finite nominal balance from a non-future sample no older
than 285 seconds, the builder predicts withdrawal gain and returns when reserve
plus that gain reaches the destination (with low reserve at least target minus 2 seconds if usable).
Without qualified evidence it waits for the **measured target**, accepting modest
overshoot rather than assuming balance. No buffered audio is discarded. With
qualified balance, a custom balanced 10-to-30-second build takes about 38m20s including
both ramps; starting at two seconds takes about 52 minutes. Underlying depletion
and delayed callbacks extend these times. The target is a destination, not a cap.
There is no fixed episode expiry: larger targets and repeated reserve losses
may require more than two hours. Slowdown authority and slew remain bounded;
elapsed time alone cannot abort building or its return ramp.

Building and withdrawal keep the learned baseline fixed and add no startup wait,
fetch, decoder replacement or playback command. Low-reserve monitoring continues
through known ramps. Below the ordinary entry threshold, withdrawal pauses
speed-up; sustained emergency reserve can resume building within the same
attempt. An enabled fast builder replaces an ordinary recovery episode, including
its unfinished ramp, and takes the actual applied rate as its ramp start. It clears
that episode's persistence rather than leaving a hidden recovery to resume later.

After settling at the unchanged accepted baseline, both
fresh current and low reserve must remain at least target minus 2 seconds for
thirty healthy seconds before their operational
references are promoted to **at least the target**. At the defaults, this gives
ordinary maintenance its 58-second/five-minute entry and 60-second/thirty-second
completion band; a custom 40-second target gives a 38/40-second band instead. Original
acquired values remain in diagnostics; higher natural references stay higher.
Protected references survive recognized same-station replacements: fresh decoder
observations and persistence must still qualify, but a two-second replacement
buffer cannot lower the protected destination. With building disabled, ordinary
source-scoped reference acquisition remains unchanged.

Explicit builder opt-out and manual recovery/rate-control suspension abort an
active attempt without clearing the reserve-building preference unless building
itself was disabled. Refinement opt-out does not abort building or disable its
future use. Aborts discard pending reference promotion. With ordinary recovery
still enabled, controlled withdrawal
follows its live required rate, or the learned baseline when recovery is inactive,
even below the reserve entry threshold. Ordinary recovery starting or completing
during withdrawal changes that destination without a detour through normal speed.
Manual normal/disable/correction commands retain their requested destination and
the existing bounded slew. Status retains `aborted: true` and `enabled: true`
until another attempt starts or the user explicitly disables building.
After an aborted attempt's handback, another attempt requires a fresh continuous
minute of qualified healthy playback strictly below the configured emergency
threshold, or a fresh qualifying critical-reserve trigger. Time before handback, interruptions, stale observations and missing
prerequisites earn no retry credit. Each new attempt captures the current learned
baseline. There is no lifetime retry cap or time-based self-disablement. Missing
prerequisites block new attempts until the required controls are enabled again.
Explicit `reserveBuilding(false)` still disables it.
An absent programme clock freezes
the ramp. Recognized same-station replacements retain
the last applied correction through existing resumption; interruptions clear
persistence and earn no ramp progression, but healthy resumption can continue an
enabled build. Failed/stale/unstable estimates disable prediction, not measured
reserve building. Unsupported backends keep existing suspension behaviour.
Repeated enable calls retain the band and do not restart an active attempt;
re-enabling an explicitly disabled episode waits for handback. Explicit opt-out
persists across stations and reload; master control overrides remain authoritative
for the loaded page and do not erase the saved builder preference.

The analyser continues normalizing actual rate history against the learned
baseline, excluding deliberate building growth from Remaining correction.
Withdrawal predicts gain towards the accepted baseline and returns there through
the existing bounded slew. Neither successful handback nor cancellation approves
refinement or emits its checkpoint event. Valid settling records survive handback,
so independent scheduled refinement can use them later without another recovery.
Building and return still earn no patient surplus-release support.
Controller status includes the
builder's waiting/building/returning/suspended phase, frozen baseline,
episode start, predicted return gain, band latch and target rate. Phase and rate
changes use the existing bounded event log. These offline and disposable-browser
checks do not establish audible acceptance or deployment; listening should cover
both full ramps, a partial build and recovery/cancellation handover before wider use.

## Reserve-only recovery

For manual operation, explicitly opt in with `streamRateControl.recovery()` during healthy
native-MSE playback **after the chosen manual baseline has settled**. It captures
that actual rate as its baseline. For a separately agreed −200ppm trial, first
arm, apply `correct(-200)` once from 1×, wait for `actual === target`, then enable
recovery. Do not apply those instructions to an existing listener without an
agreed handover. This candidate does not automatically choose −200ppm for every
output device or start automation merely because manual rate control is armed.

| Condition | Action |
| --- | --- |
| First continuous healthy minute for each measurement after enabling, or after fresh native-MSE buffering, at the settled mode target | Independently capture current-reserve and Reserve-low medians as their own S; full 60s span, at least ten readings, gaps no larger than 15s and advancing native playhead. Acquisition earns no entry/exit credit. |
| Either measurement below its own max(5s, S − 2s, 0.75S) continuously for five minutes | Choose one bounded recovery target and slew towards it. Reserve low is the routine input; current reserve retains an independent entry guard. |
| Usable Reserve low at or above its own max(10s, S) continuously for 30s | Slew back to the captured baseline. High current reserve cannot override a usable low that has not qualified. |
| Low unavailable or its reference not acquired, with current reserve at or above its own max(10s, S) continuously for 30s throughout that interval | Return to baseline through current-only fallback. A usable low returning cancels fallback credit, even below its completion threshold. |

With refinement enabled, entry sizing reuses its existing thirty-minute settling
qualification and requires finite balance/remaining estimates and a non-future
sample no older than 285 seconds. Choose full nominal balance minus 300ppm,
bounded between −750 and −500ppm total correction. For example, a −260ppm
nominal balance selects total −560ppm regardless of the learned baseline.
Unqualified evidence or refinement opt-out selects −500ppm immediately; it
never delays recovery. An episode keeps its selected target across interruptions
and decoder replacements; later estimates cannot resize it. The next episode
chooses afresh. Sizing grants no baseline refinement; scheduled refinement owns
baseline changes. A settled estimate can be wrong, and the −750ppm cap cannot
rebuild reserve against an equally large or larger actual depletion rate.

The 5s entry and 10s completion floors prevent a low startup reference becoming
the normal recovery destination. After successful completion, each acquired
current-source reference below 10s is promoted to 10s.
Later recoveries therefore use the ordinary 8s entry/10s completion band rather
than returning to 5s entry. Higher references remain unchanged; missing or
obsolete-source references are not promoted. Current-only fallback completion
can promote both valid references. The original measured value and acquisition
time remain available, and neither qualifying timer carries credit forward.
Acquisition and qualification times remain
unchanged, with no immediate trigger, forced restart or extra permission to refine.

Sampling is every five seconds on the existing one-second actuator timer. Both
targets use the existing 4.9ppm/s slew. Only automatic recovery can reach −750ppm;
manual corrections remain bounded to ±500ppm, with the existing baseline
eligibility, 300ppm refinement budget and −475ppm learning floor unchanged.
Actual-rate health checks accept the wider recovery range through resumption
and return ramps, including manual normal/disable. The controller consumes
its own bounded minimum of fresh verified pre-append observations, independently
of graph sampling, visibility, history and scale. Missing, stale, reused or
wrong-source/rate lows cannot earn credit; no held value or fixed offset from
current reserve is substituted. The slope estimator and Remaining correction
are not recovery-threshold inputs. There is no extra fetch, rebuffer,
restart or automatic surplus shedding. Ordinary recovery does not learn a baseline;
the separate experiment below can opt in. Rate recovery is slow:
300ppm surplus adds only 1.08 seconds/hour under steady supply.

Each S belongs to the native MSE buffer source (its
blob URL), not the whole multi-day station session, except for the opt-in builder's
protected floor described above. Otherwise a fresh source starts new
independent healthy-minute acquisitions and replaces each S in either direction. Same-source
pauses, waits and seamless HTTP retries retain both references and never adopt ordinary upward
or downward steps. All interruptions still clear observation/persistence credit;
incomplete acquisition restarts on interruption.

A fresh source during recovery retains the recovery mode and refinement schedule.
The actuator resumes that mode's target (the retained episode target during recovery, otherwise the
accepted baseline) before collecting the new reference. Until acquisition
finishes for a channel, its old S remains visible with reason
`acquiring-reference`, but earns no entry/exit credit. After replacement, each
channel needs fresh acquisition and persistence; current-only completion still
requires low to remain unusable throughout its thirty seconds. A successful exit
does not itself evaluate refinement. A newly supplied
buffer may therefore allow recovery to complete without slowly rebuilding to an
obsolete reserve. This is still not proof that refinement was justified.

An interrupted ramp is not assumed to have completed. Changing selected station
clears reference and ownership; reload/new tab starts fresh. Large reserve steps
alone never rebase S. Each `reserve-reference` report event includes the previous
reference as well as its replacement; `reserve-low-reference` does the same for
low. Missing ranges, frozen/backward clocks and sample gaps over 15 seconds earn no persistence or acquisition credit. A missing low alone clears only its unfinished acquisition/persistence and does not disable the healthy current-reserve guard. The channels never combine qualifying time. Hidden playback with timely, advancing observations qualifies normally; hide/show alone does not reset timing or invalidate refinement.
Unsupported playback remains outside control. An unattainable reference stays
visible; no timeout silently replaces it or increases the rate authority.

`streamRateControl.status().recovery` exposes enabled/mode, baseline ppm, S,
effective `entryThreshold` and `completionThreshold`, acquisition time, pending elapsed seconds and suspension reason
for current reserve. `currentReserve` supplies its latest observation; `low`
contains low reference, both effective thresholds, acquisition time, observation, age, availability,
reason and independent pending seconds. Each channel's `acquiredReference`
retains its original measured median separately from the potentially promoted
control `reference`; `acquiredAt` is not renewed by promotion. Low availability requires an acquired
reference for the current source as well as a fresh observation.
`lastDecisionSource` names `low`, `current-guard` or `current-fallback`.
`authority` retains the latest episode's target/requested ppm, sizing reason,
estimate age, cap status and settling qualification. The corresponding
`reserve-recovery-authority` event is emitted once at entry, separately from
scheduled baseline refinement. Before the first episode, `authority` is null.
Wider-rate browser/audio qualification remains separate from the offline tests;
this guide does not assert deployment or a change to an already loaded page.
`report()` includes that status and bounded reference/target-transition events;
transitions record `reserveSource`, `qualifiedSeconds`, both measurements and
references, and `lowAgeSeconds`. Existing raw-reference fields remain compatible.
`reserve-reference-promoted` events record `reserveSource` (`current` or `low`),
old/new control references, the acquired measurement and reason `recovery-completed`.
They are emitted only when a reference changes, not on every later completion.
While recovery is enabled and its mode
is recovery, the **Remaining correction** headline stays visible with its normal
fresh/previous indication. While automatic recovery is enabled, it now expresses
remaining correction relative to the **normal learned baseline**, not the temporary
recovery rate. For a −200ppm balance target, −500ppm recovery and −100ppm baseline,
it reads −100ppm, not +300ppm. The actual fitted rate is accounted for; no fixed
500ppm subtraction is assumed. With recovery disabled it remains relative to the
fitted element rate as before. The measured reserve slope is unchanged.

`reserveView.estimate()` exposes `remainingCorrectionPpm` and its
`correctionBaseRate` alongside the unchanged absolute `nominalRate` and fitted
`baseRate`. Only currently available evidence gets these values. Rate changes
start a new section but retain supported normalized history. A previous display retains its original
correction/reference rather than being rebased from stale evidence. Automatic
refinement uses this same normalized calculation at its scheduled opportunities,
with a fixed amber source and the shared growing history, independent
of display controls, as described below.

The value describes balance, not a recovery instruction.
Fresh baseline-relative estimates are plotted during recovery as well as normal
playback. Recovery itself no longer suppresses the correction trace. Rate changes
and unavailable/relearning evidence still leave gaps; remembered previous values
are never plotted as new observations. The checkbox choice, visible-trace ppm
scaling and ±900ppm cap are retained. This does not affect rate control.
Dashed blue Rate imbalance shows the absolute balance target relative to 1×,
without subtracting the baseline. MR exports include controller events under
`rateControl`; collector 6 requests an extra MR+RS save after each accepted refinement.

`recovery(false)` suspends new automatic decisions, retaining S and leaving the
accepted rate target/ramp in place. Successful `correct()`/`compensate()`, `normal()`
and `disable()` also suspend automatic ownership. Existing overlap guards remain:
a manual correction is refused during a ramp; `normal()`/`disable()` can release
it. To deliberately resume automation, first return to the captured settled
baseline, then call `recovery()`; S is retained, not silently recalibrated. A
baseline already at −500ppm is refused because it leaves no recovery authority.

Validation uses synthetic feedback and local encoded MP3/ICY endpoints only.
Deployment, browser/collector handover, audible acceptance and natural endurance
behaviour remain separate. The current design and model evidence are in
[Reserve threshold control](https://ampcode.com/artifacts/reserve-threshold-control-1e77170d-7f3d-4d5c-af54-ddc6d2415f96).

## Experimental recovery-baseline refinement

Automatic m/p/t/f startup enables this experiment by default. For manual operation, enable reserve recovery with
`streamRateControl.recovery(true, { refine: true })` after the manual baseline
has settled. Plain `recovery()` starts without refinement on a new session;
repeated calls preserve the existing refinement choice. This does not update
running pages or enable learning merely because recovery is already enabled.

Check every **fifteen minutes**, independently of recovery or builder completion,
using fresh, settled **normalized Remaining correction**. The automatic estimate
uses amber pre-append low and the shared growing history, through the
`reserveView.estimate('amber')` calculation. The display uses the same
cap, with no separate Trend window control. The graph's visibility,
trace checkboxes, diagnostic source override and historical view cannot change learning.

The shared estimate fits one
normalized slope with a free level for each accepted section. Confirmed level-only
steps and known controller rate changes retain mature history within the selected window.
Actual rate writes are recorded synchronously in the media clock, including ramps;
normalization integrates d(media)/actualRate rather than substituting wall time.
Confirmed history also survives
supported same-station retries, owned decoder replacements and missing-data gaps.
Unclassified missing input has a non-renewable 120s validation deadline. Known
replacements may reset level and media-clock origin, never integrate across the
outage, and require validated native programme playback, 60s of stable resumption,
the ordinary confirmation hold and one newly confirmed minute before reuse.
Retained-history resumption feeds
candidate observations during that 60s readiness check, overlapping the analyser's
existing first-minute exclusion instead of running the two minutes consecutively.
The gap remains unavailable and retains replacement permissions until readiness
finishes. Failed readiness or a repeated named interruption discards only the
candidate tail, without extending the original missing-input deadline. The 270s
publication hold and fresh confirmed minute still apply.
Outage, startup placeholder and refill data contribute no fitted support. No gap
interpolation is used. Old evidence expires after six real hours, including while
input is missing. Deliberate pause/stop, unrelated source/player changes,
unsupported playback and unexplained clocks/rates still invalidate analysis.
Long history may lag a genuine slope change;
stability is not a ±25ppm accuracy guarantee.

Apply only during healthy, advancing playback at the settled accepted baseline,
with no building, recovery, return ramp or pending reserve entry. Reserve safety
takes priority. A blocked or failed opportunity waits for the next fifteen-minute
check; missed callbacks never replay a backlog. Completion never applies a
refinement or clears valid settling evidence. There is no provisional approval
cache or permission to use currently unavailable evidence.

Initial learning permits at most **two accepted rapid changes**, using the
ordinary qualified graduated requests below. The second needs **31 minutes
after actual settlement**, then the next fifteen-minute opportunity. Qualification,
the cycle guard and reserve ownership still apply; this is no promise of two
early changes. Refused and zero-sized changes do not consume the allowance.

The allowance ends permanently after two accepted rapid changes, **12 elapsed
hours from recovery-controller initialization**, a fully qualified remainder
of **75ppm or less in magnitude**, or a fully qualified reversal from its last
rapid direction. Missing or unsettled evidence cannot establish a small
remainder or reversal. Rebuilding, reconnects, observation resets, pauses and
repeated enable/opt-out calls never renew it; elapsed time includes interruptions.
A different station or reload creates fresh learning under the existing lifecycle.

Every **nonrapid baseline change is capped at 25ppm in either direction**,
including independently qualified patient surplus release. The original
graduated request remains in diagnostics, separately from the policy-limited
request and the actual authority-clipped change. This bounds finishing movement
but can slow adaptation to a later shift in underlying balance. There is no new
daily-phase gate, extrema-retirement rule or persisted learning.

After an accepted change actually settles at baseline, freeze a patient minimum wait
from the remaining correction after the **applied**, possibly clipped, step:

| Absolute remaining correction | Minimum wait |
| --- | --- |
| Greater than 75ppm | 3 hours |
| Greater than 25ppm, at most 75ppm | 4 hours |
| At most 25ppm | 6 hours |

A second eligible rapid change can use the shorter wait above. Otherwise,
a smaller residual at a later opportunity can require a longer tier, never a
shorter wait than the frozen minimum. Reversing the previous change requires
at least six hours since it settled. Failed, held and zero-sized decisions do
not renew cooldown. A safety interruption retains an accepted change; cooldown
starts only once its baseline is reached during healthy playback. The first
qualified change has no artificial multi-hour startup delay. Rebuild/recovery
completion does not restart or accelerate the schedule.

Qualification requires an available fit with at least thirty minutes of
within-section observations and recent estimate updates from the same evidence
continuity and normal baseline. The five-second controller sampling path records
at most one update per minute, backed by advancing confirmed observations;
held values and unavailable intervals earn no updates. Records age normally,
including during analysis gaps, within the rolling thirty-minute window.
Require at least twenty-three
supported minutes across an envelope of at least twenty-nine minutes, with a
range including the current estimate of at most 50ppm. Support is the sum of
intervals between advancing records, clipped to the rolling thirty-minute window;
intervals crossing unavailable input earn no time. One preceding boundary record
is retained only to clip the oldest supported interval, never to add out-of-window
time or affect update count/spread. An isolated resumed record earns no interval,
and the current unconfirmed tail is not extrapolated.
Inter-update holes over ninety seconds are allowed only when explicitly supported
by the analyser's confirmation/section-boundary or validated interruption handling.
The latest update must still be within ninety seconds of qualification, the estimate
must currently be available, and raw input must remain fresh within fifteen
seconds. The normal 270s confirmation hold applies. Repeated or prolonged gaps can still fail the
supported-duration/envelope requirements; unsupported interruptions and baseline changes clear
support.
Decision diagnostics include continuity, section count and supported-gap
count. Recovery entry/exit thresholds and authority are unchanged.

The current normalized deficit (negative Remaining correction) chooses the step:
more than 300ppm requests −200ppm; more than 150ppm requests −100ppm; more than
75ppm requests −50ppm; more than 25ppm requests −25ppm; otherwise none.
Exact 300/150/75/25ppm belong to the smaller step, with sub-microppm roundoff
removed before comparison. Compare against the
baseline being returned to, not the temporarily slowed recovery rate or a
second fixed 500ppm subtraction. Positive Remaining correction mirrors these
steps to remove slowdown, capped at normal speed. Both directions use the same
scheduled qualification; neither needs another reserve episode.

### A supported daily bracket can be balanced enough

Store 24 closed hourly summaries plus a current accumulator, using supported
nominal-balance intervals from the existing estimate path. A valid hour needs
45 supported minutes, including 20 in each half. A hold requires a full day's
age, at least 20 supported hours overall and four in each six-hour quarter.
Valid hourly means must extend strictly beyond both −25 and +25ppm relative to
the accepted baseline, while the time-weighted mean remains within **±50ppm**.
Raw extrema alone cannot establish adequate balance.

Re-evaluate the same conditions at each opportunity. Lost support, aged-out
excursions or a mean outside the allowance releases the hold without authorizing
an adjustment. Qualification, cooldown and reserve safety still apply. Known
rate/baseline changes retain nominal summaries and rebase them against the new
baseline; they do not fabricate a bracket from residuals at different rates.
Changed analysis identity starts new guard evidence. Missing, held, future,
stale or unavailable estimates earn no support; gaps are not interpolated.
Building/recovery stay available throughout a hold.

This is an adequate observed bracket, not proof of periodicity. Before a supported
day exists, ordinary qualification/scheduling can refine and can still follow
the daily cycle. Genuine shifts may reopen learning slowly; a 48-hour cycle is
not reliably rejected. The allowance accepts modest drift and protection work:
50ppm corresponds to 4.32 seconds/day of unprotected reserve movement.

Nothing changes the baseline at entry. Entry threshold, five-minute persistence,
S, −500ppm recovery target, thirty-second exit persistence and 4.9ppm/s slew are
unchanged. Ordinary recovery remains reserve-only and does not need a slope.

Learning stops at 300ppm below the initially captured baseline, or −475ppm
absolute, whichever is reached first. The latter retains at least 25ppm of
additional slowing authority for recovery; a final step can therefore be smaller
than 25ppm. Negative refinement leaves an initial baseline below −475ppm unchanged.
Scheduled bidirectional refinement and the patient surplus
safeguard below can release slowdown. Neither moves the initially captured
negative-learning floor. There is no localStorage persistence.

The schedule and cooldown survive same-station waits, pauses, retries/reconnections,
decoder changes, missing reserve, frozen/backward clocks and stale samples.
All interruptions clear health-observation and exit-persistence credit. Supported
same-station gaps retain real settling records provisionally; unavailable time
earns none, and the estimate must validate resumed playback before reuse. Failed
validation, hard faults, deliberate pause/stop or a changed evidence continuity,
measurement source or normal baseline discard settling support. Accepted section,
rate and reference changes alone do not. Healthy playback must earn fresh support to refine,
but only the normal fresh thirty seconds above the reference to complete recovery.
Manual commands, explicit recovery/refinement opt-out and station changes still
cancel pending learning; reload discards it. Enabling refinement in an
already-running recovery grants no immediate decision; after a settled return,
a scheduled opportunity can qualify without another recovery.
Accepted baselines survive same-station restarts without renewing the 300ppm
budget; station changes/reload discard them. Turning refinement off with
`recovery(true, { refine: false })` retains the accepted baseline and cancels
pending learning while leaving recovery enabled. `recovery(false)` still suspends
automatic ownership; resume only at the accepted settled baseline.

**A completed recovery or stable estimate is not proof of clock imbalance.**
The 50ppm settling range is not an accuracy bound: missed steps, changing noise
occupancy and genuine changes without a detected boundary can bias or delay the
long-history estimate. The 25ppm deadband deliberately permits slow residual
depletion. High-reserve surplus release below is a separate, patient response,
not an immediate reversal detector or a guarantee against excess correction.
A synthetic steady-deficit model tests feedback, not a real station's balance.
Test-site defaults remain limited to m/p/t/f; other hosts stay explicitly opt-in.

`status().recovery` and `report()` expose `initialBaselinePpm`, `baselinePpm`,
`learnedPpm`, `refinementEnabled`, `refinementPending` and
`refinementQualification`. The latter reports the latest scheduled decision:
reason, normalized remaining/nominal ppm, baseline, section IDs, evidence
age/duration, `supportedMinutes`, `envelopeMinutes`, explanatory settling update
count/span/spread, original `requestedStepPpm`, `policyStepPpm`, `policyLimited`,
`rapid`, applied step, authority
limiting and resulting baseline in `reserve-refinement-qualified`.
An accepted change also adds a `reserve-baseline-refined` report event. Controller reports are included in ordinary MR exports; collector 6 requests an extra MR+RS save after refinement.
`refinementPending` now means an accepted baseline change has not yet settled,
not an approval waiting for recovery completion. `recovery.refinement` reports
`nextCheckMs`, `lastSettledMs`, `minimumWaitHours`, `cooldownRemainingSeconds`,
`blockedReason`, `rapid` allowance start/count/direction/closure reason, and
`guard` coverage, hourly range and weighted mean. The minimum wait is the frozen
patient tier, even while the rapid allowance permits an earlier opportunity.
`decisionSource` distinguishes `scheduled` from `patient-surplus`.
`reserve-cycle-held`/`reserve-cycle-released` record transitions only; the existing
bounded log does not gain a per-tick guard event. Provisional status fields are removed.
No visual control, collector-schema change, deployment or session handover is
part of this local implementation.

## Patient high-reserve surplus release

This uses the same refinement owner and `recovery.refine` permission as ordinary
bidirectional refinement, including its cooldown, reversal protection and limits.
Manual recovery without refinement does not silently acquire another controller.
There is no new timer, console toggle, persistence or estimator/graph setting.

While healthy playback progresses at a settled negative baseline, retain fresh,
advancing control estimates every five minutes for 48 hours plus one boundary
anchor. Evaluate at eligible scheduled opportunities, at most hourly after the
first 48 hours. Time-weight adjacent supported
records; missing/held evidence, interrupted playback and clock gaps earn no
bridged time, including interruptions between scheduled records. Earlier valid
records survive ordinary gaps and age normally. True estimator invalidation,
changed continuity/source/averaging window/baseline, station changes, disablement
or refinement opt-out clear accumulated qualification.

Require at least **42 supported hours total and 20 hours in each 24-hour half**,
a mean Remaining correction **strictly above +5ppm**, and current, fresh
**Reserve low strictly above 300 seconds**. Current reserve is not a fallback.
Neither high reserve by itself nor a positive latest estimate is enough.
Pending reserve entry, active reserve corrections and ramps take priority.
A passing ordinary decision has precedence; one opportunity applies at most
one change. The stronger patient evidence may pass an ordinary cycle hold,
but cannot bypass shared cooldown, reversal protection or authority limits.

Release half the positive mean, rounded down to 25ppm increments, with a
minimum request of 25ppm and a maximum of **200ppm**. For example, +80 requests
25, +175 requests 75, +200 requests 100 and +400 requests 200ppm. The shared
nonrapid policy then caps the release at **25ppm**. Remove only existing slowdown,
capping the resulting baseline at normal speed (0ppm).
Sub-microppm conversion roundoff is rounded as in negative refinement; meaningful
differences below a tier are not promoted. Apply through the existing slew.
Clear old support and collect a fresh 48-hour qualification after settling;
do not repeat releases hourly from the same evidence. Both reserve references,
`initialBaseline`, recovery/refinement permission and ordinary later recovery
remain intact. This does not redefine the negative-refinement authority budget.

`status().recovery.surplus` reports the latest qualification or blocking reason;
evaluated checks include support in each half, time-weighted mean and headroom.
`lastSurplusRelease` retains the latest accepted decision while fresh support
accumulates. `reserve-surplus-released` records requested/applied release and
previous/new baseline, alongside support, mean and headroom. It is prioritized
over routine ramp writes in MR exports. The existing `streamratecontrolrefined`
event asks an installed collector for its normal extra MR+RS checkpoint.

This is a patient headroom safeguard, not a guarantee of exact balance or a
300-second target. A biased estimate can spend some surplus unnecessarily; a
positive imbalance at normal speed cannot be corrected by releasing slowdown.
Focused controller tests cover tiers, deadband, headroom, evidence gaps/identity,
phase-varying balance, permission, recovery priority, later reserve loss and
seven simulated days of feedback. Synthetic tests do not establish live
endurance behaviour or inaudibility. Deployment and session handover are separate.

## Historical reserve-protection proposal — superseded

The reserve-only candidate above replaces this earlier design. The following is
retained as historical reasoning, not current controls or trial instructions.

Steve's proposed policy, recorded on 13 November 2026: **two policy states,
with stabilise then recover as stages of the active state**. This is a candidate
for future qualification, not permission to change a running session.

| State | Entry / behaviour | Exit |
| --- | --- | --- |
| Inactive: do nothing | Play at 1× while reserve stays above 9s, including reserve above 10s. Do not act merely because the balance estimate is negative. | Enter active protection at 9s or below. |
| Active: do something | First attempt to stabilise depletion using fresh nominal compensation; assess the response, then add the initial 100ppm rebuilding margin to seek 10s. | At 10s, release correction smoothly back to 1× and return inactive. |

The **9s entry / 10s release** gap is hysteresis. Recovering through 9s does
not cancel protection; it continues towards 10s. A new cycle begins only after
release and another fall to 9s or below. Slow cycles are acceptable; this is not
a tight 10-second setpoint regulator or a policy to shed high reserves.

Keep the **±500ppm absolute bound**, existing slow slew and five-minute review
cadence. Initially rebuild at nominal balance minus **100ppm**, within those
same bounds. If authority cannot arrest depletion or rebuild, accept reduced
loss / less frequent interruptions; do not escalate the limit to chase supply.
An unconstrained 100ppm surplus gains only about 0.36s/hour. Audible quality and
useful postponement matter more than eliminating every underrun.

**Refinement: early partial correction, followed by measured adjustment.** The
first 10s-to-9s descent may include gradual steepening and need not represent the
later sustained depletion rate. A fresh estimate at entry can therefore
under-compensate. Its first job is to reduce loss and buy observation time, not
to predict the eventual slope perfectly. Waiting for a clearer slope at 5s may
sacrifice reserve unnecessarily; this is a proposed rationale, not a qualified
claim about every station.

Once protection is active, assess the remaining depletion at the actual applied
rate after sufficient fresh, eligible steady-rate observations, and refine the
compensation if warranted. **Do not require another fall to 8s or any whole-second
threshold before adjusting.** The 9s/10s hysteresis governs entry and release,
not individual corrections within the active state. Five-minute reviews are
opportunities to assess evidence, not a requirement to change rate each time;
noise, estimator lag and post-ramp eligibility still constrain useful updates.
The existing stabilise-then-rebuild sequence and initial 100ppm margin remain.

A few additional small, slewed corrections may preserve more reserve than one
late, more accurate correction. Minimising command count is secondary to useful,
restrained control: avoid chasing noise or repeatedly reversing direction, and
do not demand perfect cancellation before accepting a useful slowing of loss.
Steve's initial reports of inaudible manual changes are encouraging, not a
universal audibility guarantee. The existing authority, slew and review limits
above remain unchanged. This refinement is documentation only, not implemented
controller behaviour or permission to change the endurance sessions.

A low reserve warrants attention but does not establish continuing depletion;
use fresh observations rather than assuming its current slope. Exact threshold
measurement (raw observation versus a robust value), persistence/debouncing,
what qualifies as stabilised, and handling unavailable/stale estimates or
recovery steps remain design/qualification questions. No adaptive fitting or
new controller logic is authorised by this proposal.

**Current commands do not implement this policy.** Automation has been removed
locally pending rethinking. The minimum ten fresh steady-rate minutes after a
ramp is an estimator eligibility rule, not proof that stabilisation has succeeded.
Five-minute reviews above belong only to this historical proposal, not the
current manual actuator.

For the current DVR endurance run, Steve's separate manual plan remains to
consider intervention around **5s or early evening**, leaving time to observe
balance before recovery. Recording the future 9s/10s policy does not replace
that plan, start automation, deploy code, or change either player/collector.

## Historical controlled trials (November 2026)

These deployment and proposed-trial notes describe an earlier actuator, not
current defaults or permission to repeat the handovers. D014's closure and
current deferred work are maintained in `~/Documents/deferred-tasks.md`.

On 13 November 2026, Steve authorised deployment of the pending app changes to
both `m.4st.uk` and `t.4st.uk`. Both now serve the same cache-busted candidate,
including the reserve view/estimator, opt-in actuator/auto/rebuild, ten-second
DVR startup and accumulated listening timer. All 47 compared app/server files
byte-matched the candidate on each site. Deployment backups, manifest and
verification are under `.amp/in/artifacts/rate-trial-deploy-20261113/`.
Production, services and proxy routing were not changed at that deployment.

Load a **new/reloaded page** to use it; deployment did not reload or control
personal tabs. The app loads the console API without an extra script paste,
but rate control defaults off and must be armed while fully stopped, as below.
The diagnostic collector is still a separate local tool: reinstall its current
script and start it in each new session, before stream startup when studying
initial reserve. A native interruption or decoder replacement can cancel rate
control; it does not rearm automatically.

### DVR startup fallback and station comparisons

Prefer the ten-second DVR startup reserve when it can be acquired promptly.
If the source cannot provide it promptly, Steve's agreed fallback is to begin
with the available usable reserve, then use separately enabled compensation
and gradual rebuilding toward ten seconds. This is a trial policy, not an
implemented adaptive startup timeout or permission to change either running
session. Arresting depletion may make a smaller reserve useful while rebuilding;
it does not guarantee protection from interruptions during that slow climb.

At separately authorised station trials, record time to first playback and
initial reserve formation before enabling rate control, then assess sustained
depletion separately. DVR is not established as the worst case for either
startup reserve or depletion rate. Do not create extra live listeners for this
comparison without approval.

### Historical proposed MR reserve-formation check

- [ ] Capture Monkey Radio's forward reserve from stream startup, with rate
  control **off at 1×**, to establish when its roughly 30-second cushion develops:
  an immediate startup burst, gradual accumulation, or a later reconnection.
  Have passive recording ready before starting the stream, rather than waiting
  ten minutes for a slope estimate. Record wall time, media-clock progress,
  contiguous forward reserve, actual rate and decoder/reconnection boundaries;
  compare the first seconds/minutes with the subsequent stable playing range.
  Keep startup/replacement transitions separate from uninterrupted playback.
  Preserve the evidence before enabling rate control. This check does not
  authorise deployment, a reload, collector changes or an extra live listener;
  wait for the separately approved next session. Tracked as D014 in
  `~/Documents/deferred-tasks.md`.

## Manual arming and eligibility

Supports **capable browsers, native MSE only**, without user-agent restrictions.
MediaSource and `preservesPitch` support are required; pitch preservation must
already be off. HTML5 and MediaStream/WebAudio backends are not activated.
Playback remains at normal speed on unsupported backends. Capability checks
are not certification of every browser, device or codec.

While playback is stopped (not just a paused existing stream), run:

```js copy Copy Arm Rate Control
streamRateControl.arm()
```

Then start the intended stream normally. Alternatively, leave a healthy native
MSE stream playing at 1× and call the same `arm()` command when ready to enable
control. The app has already set `preservesPitch=false` at initialisation, for
mixes as well as streams; arming and stopping never toggle it.

`arm()` makes no media writes, queues no correction and leaves automation off.
It refuses an existing active/starting/releasing trial, non-unit current/default
rates or pitch preservation on. For an existing player it also requires playing
native MSE, readyState ≥3, no pause/seek/end/error or srcObject, and matching
current/src blob URLs. There must be no existing player for the stopped path.
Mid-session arming becomes `active` synchronously, so an interruption immediately
after `arm()` suspends new commands too. Before-start arming waits for the next
eligible one-second tick once playback starts, and can remain `starting` until
ready; `disable()` can cancel that wait.
Arming creates no correction schedule. Same-station interruptions
resume the existing opt-in trial after healthy supported playback returns;
a station change disarms it. After explicit disable, a new arm is required.
This does not change the library's reconnection policy or qualify other backends.

## Console commands

**Arm before controlling:** either arm while fully stopped and start the stream,
or arm during eligible 1× native-MSE playback. Wait for
`status().phase === "active"`, then choose a control command. The passive Reserve
graph/estimates do not prove it was armed. Existing tabs retain their loaded API;
this guide describes the current repository version.

**Reference only: choose commands individually; do not paste this whole list
as a script.**

```js
// REQUIRED: before startup OR during healthy unit-rate native MSE playback:
streamRateControl.arm()

// If stopped, start normally. Wait for activation, then confirm phase is "active":
streamRateControl.status()
streamRateControl.correct(-200)
streamRateControl.estimate()
streamRateControl.compensate()
streamRateControl.normal()
streamRateControl.disable()
streamRateControl.report()
```

- `correct(ppm)` adds a signed relative adjustment
  to the settled current correction and starts the existing gentle ramp on the
  next regular tick (within about one second), without a five-minute slot delay.
  For example, `correct(-200)` from normal targets −200ppm; after that ramp has
  finished, `correct(25)` targets −175ppm. Another correction during any unfinished
  rate ramp is refused, never queued. Inputs must be finite numbers; healthy,
  active native MSE playback is required. The resulting total clamps to ±500ppm;
  the returned status includes the absolute `target` rate and `limited` flag.
  Existing interruption safeguards and per-callback slew limits still apply.
  A 200ppm ramp takes about 41 seconds with regular healthy callbacks, visible or hidden.
  Known rate writes retain normalized estimate history; a fresh-start fit still
  needs ten supported minutes and resumption must pass its validation gates.
- `compensate()` also starts immediately, using a
  fresh estimate as an absolute target. No correction is scheduled or queued;
  obsolete scheduling, nudge-size and automation status fields are removed.
- Targets clamp to **0.9995–1.0005** (±500 ppm). This widens only the absolute
  envelope, not the slew. One 50 ppm change is
  0.005%; at nominal supply it changes reserve trend by only **0.18 seconds/hour**.
  Nothing here rescues near-empty buffers.
- Healthy ramps change current `playbackRate` at nominal **4.9 ppm/second**,
  using one-second setters: ≤4.9 ppm per callback and ≤elapsed-time allowance.
  Setter cost is excluded from credit. Timer delays slow a ramp, never compress
  missed steps. At 50 ppm a ramp takes about eleven seconds; 500 ppm about103.
  A full −500→+500ppm reversal takes about205 seconds. None of these changes
  imply that pitch/tempo differences are inaudible; owner listening is required.
  These are small discrete steps, not sample-scheduled continuous modulation.
- `normal()` smoothly targets 1 **immediately**, without
  waiting five minutes; the trial stays active for further commands.
  `disable()` also returns smoothly to1 but refuses new corrections and ends the
  trial at unit rate. Both clear the remembered correction; while suspended,
  `normal()` clears it at once and `disable()` also disarms the trial. Re-arming
  is allowed during healthy unit-rate playback or before startup.

## Reserve estimate and explicit compensation

`estimate()` is read-only and does not require arming. It returns the reserve
view's shared four-hour-capped estimate by default, independently of the chart's
History window or whether Reserve is visible. It returns `available: false` with
a reason until at least ten minutes of confirmed within-section MSE support
are available. Supported interruptions can reuse older support after the fresh
resumption gates above. The fit grows up to the selected window; shorter observed tails
are allowed after the ten-minute minimum. Reloads start with no history.

Short buffered reconnections have a narrower admission path. An owned retry may
provisionally preserve its unpublished analysis tail, but estimates remain
unavailable until ordinary exact frame sync, library Playing and two new advancing
pre-append observations. Observation and receipt neighbours must remain within
the existing 15s bound, with the same station, player, MSE source and advancing
programme clock. Known controller writes retain their normal rate integration.
Missing time earns no invented observations or support. Native waits, resets,
pauses/seeks, unknown clock/rate changes, PCM/failed/later-frame sync and late or
unverified resumption keep the conservative interruption path. A valid short
resumption preserves the ordinary confirmation delay; it does not bypass genuine
step/dip detection or refinement qualification. Purple dashed reconnection bands
group attempts until library Playing or termination, separately from amber native
waits and reset diamonds. Inspection reports duration, sync classification and
whether a native wait was recorded, without claiming anything about audibility.

### One Reserve low estimate source

The amber **Reserve low** trace is the sole source for display, manual estimates
and refinement. The original purple current-reserve trace and console source
selector are removed. Current forward reserve remains a numerical readout and
the hybrid recovery entry guard/completion fallback; it is not an alternative
slope source. Reserve low is also the routine reserve-level input, separately
from its slope-estimation role.

Amber uses each retained low's actual observation timestamp and media clock,
not the later five-second sample clock. Missing fresh append observations make
the amber estimate unavailable and break its continuous fitting tail; there is
no fallback to current reserve or held amber measurement. The estimate uses the
experimental joint slope/free-section-level fit, ten-minute supported minimum,
shared averaging cap and playback-continuity guards. A one-minute two-sided
median/MAD level/impulse gate (factor four, 0.25s floor) quarantines ±30s, with a
270s receipt hold before publishing, with an explicit unpublished-dependency barrier.
Missing data and interruptions discard pending tails; only supported same-station
gaps retain older confirmed evidence under the admission rules above. Frozen or
unexplained clocks, unowned source/player changes and unknown rate writes remain
hard faults. Known actuator rate writes retain history through media-clock
normalization, including suspend/reset/resume writes. Both lasting-step and
returning-dip detection use that same normalized reserve for all flank medians,
noise scales and return/overshoot comparisons. Deliberate fast-builder growth
therefore cannot itself create a level boundary or hide a returning dip; genuine
reserve disturbances remain visible. Raw reserve stays unchanged for graphs,
exports and reserve-level control. Thresholds and confirmation delays are unchanged.
A tab visibility change alone
does not invalidate it. The estimator fits accepted observations directly,
without display averaging.
Before edge detection, a negative excursion returning within at most 120
seconds may be omitted after a one-minute confirmation flank. Flank medians must
agree within max(0.1s, three robust noise scales), with 80% returning-flank support;
the departure must exceed max(0.25s, four preceding-flank noise scales). Detection
cannot restart inside a still-unconfirmed dip to shorten its measured duration.
Each flank requires eight original observations spanning at least forty-five seconds. No
positive-excursion omission or interpolation is added. Confirmed omissions retain
section history. Isolated excursions no longer split a section on their own;
unless omitted by the negative-impulse rule, they remain noisy observations in
the within-section fit. Persistent flank-level contrast still splits either step
direction. Contrast windows retain original coverage requirements and at least
four non-omitted readings per flank. If only omission makes that neighbour count
insufficient, the unsupported neighbourhood still stays out, but older confirmed
history survives in separate sections. Estimates wait for one fresh confirmed
minute after the boundary. An omission-only gap is marked supported from its first
withheld estimate, but earns no fitted or settling time. Genuinely sparse original
observations still clear history, including where their masks overlap an omission-only boundary.
When a confirmed returning dip omits the newest fitted observations, fresh
adjudicated omissions can bridge the ordinary 285s freshness check. The entire
published tail after the last fitted point must contain only unmasked, supported
omissions and span at most 135s (the 120s dip limit plus 15s accepted observation
spacing); its newest receipt must still be within 285s of now. The omitted points
never enter the slope fit or advance its `sampleMs`. Missing input, masked edges
and longer or stale tails still leave gaps. This avoids losing whole settling
intervals to confirmed short dips without changing the 23-minute support rule,
held-sample checks or the recovery-authority rule's separate fitted-sample age limit.
Retaining history does not itself grant permission to refine; scheduled
settling, cooldown and cycle qualification still apply.
This preserves longer evidence through bounded noise, not a guaranteed ±25ppm
error bound: large retained outliers, small missed steps and changing noise
occupancy can still bias an estimate, especially over short durations.
Unsupported observations still leave estimate gaps. Publishing never revises
previously released points. The four-and-a-half-minute nominal hold covers the
120s dip, its 60s returning flank, the edge detector's 60s right flank and 30s
quarantine radius. It can lengthen if a dependent decision is not ready;
stale estimates are withheld rather than force-published.
Detection can miss small/noisy edges. Display and scheduled refinement
use the same amber/growing estimate. Trace visibility changes drawing only,
never collection, estimation or playback.

Available results contain `source` (`amber`), `secondsPerHour`, `baseRate`, `nominalRate`,
`mediaSecondsPerSecond`, `observedMinutes`, `sampleCount`, `sectionCount`,
`delaySeconds` and `windowMinutes`, plus monotonic `sampleMs` and opaque
`section`/`segment`/`epoch` basis IDs. `continuity` identifies the retained history;
`supportedGap` explicitly classifies temporary unavailability. `interruption`
reports pending gap reason/age/resumption; `retainedHistory` reports retained
sample count and restart reason/age during fresh confirmation. `invalidation`
names the most recent hard-clear cause, not a current health assessment.
Old endpoint-delta
and minute-median count/scatter fields are removed. Delay is explicit: an available
estimate describes confirmed evidence, not the still-unconfirmed last four and a half minutes.
The default four-hour cap offers patient growing history across accepted sections.
For extended testing, `reserveView.averagingHours()` reads the current hours;
`reserveView.averagingHours(6)` selects a numeric 2, 3, 4 or 6 hours for this tab.
It changes both display/refinement fitting and analysis retention, not graph History.
Reducing the window prunes older analysis immediately; increasing cannot restore it.
Changing the window clears unfinished refinement settling and cycle-guard evidence,
but preserves learned correction, reserve references, recovery and playback.
Saved graph estimates retain their original window labels, with a trace break at changes.
There is no persistence or UI control; reload restores four hours. Re-selecting
the same window is a no-op. All recovery/refinement qualification safeguards remain unchanged.
The reserve-view estimate API stays read-only;
`reserveView.estimate(source)` accepts only the optional explicit source `'amber'`.
A growing fit can lag a recent direction change even while numerically stable;
the settling test does not remove this limitation.
The panel's **Remaining correction** is `(nominalRate - correctionBaseRate) * 1e6` ppm,
while the **ⓘ** details retain the absolute **Balance target** relative to 1×.
For example, −200ppm applied and −217.8ppm nominal means −17.8ppm remaining,
not another −217.8ppm nudge. `estimate()` retains the absolute nominal rate
alongside this normalized value; `compensate()` still uses the unchanged absolute
rate contract. Automatic refinement uses the normalized value as described above.
The reserve estimator is a public read-only primitive at `reserveView.estimate()`;
it accepts only the optional source `'amber'`. There is no source selector or
configurable estimate window.
It fits a common normalized slope using within-section covariance and variance,
with independent levels for accepted level/rate sections. Between-section level
differences contribute no slope leverage; known ramps need not restart history.
A command still checks live source/readiness/rate as well as the last sample.
Correlated noise, missed edges and changing supply can produce a misleading
nominal rate. Reserve thresholds do not use the estimate; refinement uses its
explicit fixed-source/window request and scheduled settling gate above.

Normalization integrates advancing media time divided by actual playback rate.
The fitted quantity is reserve plus media progress minus this unit-rate clock;
its slope against that clock gives nominal balance relative to 1×. It accounts
for non-unit rates and known ramps without substituting wall time. The result is
an **absolute playback rate**, not a ppm nudge from the current target. It balances
the measured trend only under the local linear-actuator/unchanged-supply model;
it does not rebuild lost reserve by itself or prove producer/consumer clock drift.

`compensate()` requires the existing armed/active MSE trial, healthy playback,
a settled rate and a fresh usable estimate at invocation. It immediately sets
an **absolute target**, clamped to ±500ppm, using the existing <5ppm/s ramp.
Its local report event retains the requested rate, slope, observation duration
and basis IDs. An unavailable estimate or unfinished ramp refuses the request;
the existing target is unchanged. There is no deferred execution or old-fit queue.
Lifecycle gates remain; visibility alone does not invalidate healthy playback.
A known ramp retains normalized fitting history, but a new manual compensation
still requires the actuator to have settled. This is one manually requested
action, **not periodic correction or an automatic controller**.

## Lifecycle and scheduling safety

The following describes the repository's station-scoped implementation.
Loaded pages retain their own version until a separately approved handover.

`defaultPlaybackRate` remains **1 throughout**. On a new native MSE source, the
remembered current rate is restored only after supported, healthy playback is
verified; it is not inherited blindly through the media element's default.

The selected playlist URL identifies the station, or the unwrapped endpoint
when there is no playlist. Labels, proxies and blob/decoder identities do not
identify stations. Selecting a different station clears correction and disarms
control, even before playback starts. Only the current station
is remembered in memory; switching away and back does not recall a preset,
and reload discards correction. Supported m/p/t/f playback can then automatically
enable control anew at 0ppm; other hosts remain opt-in.

Pause, seek, native waiting, ending/error, decoder/source replacement and stop
suspend control without forgetting the last applied correction. Unsupported
backends or invalid pitch/rate conditions suspend its application at 1× until
supported healthy playback returns. Stop detaches the timer and restores 1× so
mix playback cannot inherit the rate; restarting the same station restores its
correction. Native waits hold the current rate. Unfinished ramps are discarded;
the held correction is the
actual applied rate, not an uncompleted target. Explicit normal/disable clears
remembered compensation instead of restoring it after recovery.

A suspended trial accepts no new rate commands. It resumes after supported
healthy playback returns, including replacement MSE sources. Estimator guards
exclude faulty/outage observations; supported interruptions can retain confirmed
sections after validation without fitting across an outage.
The ±500ppm limit, normal healthy-playback slew and media capability checks remain.
Pitch preservation stays off from app startup; the actuator never toggles it.
Do not call internal `prepare`, `watch`, `stop` or `selectStation` hooks manually.

Visibility alone does not hold ramps, smooth release, reference acquisition, recovery or refinement. Hidden playback qualifies while its observations remain timely and its media clock advances. Actual gaps over 15 seconds, missing reserve and non-advancing clocks reset recovery evidence; the last accepted reference/baseline remain. Every callback receives at most one second's slew credit, so throttling slows a ramp rather than causing a catch-up jump. Visibility remains in diagnostics. This does not disable browser throttling: Steve's tested workaround is to leave the app unmuted and silence outside the browser, rather than combining hidden playback with app mute.

## Evidence and privacy

`report()` returns an in-memory, bounded **512-event** local study with sequence
numbers, monotonic/media times, command/reset records, targets and actual
rate changes. `discardedEvents` counts overwritten entries. Save it deliberately
before closing/reloading or before old entries rotate out. Ordinary diagnostic reports now include it under `rateControl`, subject to their existing size limit; trimmed controller events increase `discardedEvents`. The actuator itself does not upload, write files or persist across reload. Collector 6 handles local automatic refinement exports. No URL, metadata, audio or arbitrary library message is included in controller events.

Within the existing 128 KiB export budget, trimming protects up to 32 controller
events before exhausting other trimmable detail. Routine `rate` ramp writes are
removed oldest-first before any decision or unknown event type; decisions are
then removed oldest-first if necessary. Remaining events retain chronological
order. Even protected events can be removed as a last resort to fit the budget.
`controllerDiscardedEvents`, `exportDiscardedEvents` and
`protectedTailDiscardedEvents` distinguish recorder loss, export loss and the
last-resort subset; `discardedEvents` remains the recorder-plus-export total.
This does not change the controller's 512-event history or recover overwritten
events. Reports already within budget retain every available event unchanged.

Existing RS sampling observes actual rates and native rate-change boundaries,
but not targets or command intentions. During
ramps its same-rate segment eligibility deliberately fragments; don't fit a
constant-rate source slope across them. One setter/second avoids doubling native
rate events via default-rate updates, but the collector's existing 120-markers/
minute cap can still lose events during combined recovery/flooding; inspect its
explicit loss counters. Five-second samples are not sample-accurate output proof.
Already installed collectors are not updated by repository changes. Install the
current version only at a separately agreed handover.

Contract checks: `node --test tools/manual-stream-rate/actuator.test.mjs`.
The station-scoped regression fails against the frozen pre-change actuator
because an interruption changes −200ppm to 1×. Updated checks cover both signs,
±500ppm, unfinished ramps/commands, same-station restarts, proxy/endpoint changes,
unsupported backends, immediate relative/absolute corrections and explicit clearing. The real
Chromium recovery case in `tests/stream-recovery.spec.js` uses only loopback
synthetic audio and an isolated actuator scheduling clock: it retains −200ppm
through native starvation/resumption and a real replacement MSE source, then
clears it on station selection without starting the new station. Native media
and library recovery clocks are not accelerated. Logs are under
`.amp/in/artifacts/overnight-review-20261117/station-rate-*.log`.

Local startup pitch-off and supported mid-session arming qualification is in
`.amp/in/artifacts/startup-mid-session-arm/README.md`, with exact final-source
captures under `final/`. No activation content jump was detected in the tested
programme; this is not a universal inaudibility or deployment claim. The broad
suite's four historical stale 4s scale-selector failures and successful temporary
3s replays are recorded there; those records describe that validation snapshot,
not the current test result.
Native-output and recovery evidence is recorded in the thread's buffering
assessment and `.amp/in/artifacts/manual-actuator/`. The wider ±500ppm envelope
has separate native tone/reversal/unit-release/starvation-reset evidence in
`.amp/in/artifacts/rate-500/README.md` (six silent captures at 44.1/48kHz,
actual five-minute slots; no new native PCM-handoff or musical-inaudibility claim).
Synthetic qualification does not establish musical inaudibility, live DVR
benefit, 75-hour endurance or
gapless PCM handoff. A later owner listening test and explicit narrow deployment/
new-session approval remain separate gates.
