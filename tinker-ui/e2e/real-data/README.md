# A built page against the live gateway's data, read-only

Built on 2026-10-05 to answer "some tabs appear without history" (bug-log `busy-tab-history-and-eeg`).
The mock gateways under `e2e/` prove a mechanism on invented rows. This harness shows what a build
does with the owner's real tabs: their real `chat.history` replies, archives and anatomy rows.

## Safety

`real-proxy.mjs` forwards only `chat.history` and `sessions.list` to the gateway, plus
`sessions.subscribe` and the live events when `FORWARD_EVENTS=1`. It proxies `GET
/tinker/api/context-anatomy` and answers everything else itself. There is no `/api/ui-state`, so the
page keeps its state in the browser context and the owner's `tinker-ui-state.json` is never written.
Nothing it forwards writes. An archive read can hold the gateway's event loop for seconds, so drive
one page at a time and stop the proxy when done.

## Use

```
vite build --outDir <dist>                      # the build under test (tinker-ui/node_modules/.bin/vite)
FORWARD_EVENTS=1 node real-proxy.mjs --port 18996 --dist <dist> [--dump <dir>]
node drive.mjs --url http://127.0.0.1:18996 [--tabs agent:main:tinker:<id>,...] [--cap 200]
```

Run the same tabs against develop's build as the control: a check that does not fail on the old
build proves nothing. `FORWARD_EVENTS=1` matters for anything a live run gates; on 2026-10-05 the
stock page opened Goku mid-turn with 31 rows and loaded nothing in 70 s of scrolling, while the fix
reached its first turn. `--dump` writes every `chat.history` reply whole, so a unit test can replay
what the page got through the page's own functions (`applyOlderReply`, `planOlderPage`).

## Reading the output

One JSON line per tab: rows and prompts when it opened and at the top, the oldest row on screen, the
archive dividers, whether the loading marker was still up, and the EEG paper's prompt markers and
trunk strokes. The oldest row comes from the proxy, which keys rows exactly as
`history-reconcile.ts historyRowIdentity` does (an import by `__openclaw.externalId`). Keyed by
`__openclaw.id` alone, most rows went unrecognised and three healthy tabs read as broken. Check
`known` against `rows` before trusting `oldest`.

## Looking at a control that only shows on hover (2026-10-13)

Used to check the pin dock: a Playwright script hovers `#messages .msg.assistant`, screenshots the
bubble, clicks the control and screenshots the page, against this proxy serving the build under test.
Two traps: run the script from this folder (ESM resolves `playwright` from the script's location and
ignores `NODE_PATH`; a script in `/tmp` fails with `ERR_MODULE_NOT_FOUND`), and a worktree build needs
both `tinker-ui/node_modules` and the repo-root `node_modules` linked (vite fails on `dompurify`
otherwise). Seed `tinker-tabs` in `localStorage` from `tinker-ui-state.json` as `drive.mjs` does, then
click `[data-tab-id=…]` to open the tab.

## A long job's trail on a real tab (2026-11-14)

`trail-look.mjs` opens a tab whose long job runs, clicks the job's row under the thinking dots, waits for the job
trail (`job-trail.ts`), opens its first tool row and prints the counts; `--watch 100` keeps it open and counts again,
which shows it grow while the job works. Same proxy as above; it serves `/api/longjob/list` from the live
tinker-prod-ui and reads trails with this checkout's `scripts/lib/longjob-trail.mjs`.

```
node trail-look.mjs --url http://127.0.0.1:18996 --key agent:main:tinker:<id> --out <dir> --chrome /usr/bin/chromium [--watch 100]
```

