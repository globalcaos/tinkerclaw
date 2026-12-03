# Phone door

**What it is for:** the Jarvis Android app (and a plain phone browser) opens the same Tinker page the laptop opens: same tabs, same chats. The door listens on the tailnet address only, lets nothing through without a device token, and pipes everything else, HTTP and WebSocket, to the loopback `tinker-prod-ui` (127.0.0.1:18793).

**How it works:** a device token arrives as cookie `jarvis_device` or header `X-Jarvis-Device`; when both come, either one may match, so a stale cookie cannot hide a good header. The door keeps only the sha256 in `~/.openclaw/data/phone-door/devices.json` and compares it timing-safe. Before forwarding, it rewrites Host, Origin and Referer to `127.0.0.1:18793`, so prod-ui and the gateway see the laptop's own page, and it removes the device cookie and header. Eight different bad credentials from one address within 10 minutes get a 429 for the rest of that window; one stale token replayed by a reconnect loop counts once, and a valid token is never refused. Logins, pairings, revocations and 429s (one line per address per window) go to `audit.jsonl`. Tokens never do.

**Origin check:** cookies are not port-scoped, so any other web server on the door's IP is "same-site" and its pages get the device cookie. Because the door rewrites Origin to the loopback one, it checks first: a request whose Origin (or, on a write with no Origin, Referer) is not the door's own host gets 403, HTTP and WebSocket alike. Clients that send no Origin, like the app's native node, pass. Even so, run no other web service on the door's IP: whatever listens there receives the device cookie from the phone's browser. On the laptop today a `trip-review` server listens on `0.0.0.0:8740`.

**What would change it:** the gateway getting its own per-device auth, or the phone needing its own tab list (then the door would send an `x-tinker-seat`, as `scripts/hive-door` does).

## Routes

| Route                                                    | Auth          | What                                                                           |
| -------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------ |
| `GET /door/health`                                       | open          | `ok` (the app probes door candidates with it)                                  |
| `GET/POST /door/login`                                   | open          | paste a token, get the cookie, go to `/tinker/`                                |
| `GET /door/pair?code=`, `POST /door/pair`                | one-time code | sets the cookie, offers the APK and the `jarvis://pair?door=&device=&gw=` link |
| `GET /door/whoami`                                       | device        | id, name, last seen                                                            |
| `GET /door/app/latest.json`, `/door/app/<file>.apk`      | device        | from `<dir>/app/`                                                              |
| `GET /door/app/pack.json`, `/door/app/pack-<v>.zip`      | device        | the signed content pack, from `<dir>/app/` (see below)                         |
| `GET /door/app/installed`, `/door/app/pack-installed`    | device        | the app reports a build / a pack outcome; one `audit.jsonl` line each          |
| `POST /api/ledger`                                       | device        | the app's energy ledger, appended to `<dir>/ledger.jsonl` (`.1` at 20 MB)      |
| `POST /api/trail`                                        | device        | the app's location ticks, appended to the trail file (see below)               |
| `GET /trip/`, `/trip/trip.json`, `/trip/trip-state.json` | device        | from `TRIP_DIR` (`~/.openclaw/data/trip`)                                      |
| anything else                                            | device        | proxied to tinker-prod-ui                                                      |

## The location trail: `POST /api/trail` (2026-11-29)

