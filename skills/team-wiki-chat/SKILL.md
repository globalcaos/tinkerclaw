---
name: team-wiki-chat
description: "Give a team one chat they all share with the agent, and attach a DokuWiki to it: anyone selects text on a wiki page, writes a note, and the agent edits the page in that chat for everyone to see. Use when the owner says 'one chat for the whole team / department', 'a shared chat', 'let everyone see the same conversation', 'connect the wiki to the agent', 'comments on the wiki that the agent applies', or when a multi-user (hive door) install should serve a group instead of one person at a time."
metadata: { "openclaw": { "emoji": "📝", "requires": { "bins": ["node", "python3"] } } }
---

# One shared chat for a team, with a wiki attached

On a multi-user install (the hive door, `scripts/hive-door/`), every person normally gets a Main chat of their own.
This skill turns one chat into the team's Main: everybody who logs in lands in it and sees what the others asked and
what the agent answered. Then it attaches a DokuWiki to that chat. A reader selects text on a page, writes a note
("this step is out of date", "add the new port"), and the agent edits the page and reports in the shared chat. The
whole team watches the documentation improve, and the page history records every change.

Two parts. The first works on its own; the second needs the first.

## Part 1: the shared chat

Settings of the door's service (`systemctl --user edit hive-door`, under `[Service]`):

```ini
Environment=DOOR_SHARED_MAIN=agent:main:hive:<owner id>:main
Environment=DOOR_MAIN_TITLE=📝 Wiki
```

1. `DOOR_SHARED_MAIN` names the chat everybody gets as Main. Use the owner's own Main (`agent:main:hive:<id>:main`;
   the id is in the USERS panel) or any chat's session key.
2. `DOOR_MAIN_TITLE` is the name the page gives the Main tab. Leave it unset and the tab stays "🏠 Main".
3. Restart the door: `systemctl --user restart hive-door`.
4. Check: log in as two different people. Both land in the same chat, the tab carries the new name, and a message
   one of them sends shows up for the other.

The shared chat is visible to every seat. Each person's other chats stay private, as before. A person can still
hide the shared chat, and an admin can still delete it.

Tell the owner before you set this: everything anyone writes in that chat, everyone with a seat can read.

## Part 2: attach a DokuWiki

The plugin is in `dokuwiki-revcomment/` next to this file. It runs on the same server as the agent.

1. Copy it into the wiki: `sudo cp -r dokuwiki-revcomment <wiki>/lib/plugins/revcomment` and
   `sudo chown -R www-data: <wiki>/lib/plugins/revcomment`.
2. In the wiki, open Admin → Configuration Settings → revcomment. Set `agent` to the agent's name (readers see
   "Sent to <agent>"). Set `agentuser` to the wiki user the agent's edits are saved under, and create that user.
3. Install the relay as a user service of the agent's own user. It reads the notes the wiki queues and hands each
   press to the shared chat:
   ```bash
   mkdir -p ~/.config/systemd/user
   cp dokuwiki-revcomment/relay/wiki-revcomment-relay.service ~/.config/systemd/user/
   systemctl --user edit wiki-revcomment-relay   # set REVC_WIKI=<wiki root>, REVC_SESSION=<the DOOR_SHARED_MAIN key>
   systemctl --user enable --now wiki-revcomment-relay
   ```
   If `node` is not on that user's PATH, also set `REVC_NODE` to its full path. `REVC_CLI` is the path to
   `openclaw.mjs` in the checkout (default `~/src/tinkerclaw/openclaw.mjs`).
4. The agent saves pages with `sudo -u www-data php <wiki>/bin/plugin.php revcomment save …`. Give its user that
   one sudo rule (`/etc/sudoers.d/`), and nothing wider.
5. Check: on any page, select a few words, write a note, press Save. Within seconds a `[wiki]` message reaches the
   shared chat, the note pulses on the page, and it disappears once the agent has applied it.

The relay's log is `~/.local/state/wiki-revcomment/relay.log`. A press that could not be delivered is retried
every 30 seconds, and it is never dropped.

## When a `[wiki]` message arrives

The message lists every note: the text it marks, where that text sits in the page source, and the commands to use.
Follow it:

1. Apply each note to the page. Change only what the note asks, and keep the page's style and markup.
2. Save through the wiki (`revcomment save`), so the history shows the change under the agent's user.
3. Clear the notes you applied (`revcomment resolve <page> <ids>`). Leave a note you could not apply, and say why.
4. Answer in the shared chat in a few lines: what changed per note, and what is left. The whole team reads it, so
   name the page and keep it plain.

Ask in the chat before a note that would delete a section, or that touches credentials or access.

## Not for

- A private chat between the agent and one person: that is the default, and needs nothing.
- Wikis other than DokuWiki: the plugin uses DokuWiki's events and its command line.
