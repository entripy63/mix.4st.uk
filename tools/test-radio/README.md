# Controlled public test radio

An isolated synthetic MP3 source on **player.opt9**, for exercising the real
app's normal Add stream, proxy, decoding and fault-detection paths. It does not
alter the app or the existing `/opt/stream-proxy` service.

Public URL: **https://t.4st.uk/test-radio/tone.mp3**

The service starts **off**: the URL returns 503 until privately enabled. It is
installed and started, but deliberately **not enabled at boot**. No DNS or
firewall changes were needed. The public URL carries only generated audio;
it is not secret or authenticated.

## Controls from Tantour

Start a test window with a quiet 440 Hz tone:

```sh
ssh player.opt9 'sudo curl -fsS --unix-socket /run/test-radio/control.sock -X POST http://localhost/mode/tone'
```

Add the public URL through the app's ordinary **Add stream** field, then press
its Play button. Use a separate browser profile/session, not an endurance test
or a page someone is listening to. The tone is synthetic, mono, 128 kbps,
44.1 kHz, approximately 0.04 peak before decoding, not normal listening content.

Replace `tone` in the command with:

- `silence`: continue sending valid MP3 audio containing silence. Playback time
  should advance after the existing audio buffer drains.
- `hold`: stop sending bytes without closing existing connections. Playback
  should stall after buffering is exhausted. Apache's upstream inactivity
  timeout is 180 seconds, so this is not an indefinite connection hold.
- `tone`: resume normal generated audio, including on held connections.
- `off`: close test connections and reject subsequent playback with 503.

All connected `tone.mp3` listeners share the selected mode. Every non-off mode command
opens/renews a **15-minute window**, after which the service switches off and
closes its connections. Each connection also has a **10-minute maximum**;
at most **four** audio connections are accepted simultaneously. Slow consumers
are disconnected instead of accumulating audio in memory. These bounds are not
an authentication system; disable the source when not testing.

Status, without renewing the window:

```sh
ssh player.opt9 'sudo curl -fsS --unix-socket /run/test-radio/control.sock http://localhost/status'
```

The controls use a Unix socket inside `/run/test-radio` (mode 0700). They are
not served on a TCP control port or exposed through Apache.

**Report delivery is separate:** enabling this source does not suppress app
reports. For fault tests, intercept `/report.php` in the dedicated test browser
before loading the app, until actual test-mail delivery has been approved.
The minimal-reporting files are deployed to t only; other sites require separate
deployment approval. The old long-running t tab retains its loaded client code.

## Endurance extension

The source also implements `/test-radio/endurance.mp3`. It loops the same
complete tone frames but has independent, private controls for long-duration
supply-rate tests. Source commit `39530fe` was installed on player.opt9 on
7 December 2026, restarting only test-radio after confirming zero clients.
Both endpoints remain off with zero clients; loopback and HTTPS HEAD checks
returned 503. Short browser qualification subsequently passed in disposable
Chromium and Firefox sessions, as recorded below; multi-day endurance behaviour
remains untested. No app deployment or existing playback-session changes
accompanied deployment or qualification.

The previous source is preserved on player.opt9 at
`/var/backups/test-radio/20261207T152812Z-before-39530fe/server.mjs`.
Installed source SHA-256 is
`f024d5ad6954d9d9c3354e89c9084b2877f060d8710cf9b1833cfdedece43421`.
The audio clips, service unit, Apache vhost and live proxy code retained their
pre-deployment hashes; Apache and stream-proxy MainPIDs remained unchanged.
The listener is still loopback-only, controls remain in a mode-0700 runtime
directory and boot enablement remains disabled. Normal app deployment does not
install this service code; future installation/restart and live testing need approval.

### Short browser qualification, 7 December 2026

Fresh headless Chromium and Firefox sessions ran sequentially at low priority,
using the deployed t app's normal Add stream and Play controls through C2.
Each used isolated browser storage and a disposable null audio sink; existing
browser profiles, outputs and playback sessions were not accessed. Requests to
`report.php`, `rate-observation.php` and `ping.php` were intercepted before
navigation. Audio decoding and clocks remained real, without injected samples
or accelerated time.

