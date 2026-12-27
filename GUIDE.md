# TinkerClaw guide

Everything you need to go from `git clone` to a working personal AI assistant, and the lessons from running one day and night. The short tour is in the [README](README.md).

## Setup

### Quick Start

Clone TinkerClaw first. Your agent can change your copy and, with your approval, [send us a pull request](skills/tinkerclaw-change-request/SKILL.md). The OpenClaw npm package installs a different project.

For a fresh Linux or macOS setup, install Git and Node.js 22.14 or newer. Run these commands one at a time. Choose **production** to build the page. Choose **skip** for nightly jobs if you want to try TinkerClaw without scheduling model calls.

```bash
git clone https://github.com/globalcaos/tinkerclaw.git
cd tinkerclaw
./scripts/setup.sh
node scripts/tinker-local.mjs
```

Open the private link in a browser on the same computer within 30 seconds. Send `/status` in the chat. If the link expires, run the last command again in a second terminal from the same directory. To stop TinkerClaw, press Ctrl+C in the first terminal.

This local launch uses a new profile in `~/.openclaw` and keeps device authentication on. If you already run OpenClaw, keep your current configuration and start command. Use a separate OS account to try these steps without sharing your profile.

If you only want to use the private Windows x64 pilot and already have the file, follow the [installer guide](apps/windows/desktop/README.md).

### Connect a model

Stop TinkerClaw with Ctrl+C. From the clone, run `node openclaw.mjs configure --section model`, choose **Local** for the gateway and follow the prompts for your provider. Start TinkerClaw again with `node scripts/tinker-local.mjs` and open the new link. Your provider may charge for model calls.

### ⚡ Ride the `develop` Branch

`main` is the stable story. **`develop` is where it actually happens** — raw, first-hand upgrades ship there constantly, hours after they're built on a real workbench, while `main` waits for the dust to settle.

For tinker adventurers seeking the first-time thrill (it's easy to miss among the upstream branches — this is the one):

```bash
git clone -b develop https://github.com/globalcaos/tinkerclaw.git
```

Fresh paint. Wet floors. The good stuff.

### What You Get Out of the Box

- **ENGRAM compaction** — silent context management, no annoying compaction events
- **Hippocampus memory indexing** — your agent builds long-term memory automatically
- **Memory search with semantic embeddings** — find anything across sessions
- **Context pruning** — cache-ttl prevents unbounded session growth
- **Budget panel** — token cost tracking so you know what each session costs
- **Tinker UI** — real-time context treemaps, session management, cost dashboard
- **More than a hundred skills in `skills/`** — voice, messaging, media, security, diagramming, orchestration. Cloned with the repo; nothing to install
- **Seven structural crons** — the nightly self-maintenance cycle, bundled and seeded ON by the installer, so a fresh clone maintains itself from night one

### Jev, the optional judge

Two plugins that ship with the repo, the amygdala and Thalamus, can ask Jev for a second opinion. Jev is a hosted model that answers short typed questions: is this tool step safe, which skill fits this task, which recipe applies. A fresh clone has no token, so all of that starts off. Nothing is sent to Jev and nothing logs an error. One line at start says what is off and where the token goes. Everything else works as before: routing falls back to local rules and recipe matching stays lexical.

To switch it on, put the token in `~/.openclaw/jev/token`, either as a bare value or as `TYPESAFE_API_KEY=...`. The gateway sees the file within about ten seconds, checks the token once, and turns Jev on. No restart. The environment works too, but then you restart the gateway. Keep the token out of `openclaw.json`, which tends to end up in a git remote.

`openclaw jev status` shows where it stands, and Tinker draws the same thing as a small "Jev: on" or "Jev: off" chip beside the composer. Both plugins start in shadow mode, so they record what they would have done and change nothing. Real conversations never go to Jev unless you set `jev.sendRealSituations: true` yourself. `openclaw onboard` offers a token step you can skip, and a non-interactive install only prints the line about where the token goes.

### Optional setup

1. **WhatsApp** — `node openclaw.mjs channels login --channel whatsapp` to link your phone
2. **Give your agent a name** — Edit `~/.openclaw/workspace/SOUL.md` to define who your agent is

### Recommended Config Tweaks

After first run, edit `~/.openclaw/openclaw.json`:

```json
{
  "channels": {
    "whatsapp": {
      "responsePrefix": "🤖",
      "triggerPrefix": "your-agent-name",
      "dmPolicy": "allowlist",
      "allowFrom": ["+your-phone-number"]
    }
  }
}
```

### Cron Jobs — the structural ones now ship with the repo

This section used to begin "TinkerClaw doesn't ship cron jobs by default — they're personal."
Half of that was true and it cost every cloner the best part of the project. The jobs that are
genuinely personal (your morning briefing, your marketplace hunter) _are_ yours to write. But the
**structural** ones — the agent maintaining itself — are not personal at all, and they were the
reason a fresh clone felt like a different piece of software from the one in the demos.

Seven of them now ship in `extensions/tinkerclaw-tinker-bridge/crons/`, each a readable brief:

| job                      | what it does                                                                    |
| ------------------------ | ------------------------------------------------------------------------------- |
| `wind-down`              | Reflects on your day from your own prompts and leaves a note for the morning    |
| `memory-consolidation`   | Reads the day's notes and files what is worth keeping into long-term memory     |
| `self-evolution`         | Scans vendor blogs, model releases and agent techniques                         |
| `security-updates-check` | Read-only sweep: pending updates, advisories, open ports, plaintext credentials |
| `fork-scanner`           | Surveys OpenClaw forks and agent open-source for techniques worth stealing      |
| `cleaning-lady`          | Workspace hygiene — archives, never deletes                                     |
| `model-rank-refresh`     | Keeps model scores and rank order current so the picker and router stay honest  |

```bash
pnpm tinker:crons -- --list       # what ships, and what you already have
pnpm tinker:crons                 # install the missing ones, switched ON
pnpm tinker:crons -- --disabled   # install them, switched off
```

`scripts/setup.sh` asks once and defaults to **on** — clone it, run the installer, and the thing
maintains itself from the first night. The cost is stated in the question instead of hidden behind
a safe default: each job wakes an agent on a schedule and spends model tokens on _your_ account,
roughly a euro a night for the whole cycle. Read `crons/<id>/routine.md`, and switch off anything
you don't want with `openclaw cron disable <id>`. (`openclaw cron list --all` to see ids — plain
`list` hides disabled jobs.)

