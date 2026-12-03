# WhatsApp on a company clone: one number, many seats

Status: design only, no code changed. Written 2026-11-21 against `develop` at `e2296311763`.

**What this is for.** A company runs its own clone of the agent. One company phone number is
linked to the WhatsApp channel. Several employees sign in to the same agent through the web UI,
each on their own seat. This document says who may send as that number, where an incoming
WhatsApp message lands, what gets recorded, and what has to be built for that to be safe.

**How it was derived.** From reading the WhatsApp plugin (`extensions/tinkerclaw-whatsapp/`), the
hivemind seats code (`src/shared/hivemind-seats.ts`, the seat plan in
`docs/plans/2026-09-10-hivemind-seats-plan.md`), core outbound delivery
(`src/infra/outbound/`), the LLM ledger (`src/forensic/llm-ledger.ts`), the amygdala plugin, and
the `whatsapp-ultimate` skill. Every "today" claim below names the file it came from.

**What would change it.** Per-seat tokens landing in the door, a decision to give seat workers no
shell, or a move from the linked-device protocol to the official WhatsApp Business Platform. Each
of those changes the threat model in section 4.8.

All names, numbers and group ids in this file are invented. `+1 555 01xx` numbers are fictional.

---

## 1. The setting

- The number is the company, not a person. Whatever goes out from it, customers read as the
  company speaking. So a send is an act on behalf of the company, and the question "which human
  ordered this?" must always have an answer.
- Seats are people at the web UI. Alice, Bob and Carol each open the Tinker page, pass the door
  and get a seat id (`tinker_seat` cookie, `src/shared/hivemind-seats.ts`).
- The handset is a third actor. Someone physically holds the company phone. They can type on
  it, open WhatsApp Web elsewhere, or remove the agent from Linked Devices. The agent sees what they
  type as `fromMe` messages.
- The house stays shared. The seat plan keeps one soul, one memory, one recipe set and one
  archive for all seats. This design does not change that. It adds a permission layer on the
  WhatsApp channel only.

## 2. What the code does today

