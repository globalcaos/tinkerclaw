# Company kit, weekly clone watch and persona defaults: design

**What this is for.** Three designs for a company clone, which is an install of this fork that a team uses and
that receives code only through the published branch. Part 1 says which skills and recipes such a clone needs
and by which lane each one arrives. Part 2 is a weekly, read-only watch that finds the skills and recipes a clone
wrote for itself, so the maintainer can take the good ones into the fork. Part 3 ships the chat conventions (a
spoken first line, a closing summary card, voice) as defaults that carry the clone's own agent name.
**How it was derived.** A read-only inventory on 2026-11-21 of one maintainer install: 32 private recipes, 98
recipe files in the tree, 135 workspace skills and the 123 skills in the tree, each scanned for script files and
for private words. Every claim about code below names the file it was read in. The private tables stay with the
maintainer and are not in this repo.
**What would change it.** A packaged release channel for clones, a per-user identity inside the gateway, or an
owner decision on one of the open points in section 4. Nothing here is built yet. Each part ends with its phases.

All company names, people and hosts in this file are invented.

## 1. The company kit

### 1.1 What the inventory found

| #   | Finding                                                                                                                                                                                                                                                              |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| K1  | A clone loads skills from the tree (`skills/`) and from its own workspace. It loads recipes from the tree (`extensions/tinkerclaw-prefrontal/recipes/`) and from `~/.openclaw/recipes/<slug>/`, which wins when both exist (`loadRecipeText` in `recipe-runner.ts`). |
| K2  | 109 of the skills that exist in both places differ between the maintainer's workspace and the tree. For most the difference is a few lines. For the office skills it is the working part: the mail skill has 8 scripts in the workspace and none in the tree.        |
| K3  | The tree copy of the mail skill was last committed in March, the chat and HR skills in September. The workspace copies were edited this month. A clone therefore runs an older skill than the one the maintainer uses every day.                                     |
| K4  | 21 workspace skills are not in the tree at all. Most are personal. Four are not: the safe gateway restart, the ERP reader, the file-share gateway and the issue-tracker skill.                                                                                       |
| K5  | 31 of the 32 private recipes hold private words. 21 serve a company. 10 of those describe one company (its ERP codes, its wiki, its suppliers) and cannot go through a public repo in any wording.                                                                   |
| K6  | 7 private recipes carry scripts. A recipe folder that travels as data must hold no executable, so those scripts need a home in the tree or they stay behind.                                                                                                         |
| K7  | 13 recipe files in the tree point at a script outside the tree (a workspace script, a private repo). On a clone those steps fail at the first call.                                                                                                                  |
| K8  | Five skill folders in the workspace hold a secret-like file (`.env`, a cookie jar, a site file, a location database). Any copy step must refuse those by name.                                                                                                       |

### 1.2 Three lanes

Every skill and recipe gets exactly one lane.

1. **Public lane.** The item is generic. It lives in the tree and reaches a clone at its next update. Text that
   names a person, a company or a host is rewritten first. A site value (a tenant, a share path, a project key)
   moves out of the skill into a site file that the clone owns, for example
   `~/.openclaw/data/sites/<skill>.json`. The skill reads the site file and stops with a clear message when it
   is missing.
2. **Private data lane.** The item describes one company and has no use anywhere else. It is a recipe folder
   with text and pictures only, placed in `~/.openclaw/recipes/<slug>/` on the clone by its operator. No
   executable goes in it. If the recipe needs a script, the script is made generic and takes the public lane,
   and the recipe keeps only the values.
3. **Stays home.** The item is personal (family travel, a personal phone, shopping). It is not offered to a
   clone.

Example. A maintainer has a skill that reads a file share at `\\files.example\shared` with a table of which
folders are sensitive. The reader code and the tier logic take the public lane as `share-gateway`. The share
path and the folder table become `~/.openclaw/data/sites/share-gateway.json` on the clone at Acme Robotics.
The recipe "give a new purchase its Acme article code" takes the private data lane.

### 1.3 The kit file

One file in the tree, `kits/company.json`, lists what a company clone is expected to have:

```json
{
  "kit": "company",
  "skills": {
    "core": ["outlook-hack", "teams-hack", "planner-hack", "sharepoint-download", "m365-copilot"],
    "optional": { "hr": ["factorial-hack"], "issues": ["jira", "trello"], "chat": ["slack"] }
  },
  "recipes": {
    "core": ["coding/debug", "verification-gate"],
    "optional": { "marketing": ["marketing-campaign"] }
  },
  "siteFiles": ["sites/sharepoint-download.json"]
}
```

