---
name: outlook-hack
version: 3.4.3
description: "Read Outlook mail, download attachments, and rewrite drafts without any send endpoint. Uses one short-lived Microsoft Graph access token supplied on stdin for one run; it never stores credentials. Bulk mailbox export is opt-in."
metadata:
  openclaw:
    emoji: "📧"
    os: ["linux", "darwin"]
    requires:
      bins: ["node"]
      capabilities: ["network", "file_write"]
    permissions:
      network: "Credentialed HTTPS requests only to graph.microsoft.com; enforced by a runtime allowlist."
      file_write: "No credential storage. Optional mailbox exports require --yes and use mode 0600 files inside a mode 0700 directory."
      mail_write: "Can replace the body of an existing draft. No send, reply-to-network, forward-to-network, move, flag, or delete operation is shipped."
---

# Outlook — read and draft; never send

> One of dozens of skills and plugins in **[TinkerClaw](https://github.com/globalcaos/tinkerclaw)** — a self-improving OpenClaw fork that's been running 24/7 for months.

Your AI agent won't email the CEO at 3am.

There is no setting for that, and no policy it could talk itself out of. The send button was never built.

What it does is the part you would hand to an assistant: it reads the long thread, finds the attachment, and writes the reply into a draft that sits in your own Outlook until you read it. Your signature and the quoted conversation stay where they were. You press send, or you do not.

**Part of [TinkerClaw](https://github.com/globalcaos/tinkerclaw)** — real-time token tracking, self-improving crons, persistent cognitive memory. This is one piece of that stack; the repo has dozens more.

👉 **https://github.com/globalcaos/tinkerclaw**

_Clone it. Fork it. Break it. Make it yours._

## What ships

One Node.js client with no dependencies, `scripts/outlook-mail-fetch.mjs`, and its offline test, `tests/splice-draft-body.test.mjs`. It talks to Microsoft Graph and to nothing else. It does not install packages, run subprocesses, store credentials or contact telemetry services.

It can:

- list the five newest messages, and your drafts;
- read a complete message body;
- download attachments to a directory you choose;
- replace the body of an existing draft, keeping your signature and the quoted thread;
- export mailbox bodies and attachment metadata locally, only with `--fetch-all --yes`.

It cannot send, reply, forward, permanently delete, move, flag, read contacts, or read calendars. It does not create new drafts either: start the draft or the reply in Outlook, then let the agent write the text.

## Permissions, data flow, and consent

**Authentication.** Supply a short-lived Microsoft Graph access token on standard input for each invocation. This package does not extract, refresh, print, or store tokens. Obtain the token through a Microsoft-supported login tool or identity flow approved by your organisation, requesting only the mail scopes needed for the command.

**Network boundary.** Every credentialed request is checked at run time before the token is read. The destination must be exactly `https://graph.microsoft.com` with no user information, custom port, HTTP downgrade, or lookalike subdomain. Pagination URLs go through the same function.

**Local mailbox data.** Normal list/read commands print to the current process and write nothing. Bulk export refuses to run without `--yes`. Export directories are rejected if they are symlinks and forced to mode `0700`; exported bodies, summaries, indexes, and downloaded attachments reject symlink targets and are forced to mode `0600`, including pre-existing paths. Attachment downloads never overwrite an existing file: they allocate a unique name and create it with exclusive `wx`. Message IDs are restricted to Graph-safe characters and encoded before they enter a URL. Data is plaintext at rest.

**No command-line secrets.** The client refuses tokens as command-line arguments. Pipe the access token on stdin so it does not appear in process listings or shell history.

## Commands

```bash
printf '%s' "$OUTLOOK_ACCESS_TOKEN" | node {baseDir}/scripts/outlook-mail-fetch.mjs --test --access-token-stdin
printf '%s' "$OUTLOOK_ACCESS_TOKEN" | node {baseDir}/scripts/outlook-mail-fetch.mjs --list-drafts --access-token-stdin --limit 15
printf '%s' "$OUTLOOK_ACCESS_TOKEN" | node {baseDir}/scripts/outlook-mail-fetch.mjs --get '<message-id>' --access-token-stdin
printf '%s' "$OUTLOOK_ACCESS_TOKEN" | node {baseDir}/scripts/outlook-mail-fetch.mjs --get-attachments '<message-id>' --access-token-stdin --out '<private-dir>'
printf '%s' "$OUTLOOK_ACCESS_TOKEN" | node {baseDir}/scripts/outlook-mail-fetch.mjs --patch-draft '<draft-id>' --body-file body.html --keep-signature --access-token-stdin
printf '%s' "$OUTLOOK_ACCESS_TOKEN" | node {baseDir}/scripts/outlook-mail-fetch.mjs --fetch-all --yes --months 6 --access-token-stdin
```

Review every draft in Outlook before sending it yourself.

## Cleanup

Optional exports live under `~/.openclaw/workspace/data/outlook-emails/`. Inspect that directory and remove it with your normal file manager or recovery-aware deletion tool when no longer needed.

## Changelog

- **3.4.3** — `--keep-signature` no longer mistakes the other person's signature for yours. In a reply draft with no signature of your own, the old code found theirs inside the quoted thread and cut everything above it, including their message. It now looks only above the quote, and a draft without a signature keeps the whole thread. Reading commands no longer create the export directory. The text says what the code does: it rewrites drafts, it does not create them, and it has no search.

Source and issues: **https://github.com/globalcaos/tinkerclaw**
