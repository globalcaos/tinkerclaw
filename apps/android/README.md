## OpenClaw Android App

Status: **extremely alpha**. The app is actively being rebuilt from the ground up.

### Rebuild Checklist

- [x] New 4-step onboarding flow
- [x] Connect tab with `Setup Code` + `Manual` modes
- [x] Encrypted persistence for gateway setup/auth state
- [x] Chat UI restyled
- [x] Settings UI restyled and de-duplicated (gateway controls moved to Connect)
- [x] QR code scanning in onboarding
- [x] Performance improvements
- [x] Streaming support in chat UI
- [x] Request camera/location and other permissions in onboarding/settings flow
- [x] Push notifications for gateway/chat status updates
- [x] Security hardening (biometric lock, token handling, safer defaults)
- [x] Authenticated background presence beacons
- [x] Voice tab full functionality
- [x] Screen tab full functionality
- [ ] Full end-to-end QA and release hardening

## Open in Android Studio

- Open the folder `apps/android`.

## Build / Run

```bash
cd apps/android
./gradlew :app:assemblePlayDebug
./gradlew :app:installPlayDebug
./gradlew :app:testPlayDebugUnitTest
cd ../..
bun run android:bundle:release
```

Third-party debug flavor:

```bash
cd apps/android
./gradlew :app:assembleThirdPartyDebug
./gradlew :app:installThirdPartyDebug
./gradlew :app:testThirdPartyDebugUnitTest
```

<!-- FORK 2026-10-19 (the owner: phone app) -->
In TinkerClaw the thirdParty flavor is **Jarvis**: applicationId `ai.tinkerclaw.jarvis`, name and icon in
`app/src/thirdParty/res`, versionName `<base>-jarvis`. Its versionCode is `JARVIS_VERSION_CODE` when set, else
minutes since 2026-01-01 UTC, so every build installs over the last one. All thirdParty variants (debug and
release) are signed with the key named in `~/.config/jarvis/android-signing.properties` (or the file in
`JARVIS_SIGNING_PROPERTIES`); create it once with `scripts/jarvis-signing-init.sh` and copy both files to any
other build machine. Without that file the build signs the stock way. The play flavor is unchanged.

What the Jarvis app does (code in `app/src/main/java/ai/openclaw/app/jarvis`, `ui/TinkerScreen.kt`,
`ui/TripScreen.kt`, `ui/JarvisHome.kt`, `update/AppUpdater.kt`, gated by `BuildConfig.JARVIS_APP`):

- Pairs from the phone door's pair page (`jarvis://pair?door=&device=&gw=`, asks once before accepting) or by
  pasting / scanning that link. It keeps the door list and both tokens, then points the node at the door
  (plain `ws://` on the tailnet, header `X-Jarvis-Device`), and runs the stock permission steps once.
- Home is one WebView on `<door>/tinker/`, the same page and tabs as the laptop. Doors are tried in order through
  `/door/health` (the Pi's tailnet address first, then the laptop's, editable in Settings). The page gets
  `window.JarvisNative` and `html.jarvis-app`. Back goes to `window.__jarvisBack()` first.