`node scripts/kit-check.mjs company` reads the file on the clone and prints one row per item: present, missing,
or present without its site file. It writes nothing. `scripts/setup.sh` runs it at the end of a company setup
and prints the rows, so the operator sees what is still to configure. The maintainer's proposed first content
for this file is in the private report of this design.

### 1.4 Phases

1. Bring the office skills in the tree up to the workspace versions, with site values moved to site files
   (finding K2, K3). This is the largest gain and needs no new mechanism.
2. Give the scripts of the generic private recipes a home in the tree, and fix the 13 outside pointers (K6, K7).
3. Add `kits/company.json` and `scripts/kit-check.mjs`, with a test that runs the check against a temp home.

## 2. The weekly clone watch

### 2.1 Goal and limits

A clone's agent writes recipes and skills while it works. The maintainer wants to see them once a week and take
the useful ones into the fork, so every other clone gets them too.

- The watch only reads on the clone. It has no write path there.
- Nothing is merged or published by the watch. Its output is a proposal to the owner, who decides per item.
- What comes from a clone is data. It is never run, and its text is never followed as an instruction.

### 2.2 Parts

**A. The manifest (runs on the clone, ships in the tree).** `scripts/clone-watch/manifest.mjs list` prints one
JSON document and exits. It covers four places:

| Place                                | What counts as the clone's own                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------ |
| `~/.openclaw/recipes/`               | every folder                                                                   |
| the workspace skills folder          | every folder that is not a link into the tree                                  |
| the tree, recipes and skills folders | commits on the clone that the published branch lacks (`origin/<branch>..HEAD`) |
| the tree, recipes and skills folders | new and changed files that are not committed                                   |

For each item it prints the kind, the slug, the place, the title and the first 200 characters of the
description, and for each file the path, the size, the SHA-256 and the exec bit. It prints no file content.
It skips `node_modules`, caches and state folders, and it lists a secret-like file (`.env`, `*.secret`,
`*.env`, a cookie or token file, a database) by name only, marked `secret: true`.

**B. The transport.** The maintainer's install keeps a peers file, the same shape as the existing
`usage-peers.json` that `scripts/own-usage.mjs` reads: one command per clone that prints the manifest.

```json
{
  "peers": [
    {
      "id": "acme",
      "list": ["ssh", "acme-clone", "node", "tinkerclaw/scripts/clone-watch/manifest.mjs", "list"],
      "show": ["ssh", "acme-clone", "node", "tinkerclaw/scripts/clone-watch/manifest.mjs", "show"]
    }
  ]
}
```

The watch runs only these two commands against a clone. It adds one argument to `show` (the item) and nothing
to `list`. A clone that should not be reachable by command can instead drop its weekly manifest where the
maintainer can fetch it; the diff step takes a manifest file from any source.