- Both acquired current and low reserve references near ten seconds. One
  private 330-second burst raised usable Reserve low to **339.952s in Chromium**
  and **339.949s in Firefox** at the post-burst snapshots, with decoded tone
  RMS around 0.027 and advancing programme clocks.
- Playback retained the same decoder/source and approximately ten-second
  references through the burst and subsequent +1000/−1000/0ppm supply commands.
  No interruption transitions or new source pacing losses occurred between
  reference acquisition and the end of those commands.
- Deliberate pause/resume closed and reopened the connection. Reserve returned
  near ten seconds, with no repeated burst or deadline renewal. Private off
  closed the source connection; after browser teardown, both public endpoints
  returned 503 and private status showed off with zero clients.
- The first Chromium harness run incorrectly required zero lifetime pacing
  loss, including unused fractional credit discarded by its initial probe.
  Its 25ms loss was already present before playback and did not grow during the
  burst. The corrected check requires no increase from the acquired-reference
  baseline; the complete rerun passed, as did Firefox. No service/app code changed.

Evidence and the qualification script are retained locally under
`.amp/in/artifacts/endurance-browser/`, with full logs alongside that directory.
The deployed app reported `stream-player.js` asset version `1d48d893fd`; this
qualifies source delivery and browser buffering, not the newer local surplus
controller or its multi-day decisions. No startup-burst/high-reference variant
or long-term offset accuracy was tested. Before a separately approved endurance
trial, verify the chosen app build and measured balance/correction relationship.

Private HTTP controls on the existing Unix socket (all actions use POST):

| Path | Behaviour |
| --- | --- |
| `/endurance/arm?hours=168&ppm=175` | Explicit window, minimum one minute, maximum seven days. Signed supply offset defaults to zero and is bounded to ±1000 ppm. An active window cannot be renewed. |
| `/endurance/ppm?value=-175` | Change subsequent supply pacing on the current connection, without changing its deadline. |
| `/endurance/burst?seconds=330` | Once per armed run, supply additional audio; default 330 seconds, maximum 360, minimum 0.001. Requires an already connected endurance client. |
| `/endurance/off` | Close the endurance client and disable this endpoint only. |
| `/status` (GET) | Read-only status; never renews either window. |

The public endpoints accept no control parameters. The local source also accepts
the app's exact optional `?icy=1` compatibility query on both audio paths,
including OPTIONS preflight and HEAD; other query parameters, duplicate flags
and different values remain rejected. Metadata framing still depends only on
the `Icy-MetaData` request header.
Both sources start off after process restart. Endurance permits **one** audio connection, within the existing
**four total** ceiling; HEAD/OPTIONS do not consume an audio slot or burst.
Requests, reconnects, status checks and rate changes cannot extend the original
armed deadline. `/mode/off` affects only the original short-test source;
`/endurance/off` affects only endurance. Stop the service to disable both.

The query compatibility fix was deployed on 7 December 2026 at 21:15 GMT by
replacing only `/opt/test-radio/server.mjs` and restarting `test-radio.service`,
after confirming zero connected clients. The installed SHA-256 is
`95e2250c72423813b5c7c09b67c6b7389a7ba5b5496335616eb51179e6292529`;
the prior file is preserved at
`/opt/test-radio/rollback-icy-query-20261207T211543Z/server.mjs`.
Public OPTIONS with `?icy=1` returned 204 with CORS headers; HEAD returned the
expected 503 with CORS while disabled. Post-restart status was off, zero clients,
endurance unarmed. Apache and live-proxy MainPIDs, audio assets and service unit
were unchanged. No audio GET, browser check, re-arm or playback-session change
accompanied this deployment; direct Firefox playback remains to be checked.

Positive ppm sends audio faster than nominal playback; negative ppm sends it
slower. Whole MP3 frames are paced with fractional credit retained, including
small offsets such as 25 ppm. There is no real-time encoder or per-frame logging.

### Deliberate early reserve boost

The burst is a separate private command, **not automatic on first GET**: a
resolver probe must not consume it. After confirming the intended player is
connected, request it once. Burst delivery is at most **20× nominal total**,
then returns to the configured ppm pacing. A 330-second extra allowance takes
about 17.4 seconds at that ceiling. The actual reserve seen by the browser is
not guaranteed and must be checked in the eventual live test.