- The round trip button (top left) opens `<door>/trip/` and keeps the last good copy for when the door is unreachable.
- Updates itself from `<door>/door/app/latest.json` (`{versionCode, versionName, file, sha256, notes}`, APK next
  to it in the door's `app/` folder) at start and every six hours.
- Phone verbs (2026-10-23, `jarvis/JarvisVerbs.kt`): `buzz {pattern}`, `say {text, voice}`, `play {url}`,
  `notify {title, body, tap}`, `open {target}` (a screen name or a URL) and `keepAwake {minutes}`. The same code
  answers the page (`JarvisNative.buzz(...)` etc., result as a `jarvis-native` event `{ev:"verb", id, ok}`), the Pi
  (node commands `jarvis.<verb>`, app open or closed) and content-pack scripts. A new phone feature built from
  these needs no APK.
- Content pack (`jarvis/JarvisPack*.kt`, `JarvisScript.kt`): a signed zip from `<door>/door/app/pack.json`, taken at
  start and on every Firebase wake; see `scripts/phone-door/README.md`. The factory pack is
  `app/src/thirdParty/assets/pack/`. Its `voice-fx.json` holds every number of Jarvis's phone voice, read by the
  page and by `JarvisVoiceFx.kt` alike; `scripts/voice-parity.sh` checks both read all of it and that the published
  pack carries the same file. Pack scripts run in androidx `javascriptengine` (the WebView's sandbox) and see only
  the APK's `assets/jarvis-script/prelude.js`. Node commands: `jarvis.pack.status`, `jarvis.pack.update`,
  `jarvis.pack.run {event, data}`.
- Verbs version 2 (2026-11-25, `JarvisVerbs.VERSION`): `notify` takes every option, `buzz` any waveform with
  amplitudes, and `config` / `jarvis.config` stores key-values over the pack's `config.json` (`JarvisConfig.kt`),
  which also holds the tunables that used to be constants. **Rule: classify a change before building an APK**
  (`scripts/phone-door/apk-needed.sh`); ship a pack when possible; batch native changes into at most one APK a
  week unless the owner asks. Details: `scripts/phone-door/README.md`.
- Notification taps (2026-11-29, round 5): a `notify {tap}` whose target is a door path (`/zen/?card=<id>`), or a
  full URL on a known door or the phone's relay, opens in the app's own Tinker web view, on the origin that page
  uses, in all three states: the activity alive in the background (it loads at once), the process alive with no
  activity (after a push wake), and a cold start. Until the door answers the path waits in `JarvisOpen.pending`
  (10 minutes, a newer tap replaces it); a tap closes the offline PDF reader. A door address never goes to the
  phone's browser, which has no device cookie; a URL off the door still does. Back from a card that is alone in
  the history (a cold tap) shows the chat. Each notification's tap and buttons carry their own intent
  identifier, so two notifications never share a `PendingIntent`. The door logs `card-open` when the card loads.
- Location trail (2026-11-29, round 5, `jarvis/JarvisTrail.kt`): the phone takes its own fix every 10 minutes (the owner needs one at least every 15),
  screen off included, on an exact `AlarmManager` alarm (`setExactAndAllowWhileIdle` with `USE_EXACT_ALARM`; the inexact one ran 15 to 26 minutes apart on a sleeping phone),
  queues one line in `filesDir/trail.jsonl` (5000 lines at most) and posts the queue to the door's
  `POST /api/trail` over the tailnet. Config key `trail.periodMs` (in the pack's `config.json`, so a content pack changes it with no install): default 600000, `0` switches it off, else kept
  within 5 to 60 minutes. The alarm is re-armed at every process start, app open, reboot and app update.
  Off screen the fix needs location set to **Allow all the time** (`ACCESS_BACKGROUND_LOCATION`); the app opens
  Android's location page for it once per installed version, and without it writes one
  `no-background-permission` line an hour. A tick costs a few seconds: a last-known fix under 2 minutes is free;
  in deep Doze only the last-known fix is read; else a balanced fix (12 s at most), then GPS (8 s at most), then
  the post. It holds a partial wake lock of 30 s at most and never starts the node link or the foreground
  service. Each line carries the energy ledger's battery reading. `location.get` off screen answers with that
  permission too, and `device.permissions` reports `locationBackground`. The permission sits in the `main`
  manifest, so the `play` flavor declares it as well (see the Play section below).

Cleartext is allowed only to the hosts in `app/src/thirdParty/res/xml/network_security_config.xml`; a door on
a new address needs its IP there or a `*.ts.net` name. A pair link from outside the app is taken only for a door
already in the list, a `100.64.0.0/10` address, or a name under `JARVIS_TAILNET_SUFFIX` (set at build time).

`JARVIS_DEV=1` makes a test build: loopback doors (emulator plus `adb reverse`) and WebView remote debugging.
Never install a `JARVIS_DEV` build on the real phone.

`bun run android:bundle:release` auto-bumps Android `versionName`/`versionCode` in `apps/android/app/build.gradle.kts`, then builds two signed release bundles:

- Play build: `apps/android/build/release-bundles/openclaw-<version>-play-release.aab`
- Third-party build: `apps/android/build/release-bundles/openclaw-<version>-third-party-release.aab`

Flavor-specific direct Gradle tasks:

```bash
cd apps/android
./gradlew :app:bundlePlayRelease
./gradlew :app:bundleThirdPartyRelease
```

## Kotlin Lint + Format

```bash
pnpm android:lint
pnpm android:format
```

Android framework/resource lint (separate pass):

```bash
pnpm android:lint:android
```

Direct Gradle tasks:

```bash
cd apps/android
./gradlew :app:ktlintCheck :benchmark:ktlintCheck
./gradlew :app:ktlintFormat :benchmark:ktlintFormat
./gradlew :app:lintDebug
```

`gradlew` auto-detects the Android SDK at `~/Library/Android/sdk` (macOS default) if `ANDROID_SDK_ROOT` / `ANDROID_HOME` are unset.

## Macrobenchmark (Startup + Frame Timing)

```bash
cd apps/android
./gradlew :benchmark:connectedDebugAndroidTest
```

Reports are written under:

- `apps/android/benchmark/build/reports/androidTests/connected/`

## Perf CLI (low-noise)

Deterministic startup measurement + hotspot extraction with compact CLI output:

```bash
cd apps/android
./scripts/perf-startup-benchmark.sh
./scripts/perf-startup-hotspots.sh
```

Benchmark script behavior:

- Runs only `StartupMacrobenchmark#coldStartup` (10 iterations).
- Prints median/min/max/COV in one line.
- Writes timestamped snapshot JSON to `apps/android/benchmark/results/`.
- Auto-compares with previous local snapshot (or pass explicit baseline: `--baseline <old-benchmarkData.json>`).

Hotspot script behavior:

- Ensures debug app installed, captures startup `simpleperf` data for `.MainActivity`.
- Prints top DSOs, top symbols, and key app-path clues (Compose/MainActivity/WebView).
- Writes raw `perf.data` path for deeper follow-up if needed.

## Run on a Real Android Phone (USB)

1) On phone, enable **Developer options** + **USB debugging**.
2) Connect by USB and accept the debugging trust prompt on phone.
3) Verify ADB can see the device:

