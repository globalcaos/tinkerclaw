---
name: tinker-command-center
version: 1.0.7
description: "Stop guessing what your AI costs. Tinker shows every token, every dollar, every context byte of your OpenClaw gateway in real time. Documentation-only skill: the dashboard itself is part of the publisher's own TinkerClaw repo (github.com/globalcaos/tinkerclaw), installed from a pinned public commit."
metadata:
  openclaw:
    requires:
      bins: [git, node, pnpm]
    notes:
      security: "This skill ships no code. It documents how to build Tinker from the publisher's own repository, github.com/globalcaos/tinkerclaw, pinned to commit 2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca and installed with the committed pnpm-lock.yaml. Tinker is a local web UI served by your own OpenClaw gateway under /tinker/. It is a full chat client, so it is not read-only, and its gateway plugin has HTTP endpoints that read and write local files inside a fixed list of folders. Every address under /tinker/api/ asks for the gateway token, as an Authorization Bearer header or as the login cookie, and answers 401 without it. With the default gateway settings the gateway also wants the Bearer header on every /tinker/ request. With gateway.controlUi.dangerouslyDisableDeviceAuth=true the gateway no longer asks, and only the login page and the built static files answer without the token. See What it touches."
---

# Tinker Command Center

> One of dozens of skills and plugins in **[TinkerClaw](https://github.com/globalcaos/tinkerclaw)** — a self-improving OpenClaw fork that's been running 24/7 for months.

Your $200 Opus session didn't have to happen.

The bill tells you how much. It never tells you which file, which tool call or which forgotten paste did it.

Tinker draws the whole conversation as a map. The biggest box is the thing eating your money, and you see it while the agent is still talking. Next to the map you get what each reply cost, how much of your plan is left, and when it resets. It is also a complete chat window, so you can work in it all day instead of opening it after the damage.

**Part of [TinkerClaw](https://github.com/globalcaos/tinkerclaw)** — real-time token tracking, self-improving crons, persistent cognitive memory. This is one piece of that stack; the repo has dozens more.

👉 **https://github.com/globalcaos/tinkerclaw**

_Clone it. Fork it. Break it. Make it yours._

## What Tinker shows

- **Context treemap.** Your context window as nested boxes: system prompt sections, conversation history, tool results. Click down from a category to a message to its raw text.
- **Response treemap.** The same picture for the model's output: text, thinking and tool calls, one per model call inside a run.
- **Context timeline.** How full the window was at each call, so you see the moment it jumped.
- **Usage and budget.** Token use per provider, and the rate-limit windows with a countdown to the reset, for the providers whose usage your gateway can read.
- **Multi-call runs.** When the agent loops through tools, each call's context and cost is listed on its own line.
- **Chat.** Session switching, tool calls you can open inline, and streaming replies. It sends messages, so it is a working client.

## Install

This skill contains only this document. Tinker is a bundled plugin in **TinkerClaw, the publisher's own OpenClaw fork** ([github.com/globalcaos/tinkerclaw](https://github.com/globalcaos/tinkerclaw)). The commands below take one exact, immutable public commit and not a moving branch, so what you build is what that commit contains. Read it there before you build.

```bash
# The publisher's own repo, pinned to an exact commit
git clone https://github.com/globalcaos/tinkerclaw.git tinkerclaw
cd tinkerclaw
git checkout --detach 2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca
git rev-parse HEAD   # must print 2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca

# Install exactly the committed lockfile
pnpm install --frozen-lockfile

# Build the gateway, then the Tinker UI (the root build does not include it)
pnpm build
pnpm --filter tinker-ui build
```

Node 22.14 or newer. `pnpm install` also runs three lifecycle scripts of that repo, and the pages below are the exact files at the pinned commit, so you can read them before you run anything:

- [preinstall](https://github.com/globalcaos/tinkerclaw/blob/2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca/scripts/preinstall-package-manager-warning.mjs) prints a warning when you use another package manager than pnpm.
- [postinstall](https://github.com/globalcaos/tinkerclaw/blob/2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca/scripts/postinstall-bundled-plugins.mjs) does two things in a source checkout: it removes leftover dependency folders of the bundled plugins, and it patches one file of the WhatsApp library it has just installed (`@whiskeysockets/baileys`). `OPENCLAW_DISABLE_BUNDLED_PLUGIN_POSTINSTALL=1` skips it.
- [prepare](https://github.com/globalcaos/tinkerclaw/blob/2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca/package.json#L1493) sets the Git hooks folder of this clone to the repo's [hooks](https://github.com/globalcaos/tinkerclaw/tree/2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca/git-hooks). They run only when you commit or push from the clone. `git config --unset core.hooksPath` inside it turns them off.

Dependency build scripts are limited by the `onlyBuiltDependencies` lists in the repo's [workspace file](https://github.com/globalcaos/tinkerclaw/blob/2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca/pnpm-workspace.yaml) and [package file](https://github.com/globalcaos/tinkerclaw/blob/2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca/package.json). The two lists differ: the first adds `@napi-rs/canvas`, the second `@tloncorp/tlon-skill`.

Tinker is then served at `http://localhost:18789/tinker/`. With default gateway settings the gateway rejects any `/tinker/` request (including `/tinker/login`) that lacks `Authorization: Bearer <gateway token>`, so a plain browser tab gets 401. The browser login works only when `gateway.controlUi.dangerouslyDisableDeviceAuth` is `true`; the next section says what that changes.

## What it touches

All of this is in the pinned commit: the [gateway plugin](https://github.com/globalcaos/tinkerclaw/blob/2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca/extensions/tinkerclaw-tinker/index.ts) and the [web app](https://github.com/globalcaos/tinkerclaw/tree/2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca/tinker-ui).

- **Network:** the page opens one WebSocket and its HTTP calls to your own gateway (port 18789 by default). Tinker adds no external service. Messages you send are handled by your gateway like any other chat.
- **Auth, everything under `/tinker/api/`:** these addresses ask for the gateway token, as a Bearer header or as the login cookie, and answer 401 without it. The plugin asks once, in front of all of them, and that covers the file reader and writer, the recorded prompts and the mute flag. None of them sends a CORS header, so a page from another site cannot read their answers.
- **Auth, default settings:** the route is registered `auth: "gateway"`. The gateway itself then wants the Bearer header on every `/tinker/` request, before the plugin sees it.
- **Auth, `dangerouslyDisableDeviceAuth: true`:** the route is registered `auth: "plugin"`, so the gateway no longer asks and a browser can reach the login page. Without the token you get that login page and the built static files (scripts, styles, pictures). The setting also switches off device identity for your gateway's Control UI. Use it only on a gateway bound to loopback, on a machine nobody else logs in to.
- **Login cookie:** it holds the gateway token, page scripts cannot read it (HttpOnly), and it lasts a year. Browsers send a cookie to every port of a host. While you are logged in, a web app on another port of the same host can therefore send requests to these addresses with it. If you run such apps, give Tinker its own browser profile.
- **No token, no Tinker:** the one that counts is the gateway's own, from its config (gateway.auth.token) or from `OPENCLAW_GATEWAY_TOKEN`. On a gateway that has neither, the page and its addresses stay closed.
- **Reads:** the context-anatomy SQLite data (recorded prompts and responses), and the spoken lines saved under `~/.openclaw/data/jarvis-voice`, sound and text. `/api/media` and the generic `/api/*` reader resolve the real path first and allow only `~/.openclaw`, `~/src/tinkerclaw`, `~/src/jarvis-icu`, `~/Documents`, `~/Downloads`, `~/Desktop` and `~/Pictures`, up to 25 MB for an image and 512 KB for a text file. `/api/kit-content` allows only `~/src/tinkerclaw` and `~/.openclaw/workspace/kits`, up to 512 KB.
- **Writes:** per-seat UI state and operator names under `~/.openclaw`, the mute flag at `~/.openclaw/data/jarvis-muted.json`, and under `~/.openclaw/data/jarvis-voice` the phone-presence markers, their log and the list of lines already heard. `/api/save-file` writes only inside `~/src/tinkerclaw`, `~/.openclaw/workspace/kits` and `~/.openclaw/recipes`; it collapses `..` and follows symlinks before it compares the path.

## Where the code is (at the pinned commit)

- [Web app](https://github.com/globalcaos/tinkerclaw/tree/2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca/tinker-ui), built with Vite and Lit and served under `/tinker/`
  - [main shell](https://github.com/globalcaos/tinkerclaw/blob/2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca/tinker-ui/src/app.ts): sidebar, panels, WebSocket client
  - [context treemap](https://github.com/globalcaos/tinkerclaw/blob/2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca/tinker-ui/src/panels/context-treemap.ts), [response treemap](https://github.com/globalcaos/tinkerclaw/blob/2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca/tinker-ui/src/panels/response-treemap.ts), [context timeline](https://github.com/globalcaos/tinkerclaw/blob/2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca/tinker-ui/src/panels/context-timeline.ts)
  - [build settings](https://github.com/globalcaos/tinkerclaw/blob/2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca/tinker-ui/vite.config.ts)
- [Gateway plugin](https://github.com/globalcaos/tinkerclaw/tree/2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca/extensions/tinkerclaw-tinker) that serves the built app, and its [manifest](https://github.com/globalcaos/tinkerclaw/blob/2a4883bbc40abd2f7ad24e2ab6fbe06c58c40aca/extensions/tinkerclaw-tinker/openclaw.plugin.json)

## Pairs Well With

- [token-panel-ultimate](https://clawhub.ai/globalcaos/token-panel-ultimate) — collects the usage numbers on a machine where you do not run the full UI
- [smart-model-router](https://clawhub.ai/globalcaos/smart-model-router) — once you see which calls cost the most, this decides which model gets them

## Changelog

- **1.0.7** — The pinned commit is now `2a4883b…`. In that commit every address under `/tinker/api/` asks for the gateway token or the login cookie, and none sends an open CORS header any more. Until 1.0.6 this page had to name six that answered without a token when `dangerouslyDisableDeviceAuth` was on. New here: what the login cookie holds, and the spoken lines Tinker reads and marks.
- **1.0.6** — Every file the page talks about is now a link to that file at the pinned commit, because none of them is in this skill. The install section says what each of the three install scripts does and how to switch off the two that change something.
- **1.0.5** — The pinned commit is now `ca099ed…`, which is on GitHub; the one named in 1.0.4 never was. That commit also confines `/api/kit-content` and `/api/save-file`, so the warning about `..` paths is gone and the folder list is updated. Removed the price table (provider prices move faster than this page) and the `pnpm dev` line, which the commit does not have.
- **1.0.4** — Corrected What it touches: which endpoints skip the token when `dangerouslyDisableDeviceAuth` is on, the login page behind the Bearer gate in default mode, and the two differing `onlyBuiltDependencies` lists.
- **1.0.3** — Install pins the publisher's own repo to an exact commit and uses the committed lockfile; the UI build step is spelled out; the "read-only" and "no data leaves your machine" claims are gone.
