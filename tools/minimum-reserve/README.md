# DVR minimum-reserve experiment

**Local opt-in experiment.** Starting this tool needs separate approval for an
additional DVR stream connection. Never attach it to an endurance tab or paste
its recorder into an existing page. No deployment or collector installation is
required. No compensation, production-default or deployed file is changed.

## Question and scope

Observe how low **measured forward reserve** can fall during uncompensated DVR
playback before native waiting or a reset. We want a clean-playback envelope and
the evidence around its first boundary, not a supposedly universal safe minimum.
A reconnect by itself is not proof of buffer exhaustion. A CRC retry can preserve
continuity; a source change or sampling gap makes the current segment unsuitable
for an uninterrupted depletion estimate.

The requested startup buffer is 3s, overriding the universal 10s request in this
new test page. Actual starting reserve is measured, not assumed to equal 3s.
Playback stays at 1×; the rate trial is never armed. Do not deliberately accelerate,
starve, throttle, pause, seek, interrupt the network or force a low reserve.
The recorder explicitly disables automatic test-site rate control in its new
disposable page before starting; it does not control any existing listener.

At a steady 200ppm imbalance, depletion would be 0.72s/hour. That is a planning
example, not a predicted DVR rate. Six hours is a bounded first attempt, with an
optional explicit duration up to twelve hours. It may never reach the boundary,
or a network/station incident may intervene first. Both are legitimate outcomes.

## Isolation and audio-clock limitations

The tool launches its own **headed Chromium with a fresh temporary profile**;
there is no CDP connection, existing-profile access or use of an endurance tab.
It serves frozen local app assets under an intercepted `https://p.4st.uk` origin;
p's server is not fetched. It permits only c2 requests for DVR's
`88.208.218.19:9106/listen.pls` and `/stream`; other origins, redirects to other
endpoints, home/US fallback, telemetry and report submissions are blocked. The
normal resolver may make preliminary requests before actual playback.

Unlike the startup survey, this experiment does **not** create a null sink. That
would change the output clock whose relation to the stream we want to observe.
The new page's app-controlled Web Audio output gain is set to **100%**. Playback
will be audible until the user mutes only this browser's entry in the OS mixer.
Do not mute in the app or browser: silent rendering can detach the hardware sink.
Existing volumes, streams, collectors and system audio routing are never changed.

Before an approved live run, verify that the normal default output is the intended
DAC and that the new browser's output follows it. Record the actual sink/device
alongside the results and recheck after OS muting and after startup; a one-time
route check is insufficient. The first, app-silenced attempt lost its audio output
while its AudioContext still reported running at 48kHz, so those fields alone do
not prove hardware-clock use. Keep that attempt separate from audible/OS-muted
measurements.

Keep the new window visible and do not use playback/rate controls or change the
output device during the attempt. Selecting the Reserve display and its graph
scales is allowed; 0–3s gives a useful initial view of the low-reserve region.
Audible correctness cannot be assessed while OS-muted; waiting, media progress
and reserve are the objective measures.

## Plan-only command — safe now

From the repository root:

```sh
node tools/minimum-reserve/trial.mjs
```

This reads local proxy configuration and prints the settings. It does not import
Playwright, launch a browser, create an audio sink, write results or make requests.

## Future execution — not authorised by preparation

After separate approval and verifying the intended audio output, use a **new**
output directory whose parent exists:

```sh
node tools/minimum-reserve/trial.mjs --run --hours 6 \
  --output .amp/in/artifacts/dvr-minimum-reserve-UNIQUE-RUN
```

Requires local graphical session access, installed `/usr/bin/chromium`, Node
Playwright dependencies and the normal audio service. No headless fallback is
used. Existing output directories are refused. Files are private (directory 0700,
files 0600) because logs include stream addresses and possibly query strings.
There is one attempt, no automatic repetition and no station-selection option.

The first waiting/reset/validity boundary after real playback retains 15s of
recovery evidence, then closes **only its own browser**. Other termination paths
are a 60s startup deadline, the requested overall duration, recording loss/error,
Ctrl-C/SIGTERM or an independent Node watchdog. The overall duration can truncate
the aftermath. Node watchdog/interrupt results are marked as such, not a failure
threshold. Forced termination or a crash can lose the latest unwritten data;
there is no promise of a final outcome file after SIGKILL or disk failure.

The browser retains the app's existing recovery policy during those 15s. Ordinary
CRC retry events are recorded without ending the trial unless native waiting,
a reset or another validity boundary occurs. A replacement outer player, changed
native source, backward/implausible-forward clock jump, seek/pause, non-unit rate,
rate-trial arming, non-MSE backend, visibility change or sample gap over 1s ends
the eligible segment. These are **boundaries, not automatic diagnoses**. Initial
silent-placeholder playback and initial buffering are not failures.

## Evidence and reading the result

- `plan.json`: configuration, start time and hashes of the 40 frozen local assets.
- `observations.jsonl`: native media/buffer samples approximately every 100ms;
  native/library events, verified pre-append observations, source/player IDs,
  actual/default rate, readiness/visibility/context state and first boundary.
- `console.jsonl`: bounded-length warnings/errors and page errors.
- `network.jsonl`: proxy HTTP response statuses and failed requests.
- `outcome.json`: stop reason, first playback/boundary, recording loss/error and
  the app diagnostic recorder at normal completion.

Observations flush to disk about every 5s and at normal completion, rather than
waiting hours to write one giant result. The pending page queue is bounded;
recording loss stops the test and is explicitly counted. Event detail and console
text can be truncated; absence of a message is not exhaustive proof of no issue.

Reserve is only the buffered range containing the playhead. Missing reserve is
null, a real zero stays zero, and a disconnected future range is never counted.
Pre-append values retain their observation time, separate from completion time;
these are conditional verified observations, not an exhaustive minimum before
every append. The native sampled trace may miss a trough between 100ms callbacks.
No interpolation through gaps/resets is justified.

For review, identify a continuous MSE, 1×, progressing segment; inspect its lowest
native and pre-append observations, repeatably occupied reserve bands and time
spent in each band. Examine the seconds leading into the first waiting event:
was reserve actually draining towards zero, or was there a preceding network,
codec or clock event? Do not promote the last sampled reserve before waiting into
a universal threshold. A clean duration-limit result provides an observed
lower envelope only, not an unsafe boundary. Repeat in comparable conditions
before choosing a safety margin; later breadth across streams is separate work.

## Offline checks

```sh
node --check tools/minimum-reserve/trial.mjs
node --test tools/minimum-reserve/trial.test.mjs tools/startup-survey/survey.test.mjs
```

Tests use synthetic clocks, media ranges, events and saved batches, plus the
plan-only CLI. They do not launch a browser, contact any stream/proxy or access an
endurance session. Live resolution, audio routing, long-run durability and the
actual reserve boundary remain unverified until an approved real attempt.