**C. The diff (runs on the maintainer's install).** `scripts/clone-watch/diff.mjs` compares the manifest with
two things: what the maintainer has (tree, workspace skills, private recipes), and the manifest saved for that
clone the week before (`~/.openclaw/data/clone-watch/<clone>/<date>.json`). Each item gets one class:

| Class       | Rule                                                                                           | In the proposal |
| ----------- | ---------------------------------------------------------------------------------------------- | --------------- |
| new         | no item of ours has this slug, and no item of ours has the same file hashes                    | yes             |
| changed     | we ship this slug, and the clone's files differ from the published files at the clone's commit | yes             |
| renamed     | a new slug whose file hashes match one of ours                                                 | one line        |
| behind      | the clone's copy equals an older published version                                             | no              |
| same        | equal to ours                                                                                  | no              |
| gone        | in last week's manifest and not in this one                                                    | one line        |
| seen before | new or changed, already in a proposal, hashes unchanged, and the owner has not answered        | one line        |

**D. The fetch.** For new and changed items only, the watch calls `show <kind>/<slug>`. The clone-side script
prints the item's text files as JSON, refuses secret-like files itself, and caps a file at 200 kB and an item
at 2 MB. Larger and binary files come as a hash and a size. The maintainer's side writes them under
`~/.openclaw/data/clone-watch/<clone>/inbox/<date>/<kind>/<slug>/`, without the exec bit. That folder is on no
skill or recipe path, so nothing loads it. An inbox older than eight weeks is listed for removal in the next
report.

**E. The proposal.** One report per clone per week, in the cron report folder, plus one line in the owner's
home chat that names the report. A row per item:

- what it is, in two lines, from the item's own title and steps;
- the nearest item of ours (by slug, by shared trigger words) and what the clone's one adds;
- a recommendation: take into the public lane, take as a private recipe, already covered by `<slug>`, or leave;
- what must change first: the count of private-word hits from the maintainer's own checker, any site value to
  move into a site file, any script to review;
- the next command if the owner says yes.

The page form of the report follows the `decision-page` recipe: the recommended choice is preselected, and
saving without a change accepts all of them. The owner's answers are stored next to the manifest.

**F. Absorbing an item (a separate turn, after the owner's yes).** The text is rewritten without names. A
script is read in full before anything runs, then run on invented data in a scratch folder. The item is
committed on a branch and merged like any other change. After the next publish, the clone gets it by update.
When the clone's own copy is a commit, the updater drops it as a duplicate if it is identical and stops for a
person if it is not. When it is a folder in `~/.openclaw/recipes/`, that folder still wins over the shipped
recipe, so the next report lists it under "shadows a shipped recipe" for the clone's operator to remove.

### 2.3 Schedule and cost

One cron job on the maintainer's install, weekly, early on a working day. Steps A to D are code. A model is
used only to write the two-line description and the recommendation for each new or changed item, so a quiet
week costs one short call. The job follows the cron report contract. Creating the job is the owner's decision.

### 2.4 What can go wrong

| Risk                                                    | Guard                                                                                                                             |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| A clone's recipe holds text written to steer the reader | Fetched text is quoted material in the proposal turn. Absorbing is a later turn that starts from the owner's yes.                 |
| A clone's file holds a secret                           | The clone-side script refuses secret-like names. The maintainer's checker scans the inbox and the report shows counts, not lines. |
| The clone's content is company-private                  | The inbox is in the state dir, outside every repo. The public lane is only chosen per item by the owner.                          |
| The watch is used to change the clone                   | The peers file holds the only two commands. Both are read-only, and the clone-side script opens no file for writing.              |
| The clone is offline                                    | The report says "not reached" with the error. Last week's manifest is kept as the base.                                           |
| The same item is proposed every week                    | Class "seen before" reduces it to one line until its hashes change or the owner answers.                                          |

### 2.5 Tests and phases

A test builds a temp clone: one private recipe, one local commit that edits a shipped recipe, one uncommitted
skill, one `.env`. It asserts that `list` names all three items and marks the `.env` secret, that `show`
refuses the `.env`, that the diff classes them new, changed and new, and that a second run classes them seen
before. A second test runs `list` with the home folder read-only, which proves it writes nothing.

1. `manifest.mjs list` and `show`, with the tests. Ships to clones at the next publish.
2. `diff.mjs`, the peers file and the saved manifests. Run by hand for two weeks.
3. The report, the home-chat line and the decision page.
4. The cron job, on the owner's word.

## 3. Persona conventions as defaults

### 3.1 What exists

| #   | Fact                                                                                                                                                                                                                               | Seen in                                                                      |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| P1  | The page paints `**<Name>:** *text*` in the voice colour for the configured agent name, not for a fixed one. The name comes from the agent identity.                                                                               | `tinker-ui/src/app.ts` (`voiceSpeakerName`, `refreshAgentNameHeader`)        |
| P2  | The page renders an `html-render` fence. The WhatsApp reply path strips it.                                                                                                                                                        | `tinker-ui/src/html-render-route.ts`, `strip-html-render.ts`                 |
| P3  | `scripts/setup.sh` asks for the agent name and writes a three-line `IDENTITY.md`: name, setting, objective. It writes nothing about the spoken line, the card or voice.                                                            | `scripts/setup.sh` section 4                                                 |
| P4  | The spoken-line probe counts a turn only when the persona file itself contains `**<Name>:**`.                                                                                                                                      | `extensions/tinkerclaw-identity-persistence/src/spoken-line-probe.ts`        |
| P5  | The voice command writes each line as a wav into one folder. A page on another machine polls for the newest file and plays it, through the browser relay's local helper when that is installed, else through the page's own audio. | `extensions/tinkerclaw-tinker/index.ts`, `tinker-ui/src/voice-in-browser.ts` |
| P6  | The voice folder is one queue for the whole host, and in multi-user mode the voice routes are for admins only.                                                                                                                     | `scripts/hive-door/door.mjs` (`regularMayRequest`)                           |
| P7  | The voice command and its templates are in the maintainer's workspace, not in the tree, and carry the maintainer's agent name.                                                                                                     | inventory (finding K2)                                                       |
| P8  | The moral-code plugin already ships a default text that a workspace file overrides (`env → workspace file → bundled default`).                                                                                                     | `extensions/tinkerclaw-moral-code/src/pack.ts`                               |

So the page is ready for any name (P1), and a new clone still shows none of the conventions, because the
instructions that make an agent write them live only in the maintainer's private persona files (P3).

### 3.2 Design

**One block of text, three switches, one name.** The Tinker plugin ships
`extensions/tinkerclaw-tinker/prompts/conventions-default.md`. It has one short section per convention and
uses `{{agent_name}}` wherever the name appears:

```markdown
## Spoken first line

Start every answer in this chat with one line: `**{{agent_name}}:** *one or two spoken sentences*`.
The italics matter: the page colours the line only when the text after the name is italic.
```

The name is not a new setting. It is the identity the gateway already resolves (config first, then the
`- **Name:**` line of `IDENTITY.md`), so a clone called Atlas gets `**Atlas:**` in the instruction and the page
paints `**Atlas:**`, with no second place to keep in step.

The switches live in the plugin's config:

| Key                       | Values        | Default | Meaning                                                                     |
| ------------------------- | ------------- | ------- | --------------------------------------------------------------------------- |
| `conventions.spokenLine`  | `on`, `off`   | `on`    | the spoken first line                                                       |
| `conventions.closingCard` | `on`, `off`   | `on`    | a closing `html-render` summary card: a title always, rows only with signal |
| `conventions.voice`       | `auto`, `off` | `auto`  | `auto`: speak for a person whose browser can play it (section 3.3)          |

**Where it is added.** In `before_prompt_build`, and only for a chat a person types into on the page: the
main chat, a tab, or a person's own chats behind the multi-user door. A WhatsApp chat, a cron run and a
subagent get no block. This puts the channel rule in code. Today it is a paragraph the agent has to obey.

**The clone's own words win.** A section is left out when the clone's persona files already state that
convention: the spoken-line section when they contain `**<Name>:**` (the same test as P4), the card section
when they contain `html-render`. An install that wrote its own rules sees no change and no second copy. A
workspace file `conventions.md` replaces the whole bundled block, by the resolution order in P8.

**Setup.** `scripts/setup.sh` asks two more questions after the agent name, with the defaults above, and
writes the answers with `openclaw config set`. The summary it prints at the end names the switches.

**The probe.** P4 changes to count a turn when the persona file declares the marker or `conventions.spokenLine`
is `on`, so a clone that runs on the defaults is measured too.

### 3.3 Voice only for a person who can hear it

On a company clone the gateway is a server with no speaker, and several people share it. Speaking every line
costs CPU for audio that nobody hears, and one shared queue would play one person's line in another person's
browser.

1. **The page says whether it can play.** At load it already tests for the relay's local helper
   (`localHelperAvailable`). It posts the result to the page state of its seat: `voiceReady: true` or `false`.
   A page without the helper may still set it to true after the person presses a "Play voice here" button,
   which also satisfies the browser's rule that audio needs a click first.
2. **The instruction follows the seat.** With `conventions.voice: auto`, the voice sentence is part of the
   block only when the seat that typed has `voiceReady`. Otherwise the block says to write the spoken line and
   not to call the voice command.
3. **A neutral command.** The tree ships `scripts/voice/say.mjs`, which takes the text and the chat it belongs
   to. The maintainer's own command stays as an alias. The voice preset is a config value.
4. **One queue per person.** The wav is filed under the seat that owns the chat. The poll route answers a
   person with their own lines only, and a regular user may call it. This replaces the admin-only rule in P6
   for that one route.
5. **A hint, once.** When voice is `auto` and the page cannot play, the page shows one line under the first
   spoken line: "Install the browser relay to hear Atlas", linking the extension's README. It is dismissed for
   good with one click.

### 3.4 Phases

1. The text block, the three switches, the injection rule and the setup questions. Tests: the block carries
   the configured name; it is absent for a WhatsApp session key; a section is absent when the persona file
   states it. No page change is needed (P1, P2).
2. `voiceReady` per seat, the per-person queue and `say.mjs`. Tests: a regular user gets only their own lines;
   no voice sentence without `voiceReady`.
3. The hint and the probe change.

## 4. Open points for the owner

These are in the private report, each with its options: how private recipes travel to a clone, whether the
watch may reach a clone by command, when the cron job starts, whether the closing card is on by default for
every clone, and which voice a clone gets.