| Area                                 | Today                                                                                                                                                                                                                                                                     | Source                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Link one number as its own account   | Yes. `channels.whatsapp.accounts.<id>` with its own `authDir`.                                                                                                                                                                                                            | `src/accounts.ts`                                                                      |
| Who may wake the agent from WhatsApp | `dmPolicy` (pairing / allowlist / open), `allowFrom`, `groupPolicy`, `groupAllowFrom`.                                                                                                                                                                                    | `src/inbound-policy.ts`                                                                |
| Trigger rule                         | Outside `noPrefixChats`, a message wakes the agent only if it starts with `triggerPrefix`. The plugin adds `thirdPartyGuardPrompt` in front of text from anyone but the owner, and the owner is `fromMe`: the handset.                                                    | `src/auto-reply/monitor/on-message.ts`                                                 |
| Per-group settings                   | `requireMention`, `tools`, `toolsBySender` (tool limits for inbound senders), `systemPrompt`. Per-DM `systemPrompt`.                                                                                                                                                      | `src/config/types.whatsapp.ts`                                                         |
| Per-chat profiles                    | `memory/chat-profiles/<slug>.md` for groups, `memory/people/<slug>.md` for senders. Shared by every seat.                                                                                                                                                                 | `src/auto-reply/monitor/chat-profile-prefetch.ts`                                      |
| Outbound persona prefix              | `messagePrefix`, default `🤖`, on every send.                                                                                                                                                                                                                             | `src/outbound-prefix.ts`                                                               |
| Outbound target check                | `allowFrom` limits only implicit routing. **An explicit send (message tool, CLI) goes to any number. Group targets skip the check entirely.**                                                                                                                             | `src/resolve-outbound-target.ts`                                                       |
| Session per chat                     | Core `resolveAgentRoute` plus `session.dmScope` (`main`, `per-peer`, `per-channel-peer`, `per-account-channel-peer`). Bindings can route a peer to another agent, never to a seat.                                                                                        | `src/routing/session-key.ts`, `src/config/types.agents.ts`                             |
| Seat identity                        | A seat id on each WebSocket client (`connect.seatId` or the `tinker_seat` cookie). The door asks for a **name and the one shared house token**. Per-user tokens were deferred ("nice later").                                                                             | `src/gateway/server/ws-connection/message-handler.ts`, seat plan line 226              |
| Session ownership                    | Sessions created from the UI can carry `seatId` / `operatorId`. The sessions list filters by operator, **panel only**; transcripts are not filtered. An untagged session is shown by default only to the operator id in the constant `HIVE_OWNER_OPERATOR_ID`.            | `src/shared/hivemind-seats.ts` `sessionVisibleToOperator`                              |
| Who drove a model call               | `resolveDriver` names the seat behind a session, inherits through `spawnedBy`, falls back to cron or channel peer. Written to the LLM ledger.                                                                                                                             | `src/forensic/llm-ledger.ts`                                                           |
| Send hooks                           | `message_sending` can change or cancel a send; `message_sent` reports the message id. **Neither hook context carries the session key.**                                                                                                                                   | `src/infra/outbound/deliver.ts`                                                        |
| Plugin actions                       | `send` goes through core delivery (hooks fire). `reply`, `edit`, `unsend`, `react`, polls and group actions go through the plugin's `handleAction` straight to the socket, **so the hooks never see them**. `handleAction` does receive `sessionKey` and `senderIsOwner`. | `src/infra/outbound/message-action-runner.ts`, `src/action-runtime.ts`                 |
| Record of sends                      | Every gateway send is written to `whatsapp-history.db` with `source = gateway-send` (whatsmeow backend only). It stores what went out, **not who asked for it**.                                                                                                          | `src/history/outbound-archive.ts`                                                      |
| History tool                         | `whatsapp_history` searches every chat. No seat or chat scope.                                                                                                                                                                                                            | `src/agents/tools/whatsapp-history-tool.ts`                                            |
| Outbound review                      | Amygdala classifies `openclaw message send` as an outbound effect and checks first contact against the archive. It does not know seats.                                                                                                                                   | `extensions/tinkerclaw-amygdala/src/effect-class.ts`, `recipients.ts`                  |
| Phone unlinks                        | Both backends map "logged out" to a stopped listener and health `logged-out`. Status shows "Linked session logged out" with a relink hint. Baileys also clears the cached session.                                                                                        | `src/connection-controller.ts`, `src/auto-reply/monitor-wm.ts`, `src/status-issues.ts` |
| Missed messages                      | After a reconnect, the whatsmeow backend asks WhatsApp for what it missed since `last-connected.txt`.                                                                                                                                                                     | `src/backfill/index.ts`                                                                |

## 3. The gaps, in one list

1. Any seat can send anything as the company. Explicit sends skip `allowFrom`; group sends
   skip it always; there is no per-seat check anywhere.
2. A seat is a typed name. Anyone with the house token can type a colleague's name and get
   that colleague's seat. Any permission tied to a seat is only as strong as this.
3. No record of who ordered a send. The archive has the message; the LLM ledger has the
   driver of the model call; nothing joins the two.
4. A gate on the hooks alone would leak. Replies, edits, reactions and group actions do not
   pass through `message_sending`.
5. WhatsApp sessions belong to no seat. They are untagged, so on a company clone they show by
   default to nobody except the constant owner operator id, and nobody is notified.
6. Reads are unscoped. `whatsapp_history`, the recent-messages prefetch and the people and
   chat profiles give every seat every chat.
7. "Owner" means the handset. `fromMe` plus the trigger prefix gives the phone holder the
   owner's command path. On a company phone that is whoever holds it.
8. An unlink is visible only in status. No seat is told; queued work has nowhere to wait.

## 4. Design

### 4.1 Identity first: a token per seat

Send permission tied to a typed name is not a permission. Before any seat gets more than read
access, the door must issue **one token per seat**:

- An admin creates a seat (`openclaw hive seat add alice --role sender`). The command prints a
  token once and stores only its hash in `~/.openclaw/data/seats/operators.json`.
- The door accepts either the house token (owner, and seat-less installs, unchanged) or a seat
  token. A seat token fixes the seat id; the name field is ignored for it.
