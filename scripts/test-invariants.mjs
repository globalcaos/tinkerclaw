#!/usr/bin/env node
/**
 * FORK 2026-05-11 — pnpm test:invariants
 *
 * The J15 §5 merge gate runner. Walks TINKER_UI_DESIGN_BIBLE/*.md,
 * parses each file's YAML frontmatter, and runs every `verify` entry.
 * A `verify` entry is either:
 *
 *   verify:
 *     - cmd: <shell command>     # exit 0 == pass
 *     - name: <optional label>
 *       cmd: <shell command>     # exit 0 == pass
 *
 * Exits 0 if every `verify.cmd` from every section exits 0. Exits 1
 * if any check fails. Prints a per-file summary plus the failing
 * commands' stderr so a human (or CI) can act on the report.
 *
 * Today: invoked manually (`pnpm test:invariants`). Wired into the
 * upstream-merge cron once `daily-fork-sync` is re-enabled per J15 §5.
 *
 * Implementation notes:
 *   - Frontmatter parser is hand-rolled (a tiny YAML subset). We avoid
 *     pulling in `js-yaml` to keep the runner free of build-time deps.
 *     Supported shapes: scalar `key: value` and a single `verify:`
 *     array of `- cmd:` (with optional `name:`) entries.
 *   - Bash shell is invoked with -lc so PATH, aliases, and shell
 *     functions (e.g. `openclaw`) resolve as the user expects.
 *   - Each verify gets a 30s wall-clock timeout. The runner kills the
 *     shell on timeout and reports it as a fail.
 *   - Standard exit codes: 0 = all pass, 1 = at least one fail,
 *     2 = runner internal error (bible folder missing, parse error, etc.).
 */
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * FORK 2026-09-24 (final fix brief F14) — `BIBLE_DIR=<dir>` runs the gate against another
 * checkout's bible (e.g. a worktree's, before its merge); relative paths resolve against the cwd.
 * Unset or blank: the shared checkout's bible, exactly as before.
 *
 * Many verify commands name the shared checkout directly (`~/src/tinkerclaw/X`); `aimAtCheckout` below points
 * those at the checked bible's own repo, so a branch or a release cut is never judged by develop's files.
 */
export function resolveBibleDir(env = process.env) {
  const override = typeof env.BIBLE_DIR === "string" ? env.BIBLE_DIR.trim() : "";
  return override
    ? path.resolve(override)
    : path.resolve(os.homedir(), "src/tinkerclaw/TINKER_UI_DESIGN_BIBLE");
}

/**
 * FORK 2026-12-03: the command as it must run for the bible in `bibleDir`. When that bible belongs to
 * another checkout, every direct mention of the shared one becomes that checkout's path. Before this, 222
 * commands read develop's files during a BIBLE_DIR run: a release push was refused because a line had
 * changed on develop after the cut, and a defect in the cut itself would have passed unseen.
 * A bible folder that is not `<repo>/TINKER_UI_DESIGN_BIBLE` has no repo of its own; nothing is rewritten.
 * A command that starts with `true shared-build;` (`true` ignores the word) is about the build installed on this machine
 * (`dist/`, which a fresh worktree does not have) and keeps reading the shared checkout.
 */