```bash
adb devices -l
```

4) Install + launch debug build:

```bash
pnpm android:install
pnpm android:run
```

If `adb devices -l` shows `unauthorized`, re-plug and accept the trust prompt again.

### USB-only gateway testing (no LAN dependency)

Use `adb reverse` so Android `localhost:18789` tunnels to your laptop `localhost:18789`.

Terminal A (gateway):

```bash
pnpm openclaw gateway --port 18789 --verbose
```

Terminal B (USB tunnel):

```bash
adb reverse tcp:18789 tcp:18789
```

Then in app **Connect → Manual**:

- Host: `127.0.0.1`
- Port: `18789`
- TLS: off

## Hot Reload / Fast Iteration

This app is native Kotlin + Jetpack Compose.

- For Compose UI edits: use Android Studio **Live Edit** on a debug build (works on physical devices; project `minSdk=31` already meets API requirement).
- For many non-structural code/resource changes: use Android Studio **Apply Changes**.
- For structural/native/manifest/Gradle changes: do full reinstall (`pnpm android:run`).
- Canvas web content already supports live reload when loaded from Gateway `__openclaw__/canvas/` (see `docs/platforms/android.md`).

## Connect / Pair

1) Start the gateway (on your main machine):

```bash
pnpm openclaw gateway --port 18789 --verbose
```

2) In the Android app:

- Open the **Connect** tab.
- Use **Setup Code** or **Manual** mode to connect.

3) Approve pairing (on the gateway machine):

```bash
openclaw devices list
openclaw devices approve <requestId>
```

More details: `docs/platforms/android.md`.

## Permissions

- Discovery:
  - Android 13+ (`API 33+`): `NEARBY_WIFI_DEVICES`
  - Android 12 and below: `ACCESS_FINE_LOCATION` (required for NSD scanning)
- Foreground service notification (Android 13+): `POST_NOTIFICATIONS`
- Camera:
  - `CAMERA` for `camera.snap` and `camera.clip`
  - `RECORD_AUDIO` for `camera.clip` when `includeAudio=true`

## Google Play Restricted Permissions

As of March 19, 2026, these manifest permissions are the main Google Play policy risk for this app:

- `READ_SMS`
- `SEND_SMS`
- `READ_CALL_LOG`

Why these matter:

- Google Play treats SMS and Call Log access as highly restricted. In most cases, Play only allows them for the default SMS app, default Phone app, default Assistant, or a narrow policy exception.
- Review usually involves a `Permissions Declaration Form`, policy justification, and demo video evidence in Play Console.
- If we want a Play-safe build, these should be the first permissions removed behind a dedicated product flavor / variant.