- The WebSocket client gets `seatId` from the token, not from the cookie, when both are present.
- Revoking a seat (`openclaw hive seat revoke alice`) deletes the hash; her open sockets close.

Until this exists, the safe rule is: **only the house-token holder (admin) may send.** Every other
seat is a reader.

### 4.2 Roles

Four roles, set per seat. A seat with no entry is `none`.

| Role     | WhatsApp in the UI                                | May order a send                    | Other                                                  |
| -------- | ------------------------------------------------- | ----------------------------------- | ------------------------------------------------------ |
| `none`   | Nothing                                           | No                                  | Default for a new seat                                 |
| `reader` | Chats assigned to them, plus the inbox if granted | No. A draft goes to approval (4.5). |                                                        |
| `sender` | Same as reader                                    | Yes, to targets in their scope      |                                                        |
| `admin`  | All chats, the audit log                          | Yes, anywhere                       | Link and relink, group admin actions, edit this config |

Configuration lives with the account. Roles and scopes are config; chat assignments are runtime
data (4.4), so assigning a chat does not reload the gateway.

```json5
{
  channels: {
    whatsapp: {
      accounts: {
        company: {
          dmPolicy: "allowlist",
          allowFrom: ["*"], // who may write to the company; customers, so open
          groupPolicy: "allowlist",
          messagePrefix: "[Acme]",
          seatAccess: {
            default: "none",
            unattributed: "deny", // sends with no seat behind them (4.3)
            handset: "archive-only", // or { seat: "alice" } (4.3)
            seats: {
              alice: { role: "admin" },
              bob: { role: "sender", targets: ["assigned", "+15550142"] },
              carol: { role: "reader", inbox: true },
            },
            autoReply: { chats: [] }, // chats where the agent may answer on its own (4.5)
          },
        },
      },
    },
  },
}
```

`targets` accepts `"*"` (anything), `"assigned"` (chats this seat owns), `"known"` (any chat with
history in the archive), an E.164 number, or a group JID. **If `seatAccess` is absent, nothing
changes**: a personal install keeps today's behaviour.

### 4.3 Who may send as the company number

One function decides every send:

```ts
type SeatDecision = { verdict: "allow" | "hold" | "deny"; orderedBy: string; reason: string };

decideCompanySend({ cfg, accountId, sessionKey, target, action }): SeatDecision;
```

It resolves the human behind `sessionKey` the same way `resolveDriver` already does for model calls:

1. The session's seat (`seatId` / `operatorId` on the session entry, or the last seat that typed in it).
2. A subagent inherits its parent's seat through `spawnedBy`.
3. A WhatsApp inbound session (`agent:<id>:whatsapp:…`) is driven by the external sender. It may
   only reply into the same chat, and only when that chat is in `autoReply.chats`.
4. A cron session is allowed only if the job id is listed for sends (admin config); else deny.
5. Nothing resolved: `unattributed` decides. `deny` on a company clone.

Then it checks role and `targets`. A `reader` gets `hold` (approval queue), not `deny`.

**The function must be called at all three places a send can start**, because of gap 4:

| Entry point                                                                      | Has `sessionKey` today?    | Change                                                                                                                                                                                        |
| -------------------------------------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin `handleAction` (`reply`, `edit`, `unsend`, `react`, polls, group actions) | Yes, in the action context | Call the gate at the top of `src/action-runtime.ts`                                                                                                                                           |
| Core delivery (`send`, CLI sends, chat delivery) via `message_sending`           | No                         | Core: add `sessionKey` to the `message_sending` and `message_sent` hook context in `src/infra/outbound/deliver.ts` (the value is already in `params.session`). The plugin registers the hook. |
| Auto-reply (`src/auto-reply/deliver-reply.ts`)                                   | Yes (the route)            | Call the gate with the inbound session                                                                                                                                                        |

**CLI sends from a worker shell.** A Claude Code worker sends with `openclaw message send`. That call
reaches the gateway with no session, so on a company clone it is `unattributed` and refused. Two
ways to keep it working, in order:

- The bridge passes the worker's session key on the call (`--session-key "$TC_SESSION_KEY"`).
  This is cheap but the agent could pass another key. Amygdala (4.8) checks the key matches the
  worker's own session.