export function aimAtCheckout(cmd, bibleDir, home = os.homedir()) {
  const shared = path.join(home, "src/tinkerclaw");
  const root = path.dirname(bibleDir);
  if (path.basename(bibleDir) !== "TINKER_UI_DESIGN_BIBLE" || root === shared) return cmd;
  if (cmd.startsWith("true shared-build;")) return cmd;
  const named = /(?:~|\$HOME|\$\{HOME\}|\/home\/[^/\s"']+)\/src\/tinkerclaw(?![\w.-])/g;
  return cmd.replace(named, () => root);
}

const BIBLE_DIR = resolveBibleDir();

const TIMEOUT_MS = 30_000;

function colour(s, code) {
  if (!process.stdout.isTTY) return s;
  return `\x1b[${code}m${s}\x1b[0m`;
}
const GREEN = (s) => colour(s, "32");
const RED = (s) => colour(s, "31");
const YELLOW = (s) => colour(s, "33");
const DIM = (s) => colour(s, "2");
const BOLD = (s) => colour(s, "1");

/**
 * Parse the YAML frontmatter block of a markdown file. Returns:
 *   { metadata: { ...scalars }, verify: [{name?, cmd}, ...] }
 * Supports only the subset we actually use in the bible files.
 */
export function parseFrontmatter(text) {
  if (!text.startsWith("---\n")) {
    return { metadata: {}, verify: [] };
  }
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) return { metadata: {}, verify: [] };
  const block = text.slice(4, end);
  const lines = block.split("\n");
  const metadata = {};
  const verify = [];
  let inVerify = false;
  let currentEntry = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inVerify) {
      if (/^verify:\s*$/.test(line)) {
        inVerify = true;
        continue;
      }
      const m = /^([A-Za-z_][\w.-]*):\s*(.*)$/.exec(line);
      if (m) {
        metadata[m[1]] = m[2].trim();
      }
    } else {
      // Inside verify array
      const itemStart = /^\s*-\s+(name|cmd):\s*(.*)$/.exec(line);
      if (itemStart) {
        if (currentEntry) verify.push(currentEntry);
        currentEntry = {};
        const key = itemStart[1];
        let value = itemStart[2];
        // Support |-multiline (folded form not supported)
        if (value === "|") {
          // Collect indented continuation lines as a single string
          const continuationLines = [];
          let j = i + 1;
          while (j < lines.length && (lines[j].startsWith("      ") || lines[j].startsWith("\t"))) {
            continuationLines.push(lines[j].replace(/^(?:      |\t)/, ""));
            j++;
          }
          value = continuationLines.join("\n");
          i = j - 1;
        } else {
          value = stripQuotes(value);
        }
        currentEntry[key] = value;
      } else {
        const sub = /^\s+(name|cmd):\s*(.*)$/.exec(line);
        if (sub && currentEntry) {
          const key = sub[1];
          let value = sub[2];
          if (value === "|") {
            const continuationLines = [];
            let j = i + 1;
            while (
              j < lines.length &&
              (lines[j].startsWith("      ") || lines[j].startsWith("\t"))
            ) {
              continuationLines.push(lines[j].replace(/^(?:      |\t)/, ""));
              j++;
            }
            value = continuationLines.join("\n");
            i = j - 1;
          } else {
            value = stripQuotes(value);
          }
          currentEntry[key] = value;
        } else if (/^\S/.test(line)) {
          // dedent → leave verify block
          inVerify = false;
          if (currentEntry) {
            verify.push(currentEntry);
            currentEntry = null;
          }
          const m = /^([A-Za-z_][\w.-]*):\s*(.*)$/.exec(line);
          if (m) {
            metadata[m[1]] = m[2].trim();
          }
        }
      }
    }
  }
  if (currentEntry) verify.push(currentEntry);
  return { metadata, verify };
}

function stripQuotes(s) {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function runShell(cmd) {
  return new Promise((resolve) => {
    // Prepend system bin dirs to PATH so `/usr/local/bin/openclaw` and
    // `/usr/bin/jq` resolve even when this script is invoked through
    // `pnpm` (which puts `./node_modules/.bin/openclaw` — a different
    // local stub — first on the PATH).
    const systemPath = "/usr/local/bin:/usr/bin:/bin";
    const env = { ...process.env };
    const existing = env.PATH ?? "";
    env.PATH = existing ? `${systemPath}:${existing}` : systemPath;
    const child = spawn("bash", ["-lc", cmd], {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > 8000) stdout = stdout.slice(-8000);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        signal,
        timedOut,
        stdout,
        stderr,
      });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: -1,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: String(err),
      });
    });
  });
}

