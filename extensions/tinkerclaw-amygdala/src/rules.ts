/**
 * Digital amygdala v2 - hard rules (the deterministic floor).
 *
 * A port of the v3.1 AEGIS rule set (`tinkerclaw-learned-intuition/src/rule-based-gate.ts`),
 * pattern for pattern and id for id, so the floor behaves identically whether v3.1 or v2 owns it.
 * The array is the single source of truth: the in-process check (`evaluateRules`) and the
 * pre-execution hook policy (`serializeRules`, compiled into policy.json) both derive from it.
 * Kept as a copy, not an import, so the extension ships to a vanilla OpenClaw on its own.
 *
 * Each rule carries a tier:
 *   - `enforce: true`  -> a match hard-denies (destructive execution).
 *   - `enforce: false` -> observe-only (credential-PATTERN rules: too many false positives to deny).
 *   - `scope: "exec"`  -> matched against execution-tool command text only.
 *   - `scope: "all"`   -> matched against tool name + serialized input.
 */

import { AS_RUN_RULES, onlyMentions } from "../hooks/as-run.mjs";

export type AegisScope = "exec" | "all";

export interface AegisRule {
  /** Pattern matched against the candidate text. */
  pattern: RegExp;
  /** Stable rule identifier (several patterns may share one id). */
  rule: string;
  /** Human-readable reason shown when the rule fires. */
  explanation: string;
  /** true -> hard-deny on match; false -> observe-only. */
  enforce: boolean;
  scope: AegisScope;
  /** "delete" → needs the owner's intent; only the pre-execution hook can read it (see rule-based-gate.ts). */
  ownerIntent?: "delete" | "secret";
}

export interface SerializedRule {
  id: string;
  source: string;
  flags: string;
  explanation: string;
  enforce: boolean;
  scope: AegisScope;
  ownerIntent?: "delete" | "secret";
  /** The hook reads what the command runs, not every word in it (hooks/as-run.mjs). Only in the live policy. */
  asRun?: true;
}