The app takes its location every 10 minutes (config key `trail.periodMs`), screen off included, and posts each tick at once with any
it could not send before (it keeps up to 5000). The door appends them to `PHONE_DOOR_TRAIL` (default `~/.openclaw/data/find-my-phone/trail.jsonl`,
the file the Pi's own location asks write too). The folder is created 0700 and the file 0600 when they
are new; an existing file keeps its mode.

- Body: wire format v1, one JSON object per line, oldest first, at most 256 kB (else 413). A line over
  4 kB is skipped. A line is stored only if `t` is within the last 60 days or the next 10 minutes, `ok` is
  a boolean, and a fix has `lat`, `lon` and `fixAt` in range (`acc` may be missing), a miss an `err`.
  `why`, `src`, `app`, `ms` and `bat` are kept only when of the right type; other keys are dropped.
- Row: `{askedAt, ok, lat, lon, acc, fixAt, source, via: "phone", why, app, ms, bat, device, receivedAt}`
  for a fix, `{askedAt, ok: false, error: "phone: <err>", via: "phone", why, app, ms, bat, device,
receivedAt}` for a miss. `askedAt` and `fixAt` are UTC to the second, `acc` whole metres, `device` the
  device name.
- Duplicates: the phone sends a batch again when it missed the 200. A line whose `askedAt` this device
  already has in a `"via":"phone"` row in the newest 256 kB of the file, or earlier in the same request,
  is not written. Rows of the other writer (no `via`) and lines that do not parse are passed over.
- Answer: 200 `{"ok":true,"stored":n,"duplicates":n,"skipped":n}`, also when nothing was stored. The
  phone drops what it sent on any 200.
- The trail is the owner's location history: no coordinate goes to `audit.jsonl`, the console or an
  answer, and the door has no way to read the trail back.

## A tap reaches its card: `card-open` (2026-11-29)

A GET by a paired device of `/zen` or `/zen/...` with a non-empty `card` in the query writes one
`audit.jsonl` line `{event: "card-open", device: <device id>, card: <first 120 characters>}`. It is the
Pi's proof that a tap on a notification opened its card. The request is forwarded exactly as before.

A click on a card link inside Zen Mail opens the same address, so the line also carries `src` (first 20
characters) when the query has one. Zen Mail's alerts end their address in `&src=tap`: count only lines
with `"src":"tap"` as taps.

## Run

```bash
node scripts/phone-door/devices.mjs add "the architect flip phone"   # prints the token ONCE and a pairing URL (15 min, one use)
PHONE_DOOR_BIND=100.64.0.20 node scripts/phone-door/door.mjs
```

On the phone, in this order (2026-10-19: the architect's scan gave a blank page because Tailscale was off, then the app asked for its own QR):

1. Turn Tailscale on. The pairing URL is a tailnet address, so without it the page is blank. `tailscale status` on the laptop shows the phone as offline when this is the cause, and `audit.jsonl` has no request from it.
2. Open the pairing URL in the phone's browser, then tap **Download the Jarvis app** and install it.
3. Go back to the browser and tap **Open in Jarvis**. Never use the app's own setup QR scanner: the `jarvis://pair` link is what configures the app.

As a service: copy `phone-door.service` to `~/.config/systemd/user/`, fill in `<node>`, `<repo>` and the bind IP, then `systemctl --user enable --now phone-door`.

Also: `devices.mjs list`, `devices.mjs revoke <id>` (the next request is refused; open WebSockets and open HTTP streams such as the event stream are cut within 5 s), `devices.mjs pair-code <id>` (new pairing URL for a device you already have). The pairing URL's host comes from `--door http://host:port`, `PHONE_DOOR_PUBLIC_URL`, `PHONE_DOOR_BIND`, or `tailscale ip -4`, in that order.

The door will not start without `PHONE_DOOR_BIND`. It takes only an IP address, and it refuses `0.0.0.0`, `::` and their other spellings unless `PHONE_DOOR_ALLOW_ANY=1`; after `listen()` it checks the address it actually got as well.

## Pairing codes and the raw token

The app needs the raw device token, but the door stores only hashes. So a pairing code row in `pair-codes.json` (0600, like `devices.json`) holds the token it will hand out, and that row is deleted when the code is used. While the door runs it also drops expired rows within a minute (and once at start), so a raw token stays on disk about 15 minutes at most, and only for a code nobody has used yet.

Opening the pairing URL does not spend the code. The GET shows a form that posts the code at once by script (a button does it without script), and only that POST pairs. A link preview (WhatsApp Web on the laptop, say) only GETs the URL, so it cannot use up the code before the phone does. `add` puts the new device's token behind its first code. `pair-code` mints a fresh token instead, and it becomes the device's token when the code is used, so re-pairing rotates the device and the old token stops working. Revoking a device deletes its pending codes. Reloading the pair page after the code is spent still works, because the cookie the first visit set is enough to rebuild the page.

The `gw=` part of the deep link is the gateway token, read from `~/.openclaw/openclaw.json` (`gateway.auth.token`) on every pair page. The gateway stays on loopback, so that token only works through the door. The trade-off: `jarvis://` is a custom scheme, and any app on the phone can register it and receive both tokens. A verified https App Link, or the app fetching the gateway token from the door after pairing, would close that; neither is built.

## Content pack (2026-10-23)

What changes on the phone without an APK: `voice-fx.json` (the voice numbers the page and the app share), `main.js` (scripts the app runs in its sandboxed JavaScript engine, which can only call the six phone verbs `buzz`, `say`, `play`, `notify`, `open`, `keepAwake`) and anything else in the pack source, `apps/android/app/src/thirdParty/assets/pack/` (the same folder is the factory pack inside the APK).

- Once per signer machine: `node scripts/phone-door/pack.mjs keygen` writes `~/.config/jarvis-pack/private.pem` (mode 600, never in git) and `public.b64`. The next APK build bakes `public.b64` in; an APK built without it never takes a pack.
- Publish: `bash scripts/phone-door/pack-publish.sh`. It signs the zip (ed25519 over the zip bytes), writes `pack-<version>.zip` and `pack.json` (`{version, file, sha256, size, sig}`) into `<dir>/app/`, sends `jarvis.pack.update` to the phone and waits for the `pack-installed` audit line. Versions only grow (minutes since 2026-01-01, or the last one plus one).
- The app checks size, sha256 and signature, unpacks into its own `files/pack/<version>`, runs the pack's `start` handler and only then switches; a throw there drops the pack and keeps the previous one. It looks for a new pack at start and on every Firebase wake. `jarvis.pack.status` shows the active, previous and refused versions and whether the phone has the JS engine.

### Pack first, APK only for new native reach (rule since 2026-11-25)

Between 2026-10-23 and 2026-11-25, 19 APKs went out against 3 packs; about half carried tweaks a pack could have carried, because the verbs had their options hardcoded. So:

1. **Classify first.** `bash scripts/phone-door/apk-needed.sh [diff range, default develop...HEAD]` lists the changed files under `apps/android` and says `PACK-OK` (exit 0: only pack files, Pi-side scripts, tests or docs) or `NATIVE` (exit 2) with the native files.
2. **Pack when possible.** Before writing Kotlin, check whether a verb option, a `config.json` key or a pack script already reaches it.
3. **Batch native changes.** At most one APK a week, unless the owner asks for one.

Verbs version 2 (`jarvis.pack.status` reports `verbs` and `verbNames`; a pack can read `ctx.verbs`):

- `notify {title, body, tap, importance: default|high|timeSensitive|silent, ongoing, tag | id, actions: [{label, tap}] (max 3), vibrate: [delay, on, off ...], amplitudes, sound: false, cancel: true}`. The same tag or id replaces a notification; `cancel` with a tag or id removes it (an ongoing one cannot be swiped). `vibrate` plays on top of the channel's own vibration, so pair it with `sound: false` for a custom pattern alone. Old calls (`priority: "timeSensitive"`) read as before.
- `buzz {timings: [delay, on, off ...], amplitudes}`: any waveform (64 steps, 10 s a step, 30 s in all; amplitudes 0-255 or -1). `buzz {pattern}` and `buzz {}` (the owner's pattern) work as before.
- `config {set: {key: value | null}, unset: [key]}`, node command `jarvis.config`: local key-values over the pack's `config.json`. Pack scripts call `jarvis.setConfig(values)` and read the merged values as `ctx.config`. Prelude helpers: `jarvis.vibrate(timings, amplitudes)`, `jarvis.notify({...})`, `jarvis.buzz({...})`, `jarvis.badge(count, titles)`.

Tunables in `config.json` (defaults = the values that were hardcoded): `buzz.long`/`buzz.short`/`buzz.gap` (ms of the owner's buzz marks), `link.idleDropMs` (off screen and idle, drop the node link; 180000) and `link.pushIdleDropMs` (the same after a push wake; 45000), `reader.leadSilenceMs` (silence before each read-aloud sentence; 0), `notify.importance` (when a call names none), `badge.maxTitles` (6). Each is clamped to a safe range in the app. The unread count rule itself already lives on the Pi (`phone-badge.mjs`).

## Tests

`node --test scripts/phone-door/door.test.mjs scripts/phone-door/pack.test.mjs scripts/phone-door/phone-badge.test.mjs`

## Looking at the phone from the host

`scripts/phone-door/phone-look.sh --eval '<js>'` runs JavaScript in the Tinker page on the paired phone and
prints the result; `--shot out.jpg` saves a screenshot; `--eval-file f.js` reads the JS from a file. A UI
change for the phone is checked with it, not with a hand-built script in `/tmp`. Touch handlers can be
exercised by dispatching synthetic `PointerEvent`s (`pointerType:"touch"`) through `--eval`, as long as the
needed view is already on screen: never switch the architect's view to set up a test.

## The app icon's number (2026-10-28)

`phone-badge.mjs` (unit `phone-badge.service`) keeps the Jarvis icon's number equal to the Tinker chats with an
unread result: the rule of `tinker-ui/src/tab-attention.ts` on the shared page state and the gateway's session
rows, sent as `jarvis.badge {count, titles}` when it changes (the gateway wakes a sleeping app). In the app,
`JarvisBadge.kt` is the only notification on a badging channel; every other channel has badges off.
`PHONE_BADGE_DRY=1 node scripts/phone-door/phone-badge.mjs` prints the current count and sends nothing.

## streams.jsonl: who owns each WebSocket (2026-11-29)

The door pipes WebSockets as raw bytes, so a socket that stays open on a sleeping phone had no name.
It now writes `<door dir>/streams.jsonl` (mode 0600, renamed to `streams.jsonl.1` at 2 MB): one `open`
line when a WebSocket is accepted and one `close` line when it ends.

- `open`: `at`, `boot` (one value per door start), `id`, `device`, `kind`, `path` (no query string), `port`
  (the peer port, the same number `ss` shows).
- `close`: `id`, `device`, `ms`, `rx` and `tx` (bytes from and to the device).
- `role`: `id`, `device`, `role` (`node` or `operator`) and `client` (the client's mode, else its id), read
  from the socket's sign-in, the first data frame the client sends. The door reads a copy of those bytes
  (`firstDataFrame`, `signInOf`) for at most 64 kB or 15 s and never changes or holds them. No line: the
  role is unknown (no sign-in, a fragmented or compressed frame, anything else).
- `kind` is `native` for the app's own gateway link (OkHttp), `page` for a browser or WebView page,
  `other` for the rest (`streamKind` in `door.mjs`), and `sse` for the page's event stream
  `/api/ui-events`, an HTTP response that stays open. Its `rx` and `tx` count the bytes on its connection
  from that request on. It is only logged, never closed by a guard.

The door also ends sockets the app forgot (`guard` lines: `id`, `device`, `why`, plus a `stream_guard`
line in `audit.jsonl`). It only ever closes a `native` socket whose role it read; a page or an unknown role
is never touched. `DOOR_GUARD=off` in the door's environment switches the closing off; the lines above stay.

- `operator outlived node`: when a device's last `node` socket closes and none is back within 20 s, its
  `operator` sockets opened before that close are ended. A device that never had a node socket since the
  door started (a phone being paired) is never touched.
- `duplicate <role>`: when a native socket signs in and an older native socket of the same device, role
  and client is still open 5 s later, the older one is ended (never the newer one, and not at all when
  the newer one is gone by then). If a socket of that role opens again within 10 s of such a close, the
  closed one's retry loop has come straight back: the door then leaves that role alone until the device
  has none of it open (`stream_guard_stood_down` in `audit.jsonl`), so two retry loops cannot make it
  cut the link every few seconds.

An `open` with no `close` in the newest boot is open now. The app's own link to the gateway also runs
through the door, so a count of connections from the phone names nobody: read the owner here. One call
that joins this file with `ss` and the energy ledger: `phone-link-check.py` in the agent workspace's scripts.