For the primary surplus-safeguard test, first let the normal approximately
10-second reference settle, then request the burst. Requesting it immediately
after connection is a separate startup/high-reference experiment. On disconnect,
any unused burst is cancelled; retrying never repeats it. A new explicitly
armed run is required to obtain another burst.

Supply offset alone does not reproduce an over-corrected playback system:
the safeguard only releases an existing slowdown, never speeds playback above
normal. A meaningful release test needs a measured negative nominal balance
and a more-negative applied correction, so release can eventually stop growth.

### Bounds, counters and local tests

There is no unbounded byte queue. A slow endurance consumer pauses delivery for
at most ten seconds awaiting drain, then disconnects. Unsent burst credit is
retained during that wait, but ordinary lost supply is not caught up. Scheduler
delays also receive at most 250 ms of supply credit per callback; longer gaps
are counted as lost instead of creating an uncontrolled burst.

Nested `endurance` status contains accepted frame/audio totals, cumulative
connected seconds, elapsed time since arming, remaining window, known pacing
losses, requested/delivered burst allowance, unallocated burst allowance,
disconnect count and last reason. Sub-frame pending credit may make burst
remaining plus delivered slightly less than requested. These are server-side
delivery counters, **not proof of browser receipt, decoding or reserve**.
Counters are in memory and reset on a new arm/process restart. Investigate any
pacing losses before interpreting a measured imbalance as the requested offset.

At 128 kbps, one listener uses approximately **1.38 GB/day, 9.68 GB/week** of
audio, plus protocol overhead; the burst peaks around **2.56 Mbps**. A live
trial uses home-server bandwidth and requires separate approval.

Run the focused local checks at low priority:

```sh
nice -n 19 node --test tools/test-radio/server.test.mjs
```

The tests exercise actual request handlers with deterministic time, complete
identifiable MPEG-frame fixtures and an ephemeral loopback HTTP/Unix-socket
integration. They cover signed pacing, changes of direction, finite bursts,
probe/retry boundaries, slow consumers, deadlines, ICY framing and preservation
of the original short-test limits. They do not decode audio in a browser or
verify a seven-day live run, public routing or the installed server version.

## Installation and separation

Source files in this directory:

- `server.mjs`: Node service; audio listener is **127.0.0.1:8090** only.
- `server.test.mjs`: offline pacing/control tests and local transport integration.
- `generate-audio.py`: generates four-second tone/silence MP3 clips locally
  using `libmp3lame.so.0`. Disables the MP3 bit reservoir and tags, allowing
  frame-aligned looping and switching without cross-frame dependencies.
- `test-radio.service`: sandboxed systemd service using a dynamic user.

Generate assets into a staging directory, not the website:

```sh
python3 tools/test-radio/generate-audio.py /path/to/staging
```

The installed files are `/opt/test-radio/{server.mjs,tone.mp3,silence.mp3}`,
root-owned and world-readable, plus
`/etc/systemd/system/test-radio.service`. Node reads the generated clips into
memory. No encoder or npm dependencies are needed on the server.

Only the HTTPS vhost in `/etc/apache2/sites-available/t.4st.uk.conf` has these
additional directives, before its existing Directory block:

```apache
ProxyPass /test-radio/ http://127.0.0.1:8090/test-radio/ connectiontimeout=5 timeout=180
ProxyPassReverse /test-radio/ http://127.0.0.1:8090/test-radio/
```

Keep service files outside `/var/www/test-t` and `/var/www/html`: normal site
deployments mirror-delete files. Never write to `/opt/stream-proxy/index.js`;
its watcher can restart the live proxy.

Initial installation used `systemd-analyze verify`, `systemctl daemon-reload`,
`systemctl start test-radio`, `apache2ctl configtest`, then **reload**, not
restart, of Apache. On a later restart the source returns to off. Inspect
current state and obtain approval before future shared-server changes.

## Verification on 5 November 2026