- Later: the bridge mints a short-lived capability per worker, bound to its session key, and the
  gateway trusts the session key only from that capability.

**The handset.** `fromMe` messages typed on the company phone today can command the agent through
`triggerPrefix`. On a company clone, `handset: "archive-only"` (default) stores them as human sends
and never triggers the agent. `handset: { seat: "alice" }` treats the handset as Alice's seat, with
her role.

### 4.4 Where a WhatsApp inbound lands

**One session per chat, owned by at most one seat.**

- Set `session.dmScope: "per-account-channel-peer"` for the company account so each customer and
  each group gets its own session key. Never `main` on a company clone: every customer would
  share one conversation.
- Ownership is runtime data in `~/.openclaw/data/seats/whatsapp-owners.json`:
  `{ "company": { "+15550142": "bob", "120363000000000001@g.us": "carol" } }`.
- When an inbound arrives, the plugin tags the session entry with the owner's `operatorId` (and
  `seatId`). The owner's sessions list shows it; their tab gets the notification.
- An unowned chat goes to the **inbox**: shown to admins and to seats with `inbox: true`. A seat
  with reader or higher presses "take this chat" to become owner. An admin can reassign.
- Replace the constant `HIVE_OWNER_OPERATOR_ID` with config (`hive.ownerOperatorId`). Today an
  untagged session is visible by default only to that constant, which on a company clone matches
  nobody.

Not chosen: a copy of each inbound in every seat's session. It doubles model calls and lets two
seats answer the same customer twice.

### 4.5 Auto-reply and drafts

- **Default on a company number: the agent does not answer customers on its own.** It reads,
  summarises, and drafts. A human sends.
- An admin may switch auto-reply on per chat (`autoReply.chats`). Those replies are audited with
  `orderedBy = inbound:<sender>` and the chat owner's seat as `responsible`.
- A reader's "send this to the customer" becomes a pending item in the Control Panel task store
  with the chat owner (or any sender) as approver. The seat plan already adds `operator_id` to that
  store; confirm it exists before building on it. On approval, the send runs and the audit row
  carries both names: `orderedBy = carol`, `approvedBy = bob`.

### 4.6 Audit log: who ordered each send

A new append-only SQLite file, `<state>/forensic/wa-sends.sqlite`, next to the LLM ledger and
built the same way: deferred writes, failures warn once and never block a send, nothing ever
deletes a row.

| Column                            | Meaning                                                                 |
| --------------------------------- | ----------------------------------------------------------------------- |
| `at`                              | ISO time                                                                |
| `account_id`, `chat_jid`          | Which number, which chat                                                |
| `action`                          | send, reply, edit, unsend, react, poll, media, group-admin              |
| `verdict`                         | allowed, held, refused, failed, sent                                    |
| `message_id`                      | WhatsApp id when sent; joins to `whatsapp-history.db`                   |
| `session_key`                     | The session that asked                                                  |
| `ordered_by`, `ordered_by_source` | Seat id, or `inbound:<sender>`, `cron:<job>`, `handset`, `unattributed` |
| `approved_by`                     | Set when a held send was released                                       |
| `via`                             | tool, cli, auto-reply, approval, cron                                   |
| `reason`                          | Why it was refused or held                                              |
| `text_sha256`, `text_len`         | Proof of content without a second copy of it                            |

Text is not stored here. The history database already holds what was sent, keyed by message id,
and the session transcript holds what was asked. One copy is enough.

Messages typed on the handset or another linked device arrive as `fromMe` events that are not
`gateway-send` rows. The audit view lists them as "sent by a person on the phone": the agent cannot
say which person.

Reading the log: admins see every row, a seat sees its own. CLI first
(`openclaw whatsapp audit --since 7d [--seat bob]`), a panel later.

### 4.7 Groups

- `groupPolicy: "allowlist"` and a `groups` entry per group the company is in; `requireMention:
true` by default. Group members are external people: their mention wakes the agent, and
  `toolsBySender` (exists) limits what their messages can make it do.
- Group sessions follow 4.4: one session per group, one owner seat.
- **Sending into a group needs the group JID in the seat's `targets`.** Today group sends skip
  every target check, so this is new protection, not a tightening of an old one.
