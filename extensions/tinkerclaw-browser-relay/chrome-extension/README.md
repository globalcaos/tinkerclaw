# Tinkerclaw Chrome Extension (Browser Relay)

Purpose: attach the gateway to an existing Chrome tab so it can automate it, via the local CDP
relay server — without launching a separate automated browser.

> **This is the only extension tree.** Until 2026-08-03 a second, stale copy lived at
> `assets/chrome-extension` (v0.1.0, last touched 2026-05-09) and the CLI installed _that_ one,
> so six weeks of relay work here never reached a browser. Its `host_permissions` were limited to
> `127.0.0.1` and `localhost`, meaning it could not relay a real website at all. It has been
> deleted, `bundledChromeExtensionDir()` points here, and `fork-integrity.test.ts` now asserts the
> twin stays dead. **Do not re-create a second copy** — see `TINKER_UI_DESIGN_BIBLE/bug-log.md`.

## Set up, once per computer

1. Put this folder, `chrome-extension`, where it will stay, for example inside Documents. On the
   gateway's own computer `openclaw browser extension install` does it, and
   `openclaw browser extension path` prints where it is.
2. In Chrome open `chrome://extensions`, turn on "Developer mode", press "Load unpacked" and choose
   that folder. Pin the extension.
3. Right-click its icon and choose Options. If the gateway runs on another computer, write its host
   and the token, and press "Save & Test".
4. On the same page, under Updates, press "Choose the folder", choose the folder from step 1 again,
   and press "Allow" when Chrome asks if its files may be edited. The page goes away for a second and
   comes back by itself.
5. Press "Allow" on the page and choose "Allow on every visit" in Chrome's second question. The page
   then says that new versions will install themselves. If it still says that one step is left, it was
   allowed for this time only: press "Allow" again.

A click on the icon shares the current tab with the agent, and a second click stops sharing it.

A computer that already has the extension (1.2.1 or older) needs one last copy by hand: put the new
files over the old ones in the same folder, press the round arrow on the extension in
`chrome://extensions`, then do steps 4 and 5. Host, port, token and shared tabs stay.

Chrome does not let a page write to some folders: `~/Library` and the Applications folders on a Mac,
`~/.config` and `~/.cache` on Linux. If the extension is in one of those, move it and load it again.
A folder in a new place is a new extension to Chrome: write the host and the token again, and share
the tabs again.
Chrome 122 or newer is needed for "Allow on every visit".

## Later updates

When the gateway is upgraded, its relay offers the extension that came with it. The extension asks
every four hours, when Chrome starts and when you open its options.

- **Normally there is nothing to do.** It installs the new version when no shared tab has been used
  for five minutes. Shared tabs come back by themselves.
- **An arrow (↑) on the icon means it needs you.** Open Options and press the one button. It happens
  when Chrome wants to ask about the folder again, when the new version needs a new permission (the
  page names it first), or when an install went wrong.
- If a new permission makes Chrome turn the extension off, open `chrome://extensions` and turn it on.

Every file is downloaded and checked before the first one is written, `manifest.json` is written
last, and the replaced files are kept until the end. If a write fails, or Chrome is closed half-way,
the old version goes back in place. It never installs an older version. Files a new version no
longer has stay in the folder, unused.

## What protects an update

Whoever can change this extension can use the browser it runs in, shared tabs or not. This version
carries a public key in `update-key.js`. An update is accepted only if that key verifies its
signature, it comes from the host in the options, with the token the relay asks for, and every file
matches the list.

That stops a damaged or incomplete download, another host, and any web page. It does **not** stop:

- someone who controls the gateway's computer;
- someone on the network path who can change plain `http://` traffic. They can read the token too. Use
  Tailscale or an SSH tunnel;
- on the gateway's own computer, another program that takes the relay's port while the gateway is
  down.

A signature closes all three for updates. `node scripts/browser-extension-sign.mjs keygen` makes the key pair on
the computer of the person who publishes, not on the gateway's. Put the public half in
`update-key.js`. From then on, after each version bump, run
`node scripts/browser-extension-sign.mjs sign` and commit `chrome-extension.sig` beside this folder.
Once a version with a key is installed, that browser refuses anything the private key has not signed.
Keep a copy of the private key offline: without it, every computer needs a new copy by hand.

## Publishing an update

Raise `version` in `manifest.json` with every change to this folder. The relay serves whatever files
the gateway came with, and a browser only looks at the version number. If the key is in use, sign
last: any later edit makes the signature wrong.

Do not rename or remove an export of `update-core.js`, `updates.js`, `update-key.js` or `messages.js`.
If Chrome is closed in the middle of an update, files of two versions have to load together so that
the extension can start and undo it.