- On the Pi, Playwright's own browser build is not installed (`chromium_headless_shell-… doesn't exist`): pass
  `--chrome /usr/bin/chromium`, the system browser.
- An element screenshot of a node taller than the chat pane comes out black outside the visible part: scroll the part
  you need into view and take a page screenshot instead.

## One real tap in a scratch chat (2026-12-06)

Built for the choice buttons (a ` ```choices ` fence an agent writes, drawn as buttons whose tap sends the option's
text): the last proof is one real tap, answered by a real agent. `--scratch <sessionKey>` opens one door for it. The
proxy then forwards `chat.send` for exactly that key and refuses every other `chat.send` with an error frame and a
`harness: REFUSED` line. It also turns the live events on, because the reply streams back as events, and asks the
gateway for `operator.write` on its own socket. Nothing else changes: `sessions.patch`, `chat.abort` and the rest
are still answered locally, even for the scratch key. One line per forwarded write: method, key, the first 80
characters of the text. The token is never printed.

Safety rule: the key must match `^agent:main:tinker:scratch-[a-z0-9]{6,}$` or the proxy does not start, so a typo
cannot open the door onto a real chat. Pick a fresh key per run. The driver does not delete the chat: close it from
the gateway side afterwards.

On the gateway's machine (the build under test has the choice buttons):

```
node real-proxy.mjs --port 18996 --dist <dist> --scratch agent:main:tinker:scratch-<id>
```

The proxy reaches the gateway at `ws://127.0.0.1:${TINKER_GATEWAY_PORT:-18789}` with `OPENCLAW_GATEWAY_TOKEN`, else
`gateway.auth.token` from `~/.openclaw/openclaw.json`; a `${NAME}` value there is read from the environment, then from
`~/.openclaw/.env`. When that config value is a SecretRef object rather than text, export `OPENCLAW_GATEWAY_TOKEN` first.

From another machine, through a tunnel opened on the gateway's machine (`ssh -N -R 18996:127.0.0.1:18996 <other>`):

```
node choices-tap-live.mjs --url http://127.0.0.1:18996 --key agent:main:tinker:scratch-<id> --out <dir> [--chrome /usr/bin/google-chrome] [--wait 240]
```

It seeds one tab for the key in a 412x915 touch page, sends the prompt with the page's Send button, waits for the
buttons, types a draft, taps Green, checks the sent bubble, the answered block and the kept draft, waits for the
agent's answer, reloads and checks the block is still answered. One `PASS|FAIL` line per step, `live-1…4.png` (and
`live-fail.png`), a JSON summary line, exit 1 on a FAIL. Fractal reflection is off in its browser, since that turn
goes to a side session the door refuses.

No gateway at hand: `node scratch-selftest.mjs` checks the door against `fake-gateway.mjs` (a stand-in that answers a
prompt holding a choices fence with that fence, streamed, and anything else with "ok") under a throwaway HOME. The
same stand-in can sit behind the proxy for a driver run: `fake-gateway.mjs --port <p>`, then the proxy with
`HOME=<throwaway> TINKER_GATEWAY_PORT=<p>`.

## A real Dismiss on the panel (2026-12-06, contract C8)

`pending-dismiss-live.mjs` takes the same command line as `pending-tap-live.mjs` and needs the same proxy
(`--scratch <key> --desk <dir>`). With `--desk`, the proxy also serves `POST /api/pending/dismiss` through the store's
code, and logs `harness: desk POST <path> <status>` for each answer or dismiss POST. Nothing new reaches the gateway.

The driver files two decisions for the ticket. It dismisses the first on the phone and checks four things: the card
leaves both pages, the store says `dismissed`, the foot line `dismissed: 1` survives a reload, and the ticket's chat
gets no row. Then it runs the REAL ticket tool in-process with a stand-in gateway: `need add` is refused without a
reason and accepted with `--again`. It dismisses the second decision on the desktop and checks that the real sweep
names it once. Last, it taps Put back on the phone. It sends no `chat.send`, so no agent is woken. It covers no guard
card, because a held step cannot be made safely on the live gateway.

```
node pending-dismiss-live.mjs --url http://127.0.0.1:18996 --key agent:main:tinker:scratch-<id> --desk <dir> --out <dir> [--connect ws://…]
```
