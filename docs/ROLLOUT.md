# Music app site rollout

Deploy ordinary app updates from the current working set with `~/git/mix.4st.uk/tools/deploy.sh <target>`. Browser reloads and endurance-run/collector handovers are separate actions at Steve's agreed pause.

## Deploy the requested test site

| Site | Target | Remote directory through the `home-test` bookmark |
| --- | --- | --- |
| https://m.4st.uk | `home-test` | `html/` |
| https://p.4st.uk | `home-test-p` | `test-p/` |
| https://t.4st.uk | `home-test-t` | `test-t/` |
| https://f.4st.uk | `home-test-f` | `test-f/` |

The f site is provisioned and app-deployed with LAN DNS/HTTPS verified. Browser handover remains a separate step. See the README's fourth-test-site section.

Review the working set for the requested update, then run the script with the explicit target. It deploys eligible working files, including uncommitted, untracked and ignored runtime/data assets. Ordinary test deployment needs no selective package, per-file upload list, deployed-file backup or checksum/readback manifest. An explicit request to deploy to named test sites is sufficient approval for that scope; this guide itself grants none. Production, NameCrane and infrastructure changes remain separately authorised.

For example, when deployment to p is requested:

```bash copy Copy Test Deployment
~/git/mix.4st.uk/tools/deploy.sh home-test-p
```

To deploy to all four home test sites, use `./tools/deploy.sh all-test`.
It deploys sequentially to **m → t → p → f**, with checks and file preparation
once for the whole run. Each site gets a success message; a failed transfer
stops the run before later sites. Earlier successful transfers are not rolled
back. Production and NameCrane are not included. This target deploys the app to
f too, including its first deployment; it does not reload any browser sessions.

The existing script runs lint for test targets, regenerates `streams/manifest.json` and `streams/search-index.json` (not the mixes index), temporarily cache-busts `player.html`, and mirrors with `--delete`. HTML is restored on exit; generated stream JSON remains updated locally. All targets upload the canonical `streams/proxy-config.json`, replacing temporary site-specific lists. Audio formats, named logs/rate files, `secret-config.php` and development directories are excluded; p/t/f also exclude `.well-known/`, m does not. Other remote-only files may be deleted. See `tools/deploy-config.sh` for the exact exclusions.

A successful script exit reports transfer success, not application or endurance acceptance. If it fails, report possible partial publication and investigate before retrying. Normal app deployment does not provision sites, upload Node proxy code, restart services or control browser tabs. Use normal repository verification for app changes; real-stream/report-mail checks retain their own scope and approval boundaries.

The recovery/rate behaviour is documented in [STREAM-RECOVERY.md](STREAM-RECOVERY.md) and the [manual-rate guide](../tools/manual-stream-rate/README.md). These describe repository code, not a verified inventory of each site's loaded version. Include the requested changes in the normal working-set deployment rather than reconstructing a site from older live files. Historical selective payloads remain evidence, not templates or prerequisites.

## Hand over a listener only at the agreed pause

Confirm the intended site/tab/station and agreed collector options and rate before changing the browser. Preserve other listeners, including other p tabs; shared origin storage can restore a different station. Deployment alone is not permission to reload, pause playback, replace collectors or start real streams.

The following short sequence uses collector **6** and the automatic test-site candidate. Deploying does not update an already loaded page or collector. Only exact hostnames m/p/t/f enable automatic rate control; production and other sites remain opt-in. New test pages start at 0ppm, not a historical −200ppm setting. A different initial correction needs a separately agreed manual setup, not extra commands in the default handover.

1. Pause only the agreed listener while its collector is still running, then execute `await diagnosticCollector.stop()`. Version 6 waits for pending writes and saves both MR and the final RS tail before stopping. Confirm `running: false`, successful saves and loss counters; preserve all run parts, reports and console, keeping originals. If a final save fails, collection stays running: resolve the failure before reloading. **One-time upgrade from collector 5 or earlier:** its stop does not save; first await `saveNow()` and `saveStudy()` with no write pending, then stop. If no collector is running, preserve available evidence without claiming a final save.
2. Reload only that tab. Confirm the newly deployed code and intended station before playback. Preserve other listeners; shared origin storage may restore a different station.
3. Paste the entire current `tools/diagnostic-collector/collector.js` using the [collector instructions](../tools/diagnostic-collector/README.md), then execute just:

   ```js copy Copy Collector Start
   await diagnosticCollector.start()
   ```

   Choose the dedicated diagnostics folder on that machine, not all Documents. Defaults are **12-hour reports and arrivals enabled**; the script prints its options and commands. Confirm initial MR/RS files, `running: true`, both arrival producers at 1 and no errors/losses. Reloading discards the collector; Firefox lacks this folder picker.