**Linux / Raspberry Pi: always launch with `--password-store=basic`.** Without it Chromium asks the
desktop keyring for its cookie key; on a headless or remote-only box the keyring's unlock prompt is
never answered, so every page spins forever with no error (net-log stops at `COMPUTED_PRIVACY_MODE`).
Google Chrome has no arm64 Linux build: use Debian's `chromium`, loaded with
`--load-extension=<this folder>` (2026-10-20, JarvisPi: eight probes to find this; next time one).

## Options

- `Relay host`: defaults to `127.0.0.1`. Set it to the machine running the gateway when the
  browser lives elsewhere — a LAN address such as `192.168.1.100`, or `127.0.0.1` again if you
  reach it through an SSH tunnel (`ssh -N -L 18792:127.0.0.1:18792 user@host`). An IPv6 address may
  be written with or without brackets.
- `Relay port`: defaults to `18792`.
- `Gateway token`: paste `gateway.auth.token` from `~/.openclaw/openclaw.json`. Optional for a
  loopback relay, **required** for any other host — the relay only waives the token for a
  `chrome-extension://` origin arriving over loopback.

### Remote relay

The gateway side must listen beyond loopback for this to work: set the plugin's `bindHost`
(`plugins.entries.tinkerclaw-browser-relay.config.bindHost`) to a LAN address or `0.0.0.0`.
The plugin refuses a non-loopback `bindHost` unless a gateway token is configured, because the
relay is a CDP control channel over the shared tabs. Over an SSH tunnel the relay can stay on
`127.0.0.1` and no `bindHost` change is needed.

Traffic is plain `ws://`. On an untrusted network prefer the SSH tunnel over a LAN bind.

**Gateway on a home server, browser on your laptop (Tailscale).** Bind the relay to the
server's tailnet address only, e.g. `bindHost: "192.0.2.10"` (`tailscale ip -4` prints the real
one), and put the same address in the extension's `Relay host`, with the gateway token. Tailscale already encrypts the link
(WireGuard), and nothing outside your tailnet can reach the port. The shared tab works only
while the laptop's Chrome is open: the browser stays where you are, only the agent moves.

## What this version carries

Features that exist only here, and are documented in the bible (§5.81):

- **Per-tab consent** — the relay attaches only to tabs you explicitly opt in, never silently.
- **Tab persistence + auto-reconnect** — survives a service-worker restart (hence the `alarms`
  permission) instead of dropping the attachment. Shared tab ids are kept for the browser session
  only. After a browser restart, the tabs in the "Tinker Shared" group are shared again, but only
  in the first minute. Later, a tab that merely lands in the group is not shared. Pressing Cancel
  on Chrome's debugging bar ends the share.
- **Cross-site navigation blocking on shared tabs** — a background job cannot steer a tab you shared
  for something else. `Page.navigate` to another site is refused, and so is a page load to another
  site that a script of the job starts: a jump, a link it clicks, a form it sends, a step back
  (`site-guard.js`). Links that you or the job click with the mouse still go anywhere. This stops
  mistakes of an agent, not a script written to get around it.
  When you go back to another site while such a script waits, the share ends: nobody can tell who did it.
  When you go on from a warning page of Chrome, the share stops, and it comes back once the page is there.
  While such a script runs or waits, the page works without its service worker, as on a first visit.
- **Visible human-like cursor** — makes relay-driven interaction legible while it happens.
- **iframe filter** — avoids attaching to every nested frame.

`host_permissions` is `<all_urls>` and permissions include `tabGroups` and `alarms`; the deleted
twin had none of this.

## Local helper: files in their own app, Jarvis's voice on this speaker (2026-10-15)

When the gateway runs on another machine (the Pi), a Tinker page asks this plugin to reach a small
helper on the machine where Chrome runs: file links open with their usual app (PDF viewer,
LibreOffice, editor) and spoken lines play on this speaker. Install once on that machine:

    sh ../native-host/install.sh            # registers com.tinkerclaw.local for this plugin's id

Then reload the plugin in chrome://extensions (it asks for the new "communicate with native
applications" permission). The helper never opens executables, scripts or launchers; a file that
exists only on the gateway's machine is copied to ~/.cache/tinkerclaw-local/ (mode 600) first.
Without the helper the page falls back to showing the file in a browser tab.

Only a Tinker page (path `/tinker/`) served from this machine (`localhost`, `127.x`, `::1`) or from
the host set as `Relay host` in the options may reach the helper. Tinker opened under another name
(a tailnet hostname while the relay host is an IP address, say) gets "not from a Tinker page".
