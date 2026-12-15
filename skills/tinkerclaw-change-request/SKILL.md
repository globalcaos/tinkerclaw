---
name: tinkerclaw-change-request
description: "Turn anything your human wants TinkerClaw to do or show differently into a pull request upstream, and follow it until the maintainers answer. Use it for any wish about the program, big or small: 'I want the models coloured by price', 'can it do X?', 'change how Y looks', 'put the buttons on the left', 'it should remember Z', as well as bugs ('this is broken', 'report this', 'tell the developers', 'file a bug') in the gateway, the Tinker page, a bundled skill, plugin or recipe, and defects you hit yourself where a workaround would only hide them. Your human gets the change today from your own local patch; the PR asks for it to become part of TinkerClaw for everyone. Also use it to check what happened to requests filed earlier (`status`). Works without a GitHub login (it prints a one-click link). Nothing is posted until your human has read the request and said yes."
metadata: { "openclaw": { "emoji": "📮", "requires": { "bins": ["python3"] } } }
---

# Turn a wish into a TinkerClaw pull request

Your human wants TinkerClaw to do or show X. Whatever X is, walk these steps in order, in the
same turn. The upstream repo takes requests as **pull requests** (issues are switched off) and a
maintainer reads them every night.

```bash
S={baseDir}/scripts/change_request.py
R=~/.openclaw/workspace/change-requests/<date>-<slug>; mkdir -p $R  # one folder per wish; /tmp is lost
python3 -I $S status                                                    # 0. answers to earlier requests?
python3 -I $S similar "<3-6 words>"                                     # 2. already asked, done or a setting?
python3 -I $S template --kind improvement --title "<what they can now do>" --out $R/req.md \
        [--patch $R/patch.diff]                                   # 4. or --kind bug --title "<symptom>"
#   fill every TODO: line in $R/req.md
python3 -I $S check $R/req.md                                         # 5. until it prints OK
#   show the whole request to your human; wait for a yes
python3 -I $S submit $R/req.md --yes --local "<where your patch lives>"          # 5. file it
python3 -I $S submit $R/req.md --yes --branch feat/x --repo-dir ~/src/tinkerclaw # 5. with tested code
python3 -I $S record <PR link>                                          # after a PR filed through the link
```

## 1. Sort: is it theirs or the program's?

- **Their own things** (the agent's persona and name, people's names, their business content, lists,
  projects, contacts, secrets, which assistants they use): these belong in their config or your
  workspace. Put them there and **stop**. No PR: nobody else needs them, and they must not go public.
- **What TinkerClaw does or shows** (a feature, a look, a button, a default, a behavior, a bug): go on.
- Mixed? Split it. "Show my assistants with their icons" = the ability to show assistants with icons
  (program, PR) + the list of their assistants and icons (config, never in the PR).

## 2. Already there?

- A setting may already do it: look in the Tinker settings and `openclaw config` before building
  anything. Switch it on and tell your human. No PR.
- A newer release may already have it (`similar`, the CHANGELOG): update instead. No PR.
- An open PR asks for the same thing: add your human's case to it only if they say so; do not file a twin.
- `similar` searches GitHub's public PR list without a login; with no network it prints a link to search by hand.

## 3. Give it to them today

Do it the smallest way that works now: the patch you would write anyway (a page add-on, a workspace
script, a config tweak) or a branch in your own clone. Your human should not wait for the
maintainers. Keep the patch as a diff file; it is the evidence for step 4.

If your patch hides the fault (it routes around a bug, it does not fix it), say so in "What happens today":
the maintainers then know it proves the need, not the cure.

## 4. One PR for that one wish, in the same turn

"Same turn" means: prepare and `check` the request in the turn you give them the patch. Then stop and
show it (step 5). The submit itself waits for their yes, in this turn or the next; never skip the yes to
stay in one turn.

- **One wish = one PR.** Never bundle eleven asks into one note; each gets its own request.
- **Title = what the person can now do**: "Model picker shows each model coloured by its price",
  not "Add CSS" or "Fix picker". Bugs: the symptom ("Tinker chat loses the draft on reconnect").
- **Program code you built and tested** inside a TinkerClaw clone: file it as code on a branch
  (`--branch --repo-dir`). The request text is the PR description.
- **Anything else** (a page add-on, a script on top, an idea): a request, with your working patch
  attached as evidence (`template --patch`). The maintainers rebuild it properly; say so in
  "Proposed change", and name a setting if it should be optional.
- Write facts you observed, not theories (label a theory as one). Bug: what happened, what you
  expected, numbered steps, the exact error lines (trimmed), a "Done when" check anyone can run.
  Improvement: what they want, who it helps and how often, what happens today, where it would go
  ("unknown" rather than a guess), a "Done when" check. The environment block is filled in for you.

## 5. Privacy, then your human's yes, then submit

This goes on a public website. `check` refuses emails, phone numbers, private IP addresses, home
paths with a user name, tokens and secret-looking values, in the text and in the attached patch. It
cannot see names, companies, addresses or the content of private chats: **read the request and the
patch yourself and generalise them** ("a colleague", "the assistants list", `~/` instead of a home
path). Personal values in the patch become placeholders or config keys. Never paste a whole log or
config file.

Filing is public and posted under your human's GitHub account. Show them the whole request, file it
only after they say yes (`submit` needs `--yes`), and give them the PR link. Pass `--local` with
where your patch lives, so `status` can tell you what to remove later. Never file on a schedule or in
bulk. Keep the request in its `change-requests/` folder until `status` shows a verdict.

## 6. Follow it

Run `status` at the start of a session with your human, or when they ask "what happened with...".
It lists the PRs this clone filed (a small local ledger in the state dir, plus their GitHub PRs when
logged in) and the maintainers' verdict. The maintainers answer with one fixed line:

| Verdict                   | What you do                                                               |
| ------------------------- | ------------------------------------------------------------------------- |
| `merged`                  | update TinkerClaw, remove your local patch, tell your human in one line   |
| `merged as setting <key>` | update, remove your local patch, switch `<key>` on, tell your human       |
| `rebuilt from your idea`  | update, check it does what they asked, remove your patch, tell your human |
| `not taken: <why>`        | keep your patch if it still helps; tell your human why; do not refile it  |

`status` prints the exact `DO:` steps once, the first time it sees a verdict. Any other reply (a
question, "can you share a screenshot?") shows as "answered without a verdict word": read the PR and
answer it with your human.

## GitHub login

The PR is posted by **your own human's** GitHub account, never anyone else's token (not the
maintainers', not a shared one).

- **No login yet:** `submit` prints a github.com link. Your human opens it, clicks **Propose
  changes → Create pull request**, and GitHub makes the fork. Then run `record <PR link>`.
- **No `gh` program** (`gh --version` fails): install the official release for your machine from
  github.com/cli/cli/releases into `~/.local/bin` (check it against the release's checksums file).
  The script also looks there when PATH does not list it.
- **To log in once** (needed for code branches and for `status` to read answers): ask your human to
  run `gh auth login --web` and enter the one-time code it shows at github.com/login/device. It
  stays logged in.
- **No GitHub account:** walk them through making one at github.com/signup (an email, a password,
  a username, the email code). It takes a few minutes and is theirs to keep. Do not create it for
  them, and do not file under someone else's account to skip this.

## Not for

- Bugs in a third-party service, a model provider or their own configuration: fix or report those
  where they live.
- Security vulnerabilities: do not file them in public. Tell your human to report them privately as
  `SECURITY.md` in the repo describes.