- Public HTTPS returns 503 while off and 200 `audio/mpeg` while enabled;
  public control-path attempts return 404.
- Public pacing delivered approximately 16 kB/s. Requested ICY metadata used
  valid empty blocks every 16384 audio bytes.
- A held public connection remained open without receiving bytes, then
  resumed delivery on that same connection.
- Four simultaneous connections succeeded; a fifth returned 503.
- A fresh headless Chromium session added the public URL through the deployed
  t site's normal UI and played through **c2.proxy.4st.uk**, without changing
  proxy selection or playback code.
- Decoded input RMS changed from approximately **0.0273** for the tone to
  **0**, while media time advanced from **4.04 to 6.04 seconds**, then returned
  to approximately **0.0254** after resuming the tone. Existing website/report
  beacons were blocked in that dedicated browser; no report mail was sent.
- Apache MainPID **649388** and stream-proxy MainPID **408491** were unchanged
  by installation. The test source was returned to off afterward.

The source checks did not wait out the 10/15-minute safety deadlines or perform
a long-duration endurance run.

### Real reporting checks

The six reporting files (`report.php`, `reports.php`, `report.js`, `player.css`,
`reporting.html`, cache-busted `player.html`) were subsequently deployed to t
with approval. Per-file atomic replacements installed the endpoint first and
HTML last. Protected pre-deploy copies are in
`player.opt9:~/.local/state/mix-reporting-deploy/20261105-reporting/old/`.
Playback code, audio workers and proxy configuration remained byte-identical;
neither Apache nor the live proxy was restarted or reloaded for this deployment.

Fresh Chromium and Firefox sessions used the deployed app's normal Add stream
interface, real MP3 decoding and c2 proxy routing, with real time (no accelerated
clock or injected fault events). Only outgoing `/report.php` requests were
intercepted, plus the unrelated usage beacon was blocked:

- Forty seconds of healthy playback advanced the media clock by approximately
  forty seconds in each browser and produced no persistent faults or reports.
- Sustained encoded silence produced a `silent-audio` report in each browser.
  Three/four repeated detections still produced only one upload attempt.
- Chromium received a simulated 204 success; Firefox received a simulated 503
  failure. Both retained the local problem; neither repeated the upload.
- Withholding audio until the real playback buffer ran out produced a
  `stalled-playback` report in each browser.
- Opted-out sessions still detected/saved genuine silence, but sent no reports.
- Captured requests contained exactly the compact allowlist, the independently
  calculated SHA-256 fingerprint of the public source, and distinct random page
  IDs. They contained no raw stream URL, nickname, cookie or referrer.

Captured real browser payloads were replayed through a byte-identical copy of
the deployed endpoint using PHP on player.opt9, bound to loopback, with a
per-process mail transport that only captured output to a temporary file.
Valid silence/stall reports returned 204; saved records and captured mail omitted
identity/raw URLs. Old detailed automatic reports and extra fault fields returned
422 before logging/mail. A manual report remained compatible, and the fourth
accepted-format submission returned 429 under the shared three/hour limit.
The temporary PHP server, test logs and captured mail were removed afterwards.

**No actual email delivery was tested or authorized.** The public PHP/Apache
submission path was intercepted in the browsers, not exercised end to end.
WebKit and real decoder-restart exhaustion were not exercised by these live
checks. Local controlled tests cover the restart-limit payload, fingerprint
normalisation and the asynchronous opt-out boundary separately. The public
source was returned to off with zero connections after the live checks.

## Stop and rollback

`off` is normally sufficient. To stop the isolated service entirely:

```sh
ssh player.opt9 'sudo systemctl stop test-radio'
```

To start it again (still initially off):

```sh
ssh player.opt9 'sudo systemctl start test-radio'
```

For complete removal, remove **only** the two ProxyPass directives and their
test-radio comment from the current t HTTPS vhost, check Apache configuration,
and gracefully reload. Then stop/remove the test-radio unit and its own files,
and reload systemd. Preserve unrelated later edits. A pre-install vhost copy is
at `/opt/test-radio/t.4st.uk.conf.before-test-radio`; do not blindly restore it
over later changes. Leave the existing proxy, app roots, TLS and DNS alone.
