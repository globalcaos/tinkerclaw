---
schema: "kit/1.0"
slug: "free-disk-space"
title: "Free disk space: measure, propose a list with sizes, delete only what the owner names"
summary: "When asked to free, liberate or clean up disk space, measure the biggest candidates, show a table (item, size, what it costs to lose it, recommendation) and stop. Delete only the items the owner names in their own words. 'Help me free space, quick and easy' is a request for a proposal, not permission to delete."
version: "1.0.1"
owner: "globalcaos"
license: "MIT"
category: "operations"
subdivision: "home"
tags:
  [
    "disk space",
    "free space",
    "liberate disk space",
    "disk full",
    "100%",
    "clean up disk",
    "cleanup",
    "caches",
    "pip cache",
    "npm cache",
    "worktrees",
    "storage",
    "liberar espacio",
    "disk at 99%",
    "timeshift",
  ]
created: "2026-10-13"
---

# Free disk space

**What it is for:** the owner gets space back without anything disappearing that they did not choose.
**Derived from:** a real request for help freeing disk space, "quick and easy". The agent purged the pip and
npm caches and force-removed 8 build worktrees (~41 GB) on its own. The owner pointed out minutes later that
they had asked for help, and had never asked the agent to delete anything itself.
**What would change it:** an explicit standing order from the owner for a named class ("always clear the pip
cache when the disk is over 95%"), which would then be written here as its own step.

## Steps

1. **Measure, read-only, the WHOLE disk first.** One call on any Linux host: `scripts/disk-map.sh` in this
   recipe's folder (locally, or `ssh <host> 'bash -s' < scripts/disk-map.sh`). It prints free space, the
   biggest home folders, the system folders, and how many GB were written per day over the last week and by
   which folder. It takes minutes on a large disk, so run it as a background job. By hand: `df -h /`, then
   `du -xh --max-depth=1 /`. In the original case home held only 365 of 847 GB used; a 284 GB Timeshift folder
   and a 30 GB model store sat outside it. Then `du -sh` over the usual candidates: `~/.cache/*`, `~/.npm`,
   `~/.local/share/pnpm`, old build worktrees, your own temporary folders, `~/Downloads`. Note which ones a
   running service uses (`systemctl --user list-units --state=running`, and the unit files).
2. **Propose, then stop.** One table: item, size, what losing it costs (re-download, slower next build, gone for
   good), your recommendation. "Quick and easy" means a short table, not a decision taken for the owner.
3. **Delete only what the owner names**, in their own words ("delete the pip cache", "yes, 1 and 3"). **Every
   proposal ends with the exact reply that unblocks it**: a sentence that STARTS with "Delete" and names the
   items. An approval worded otherwise ("now you can delete…", "go ahead"), or a "Delete" sentence that only
   points back ("delete what you proposed"), is not enough: quote the full sentence back at once and wait. If
   your harness has a delete guard, this is the sentence it should accept; never route around it.
4. **Measure again** and report freed GB per item.

## Constraints

- Your own scratch folder is yours to delete without asking, but keep it flat and delete it file by file
  (`rm -f <dir>/*` then `rmdir <dir>`), not with a recursive delete of an absolute path. A deep tree goes on the
  proposal table like everything else.
- Timeshift snapshots: propose the dates to drop; run the deletion only after the owner's "Delete …" sentence.
- Never propose deleting training data, databases that hold history, or anything the owner has called
  irreplaceable. Disk pressure on those is a storage problem, not a cleanup.
- Keep the newest build worktree as a fallback when proposing to remove the others.

## Failures overcome

- A request for help was treated as permission; 41 GB deleted unasked. Fixed by this recipe and a delete guard
  that blocks deletions unless the latest message asks for one.
- Step 1 measured only the home folder; the 284 GB Timeshift lever was found by luck. An export with plaintext
  passwords in a temporary folder failed to delete once on a recursive delete before `rm -f …/*` + `rmdir`
  worked. Both are now in step 1 and the constraints.
- The owner asked to clean old Timeshift files; the guard rightly blocked the script, because "clean" is not
  "delete". Cost: one blocked call and a round trip. Now the proposal table ENDS with the exact sentence to
  type ("delete the 12 old timeshift snapshots"), and no deletion script is written before that message.
- After "Delete the 12 old Timeshift snapshots": loop `timeshift --delete --snapshot <name> --yes` over the named
  snapshots only, as a background job with a progress line (`df -h / | tail -1`). Wait for the job in the same
  session; do not rely on a wake-up message alone. 12 snapshots took 3m26s and took free space from 42 to
  236 GB. Snapshots live on the root partition, so deleting them frees `/` directly.
- `timeshift --create --comments "…" --tags O` is rejected ("Unknown value … (O)") although the error lists O as
  valid. Omit `--tags`: on-demand is the default. Retention = `count_weekly` / `count_monthly` in
  `/etc/timeshift/timeshift.json`.
- A survey of a 3.6 TB disk (what fills it, what grew in 7 days, from which job) took 13 calls and 16 minutes,
  and a `pkill -f <pattern>` over ssh killed its own shell (exit 255). Step 1 now starts with `disk-map.sh`,
  which does the whole survey read-only in one call.