- Group admin actions (create, add or remove people, rename, invite links) are `admin` only.
- A staff group that includes the company number: staff writing there are WhatsApp senders, not
  seats, and get no seat powers. Mapping a staff phone to a seat (`seatPhones`) is possible later
  but is a second identity path to secure; leave it out until asked.

### 4.8 Privacy between seats

Be plain about what each level buys.

| Level      | What it does                                                                                                                                                                                                                  | Stops                                                         | Does not stop                                                     |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------- |
| L0 (today) | Sessions list filtered by operator                                                                                                                                                                                            | Clutter                                                       | Anything deliberate                                               |
| L1         | WhatsApp sessions tagged (4.4); `whatsapp_history` and the recent-messages prefetch limited to the seat's chats (admins: all); audit log                                                                                      | A seat's agent pulling another seat's customer by accident    | A worker reading the database directly                            |
| L2         | An amygdala rule using the same seat resolver: refuse `openclaw message send` outside the seat's scope, a `--session-key` that is not the worker's own, and direct reads of `whatsapp-history.db` or other seats' transcripts | Casual and mistaken cross-seat reads and sends from the shell | Someone determined, since the worker runs as the gateway user     |
| L3         | Seat workers run with no shell, or as a separate OS user with no read on the database, credentials and transcripts                                                                                                            | Deliberate cross-seat reads                                   | Nothing at this layer; cost is a large change to the worker model |

**Shared on purpose at every level:** memory, people profiles, chat profiles and recipes. A note
the agent writes about a customer from Bob's seat is there for Carol's seat too. All seats' WhatsApp
text goes to the same model provider account. Employees should be told this at onboarding.

### 4.9 When the phone unlinks

Detection exists (section 2). To build:

1. Tell every seat with reader or higher: a banner "Company WhatsApp is not linked. An admin
   must link it again." Seats with `none` see nothing.
2. Hold, do not fail. While unlinked, the gate returns `hold` for approved and auto-reply
   sends, with reason `unlinked`. Senders see the queue. Held items expire after a set time
   (config, default 24 h) and are marked expired in the audit, never silently dropped.
3. Relink is admin only. The QR is a credential: show it only on an admin seat. Never relink
   automatically.
4. Audit the event: a row with `action = link-state`, the reason code WhatsApp gave, and the
   time. WhatsApp does not say who removed the device.
5. After relink, the whatsmeow backfill fetches what was missed since the last connection. A
   brand-new link may not get older history unless `syncFullHistory` is on.

Operations, not code: one named admin holds the company phone and keeps it online. WhatsApp
drops linked devices when the main phone stays offline too long. The figure often quoted is
14 days; it could not be confirmed on 2026-11-21 (the search tool failed and WhatsApp's help page
did not load), so check WhatsApp's current rule before writing it into an onboarding note.

### 4.10 Media sends on the whatsmeow backend

The `whatsapp-ultimate` skill still warns that a file send on the whatsmeow backend can crash the
whole gateway (`write EPIPE`). The code no longer does that. `src/baileys-adapter-wm.ts`
`sendWmMedia` (commit `efdb1a230b0`) uploads document, image, video and audio from a temp file and
then sends the message. Any other payload with raw bytes (a sticker, for example) is refused with an
error for that one send. `src/baileys-adapter-wm.media.test.ts` covers both cases. The skill's
warning is stale and should be corrected. On a company clone, sticker and other raw-byte sends fail
one at a time; they do not take the gateway down.

## 5. Supported today vs to build