4. Play the intended station and check normal audio, advancing programme clock, native MSE and reserve. **No arm, correction, recovery, refinement, building or report command is needed.** On healthy supported m/p/t/f playback the app automatically arms and enables reserve recovery with refinement and 60/50-second reserve building. A saved builder opt-out/custom band is respected. Pitch preservation must already be off, as set by app startup; do not change it during playback or bypass a failed guard. The reserve reference takes a healthy minute to establish; building does not delay startup until sixty seconds are buffered.
5. After playback is established, save one combined checkpoint:

   ```js copy Copy New Run Checkpoint
   await diagnosticCollector.save()
   ```

   The returned status includes collector options, arrival producers and rate-control state. Expect `automatic: true`, `phase: 'active'`, `recovery.enabled: true` and `recovery.refinementEnabled: true`; the initial actual rate is 1. With fresh preferences, `buildingPreference` is `{ enabled: true, targetSeconds: 60, emergencyBelowSeconds: 50 }`. Only those preferences persist per site, not learning or active attempts, and other loaded tabs do not adopt changes mid-session. Each completed refinement requests an extra MR+RS save automatically. Inspect saved run identity, runtime versions, collector 6/schema 4, `arrivalRequested: true`, progressing bytes/frames/verified appends and loss counters. Controller status and events are now included in MR reports, so no separate `streamRateControl.report()` export is needed. Missing slope estimates during relearning are expected, not zero.

Display and refinement share one growing estimate capped at **six hours**;
there is no Trend window selection. History and scale controls affect drawing,
not learning. Confirmed steps, known rate ramps and validated same-station
interruptions retain supported history. Missing/refill data earn no support.
The four-and-a-half-minute confirmation hold applies, so a fresh-start estimate takes
longer than its minimum ten minutes of within-section observations.

Refinement checks every fifteen minutes independently of recovery/building,
only at a healthy settled baseline with no reserve correction or pending entry.
It uses fresh normalized Remaining correction: thirty observed minutes, twenty-three supported
minutes across a twenty-nine-minute envelope in the last thirty minutes, fresh
updates and at most 50ppm spread. Both signs beyond ±300/150/75/25ppm request
200/100/50/25ppm toward balance within existing authority limits. Completion
does not refine, and there is no provisional approval cache. Accepted changes
start a residual-dependent 3/4/6-hour minimum cooldown when settled; reversals
require six hours. A supported 24-hour, ±50ppm-mean bracket can hold ordinary
learning without suspending reserve protection. See the rate-control guide for
coverage, release and patient-surplus rules.
`status().recovery.refinementQualification` explains the latest decision;
`recovery.refinement` exposes schedule, cooldown, blocking reason and guard evidence.
A withheld refinement is not a failed recovery. Only an applied refinement
requests an extra collector save. See the manual-rate guide for full safeguards.

Successful manual rate commands or `recovery(false)` suspend automatic startup for that loaded page; they are overrides, not standard setup steps. Follow the [rate-control guide](../tools/manual-stream-rate/README.md) when deliberately overriding defaults. No baseline is persisted across reload. The current local rate controller uses actual observation continuity rather than visibility: hidden healthy playback can acquire, recover and refine; gaps over 15 seconds, non-advancing clocks and missing reserve still reset qualification. Keep the app unmuted and silence outside the browser where needed, following Steve's tested anti-throttling workaround. Already-loaded pages retain their old visibility behavior until deliberately reloaded; deployment alone does not change them.

On collector failure, missing producers, wrong code/station, failed playback or unexpected rate, preserve evidence and stop the handover rather than repeatedly reloading or changing other listeners. A short checkpoint establishes handover, not natural-recovery success or multi-day endurance. Save later incident diagnostics promptly because transition history is bounded.

## Report deployment and handover separately

Send one compact result per requested site: target/time, changes, script result and any limitations; then handover complete or pending. For a completed handover include station, old-run preservation and save/loss outcome, new run/checkpoint, audible MSE/clock progress and agreed rate. A failed or pending handover must not be reported as successful endurance testing.