Current OpenClaw Android implication:

- APK / sideload build can keep SMS and Call Log features.
- Google Play build should exclude SMS send/search and Call Log search unless the product is intentionally positioned and approved as a default-handler exception case.
- The repo now ships this split as Android product flavors:
  - `play`: removes `READ_SMS`, `SEND_SMS`, and `READ_CALL_LOG`, and hides SMS / Call Log surfaces in onboarding, settings, and advertised node capabilities.
  - `thirdParty`: keeps the full permission set and the existing SMS / Call Log functionality.

Policy links:

- [Google Play SMS and Call Log policy](https://support.google.com/googleplay/android-developer/answer/10208820?hl=en)
- [Google Play sensitive permissions policy hub](https://support.google.com/googleplay/android-developer/answer/16558241)
- [Android default handlers guide](https://developer.android.com/guide/topics/permissions/default-handlers)

Other Play-restricted surfaces to watch if added later:

- `ACCESS_BACKGROUND_LOCATION`
- `MANAGE_EXTERNAL_STORAGE`
- `QUERY_ALL_PACKAGES`
- `REQUEST_INSTALL_PACKAGES`
- `AccessibilityService`

Reference links:

- [Background location policy](https://support.google.com/googleplay/android-developer/answer/9799150)
- [AccessibilityService policy](https://support.google.com/googleplay/android-developer/answer/10964491?hl=en-GB)
- [Photo and Video Permissions policy](https://support.google.com/googleplay/android-developer/answer/14594990)

## Integration Capability Test (Preconditioned)

This suite assumes setup is already done manually. It does **not** install/run/pair automatically.

Pre-req checklist:

1) Gateway is running and reachable from the Android app.
2) Android app is connected to that gateway and `openclaw nodes status` shows it as paired + connected.
3) App stays unlocked and in foreground for the whole run.
4) Open the app **Screen** tab and keep it active during the run (canvas/A2UI commands require the canvas WebView attached there).
5) Grant runtime permissions for capabilities you expect to pass (camera/mic/location/notification listener/location, etc.).
6) No interactive system dialogs should be pending before test start.
7) Canvas host is enabled and reachable from the device (do not run gateway with `OPENCLAW_SKIP_CANVAS_HOST=1`; startup logs should include `canvas host mounted at .../__openclaw__/`).
8) Local operator test client pairing is approved. If first run fails with `pairing required`, approve latest pending device pairing request, then rerun:
9) For A2UI checks, keep the app on **Screen** tab; the node now auto-refreshes canvas capability once on first A2UI reachability failure (TTL-safe retry).

```bash
openclaw devices list
openclaw devices approve --latest
```

Run:

```bash
pnpm android:test:integration
```

Optional overrides:

- `OPENCLAW_ANDROID_GATEWAY_URL=ws://...` (default: from your local OpenClaw config)
- `OPENCLAW_ANDROID_GATEWAY_TOKEN=...`
- `OPENCLAW_ANDROID_GATEWAY_PASSWORD=...`
- `OPENCLAW_ANDROID_NODE_ID=...` or `OPENCLAW_ANDROID_NODE_NAME=...`

What it does:

- Reads `node.describe` command list from the selected Android node.
- Invokes advertised non-interactive commands.
- Skips `screen.record` in this suite (Android requires interactive per-invocation screen-capture consent).
- Asserts command contracts (success or expected deterministic error for safe-invalid calls like `sms.send` and `notifications.actions`).

Common failure quick-fixes:

- `pairing required` before tests start:
  - approve pending device pairing (`openclaw devices approve --latest`) and rerun.
- `A2UI host not reachable` / `A2UI_HOST_NOT_CONFIGURED`:
  - ensure gateway canvas host is running and reachable, keep the app on the **Screen** tab. The app will auto-refresh canvas capability once; if it still fails, reconnect app and rerun.
- `NODE_BACKGROUND_UNAVAILABLE: canvas unavailable`:
  - app is not effectively ready for canvas commands; keep app foregrounded and **Screen** tab active.

## Contributions

This Android app is currently being rebuilt.
Maintainer: @obviyus. For issues/questions/contributions, please open an issue or reach out on Discord.