| Need                                      | Today                                  | To build                                                                               |
| ----------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------- |
| Company number as its own account         | Yes                                    |                                                                                        |
| Who may write to the company              | `dmPolicy`, `allowFrom`, `groupPolicy` |                                                                                        |
| Per-group mention and inbound tool limits | Yes                                    |                                                                                        |
| Per-chat and per-person profiles          | Yes, shared by all seats               | Nothing; document that they are shared                                                 |
| Outbound icon                             | `messagePrefix`                        |                                                                                        |
| Seat identity                             | Name plus shared token                 | Per-seat token (4.1)                                                                   |
| Per-seat send permission                  | No                                     | `seatAccess` config, `decideCompanySend`, three call sites, one core change (4.2, 4.3) |
| Who ordered a send                        | No                                     | `wa-sends.sqlite` (4.6)                                                                |
| Inbound to the right seat                 | No (untagged, hidden)                  | Ownership file, session tagging, inbox, owner constant to config (4.4)                 |
| Reader drafts                             | No                                     | Approval items in the task store (4.5)                                                 |
| Scoped reads                              | No                                     | `whatsapp_history` and prefetch scope (L1), amygdala rule (L2)                         |
| Unlink handling for seats                 | Status only                            | Banner, hold queue, admin-only relink, audit row (4.9)                                 |
| Handset as owner                          | Yes, `fromMe` commands                 | `handset` setting, default archive-only (4.3)                                          |

## 6. Phased plan

**Phase 0: link it, humans send (config only).** Link the company number as account `company`.
`dmPolicy: "allowlist"` with the customer list or `["*"]`, `groupPolicy: "allowlist"`,
`dmScope: "per-account-channel-peer"`, empty `noPrefixChats`, a `triggerPrefix` customers will
never type. Result: inbound is archived, the agent answers nobody on its own, staff send from the
handset. Nothing stops a seat from asking the agent to send, so run Phase 0 only if every seat is
trusted to speak for the company, or skip it.

**Phase 1: identity, gate, audit.** Per-seat tokens. `seatAccess` config and its resolver with
unit tests. `decideCompanySend` at the three entry points, the `sessionKey` added to the send hook
context, fail closed on a company account, no change without `seatAccess`. `wa-sends.sqlite` and
the `audit` CLI. Done when: a reader's send is held, a sender's send outside scope is refused, an
unattributed CLI send is refused, and each of those leaves an audit row.

**Phase 2: inbound to the right seat.** Ownership file, session tagging, inbox, take-this-chat,
`hive.ownerOperatorId` in config, notifications to the owner only. Done when: a message from a new
number appears in the inbox for admins only, and after Bob takes it, only in Bob's list.

**Phase 3: approvals, scoped reads, unlink.** Reader drafts as approval items. Scope for
`whatsapp_history` and the prefetch blocks. The amygdala seat rule. Unlink banner, hold queue,
admin-only relink.

**Phase 4, only if asked: hard isolation.** Seat workers without a shell or under their own OS
user (L3).

## 7. Open questions for the owner

Each one stands alone.

**Q1. May the company handset command the agent?**
Today a message typed on the linked phone that starts with the trigger word is an owner command.
On a company phone that power goes to whoever holds it.

- (a) No: handset messages are archived as human sends and never wake the agent. Safe default.
- (b) Yes, as one named admin seat: the handset gets that person's role.
  Answer needed: (a) or (b), and for (b) which seat.

**Q2. Should the agent ever answer customers on its own?**

- (a) Never. It drafts; a human sends. Slowest, safest.
- (b) Only in chats an admin switches on one by one.
- (c) In every allowed chat. Fastest; every reply speaks for the company unseen.
  Answer needed: (a), (b) or (c).

**Q3. How private must seats be from each other?**

- (a) Shared house: tagged sessions, scoped tools, amygdala rule (L1 and L2). Stops accidents,
  not a determined colleague. Small work.
- (b) Real confidentiality (L3): seat workers without a shell or under separate OS users. Large
  change to how workers run.
  Answer needed: (a) or (b).

**Q4. Who approves a reader's draft?**

- (a) The chat's owner, if a sender.
- (b) Any sender.
- (c) Admins only.
  Answer needed: one of the three.

**Q5. May a sender write to a number that has never written to the company?**

- (a) Yes (`targets: ["*"]`).
- (b) Only numbers already in the archive (`"known"`).
- (c) Yes, but the first message to a new number needs an admin's approval. Amygdala already has
  a first-contact check to build on.
  Answer needed: (a), (b) or (c).

**Q6. Per-seat tokens before linking, or after?**

- (a) Build per-seat tokens first, then link. Seats are real identities from day one.
- (b) Link now with the shared house token. Seats are names only, so only the admin may send
  until tokens exist.
  Answer needed: (a) or (b).