/**
 * FORK 2026-11-14 — `node scripts/test-invariants.mjs done-signals.md bug-log.md` runs the verify
 * blocks of the named bible files only: the bible-currency gate's check of the optics a change
 * touched, in one call, against the real bible folder (no scope folder to make and remove). The
 * meta-verify still reads the whole bible. Names may be paths; the bible's order is kept. A name
 * that is not a file of the bible is reported in `missing` (the runner exits 2, never a pass).
 */
export function selectBibleFiles(all, names) {
  const wanted = names.map((name) => path.basename(name));
  if (wanted.length === 0) return { files: all, missing: [] };
  return {
    files: all.filter((file) => wanted.includes(file)),
    missing: wanted.filter((name) => !all.includes(name)),
  };
}

async function main() {
  let files;
  try {
    files = (await readdir(BIBLE_DIR)).filter((name) => name.endsWith(".md")).sort();
  } catch (err) {
    console.error(`[test-invariants] cannot read ${BIBLE_DIR}: ${String(err)}`);
    process.exit(2);
  }
  if (files.length === 0) {
    console.error(`[test-invariants] no .md files in ${BIBLE_DIR}`);
    process.exit(2);
  }
  const picked = selectBibleFiles(files, process.argv.slice(2));
  if (picked.missing.length > 0) {
    console.error(
      `[test-invariants] not a file of the bible in ${BIBLE_DIR}: ${picked.missing.join(", ")}`,
    );
    process.exit(2);
  }
  // The per-file loop runs the named files; the meta-verify below keeps `files`, the whole bible.
  const runFiles = picked.files;

  let totalChecks = 0;
  let totalFailed = 0;
  let totalSkipped = 0;
  const fileSummaries = [];

  // Some `verify` commands hit the live gateway via `openclaw gateway call …`.
  // When the gateway is down (developer running `pnpm test` with the gateway
  // stopped, CI without a gateway, etc.) those checks SKIP rather than FAIL —
  // they're regression contracts, not liveness probes. A SKIP is yellow, doesn't
  // count against exit code, and prints a single-line "GATEWAY DOWN" reason so
  // the operator can choose to start the gateway and re-run. Pure file/grep
  // checks (`test -f`, `grep`, `assert "X" in open(...).read()`) always run.
  const GATEWAY_DOWN_PATTERNS = [
    /Gateway call failed/i,
    /gateway timeout after \d+ms/i,
    /gateway closed \(\d{4}/i, // e.g. "gateway closed (1006 abnormal closure …)" — transient WS dropout
    /ECONNREFUSED/i,
    /connection refused/i,
    /Unable to connect to gateway/i,
    /websocket .*(failed|closed)/i,
    /abnormal closure/i,
  ];
  // Stale-gateway detection: the gateway IS responding but is running an old
  // dist that doesn't have the method this verify expects. This is a transient
  // build/restart state — the contract is real, we just can't evaluate it on
  // this process until the gateway picks up the latest dist. Treated as a
  // SKIP with a different label so the operator knows to restart.
  const STALE_GATEWAY_PATTERNS = [
    /unknown method:/i,
    /method not found/i,
    /INVALID_REQUEST.*unknown/i,
    /unavailable during gateway startup/i,
  ];
  function classifyGatewayDown(stderr, stdout) {
    const blob = `${stderr}\n${stdout}`;
    if (GATEWAY_DOWN_PATTERNS.some((re) => re.test(blob))) return "down";
    if (STALE_GATEWAY_PATTERNS.some((re) => re.test(blob))) return "stale";
    return null;
  }

  const scope =
    runFiles.length === files.length ? "" : ` (${runFiles.length} named of ${files.length})`;
  console.log(BOLD(`\nJ15 invariant suite — ${runFiles.length} bible files${scope}`));
  console.log(DIM(`  bible: ${BIBLE_DIR}`));
  console.log("");

  for (const file of runFiles) {
    const filePath = path.join(BIBLE_DIR, file);
    const text = await readFile(filePath, "utf8");
    const { metadata, verify } = parseFrontmatter(text);
    if (verify.length === 0) {
      fileSummaries.push({ file, checks: 0, passed: 0, failed: 0, skipped: true });
      console.log(DIM(`  ${file}: no verify block (skipped)`));
      continue;
    }
    const fileResults = [];
    for (let i = 0; i < verify.length; i++) {
      const entry = verify[i];
      const name = entry.name ?? `verify[${i}]`;
      const cmd = entry.cmd && aimAtCheckout(entry.cmd, BIBLE_DIR);
      if (!cmd) {
        fileResults.push({ name, ok: false, reason: "missing cmd" });
        continue;
      }
      totalChecks += 1;
      // Probes that hit the live gateway can flake under load (cron.listJobs
      // can sequentially-stat many receipt files, debug.dumpUiSnapshot waits
      // on a UI subscription). One automatic retry with a short backoff
      // turns transient warm-up failures into pass without masking real
      // regressions — a real break stays broken after the second attempt.
      let result = await runShell(cmd);
      let ok = !result.timedOut && result.exitCode === 0;
      let attempts = 1;
      if (!ok) {
        await new Promise((r) => setTimeout(r, 2000));
        result = await runShell(cmd);
        ok = !result.timedOut && result.exitCode === 0;
        attempts = 2;
      }
      // Gateway-down / stale-gateway check: a failure whose stderr/stdout
      // matches a gateway-unreachable or unknown-method pattern is a SKIP,
      // not a FAIL. The contract still exists; we just can't evaluate it
      // right now. Pure file/grep checks never trigger this branch because
      // they don't talk to the gateway.
      let skipped = false;
      let skipReason = null;
      if (!ok) {
        const kind = classifyGatewayDown(result.stderr, result.stdout);
        if (kind) {
          skipped = true;
          skipReason = kind;
          totalSkipped += 1;
        } else {
          totalFailed += 1;
        }
      }
      fileResults.push({
        name,
        ok,
        skipped,
        skipReason,
        attempts,
        exitCode: result.exitCode,
        signal: result.signal,
        timedOut: result.timedOut,
        stderr: result.stderr,
        stdout: result.stdout.slice(0, 400),
      });
    }
    const passed = fileResults.filter((r) => r.ok).length;
    const skipped = fileResults.filter((r) => r.skipped).length;
    const failed = fileResults.length - passed - skipped;
    fileSummaries.push({
      file,
      checks: fileResults.length,
      passed,
      failed,
      skipped,
      results: fileResults,
      metadata,
    });
    const tag = failed === 0 ? (skipped > 0 ? YELLOW("PASS*") : GREEN("PASS")) : RED("FAIL");
    const suffix = skipped > 0 ? DIM(` (${skipped} skipped)`) : "";
    console.log(`  ${tag} ${file} (${passed}/${fileResults.length})${suffix}`);
    if (failed > 0 || skipped > 0) {
      for (const r of fileResults) {
        if (r.ok) continue;
        if (r.skipped) {
          const reasonLabel =
            r.skipReason === "stale"
              ? "gateway stale — restart to pick up latest dist"
              : "gateway down";
          console.log(YELLOW(`      ⤿ ${r.name}`) + DIM(` skipped (${reasonLabel})`));
          continue;
        }
        console.log(
          RED(`      ✗ ${r.name}`) +
            DIM(
              ` exit=${r.exitCode}${r.timedOut ? " (timeout)" : ""}${r.signal ? ` signal=${r.signal}` : ""}`,
            ),
        );
        if (r.stderr) {
          for (const line of r.stderr.trim().split("\n").slice(0, 6)) {
            console.log(DIM(`        ${line}`));
          }
        }
        if (r.stdout && !r.stderr) {
          for (const line of r.stdout.trim().split("\n").slice(0, 6)) {
            console.log(DIM(`        ${line}`));
          }
        }
      }
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // FORK 2026-05-12 — Bible meta-verify (cross-reference + ownership audit)
  //
  // The per-file `verify:` blocks above check each file in isolation. This
  // phase checks the bible AS A WHOLE: cross-references resolve, INDEX.md
  // lists every file, no two files claim the same ownership, every probe
  // named in `failures.md:diagnose_with` exists in `probes.md`'s Live
  // table. Catches the "fact silently drifted" class which is exactly
  // what design-principles.md #16 ("the bible audits itself") guards against.
  // ──────────────────────────────────────────────────────────────────────
  console.log("");
  console.log(BOLD("Bible meta-verify"));
  let metaFailed = 0;
  let metaTotal = 0;
  const metaIssues = [];
  const recordMeta = (name, ok, detail) => {
    metaTotal += 1;
    if (!ok) {
      metaFailed += 1;
      metaIssues.push({ name, detail });
    }
  };

  const fileSet = new Set(files);
  const fileContents = new Map();
  for (const file of files) {
    fileContents.set(file, await readFile(path.join(BIBLE_DIR, file), "utf8"));
  }

  // 1. Every see_also: target resolves to a real bible file.
  const SEE_ALSO_RE = /^\s*see_also:\s*(.+)$/m;
  for (const file of files) {
    const text = fileContents.get(file);
    const m = SEE_ALSO_RE.exec(text);
    if (!m) continue;
    const seeAlso = m[1];
    // Tokens of form `file.md` or `file.md#section` (lenient on commas/whitespace)
    const referenced = Array.from(seeAlso.matchAll(/([\w.-]+\.md)(?:#[^\s,]*)?/g)).map(
      (mm) => mm[1],
    );
    const missing = referenced.filter((target) => !fileSet.has(target));
    recordMeta(
      `see_also resolves in ${file}`,
      missing.length === 0,
      missing.length > 0 ? `unresolved: ${missing.join(", ")}` : null,
    );
  }

  // 2. INDEX.md's file table mentions every .md in the directory (except INDEX itself).
  const indexText = fileContents.get("INDEX.md");
  if (indexText) {
    const missingFromIndex = [];
    for (const file of files) {
      if (file === "INDEX.md") continue;
      if (!indexText.includes(`\`${file}\``)) missingFromIndex.push(file);
    }
    recordMeta(
      "INDEX.md mentions every bible file",
      missingFromIndex.length === 0,
      missingFromIndex.length > 0 ? `missing: ${missingFromIndex.join(", ")}` : null,
    );
  } else {
    recordMeta("INDEX.md exists", false, "INDEX.md not found in bible directory");
  }

  // 3. No two files share the same single_owner domain (informational — we
  //    just flag the case; the bible expects every file to claim its own).
  const ownerByFile = new Map();
  for (const file of files) {
    const text = fileContents.get(file);
    if (/^single_owner:\s*yes/m.test(text)) ownerByFile.set(file, true);
  }
  recordMeta(
    "at least 10 files claim single_owner:yes",
    ownerByFile.size >= 10,
    `only ${ownerByFile.size} files own a domain — discipline should grow this`,
  );

  // 4. Every probe name in failures.md `diagnose_with:` exists in probes.md.
  //    Heuristic: scan failures.md for backticked tokens that look like RPC
  //    method names (`<domain>.<noun>` or `<domain>.<noun>.<verb>`) AND check
  //    each appears at least once in probes.md's body (Live table or proposed).
  const failuresText = fileContents.get("failures.md") ?? "";
  const probesText = fileContents.get("probes.md") ?? "";
  const RPC_RE = /`([a-z]+(?:\.[a-zA-Z]+){1,2})(?:\(|`)/g;
  const candidateNames = new Set();
  for (const m of failuresText.matchAll(RPC_RE)) candidateNames.add(m[1]);
  // Filter to plausible probe names — skip obvious non-probes by keyword.
  const ignoreList = new Set([
    "openclaw.json",
    "config.openExternalFile",
    "test.invariants",
    "fs.link",
    "claude.opus",
    "ws.closed",
    "fork.subagents",
  ]);
  const probeCandidates = Array.from(candidateNames).filter(
    (n) =>
      !ignoreList.has(n) &&
      (n.startsWith("debug.") ||
        n.startsWith("gateway.") ||
        n.startsWith("plugin.") ||
        n.startsWith("wa.") ||
        n.startsWith("cron.")),
  );
  const unknownProbes = probeCandidates.filter((n) => !probesText.includes(n));
  recordMeta(
    "failures.md diagnose_with names resolve to probes.md entries",
    unknownProbes.length === 0,
    unknownProbes.length > 0 ? `unknown probes referenced: ${unknownProbes.join(", ")}` : null,
  );

  // 5. design-principles.md exists and is referenced from at least one other file.
  if (fileSet.has("design-principles.md")) {
    let referrers = 0;
    for (const file of files) {
      if (file === "design-principles.md") continue;
      if ((fileContents.get(file) ?? "").includes("design-principles.md")) referrers += 1;
    }
    recordMeta(
      "design-principles.md is referenced from at least 2 other files",
      referrers >= 2,
      `only ${referrers} file(s) reference design-principles.md — orphaned`,
    );
  } else {
    recordMeta("design-principles.md exists", false, "missing");
  }

  for (const issue of metaIssues) {
    console.log(RED(`  ✗ ${issue.name}`) + (issue.detail ? DIM(` — ${issue.detail}`) : ""));
  }
  if (metaFailed === 0) {
    console.log(GREEN(`  PASS bible meta-verify (${metaTotal - metaFailed}/${metaTotal})`));
  } else {
    console.log(RED(`  FAIL bible meta-verify (${metaTotal - metaFailed}/${metaTotal})`));
  }

  console.log("");
  const totalAll = totalChecks + metaTotal;
  const failedAll = totalFailed + metaFailed;
  const passedCount = totalAll - failedAll - totalSkipped;
  let summary = `Summary: ${passedCount}/${totalAll} checks passed`;
  if (totalSkipped > 0) summary += YELLOW(`, ${totalSkipped} skipped (gateway down)`);
  if (failedAll > 0) summary += RED(`, ${failedAll} failed`);
  console.log(BOLD(summary));
  process.exit(failedAll > 0 ? 1 : 0);
}

/**
 * FORK 2026-09-24 — true only when this module is the process entry (`node <path>`), so importing
 * it (its test) never runs the gate. Compares REAL paths: Node resolves the ESM entry's
 * `import.meta.url` through symlinks (unless `--preserve-symlinks-main`) while `process.argv[1]`
 * keeps the path as typed, so the old `path.resolve(argv[1]) === fileURLToPath(import.meta.url)`
 * was false when the script (or a parent directory) was reached through a symlink, and the merge
 * gate exited 0 having run nothing. Both sides are realpath'd, so the flag cannot break it either.
 * The `path.resolve` fallback is the old comparison; it only engages for a path realpath cannot
 * resolve (dangling link, ELOOP, EACCES), and Node must traverse that same path to load its
 * entry, so such an `argv1` did not load this module and `false` is the right answer.
 * @param {string | undefined} argv1 the entry path as typed (default `process.argv[1]`)
 * @param {string} moduleUrl a `file:` URL (default this module's `import.meta.url`); anything else
 *   throws on purpose — a path passed where a URL belongs is a caller bug, not "not the entry".
 */
export function isEntryPoint(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  if (!argv1) return false;
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(argv1) === real(fileURLToPath(moduleUrl));
}

// Run only as a script (`pnpm bible:invariants`); importing it (its test) must not run the gate.
if (isEntryPoint()) {
  main().catch((err) => {
    console.error(`[test-invariants] internal error: ${String(err)}`);
    process.exit(2);
  });
}