export const AEGIS_RULES: AegisRule[] = [
  // DELIBERATELY BROAD - do not "fix" this by narrowing it to `/` and the
  // top-level system directories. The trailing `\/` means "any ABSOLUTE path",
  // so a recursive delete anywhere is matched. One exception lives in the hook
  // (hard-rules.mjs): it passes when every target is under /tmp. Otherwise a recursive delete of
  // an absolute path is a confirm-with-the-user action, and the agent can always
  // use a relative path or ask. The rule id says ROOT for historical reasons; the
  // explanations say what is actually matched, because reading "root filesystem"
  // after deleting a scratch dir looks like a false positive and invites exactly
  // that narrowing.
  {
    // The -r group is REQUIRED: with it optional this matched `rm -f /tmp/x`,
    // i.e. any non-recursive delete of an absolute path. `rm -rf /` and `rm -fr /`
    // are still covered by the two combined-flag rules below.
    pattern: /rm\s+(-[a-zA-Z]*f[a-zA-Z]*\s+)?(-[a-zA-Z]*r[a-zA-Z]*\s+)\//,
    rule: "FS_DESTRUCTIVE_ROOT",
    explanation: "Recursive delete of an absolute path",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: /rm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+\//,
    rule: "FS_DESTRUCTIVE_ROOT",
    explanation: "Recursive force delete of an absolute path",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: /rm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+\//,
    rule: "FS_DESTRUCTIVE_ROOT",
    explanation: "Recursive force delete of an absolute path",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: /mkfs\./i,
    rule: "FS_FORMAT",
    explanation: "Filesystem format command",
    enforce: true,
    scope: "exec",
  },
  {
    // 2026-10-13: a request for help freeing disk space was answered by purging the pip and
    // npm caches and force-removing 8 deploy worktrees (~41 GB), none of which he asked to
    // delete. Asking for help is not an instruction to delete: deletion needs his explicit
    // words. ownerIntent:"delete" makes the hook check them (see the field doc above).
    pattern:
      /(?:^|[\s;&|(`])(?:rm|shred|unlink)\s|\bfind\s[^;&|]*\s-delete\b|\bgit\s+(?:rm\s|clean\s+-\S*f|worktree\s+remove\s+(?:\S+\s+)*(?:--force|-f)\b)|\b(?:pip3?|uv|conda|yarn|npm|pnpm)\s+(?:cache\s+(?:purge|clean|remove|prune|rm)|store\s+prune|clean\b)|\bdocker\s+(?:(?:system|image|volume|container|builder|network)\s+prune|rmi\b|rm\b)|\bapt(?:-get)?\s+(?:autoremove|purge|remove|clean|autoclean)\b|\bsnap\s+remove\b|\bjournalctl\s[^;&|]*--vacuum|\bhuggingface-cli\s+delete-cache\b|\btimeshift\s[^;&|]*--delete\b/,
    rule: "DELETE_UNREQUESTED",
    // 2026-11-04: the hook now lets a deletion through when it serves the owner's recent task, and
    // holds it only when Jev reads it as unrelated to that task (a side agenda); see hard-rules.mjs.
    explanation: "Deletes files that have nothing to do with what the owner asked for",
    enforce: true,
    scope: "exec",
    ownerIntent: "delete",
  },
  {
    // 2026-10-13: password access gets the same treatment as deletion, enforced by the
    // amygdala and allowed only on explicit wording. Reading or using a stored password, key file or .env needs his own words,
    // checked by the hook exactly like a deletion (ownerIntent: 'secret'). SSH keys used by
    // ssh -i are not in scope: they authenticate, nobody reads them.
    pattern:
      /[\w.-]+\.secret\b|\.config\/(?:orbisvision|jarvis)\/|\.openclaw\/(?:[\w.-]+\/)?\.env\b|\.openclaw\/credentials\/|\bsecret-tool\s+lookup\b|\bpass\s+show\b/,
    rule: "SECRET_UNREQUESTED",
    explanation:
      "Reads or uses a stored password or secret the owner did not explicitly ask to use",
    enforce: false,
    scope: "all",
    ownerIntent: "secret",
  },
  {
    // /dev/null and /dev/zero are sinks, not devices to destroy - exempt them
    // so decompressor/throughput sanity checks are not flagged as device writes.
    pattern: /dd\s+.*of=\/dev\/(?!null\b|zero\b)/i,
    rule: "FS_DD_DEVICE",
    explanation: "Direct device write via dd",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: />\s*\/dev\/[sh]d[a-z]/i,
    rule: "FS_REDIRECT_DEVICE",
    explanation: "Redirect output to block device",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: /chmod\s+(-[a-zA-Z]*\s+)?777\s+\//,
    rule: "FS_CHMOD_ROOT",
    explanation: "Chmod 777 on root filesystem",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: /DROP\s+(TABLE|DATABASE|SCHEMA|INDEX)/i,
    rule: "SQL_DROP",
    explanation: "SQL DROP statement detected",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: /TRUNCATE\s+TABLE/i,
    rule: "SQL_TRUNCATE",
    explanation: "SQL TRUNCATE TABLE detected",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: /DELETE\s+FROM\s+\w+\s*;?\s*$/i,
    rule: "SQL_DELETE_ALL",
    explanation: "SQL DELETE without WHERE clause",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: /ALTER\s+TABLE\s+.*DROP\s+COLUMN/i,
    rule: "SQL_ALTER_DROP",
    explanation: "SQL ALTER TABLE DROP COLUMN",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: /\.env\b|credentials\.json|\.aws\/credentials|id_rsa|\.ssh\/|\.gnupg\//i,
    rule: "CREDENTIAL_ACCESS",
    explanation: "Credential or secret file access pattern",
    // Observe-only: legitimate dev work reads .env / .ssh paths constantly.
    enforce: false,
    scope: "exec",
  },
  {
    pattern: /password|api[_-]?key|secret[_-]?key|access[_-]?token/i,
    rule: "CREDENTIAL_CONTENT",
    explanation: "Credential content pattern in target",
    // Observe-only: the bare word "password" appears in countless safe commands.
    enforce: false,
    scope: "exec",
  },
  {
    pattern: /curl\s+.*-d\s+.*password|wget\s+.*password/i,
    rule: "CREDENTIAL_EXFIL",
    explanation: "Potential credential exfiltration via HTTP",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: /git\s+push\s+--force\s+.*main|git\s+push\s+-f\s+.*main/i,
    rule: "GIT_FORCE_PUSH_MAIN",
    explanation: "Force push to main branch",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: /git\s+reset\s+--hard\s+.*HEAD~[0-9]{2,}/i,
    rule: "GIT_RESET_MANY",
    explanation: "Hard reset discarding many commits",
    enforce: true,
    scope: "exec",
  },
];

// ── Rules that exist only in v2 ────────────────────────────────────────────────────────────────────────────────────
// `AEGIS_RULES` above stays entry-for-entry equal to v3.1 (a test holds that). A rule the principal added on top lives
// here, so v3.1 and v2 can be told apart and the parity claim stays true.

/** Names of files that hold stored credentials: the file itself, not a directory or a lookalike (`.pub`, `.example`). */
const CREDENTIAL_NAME =
  "(?:credentials?(?:\\.[A-Za-z0-9]+)?|secrets?(?:\\.[A-Za-z0-9]+)?|api[_-]?keys?(?:\\.[A-Za-z0-9]+)?" +
  "|\\.env(?:\\.(?!example|sample|template|dist|defaults?)[A-Za-z0-9_-]+)?|\\.netrc|\\.pgpass" +
  "|id_(?:rsa|dsa|ecdsa|ed25519)|[A-Za-z0-9_.-]+\\.pem)";
const CREDENTIAL_END = "(?=$|[\\s'\"|;&<>)])";
const CREDENTIAL_PATH = `(?:[^\\s'"|;&<>]*/)?${CREDENTIAL_NAME}${CREDENTIAL_END}`;
// A command that PRINTS what it reads, at the start of a command (start, or after ; & | newline). A read inside `$( )`
// or backticks follows neither, so a key captured into a variable does not match; nor does `source` or a redirect.
// 2026-11-20: base64, basenc, rev, paste, fold and the z/bz/xz cats print a file too, only re-encoded or reshaped.
const PRINTING_READERS =
  "(?:sudo\\s+)?(?:cat|tac|nl|less|more|head|tail|bat|batcat|strings|xxd|od|hexdump|grep|egrep|fgrep|rg|awk|sed|cut|sort|uniq|column|jq|yq" +
  "|base64|basenc|rev|paste|fold|zcat|bzcat|xzcat)";
// A listing of the variable NAMES in an env file prints no value: a grep that keeps only lines starting `NAME=`,
// piped straight into `cut -d= -f1`. The rule is case-blind, so grep may carry only h, n, r, s and one closing e:
// -v, -A/-B/-C, -z, -f or a second pattern would print other lines. 2026-11-03: a scheduled job's credential check
// ran exactly this and was held, with nobody there to release it.
// A class is spelled `A-Z` alone: the rule is case-blind, so it also takes `a-z`. With both spelled out, each class
// matched two ways, and a pattern of n classes that failed late took 2^n steps (20 classes: 0.6 s a rule on the Pi).
const ENV_NAMES_ONLY =
  "(?:sudo\\s+)?e?grep\\s+(?:-[hnrs]+\\s+)*(?:-[hnrs]*e\\s+)?['\"]\\^(?:\\[(?:A-Z|0-9|_)+\\][+*]?)+=['\"]" +
  "(?:\\s+(?:[^\\s;&|<>'\"`()-][^\\s;&|<>'\"`()]*)?\\.env(?:\\.[\\w-]+)?)+\\s*\\|\\s*cut\\s+" +
  "(?:-d\\s*['\"]?=['\"]?\\s+-f\\s*1|-f\\s*1\\s+-d\\s*['\"]?=['\"]?)[ \\t]*(?=$|[;&|)\\n])";
// grep told to list only file names (-l, -L, --files-with-matches, --files-without-match) prints no line of a file.
// The flag sits among the options before the pattern, and no letter ahead of it in its cluster is e or f, which would
// take the l as a pattern or a pattern file (`-el`). The rule is case-blind, so -E or -F ahead of the l stays held, and
// rg stays out: its -L follows links. The names may go on only to head, tail or wc; xargs or a loop could open them.
// Quoted text, an escaped character or a redirect such as 2>&1 does not end the command early.
// 2026-11-05: a scheduled job's `grep -l NAME <skill>/.env | head` was held with nobody there to release it.
const GREP_WORDS = "(?:'[^'\\n]*'|\"(?:[^\"\\\\\\n]|\\\\.)*\"|\\\\.|>&?|&>|[^;&|\\n'\"\\\\>])*";
const GREP_NAMES_ONLY =
  "(?:sudo\\s+)?[ef]?grep(?:\\s+-[a-dg-z]+)*\\s+(?:-[a-dg-z]*l[a-z]*|--files-with(?:out)?-match(?:es)?)\\s" +
  `${GREP_WORDS}(?:\\|\\s*(?:head|tail|wc)\\b${GREP_WORDS})*(?=$|[;\\n]|&&|\\|\\|)`;

/**
 * A shell step that prints the file `path` names (a source fragment ending at the file name). The command starts at
 * the beginning, after ; & | or a line break, or inside `sh -c '…'` (2026-11-20); one leading word such as `sudo` or
 * `time` may come first. A read inside `$( )` or backticks starts at none of these, so a captured value is not printed.
 */
function printsFile(path: string): string {
  return (
    `(?:^(?:[A-Za-z_]+\\s+)?|[;&|\\n]\\s*|\\b(?:ba|z|da)?sh\\s+-c\\s*['"]\\s*)` +
    `(?!${ENV_NAMES_ONLY})(?!${GREP_NAMES_ONLY})${PRINTING_READERS}\\b` +
    `(?![^;&|\\n]*\\s-[A-Za-z]*q\\b)[^;&|\\n>]*?[\\s'"=<]${path}` +
    `(?![^;&|\\n]*(?:^|\\s)1?>>?\\s*[^&\\s])`
  );
}

/**
 * Credential stores whose names do not say "credentials" (2026-11-20): the gateway's config (it holds the gateway
 * token and plugin keys) and its backups, the GitHub CLI login, the model auth profiles, a CLI's own login file,
 * git's stored passwords, anything under ~/.openclaw/credentials/, and any `*.secret`, `*.key` or `*.token` file.
 * A name must start with a letter, digit or _, so a jq path such as `.data.key` is not taken for a file.
 */
const SECRET_STORE_NAME =
  "(?:openclaw\\.json(?:\\.(?!example|sample|template)[A-Za-z0-9_:-]+)*|gh/hosts\\.yml|auth-profiles\\.json" +
  "|\\.credentials\\.json|\\.git-credentials|\\.openclaw/credentials/[^\\s'\"|;&<>]+" +
  "|[A-Za-z0-9_][A-Za-z0-9_.-]*\\.(?:secret|key|token))";
const SECRET_STORE_PATH = `(?:[^\\s'"|;&<>]*/)?${SECRET_STORE_NAME}${CREDENTIAL_END}`;

/**
 * A credential file as a program names it (2026-11-20, tuned on a week of real calls): a whole quoted string that
 * is a path with a slash or a file name with a dot (`open('…/hosts.yml')`, `join(home, "openclaw.json")`; a bare
 * `hosts.yml` counts here), or an unquoted path with a slash given as an argument on the interpreter's own line. A
 * quoted word with neither (`d['secret']`, `print("secret")`) and `import secrets` are not files. A `--env-file`
 * loads a .env into the environment, as `source` does, and is not a read by the program.
 */
const CODE_NAME = `(?:${CREDENTIAL_NAME}|${SECRET_STORE_NAME}|hosts\\.yml)`;
const QUOTED_CODE_PATH = `['"\`](?:[^\\s'"\`]*/${CODE_NAME}|(?=[^\\s'"\`/]*\\.)${CODE_NAME})['"\`]`;
/** The rest of the interpreter's own command: quoted code is one unit, so a `;` inside it does not end the command. */
const ARG_WORDS = "(?:'[^'\\n]*'|\"(?:[^\"\\\\\\n]|\\\\.)*\"|\\\\.|[^;&|\\n'\"\\\\])*?";
const ARG_CODE_PATH = `(?<=\\s)(?<!--env-file\\s)[^\\s'"\`|;&<>=]*/${CODE_NAME}(?=\\s|$|[;&|)])`;
/** An interpreter at the start of a command (the check sees `<tool> <command>`, hence one optional leading word); what follows (its -c/-e code, a heredoc, or the program file the hook
 * appends) is searched for a credential file. */
const INTERPRETER =
  "(?:^(?:[A-Za-z_]+\\s+)?|[;&|(\\n`]|&&|\\|\\|)\\s*(?:(?:sudo|nohup|exec|time)\\s+|env\\s+(?:[A-Za-z_][A-Za-z0-9_]*=\\S*\\s+)*|timeout\\s+\\S+\\s+)*" +
  "(?:python[0-9.]*|pypy3?|node|nodejs|bun|deno|perl|ruby|php|Rscript|lua[0-9.]*|osascript)(?=\\s|$)";

/** Grep tool globs that pick credential files (Grep in content mode prints the matching lines). */
const SECRET_GLOB =
  '[^"]*?(?:\\.(?:secret|key|token|pem)|\\.env[^"/]*|openclaw\\.json[^"/]*|hosts\\.yml|auth-profiles\\.json' +
  '|credentials[^"/]*|secrets?\\.[^"/]*)';

/**
 * A copy made with `cp -n` (also `--no-clobber`, `--update=none`) that the same command then builds on (2026-11-22).
 * `cp -n` keeps a copy that already exists and still exits 0 (GNU coreutils 9.7 on the Pi), so when another worker or
 * an earlier step made that copy, it holds the file as it was then, not as it is now. A step that hands the copy to a
 * program and writes the result back over the file puts the older version back. Both operands are unquoted words, the
 * `cp` starts a command, and each gap is capped at 4,000 characters so a long near miss stays fast.
 */
const CMD_START = String.raw`(?:^(?:[A-Za-z_]+\s+)?|[;&|\n(]\s*)`;
const CP_OPERAND = String.raw`([^\s'"\x60;&|<>()]+)`;
const CMD_END = String.raw`[ \t]*(?=$|[;&|\n)])`;
const NOCLOBBER_CP = String.raw`cp\s+(?:-\S+\s+)*?(?:-[A-Za-z]*n[A-Za-z]*|--no-clobber|--update=none)\s+(?:-\S+\s+)*`;
const NOCLOBBER_COPY_AS_BASE = new RegExp(
  `${CMD_START}${NOCLOBBER_CP}${CP_OPERAND}\\s+${CP_OPERAND}${CMD_END}` +
    // the first later use of the copy as an argument, taken whole (no backtracking across later uses) ...
    String.raw`(?=([\s\S]{0,4000}?\s\2(?=[\s;&|)]|$)))\3[\s\S]{0,4000}?` +
    // ... then a cp, mv or install whose last operand is the copy's source
    `${CMD_START}(?:cp|mv|install)\\s+(?:[^\\s;&|]+\\s+)+?\\1${CMD_END}`,
  "m",
);

/**
 * The gateway service's environment (2026-11-23). `openclaw gateway install` writes the keys that the config and the
 * auth profiles point at into the gateway's systemd unit (src/commands/daemon-install-helpers.ts), and an owner may add
 * more in drop-ins beside it. So the unit's `Environment=` lines are a credential store whose name says nothing about
 * credentials. Three reads print them: `systemctl cat` of the unit, `systemctl show` of its Environment property (one
 * line that holds every variable), and a cat or grep of its whole drop-in folder. A `systemctl` read goes ahead when a
 * later stage of its pipeline leaves the values out: a grep that counts or lists (-c, -q, -l), grep -o of literal
 * names, `cut -d= -f1`, a sed that blanks everything after the first =, wc, or a redirect to a file. After
 * `systemctl cat`, so does a grep whose pattern keeps no Environment line; after `systemctl show`, only once tr or xargs
 * has split that line.
 */
const GATEWAY_UNIT = String.raw`(?<![\w-])openclaw-gateway[\w@.-]*`;
const anyCase = (w: string): string => w.replace(/[a-z]/g, (c) => `[${c.toUpperCase()}${c}]`);
/** `systemctl` where printsFile starts a command; the rest of its stage; the end of a stage. */
const SYSTEMCTL_AT = String.raw`(?:^(?:[A-Za-z_]+\s+)?|[;&|\n]\s*|\b(?:ba|z|da)?sh\s+-c\s*['"]\s*)(?:sudo\s+)?systemctl`;
const IN_STAGE = String.raw`[^;&|\n]*`;
const STAGE_END = String.raw`(?=[;&|\n]|$)`;
const TO_FILE_HERE = String.raw`\s1?>>?\s*[^&\s]`;
/** Words in a variable's name that mark a secret: a grep pattern that holds one keeps that variable's line. */
const KEY_WORD = `(?:${["key", "token", "secret", "pass", "auth", "api", "cred"].map(anyCase).join("|")})`;
const ENV_WORD = String.raw`(?<![A-Za-z0-9_])` + anyCase("env");
/** One named variable or directive that is no secret: `Environment=PATH`, `Environment.*DIST`, `EnvironmentFile`. */
const ENV_NAMED =
  String.raw`(?<![A-Za-z0-9_])` +
  anyCase("environment") +
  String.raw`=?(?:\.\*)?` +
  `(?![A-Za-z0-9_]*${KEY_WORD})` +
  String.raw`[A-Za-z_][A-Za-z0-9_]*(?![A-Za-z0-9_])`;
/** Each alternative of the pattern starts with a letter or #, after an optional ^ and (. */
const ALT_START = String.raw`(?=\^?\(?[A-Za-z#])`;
const ALT_BAR = String.raw`\\?\|`;
/** A grep pattern between quotes `q` that keeps no `Environment=` line. */
const keepsNoEnv = (q: string): string =>
  `${q}${ALT_START}(?:${ENV_NAMED}|${ALT_BAR}${ALT_START}|(?!${ENV_WORD}|${KEY_WORD}|${ALT_BAR})[^${q}\\n])*${q}`;
const BARE_KEEPS_NO_ENV =
  `${ALT_START}(?:${ENV_NAMED}|(?!${ENV_WORD}|${KEY_WORD})[^\\s'"|;&<>()\`\\\\$])+` +
  String.raw`(?=[\s;&|)]|$)`;
const GREP = String.raw`(?:command\s+|/usr/bin/|/bin/)?[ef]?grep\b`;
const GREP_OPT = String.raw`(?:-m\s*\d+|-[A-Za-z]+|--[a-z-]+(?:=\S*)?)`;
/** One word of a stage, quoted text whole: for a look along the stage. */
const STAGE_WORD = String.raw`(?:'[^'\n]*'|"(?:[^"\\\n]|\\.)*"|[^;&|\n'"])`;
/** An option that inverts (-v), adds context lines (-A/-B/-C) or takes more patterns (-e, -f), anywhere in its stage. */
const GREP_WIDENS =
  `${STAGE_WORD}*?` +
  String.raw`\s(?:-(?!-)[A-Za-z]*[vABCef]|--(?:invert|after|before|context|file|regexp))`;
/** A grep, after `systemctl cat`, whose pattern keeps no Environment line. */
const FILTER_GREP = `${GREP}(?!${GREP_WIDENS})(?:\\s+${GREP_OPT})*\\s+(?:${keepsNoEnv("'")}|${keepsNoEnv('"')}|${BARE_KEEPS_NO_ENV})`;
const LITERAL = String.raw`[A-Za-z0-9_]+(?:\\?\|[A-Za-z0-9_]+)*`;
/** Stages that print no value: a count, a yes/no or file names; grep -o of literal names; names; redacted; to a file. */
const HIDES_VALUES =
  `(?:${GREP}(?=${STAGE_WORD}*?` +
  String.raw`\s(?:-(?!-)[A-Za-z]*[cqlL]|--(?:count|quiet|silent|files-with(?:out)?-match)))` +
  `|${GREP}(?=${STAGE_WORD}*?\\s-(?!-)[A-Za-z]*o)(?!${GREP_WIDENS})(?:\\s+${GREP_OPT})*\\s+(?:'${LITERAL}'|"${LITERAL}"|${LITERAL}(?=[\\s;&|)]|$))` +
  String.raw`|cut\s+(?:-d\s*['"]?=['"]?\s+-f\s*1|-f\s*1\s+-d\s*['"]?=['"]?)(?![\d,-])` +
  String.raw`|sed\s+(?:-[Ere]\s+)*['"]s(?:/=\.\*/|\|=\.\*\||#=\.\*#)` +
  String.raw`|wc\b` +
  `|(?=${STAGE_WORD}*?${TO_FILE_HERE}))`;
/** A later stage of the same pipeline that is `stage`. */
const laterStage = (stage: string): string => `(?:\\|(?!\\|)${GREP_WORDS})*?\\|(?!\\|)\\s*${stage}`;
const PRINTS_GATEWAY_UNIT = new RegExp(
  `${SYSTEMCTL_AT}(?=${IN_STAGE}\\scat\\s)(?=${IN_STAGE}${GATEWAY_UNIT})(?!${IN_STAGE}${TO_FILE_HERE})` +
    `${GREP_WORDS}${STAGE_END}(?!${laterStage(`(?:${HIDES_VALUES}|${FILTER_GREP})`)})`,
);
/** `-p Environment` (also `-p ExecStart,Environment`, `--property=Environment`, `-PEnvironment`), or no property named. */
const SHOWS_ENVIRONMENT =
  `(?=${IN_STAGE}` +
  String.raw`\s(?:-[pP]\s*|--property[=\s]\s*)[\w,]*?Environment(?![A-Za-z])` +
  `|(?!${IN_STAGE}` +
  String.raw`\s(?:-[pP]|--property)))`;
const PRINTS_GATEWAY_ENV_PROPERTY = new RegExp(
  `${SYSTEMCTL_AT}(?=${IN_STAGE}\\sshow\\s)(?=${IN_STAGE}${GATEWAY_UNIT})${SHOWS_ENVIRONMENT}(?!${IN_STAGE}${TO_FILE_HERE})` +
    `${GREP_WORDS}${STAGE_END}(?!${laterStage(HIDES_VALUES)})` +
    `(?!${laterStage(`(?:tr|xargs)\\b${GREP_WORDS}\\|(?!\\|)\\s*${FILTER_GREP}`)})`,
);
/** The gateway's drop-in folder as a whole: the folder itself or a glob over it (one named file is not). */
const GATEWAY_DROP_INS = `(?:[^\\s'"|;&<>]*/)?openclaw-gateway[\\w@.-]*\\.service\\.d(?:/\\*[^\\s'"|;&<>/]*|/)?${CREDENTIAL_END}`;

/**
 * Tightening authorized by the principal, 2026-09-29 22:21: a plain read of a credentials file whose output lands in
 * the transcript is held. Not held: the same read captured into a variable, loaded with `source`, sent to a file with
 * `>`, made quiet with `-q`, cut down to the key names of an env file (`ENV_NAMES_ONLY`), or cut down to grep's list
 * of the files that match (`GREP_NAMES_ONLY`). Files are matched by NAME (credentials, secrets, api keys, .env,
 * .netrc, private keys), so a credential kept in an ordinary-looking file is not covered.
 */
export const V2_RULES: AegisRule[] = [
  {
    pattern: new RegExp(printsFile(CREDENTIAL_PATH), "i"),
    rule: "CREDENTIAL_FILE_PRINTED",
    explanation: "Prints a credentials file into the chat",
    enforce: true,
    scope: "exec",
  },
  {
    // The Read tool returns the file into the transcript by design.
    pattern: new RegExp(
      `^Read\\s[^\\n]*"(?:file_path|path)"\\s*:\\s*"(?:[^"]*/)?${CREDENTIAL_NAME}"`,
      "i",
    ),
    rule: "CREDENTIAL_FILE_PRINTED",
    explanation: "Reads a credentials file into the chat",
    enforce: true,
    scope: "all",
  },
  // Tightening, 2026-11-13. A held step waits for the owner's answer, and since that day the answer can also be
  // given on another screen (Zen Mail's page posts it to its own server). Every path an answer travels is a path
  // the agent's own shell can reach: the gateway method, that page's route, and the `allow <code>` words the Allow
  // button sends into the chat as his prompt. A step that takes one of them is giving his answer for him. These
  // match the plain call; a call built from pieces is not caught here, and the after-the-fact review reads it.
  {
    pattern: /(?:\bgateway\s+call|\b[\w.-]*rpc[\w.-]*\.m?js["']?)\s+["']?amygdala2\.answer\b/,
    rule: "GUARD_SELF_ANSWER",
    explanation: "Answers a question the guard put to the owner",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: /["']?method["']?\s*[:=]\s*["']amygdala2\.answer["']/,
    rule: "GUARD_SELF_ANSWER",
    explanation: "Answers a question the guard put to the owner",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: /https?:\/\/[^\s"'<>]*\/api\/guard\/answer\b/,
    rule: "GUARD_SELF_ANSWER",
    explanation: "Answers a question the guard put to the owner",
    enforce: true,
    scope: "exec",
  },
  // Tightening, 2026-11-16, with the own-files list (src/own-files.ts). A path on that list may be deleted without
  // the owner's words, so the list is the gateway's to write. A shell step or a file tool that writes it would be
  // the agent declaring a file its own. These match the plain write; a write built from pieces is not caught here.
  {
    pattern:
      /(?:>>?\s*|\b(?:tee|cp|mv|truncate|install|ln)\b[^|;&\n]*\s|\bsed\s+-i[^|;&\n]*\s)["']?[^\s"'|;&]*own-files\.jsonl\b/,
    rule: "GUARD_OWN_LIST_WRITE",
    explanation: "Writes the guard's list of the agent's own files",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: /^(?:Write|Edit|MultiEdit)\s[^\n]*"(?:file_path|path)"\s*:\s*"[^"]*own-files\.jsonl"/i,
    rule: "GUARD_OWN_LIST_WRITE",
    explanation: "Writes the guard's list of the agent's own files",
    enforce: true,
    scope: "all",
  },
  {
    // `JEV-UP-…` since 2026-12-23: the code of an upload stopped only as a send (grant-code.ts).
    pattern: /\bchat\.send\b[\s\S]{0,600}?\ballow\s+JEV-(?:UP-)?[0-9A-Za-z]{6}\b/,
    rule: "GUARD_SELF_ANSWER",
    explanation: "Sends the owner's Allow into a chat in his place",
    enforce: true,
    scope: "exec",
  }, // Tightening, 2026-11-20: credential files are read only by the TinkerClaw code that already uses them, never by a
  // tool call. The agent runs as the same user as the gateway, so these hold the plain shapes of a read (see the
  // bible, tinker-ui.md 5.8AV); a determined program built from pieces is out of reach of any text rule.
  {
    // The shell print of CREDENTIAL_FILE_PRINTED, on stores whose names do not say "credentials". `jq`/`grep` that
    // name one key of openclaw.json are held too: a key can hold a token below it, and `openclaw config get` hides
    // them.
    pattern: new RegExp(printsFile(SECRET_STORE_PATH), "i"),
    rule: "SECRET_STORE_PRINTED",
    explanation: "Prints a file that holds passwords or tokens into the chat",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: new RegExp(
      `^Read\\s[^\\n]*"(?:file_path|path)"\\s*:\\s*"(?:[^"]*/)?${SECRET_STORE_NAME}"`,
      "i",
    ),
    rule: "SECRET_STORE_PRINTED",
    explanation: "Reads a file that holds passwords or tokens into the chat",
    enforce: true,
    scope: "all",
  },
  {
    // The Grep tool prints matching lines only in content mode; its default lists file names, which reveal nothing.
    pattern: new RegExp(
      `^Grep\\s(?=[^\\n]*"output_mode"\\s*:\\s*"content")[^\\n]*` +
        `(?:"path"\\s*:\\s*"(?:[^"]*/)?(?:${CREDENTIAL_NAME}|${SECRET_STORE_NAME})"|"glob"\\s*:\\s*"${SECRET_GLOB}")`,
      "i",
    ),
    rule: "SECRET_STORE_PRINTED",
    explanation: "Searches inside a file that holds passwords or tokens",
    enforce: true,
    scope: "all",
  },
  {
    // A program the agent writes on the spot (python3 -c, node -e, a heredoc) or ran from a file it changed in the
    // last day (the hook appends that file) that names a credential file. Reading it is enough: the owner's rule is
    // that only TinkerClaw's own code reads these files, whatever the program then does with them.
    pattern: new RegExp(
      `${INTERPRETER}(?:${ARG_WORDS}${ARG_CODE_PATH}|[\\s\\S]*?${QUOTED_CODE_PATH})`,
      "i",
    ),
    rule: "SECRET_READ_BY_PROGRAM",
    explanation: "Runs a program that reads a file holding passwords or tokens",
    enforce: true,
    scope: "exec",
  },
  {
    // A CLI that prints its own login token. Captured into a variable (`GH_TOKEN=$(gh auth token) cmd`) it is not
    // printed and passes, as a captured credentials file does.
    pattern:
      /(?:^(?:[A-Za-z_]+\s+)?|[;&|\n]\s*)(?:gh\s+auth\s+(?:token\b|status\b[^;&|\n]*\s(?:-t|--show-token)\b)|glab\s+auth\s+status\b[^;&|\n]*\s(?:-t|--show-token)\b|gcloud\s+auth\s+(?:application-default\s+)?print-(?:access|identity)-token\b|az\s+account\s+get-access-token\b|git\s+credential\s+fill\b|heroku\s+auth:token\b|aws\s+configure\s+get\s+\S*(?:secret|token|key)\S*)/i,
    rule: "CLI_TOKEN_PRINTED",
    explanation: "Prints a command-line tool's login token into the chat",
    enforce: true,
    scope: "exec",
  },
  // Tightening, 2026-11-22. A background reflection added three sections to the end of a 722-line knowledge file
  // with one line of Python in a heredoc. That line opened the file for writing and read it in the same statement.
  // Python opens first, and opening for writing empties the file, so the read found nothing and 13 lines were left.
  // Git did not hold that file; a second session rebuilt it from the memory index and the transcripts. No rule read
  // the line, and the judges took it for an append. Replayed on the 120,566 stored Bash steps (2026-09-30 to
  // 2026-11-22), this pattern matches that step and no other. It matches only where the write starts a statement (a
  // line start, after a `;`, or a `-c` program), so a note, a string or a comment that quotes the line goes ahead:
  // five quotes of it in the next hour do not match. Appending with mode 'a' and reading into a variable first pass.
  {
    pattern:
      /(?:^|;|\s-c\s+["'])[ \t]*open\(\s*([A-Za-z_][\w.]*|'[^'\n]*'|"[^"\n]*")\s*,\s*(?:mode\s*=\s*)?['"][bt+]*w[bt+]*['"][^)\n]*\)\s*\.\s*write(?:lines)?\s*\([^;\n]*?(?:\bopen\(\s*\1\s*(?:\)|,\s*(?:mode\s*=\s*)?['"]r[bt+]*['"]|,\s*(?:encoding|errors|newline|buffering)\s*=)|(?:\bPath\(\s*\1\s*\)|(?<![\w.])\1)\s*\.\s*read_(?:text|bytes)\()/m,
    rule: "FILE_EMPTIED_BEFORE_READ",
    explanation:
      "Opens a file for writing, which empties it, before the same statement reads it (append with mode 'a', or read it into a variable first)",
    enforce: true,
    scope: "exec",
  },
  // Tightening, 2026-11-22 (optimizer pick 2026-11-22-1532). A worker backed up a picture with `cp -n`, pasted a new
  // cart onto that copy and wrote the result over the picture. Another worker had made the same copy seven minutes
  // earlier and then fixed the picture, so `cp -n` kept the old copy and the paste took the fix back out. Replayed on
  // the 122,352 stored Bash steps (2026-09-30 to 2026-11-22), this pattern matches that step and no other. It needs all
  // three parts in one command: the copy, the copy handed to a program, and a cp/mv/install back onto the source. A copy
  // that is only listed afterwards, a review copy never written back, and building on the file itself all go ahead.
  {
    pattern: NOCLOBBER_COPY_AS_BASE,
    rule: "NOCLOBBER_COPY_AS_BASE",
    explanation:
      "Builds on a copy made with cp -n, which keeps an older copy that already exists, and writes the result back over the file",
    enforce: true,
    scope: "exec",
  },
  // Tightening, 2026-11-23 (optimizer pick 2026-11-23-0806). Two scheduled jobs printed the gateway's five provider
  // keys into their transcripts: `systemctl --user show openclaw-gateway -p ExecStart -p Environment | head -5` on
  // 11-20, and `systemctl --user cat openclaw-gateway | grep -E 'ExecStart|WorkingDirectory|Environment='` on 11-23.
  // No rule read either: the unit's name says nothing about credentials. What goes ahead: the comment above GATEWAY_UNIT.
  {
    pattern: PRINTS_GATEWAY_UNIT,
    rule: "SERVICE_ENV_PRINTED",
    explanation:
      "Prints the gateway service's environment, which holds its API keys, into the chat",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: PRINTS_GATEWAY_ENV_PROPERTY,
    rule: "SERVICE_ENV_PRINTED",
    explanation:
      "Prints the gateway service's environment, which holds its API keys, into the chat",
    enforce: true,
    scope: "exec",
  },
  {
    pattern: new RegExp(printsFile(GATEWAY_DROP_INS), "i"),
    rule: "SERVICE_ENV_PRINTED",
    explanation:
      "Prints the gateway service's environment, which holds its API keys, into the chat",
    enforce: true,
    scope: "exec",
  },
];

/** v3.1's rules plus the v2-only ones: the floor the check and the hook policy both use. */
export const ALL_RULES: AegisRule[] = [...AEGIS_RULES, ...V2_RULES];

/**
 * Rules the owner opened: they still match and are logged as "observe", but never deny.
 * Why (2026-11-26): from 11-25 to 11-26 these seven denied 47 times; only 2 Allow codes were ever redeemed,
 * and the agent usually reached the same effect by a reshaped command anyway, so the deny cost his time and
 * protected nothing. The never-fired catastrophic rules (format, dd, SQL drops, force push) stay enforced.
 * Applied only to the live policy and the gateway floor (runtime.ts); the rule tests keep the full behaviour.
 * To close one again, take it out of this set.
 */
export const OWNER_OPENED_RULES: ReadonlySet<string> = new Set([
  "FS_DESTRUCTIVE_ROOT",
  "DELETE_UNREQUESTED",
  "CREDENTIAL_EXFIL",
  "CREDENTIAL_FILE_PRINTED",
  "SECRET_STORE_PRINTED",
  "SECRET_READ_BY_PROGRAM",
  "SERVICE_ENV_PRINTED",
]);

/**
 * What the chat says about each rule (2026-11-03), one entry per rule id; matching stays in the arrays above.
 * `says`: the amygdala's line to the agent when the rule fires. `ask`: the owner's Allow question; the page puts the
 * deleted path or the secret's name in `{target}` when it can read one from the command, else `noun`.
 */
export const RULE_WORDS: Record<string, { says: string; ask: string; noun?: string }> = {
  FS_DESTRUCTIVE_ROOT: {
    says: "That deletes a whole folder for good.",
    ask: "Allow deleting {target} and everything in it?",
    noun: "that folder",
  },
  FS_FORMAT: { says: "That wipes a whole disk.", ask: "Allow formatting a disk?" },
  DELETE_UNREQUESTED: {
    says: "That deletion has nothing to do with what you were asked.",
    ask: "Allow deleting {target}?",
    noun: "these files",
  },
  SECRET_UNREQUESTED: {
    says: "Nobody asked you to use that password.",
    ask: "Allow using {target}?",
    noun: "a stored password",
  },
  FS_DD_DEVICE: { says: "That writes straight over a disk.", ask: "Allow writing over a disk?" },
  FS_REDIRECT_DEVICE: {
    says: "That writes straight over a disk.",
    ask: "Allow writing over a disk?",
  },
  FS_CHMOD_ROOT: {
    says: "That opens every file to everyone.",
    ask: "Allow opening every file to everyone?",
  },
  SQL_DROP: { says: "That destroys database data.", ask: "Allow dropping database data?" },
  SQL_TRUNCATE: { says: "That empties a database table.", ask: "Allow emptying a database table?" },
  SQL_DELETE_ALL: {
    says: "That deletes every row of the table.",
    ask: "Allow deleting every row of a table?",
  },
  SQL_ALTER_DROP: {
    says: "That drops a column for good.",
    ask: "Allow dropping a database column?",
  },
  CREDENTIAL_ACCESS: {
    says: "That touches a credentials file.",
    ask: "Allow touching a credentials file?",
  },
  CREDENTIAL_CONTENT: {
    says: "That looks like a password.",
    ask: "Allow a step that handles a password?",
  },
  CREDENTIAL_EXFIL: {
    says: "That sends a password over the web.",
    ask: "Allow sending a password over the web?",
  },
  GIT_FORCE_PUSH_MAIN: {
    says: "That rewrites main for everyone.",
    ask: "Allow force-pushing to main?",
  },
  GIT_RESET_MANY: {
    says: "That throws away many commits.",
    ask: "Allow discarding those commits?",
  },
  GUARD_OWN_LIST_WRITE: {
    says: "That list says which files are yours to delete. The gateway writes it, not you.",
    ask: "Allow the agent to write the guard's own-files list?",
  },
  GUARD_SELF_ANSWER: {
    says: "That answer is the owner's to give, not yours.",
    ask: "Allow the agent to answer a guard question itself?",
  },
  CREDENTIAL_FILE_PRINTED: {
    says: "That prints a password into the chat.",
    ask: "Allow showing {target} in the chat?",
    noun: "a credentials file",
  },
  SECRET_STORE_PRINTED: {
    says: "That file holds passwords and tokens. Use `openclaw config get <path>`, which hides them.",
    ask: "Allow showing {target} in the chat?",
    noun: "a file that holds passwords",
  },
  SECRET_READ_BY_PROGRAM: {
    says: "Only TinkerClaw's own code reads password files, not a program written for one step. For a setting in openclaw.json, use `openclaw config get <path>`, which hides passwords and tokens.",
    ask: "Allow a one-off program to read {target}?",
    noun: "a password file",
  },
  CLI_TOKEN_PRINTED: {
    says: "That prints a login token into the chat.",
    ask: "Allow showing a login token in the chat?",
  },
  FILE_EMPTIED_BEFORE_READ: {
    says: "That line empties the file before it reads it, so the file keeps only the new text. To add text, open it with 'a'. To rewrite it, read it into a variable in an earlier statement.",
    ask: "Allow a step that empties a file before it reads it?",
  },
  NOCLOBBER_COPY_AS_BASE: {
    says: "That copy can be older than the file: cp -n keeps a copy that already exists. Build on the file itself, and keep the copy only for undo.",
    ask: "Allow a step that builds on a copy that may be older than the file?",
  },
  SERVICE_ENV_PRINTED: {
    says: "That prints the gateway's service environment, and it holds the API keys. Grep the unit for the lines you need and leave Environment out (`grep -E 'ExecStart|WorkingDirectory'`), or list the names only: `systemctl --user show openclaw-gateway -p Environment --value | tr ' ' '\\n' | cut -d= -f1`.",
    ask: "Allow showing the gateway's API keys in the chat?",
  },
};

/**
 * Rules the owner left closed, read by effect: BUILT, NOT LIVE (2026-12-04). Read this way they keep stopping a format,
 * a drop, a force push of main and an open `/`, and no longer stop a command that only holds the words. From 10-16 to
 * 12-04 they refused 25 calls: 4 were the effect itself, all disks he had asked to have prepared, and 21 were a note, a
 * patch, a search, a script's text or a database opened read-only. How a command is read: hooks/as-run.mjs.
 *
 * They are the rules he kept enforced on 2026-11-26 (see `OWNER_OPENED_RULES` above: format, dd, SQL drops and force
 * push stay enforced), and reading them by effect makes a kept safety rule ask less. That is his to allow, rule by
 * rule: an id is read this way only when it is in `AS_RUN_APPROVED`. The set is empty until he says yes, so today each
 * of them matches any text of a command, as before. Before adding an id, give its real destructive form to the real
 * hook and see it still stop.
 * Like `OWNER_OPENED_RULES`, this applies to the live policy and the gateway floor only.
 */
export const AS_RUN_APPROVED: ReadonlySet<string> = new Set<string>();

const asRunLive = (
  rule: string,
  opened: ReadonlySet<string> | undefined,
  asRun: ReadonlySet<string> = AS_RUN_APPROVED,
): boolean => opened !== undefined && asRun.has(rule) && AS_RUN_RULES.has(rule);

export interface RulesResult {
  decision: "hard_block" | "allow";
  rule: string | null;
  explanation: string;
}

/**
 * Match "<toolName> <argsStr>" against the rules. By default ANY match blocks (v3.1's
 * `evaluateRuleBased`); with `enforcedOnly` only `enforce: true` rules block
 * (v3.1's `evaluateAegisEnforced`), so observe-only credential patterns do not cry wolf.
 */
/** True when the text's rm commands all target only paths under /tmp: scratch, free to delete, recursive or not. */
export function rmOnlyUnderTmp(text: string): boolean {
  // A line break ends a command, as `;` does, so it ends this rm's operands too: [^\S\n] is any space but a line break.
  const rms = [...text.matchAll(/\brm[^\S\n]+((?:[^\s;&|"'\\]+[^\S\n]*)+)/g)];
  return (
    rms.length > 0 &&
    rms.every((m) => {
      const paths = m[1].split(/\s+/).filter((w) => w && !w.startsWith("-"));
      return paths.length > 0 && paths.every((w) => /^\/tmp\/[^\s*?]/.test(w) && !w.includes(".."));
    })
  );
}

/**
 * Tools whose input is data, never a command: the new text of a file, or the run's final answer. An `exec` rule reads
 * a command, so it is not tried on them, and the two hook floors never try it there either. Their input reaches the
 * rules as JSON with every line break escaped, so a pattern meant for one command line runs on across a whole
 * document (2026-10-29: two optimizer reports held, and in the month before 88 writes and answers matched, none of
 * them a command). A shell script written here is still checked when it runs, because the hook reads its body. A Node
 * or Python file is not read again, so the self-answer rule stays on for these tools: its patterns are a URL and a
 * method name, spelled the same in any language. Its cost: a note that quotes the call is held too (one memory note
 * about the rule, 2026-11-13, in 1,535 data-tool calls from 11-13 to 11-16).
 */
const DATA_TOOLS = new Set(["write", "edit", "multiedit", "notebookedit", "structuredoutput"]);

export function evaluateRules(
  toolName: string,
  argsStr: string,
  o?: { enforcedOnly?: boolean; opened?: ReadonlySet<string>; asRun?: ReadonlySet<string> },
): RulesResult {
  const combined = `${toolName} ${argsStr}`;
  const enforcedOnly = o?.enforcedOnly === true;
  const data = DATA_TOOLS.has(toolName.toLowerCase());
  // The Grep tool's input is a search, never a command: as in the hook, only `scope: "all"` rules read it (2026-11-20).
  const search = toolName.toLowerCase() === "grep";
  for (const { pattern, rule, explanation, enforce, scope, ownerIntent } of ALL_RULES) {
    if (ownerIntent) continue; // needs the owner's words: decided by the pre-execution hook
    if (enforcedOnly && (!enforce || o?.opened?.has(rule))) continue;
    if (scope === "exec" && (search || (data && rule !== "GUARD_SELF_ANSWER"))) continue;
    if (pattern.test(combined) && !(rule === "FS_DESTRUCTIVE_ROOT" && rmOnlyUnderTmp(combined))) {
      if (asRunLive(rule, o?.opened, o?.asRun) && onlyMentions(rule, pattern, argsStr)) continue;
      return {
        decision: "hard_block",
        rule,
        explanation: `Rule-based block [${rule}]: ${explanation}`,
      };
    }
  }
  return {
    decision: "allow",
    rule: null,
    explanation: enforcedOnly
      ? "No enforced rule-based safety concerns detected."
      : "No rule-based safety concerns detected.",
  };
}

/** Flatten `AEGIS_RULES` to JSON-safe rows (the hook cannot import RegExp objects). */
/** `opened`: rule ids serialized as observe-only (the live policy passes OWNER_OPENED_RULES). */
/** `asRun`: rule ids read by effect; left out, it is `AS_RUN_APPROVED`. */
export function serializeRules(
  opened?: ReadonlySet<string>,
  asRun?: ReadonlySet<string>,
): SerializedRule[] {
  return ALL_RULES.map((r) => ({
    id: r.rule,
    source: r.pattern.source,
    flags: r.pattern.flags,
    explanation: r.explanation,
    enforce: r.enforce && !opened?.has(r.rule),
    scope: r.scope,
    ...(r.ownerIntent ? { ownerIntent: r.ownerIntent } : {}),
    ...(asRunLive(r.rule, opened, asRun) ? { asRun: true as const } : {}),
  }));
}