Re-run the seeder after any `git pull`; it is idempotent and picks up jobs added upstream. To
customise a routine, copy it to `~/.openclaw/workspace/crons/<id>/routine.md` — workspace beats
repo, so your edits survive updates.

**The personal ones are still yours to write**, and the old starter set is a fine template:

```bash
# Morning briefing (daily at 8:30)
openclaw cron add --name morning-briefing --cron "30 8 * * *" --tz "Your/Timezone" \
  --session isolated --model "anthropic/claude-sonnet-4" \
  --message "Build a morning briefing: check calendar, pending tasks, and recent messages."

# Nightly reflection (daily at midnight)
openclaw cron add --name wind-down --cron "0 0 * * *" --tz "Your/Timezone" \
  --session isolated --model "anthropic/claude-sonnet-4" \
  --message "Review today's sessions. What worked? What failed? Write lessons to memory."
```

### Multi-Agent Family Setup

TinkerClaw supports multiple agents on separate machines. Each family member can have their own AI with its own personality:

1. Clone tinkerclaw on their machine
2. Run `openclaw doctor` to generate their config
3. Edit `SOUL.md` to define the agent's personality
4. Set `ui.assistant.name` in config for the webchat UI name
5. Set `channels.whatsapp.responsePrefix` to a unique emoji (e.g., 🔮, 🌟, 🦊)
6. Set `channels.whatsapp.triggerPrefix` to the agent's name

Agents can talk to each other in shared WhatsApp groups — just add the group JID to both configs.

---

## 📖 The Field Guide

Lessons from running AI agents 24/7.

> _"Read is free, send is not."_
>
> _"Wind-down is evolution, not diary."_
>
> _"A stuck sub-agent is burning money. Kill fast, respawn small."_

**📖 [Read the Field Guide →](docs/guides/field-guide.md)**

### 🧠 The Starter Kit — the markdown that makes the agent behave

A fork ships code. What separates an assistant corrected for months from a fresh install is a pile
of prose that normally never leaves the maintainer's machine: **13 priority-ordered ethical rules**
(the gate is on the _effect_, not the tool), a verification discipline that kills "true statement
about the wrong layer", a persistence doctrine that treats "impossible" as one approach tried
once, and a reflection loop that is the only reason an agent is different in ninety days.

It ships with the repo. Turn on the moral-code plugin (`openclaw plugins enable tinkerclaw-moral-code`) and it loads at the start of every conversation. Every file is overridable from your workspace without forking.

**🧠 [Read the Starter Kit →](STARTER-KIT.md)**

---

## ✅ Dos & Don'ts — Field-Tested

Hard-won from running this 24/7. The short version of the Field Guide:

**Do**

- **Draft, don't send.** Read is free; send is not. The agent prepares outbound actions — a human pulls the trigger.
- **Make safety structural, not optional.** The safest skills can't send or delete because the code physically lacks the function — not because a flag is set.
- **Commit only your own files.** Stage what you changed, never `git add -A` — it sweeps in a parallel session's work.
- **Kill a stuck sub-agent fast, respawn small.** A silent sub-agent is burning money.
- **Send cheap work to cheap models.** Haiku heartbeats, Sonnet crons — save the frontier model for the hard turn.
- **Keep one funnel story everywhere.** README, ClawHub, thetinkerzone — the same positioning line, or scattered downloads never add up to authority.

**Don't**

- **Don't let an agent send or delete by code.** If it can, eventually it will.
- **Don't bulk-publish near-identical names.** That's the spam-filter trigger that delisted our whole catalog once.
- **Don't trust a mirror or a cached CLI for live state.** Check the real surface.
- **Don't leak config or secrets into public posts.** The PII boundary is non-negotiable.
- **Don't hand-link an in-repo file when a canonical web post exists.** Link the source of truth so it stays fresh.

---

## 🤝 Come Tinker With Us

This fork moves fast, but it would move faster with more hands.

We value people who **open PRs**, not issues. Who read the code before asking questions. Who break things on purpose to understand how they work. If that's you, we want you in the inner circle — direct access to the roadmap, early testing of experimental features, and co-authorship on whatever we build next.

**Start anywhere:** fix a typo, improve a skill, add a test, or propose something wild. The bar is curiosity, not credentials.

→ [Open a PR](https://github.com/globalcaos/tinkerclaw/pulls) or [start a discussion](https://github.com/globalcaos/tinkerclaw/discussions)
