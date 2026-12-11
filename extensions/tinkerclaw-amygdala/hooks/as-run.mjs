/**
 * What a command RUNS, for the hard rules that stay enforced (2026-12-04).
 *
 * The rules match text. Until now any text counted: a note that named a format command, a patch of a test file, a
 * search. From 10-16 to 12-04 the seven rule ids below refused 25 commands and 4 of them were a real effect (a disk the
 * owner had asked to have prepared). The other 21 were text. Each refusal waits for the owner's click, so these rules
 * now read the command with its plain data cut out.
 *
 * What counts as data, and only this:
 *  - the body of a heredoc that `cat`, `tee`, `git` or the speech helper takes, when it is not piped on, the file it
 *    goes to is a document, a script or a program that starts nothing, and nothing else in the command may run, copy
 *    or send that file. A script is read again when a later command runs it or copies it away (hard-rules.mjs);
 *  - the body of a program (`python3 - <<EOF`, `node - <<EOF`) whose own code starts no process and opens no database;
 *  - whole comment lines.
 * Everything else is still read as it always was: a quoted string (`ssh host '…'`, `bash -c "…"`), a heredoc for a
 * shell, ssh or a database client, a body whose file the command then runs or copies to another machine. A shape this
 * file does not know stays live, so a gap here costs a click and never a disk.
 *
 * Dependency-free: the pre-execution hook runs it inside the claude-cli sandbox, and src/rules.ts uses the same file.
 */

/**
 * The rule ids this reading is built and tested for. Which of them are read this way in the live policy is the owner's
 * choice: `AS_RUN_APPROVED` in src/rules.ts, empty until he says yes. The other rules read the command text whole.
 */
export const AS_RUN_RULES = new Set([
  "FS_FORMAT",
  "FS_CHMOD_ROOT",
  "SQL_DROP",
  "SQL_TRUNCATE",
  "SQL_DELETE_ALL",
  "SQL_ALTER_DROP",
  "GIT_FORCE_PUSH_MAIN",
]);

const HEREDOC = /<<(-?)\s*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][\w.-]*))/;
/** Wrappers in front of a program: settings, sudo, nice, a timeout. */
const WRAPPED =
  /^(?:\s*(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)|sudo|nohup|exec|time|env|command|builtin|nice(?:\s+-n\s*\S+|\s+-\S+)*|timeout\s+(?:-\S+\s+)*\S+)\s+)*/;
/** Programs that take a heredoc as text and run none of it. */
const TEXT_SINK = /^(?:cat|tee|git|jarvis)$/;
const CODE_RUNNER = /^(?:python[0-9.]*|pypy3?|node|nodejs|bun|deno|perl|ruby)$/;
/** Programs that only look at a file, so a script named to them has not run. */
const LOOKS_ONLY =
  /^(?:cat|head|tail|wc|ls|stat|chmod|chown|touch|diff|cmp|shellcheck|shfmt|sha\d*sum|md5sum|file|grep|egrep|rg|sed|echo|printf|test|\[|rm|trash|mkdir|cd|pushd)$/;

/** In code: a process, a shell, a database, or code built at run time. `re.compile` is no such thing. */
const CODE_ACTS =
  /\b(?:sqlite3?|better_sqlite|psycopg\w*|pymysql|MySQLdb|mysql\w*|mariadb|asyncpg|aiosqlite|duckdb|sqlalchemy|pyodbc|DatabaseSync|subprocess|pexpect|paramiko|fabric|importlib|runpy|pty|child_process|execa|zx|__import__|Popen|popen|system|spawn\w*|posix_spawn\w*|exec\w*|eval|require|cursor|connect)\b|(?<!\bre\.)\bcompile\s*\(|`|\bqx\b/;
/** String literals: triple-quoted first. What is left is the code itself. */
const CODE_STRINGS =
  /[rbfuRBFU]{0,2}(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*')/g;

/** Modules that only compute or touch files. A body that imports anything else may reach whatever that module reaches. */
const PLAIN_MODULE =
  /^(?:argparse|ast|base64|bisect|codecs|collections|copy|csv|dataclasses|datetime|difflib|enum|fnmatch|functools|glob|gzip|hashlib|html|io|itertools|json|math|operator|os|pathlib|random|re|shutil|statistics|string|struct|sys|tempfile|textwrap|time|tomllib|typing|unicodedata|uuid|yaml|zlib)$/;

function importsOther(code) {
  for (const m of code.matchAll(/(?:^|[\n;])\s*(?:from\s+([\w.]+)\s+import|import\s+([^\n;]+))/g)) {
    const names = m[1] ? [m[1]] : m[2].split(",");
    if (names.some((n) => !PLAIN_MODULE.test(n.trim().split(/[\s.]/)[0]))) return true;
  }
  return false;
}

/** May this program do more than compute and write files? */
function codeActs(body) {
  const code = body.replace(CODE_STRINGS, '""').replace(/(^|\s)#[^\n]*/g, "$1");
  if (importsOther(code)) return true;
  // An open quote left over means the strings were not read right: the body counts as acting.
  return (
    /["']{3}/.test(code.replace(/""/g, "")) || /(?<!")"(?!")|'/.test(code) || CODE_ACTS.test(code)
  );
}

/** The program of a simple command, without its path, its wrappers and its leading `(`, `{` or keyword. */
function programOf(stage) {
  const bare = stage.replace(
    /^\s*(?:(?:if|then|else|elif|while|until|do|!|\(|\{)\s+|[({!]\s*)*/,
    "",
  );
  const word = /^\S+/.exec(bare.replace(WRAPPED, "").trimStart())?.[0] ?? "";
  return word.replace(/^.*\//, "").replace(/^['"\\]+|['"]+$/g, "");
}

/** Cut a shell line into simple commands. Quotes are not followed: a cut too many only makes more text live. */
function simpleCommands(text) {
  return text.split(/\|\||&&|[;|\n]|(?<![>&\d])&(?![>\d])/);
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A place whose files something else runs by itself: a job table, a unit, a login script, a git hook. */
const RUNS_BY_ITSELF =
  /^\/(?:etc|usr|lib|boot|root|var|opt|bin|sbin|dev)\/|\.config\/(?:systemd|autostart)\/|\/hooks\//;
/** A document: no shell or program runs it. */
const DOCUMENT =
  /\.(?:md|mdx|txt|log|json|jsonl|csv|html?|css|svg|xml|ya?ml|toml|diff|patch|rst|tex)$/i;
/** A program file. The hook does not read one when it runs, so its own code must start nothing (`codeActs`). */
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|rb|pl)$/i;
/** A shell script. The hook reads it when a later command runs it or copies it to another machine. */
const SHELL_FILE = /\.(?:sh|bash|zsh)$/i;

/** The value a plain assignment in the shell text gives to a variable target (`F=~/note.md; cat > $F`); "" if unclear. */
function resolveTarget(target, shell) {
  const clean = target.replace(/^['"]+|['"]+$/g, "");
  const v = /^\$\{?(\w+)\}?$/.exec(clean);
  if (!v) return clean;
  const set = [...shell.matchAll(new RegExp(`(?:^|[\\s;&|(])${v[1]}=["']?([^\\s;&|"']+)`, "g"))];
  return set.length === 1 ? set[0][1] : "";
}

/** Is text that goes into this file only text: the kind of file says so, or its body starts nothing? */
function fileIsData(target, shell, body) {
  const path = resolveTarget(target, shell);
  if (/^\/dev\/(?:null|stdout|stderr)$/.test(path)) return true;
  if (path === "" || RUNS_BY_ITSELF.test(path)) return false;
  if (CODE_FILE.test(path)) return !codeActs(body);
  return DOCUMENT.test(path) || SHELL_FILE.test(path);
}

/** May anything outside the heredocs run, source, copy or send the file this heredoc was written to? */
function fileMayRun(target, shell) {
  const clean = target.replace(/^['"]+|['"]+$/g, "");
  if (/^\/dev\/(?:null|stdout|stderr)$/.test(clean)) return false;
  const name = clean.replace(/^.*\//, "");
  if (name === "" || /[*?`(]/.test(clean)) return true;
  const folder = clean.includes("/") ? clean.replace(/\/[^/]*$/, "") : "";
  const at = /^\$\{?(\w+)\}?$/.exec(clean);
  const word = at
    ? new RegExp(`\\$\\{?${at[1]}\\b`)
    : new RegExp(`(?<![\\w.-])${escapeRe(name)}(?![\\w-])`);
  for (const cmd of simpleCommands(shell)) {
    const viaFolder =
      !DOCUMENT.test(resolveTarget(target, shell)) &&
      (/[*?]/.test(cmd) ||
        (folder.length > 1 && cmd.includes(folder)) ||
        /\s\.{1,2}(?:\/?\s|$)/.test(cmd));
    if (!word.test(cmd) && !viaFolder) continue;
    if (/^\s*(?:export\s+|local\s+)?[A-Za-z_]\w*=\S*\s*$/.test(cmd)) continue; // `F=~/note.md`
    const program = programOf(cmd);
    if (LOOKS_ONLY.test(program) && !/\s-exec\b/.test(cmd)) continue;
    if (/^(?:ba|z|da)?sh$/.test(program) && /\s-n\s/.test(cmd)) continue; // a syntax check
    if (program === "python3" && /\s-m\s+py_compile\b/.test(cmd)) continue;
    if (
      program === "git" &&
      /\bgit\s+(?:-C\s+\S+\s+)?(?:add|diff|status|log|show|commit)\b/.test(cmd)
    )
      continue;
    return true;
  }
  return false;
}

const SHELL_PROGRAM = /^(?:(?:ba|z|da|k)?sh|source|\.|ssh|scp|rsync|eval)$/;

/** Does the shell part run or ship a script whose name this program's text holds (it may have written it)? */
function writesWhatShellRuns(body, shell) {
  for (const cmd of simpleCommands(shell)) {
    const program = programOf(cmd);
    const direct = /^\s*(?:sudo\s+)?(?:\.{0,2}|~)\/\S+/.exec(cmd)?.[0];
    if (!SHELL_PROGRAM.test(program) && !direct && !/\b(?:ba|z|da)?sh\s/.test(cmd)) continue;
    for (const w of cmd.match(/[\w.-]*[\w-]\.(?:sh|bash|zsh)\b/g) ?? [])
      if (body.includes(w)) return true;
    const name = direct?.replace(/^.*\//, "");
    if (name && name.length > 1 && body.includes(name)) return true;
  }
  return false;
}

/** The output goes nowhere but to a program that reads text. */
const READS_TEXT =
  /^(?:head|tail|grep|egrep|rg|wc|cat|sed|sort|uniq|cut|tr|jq|column|fold|nl|less|more)$/;

/**
 * Where a heredoc goes, as the opener line shows it: true when its body is plain data. `shell` is the command without any
 * heredoc body, `line` the whole opener line.
 */
function bodyIsData(line, at, body, shell) {
  const before = line.slice(0, at);
  const after = line.slice(at).replace(HEREDOC, "");
  const stage = before.split(/\|\||&&|[;|]|\$\(|(?<![>&\d])&(?![>\d])/).pop() ?? "";
  // An open quote before the heredoc means the line is inside `ssh host '…'`: the far side reads it, not this shell.
  if ((before.split('"').length - 1) % 2 === 1 || (before.split("'").length - 1) % 2 === 1)
    return false;
  // Captured (`$(cat <<EOF`) or handed to another process (`> >(bash)`, `<(cat <<EOF`): somebody else gets the text.
  if (/(?:\$|<|>)\((?![^()]*\))[^()]*$/.test(before) || /[<>]\(/.test(after)) return false;
  const program = programOf(stage);
  const code = CODE_RUNNER.test(program);
  if (!code && !TEXT_SINK.test(program)) return false;
  // Piped on: only to a program that reads text. What the rest of the line does is still checked as shell.
  const own = after.split(/\|\||&&|;/)[0];
  if (
    own
      .split("|")
      .slice(1)
      .some((p) => !READS_TEXT.test(programOf(p)))
  )
    return false;
  const rest = shell.replace(
    line,
    `${before.slice(0, before.length - stage.length)} : ${after.slice(own.length)}`,
  );
  const words = `${stage} ${own}`;
  const targets = [...words.matchAll(/(?:^|[^<>&\d])\d?>>?\s*("[^"]+"|'[^']+'|[^\s;&|<>]+)/g)].map(
    (m) => m[1],
  );
  if (program === "tee") {
    const bare = stage.replace(WRAPPED, "").trim().split(/\s+/).slice(1);
    targets.push(...bare.filter((w) => !w.startsWith("-") && !/[<>]/.test(w)));
  }
  if (code && (codeActs(body) || writesWhatShellRuns(body, rest))) return false;
  return targets.every((t) => fileIsData(t, shell, body) && !fileMayRun(t, rest));
}

/** The command without the heredoc bodies that are plain data and without whole comment lines. */
export function dropData(command) {
  const lines = String(command).split("\n");
  const docs = [];
  const shellLines = [];
  for (let i = 0; i < lines.length; i++) {
    shellLines.push(lines[i]);
    const m = HEREDOC.exec(lines[i]);
    if (!m || lines[i].includes("<<<")) continue;
    const word = m[2] ?? m[3] ?? m[4];
    let j = i + 1;
    while (j < lines.length && (m[1] ? lines[j].replace(/^\t+/, "") : lines[j]).trim() !== word)
      j++;
    docs.push({
      open: i,
      at: m.index,
      from: i + 1,
      to: j,
      quoted: m[2] !== undefined || m[3] !== undefined,
    });
    i = j;
  }
  const shell = shellLines.join("\n");
  const drop = new Set();
  for (const d of docs) {
    if (d.to >= lines.length) continue; // no end marker: not a heredoc we can read
    const body = lines.slice(d.from, d.to).join("\n");
    // An unquoted heredoc expands `$(…)` and backticks before the program sees it, so those lines do run.
    if (!d.quoted && /(?<!\\)(?:\$\(|`)/.test(body)) continue;
    if (bodyIsData(lines[d.open], d.at, body, shell))
      for (let k = d.from; k < d.to; k++) drop.add(k);
  }
  return lines.filter((l, k) => !drop.has(k) && !/^\s*#(?!!)/.test(l)).join("\n");
}

/** Anything that can carry SQL to a database: a client, a driver, a migration tool, another machine, a container. */
const REACHES_DB =
  /\b(?:sqlite3?|better-sqlite3|psql|pg_\w+|mysql\w*|mariadb\w*|sqlcmd|duckdb|clickhouse\w*|cockroach|pgcli|mycli|litecli|sqlplus|isql|usql|bq|snowsql|psycopg\w*|pymysql|MySQLdb|asyncpg|aiosqlite|sqlalchemy|pyodbc|DatabaseSync|execute\w*|cursor|prisma|knex|typeorm|sequelize|drizzle|alembic|flyway|liquibase|rails|rake|artisan|manage\.py|wp|wrangler|turso|supabase|docker|podman|kubectl|ssh|curl|wget|ncat|nc|socat|telnet|eval|ba?sh|zsh|dash|source|xargs)\b|(?:^|[\s;&|(])\.{1,2}\/\S/i;

/** Code given on the command line, which can hold any call to a database. */
const INLINE_CODE =
  /\b(?:python[0-9.]*|pypy3?|node|nodejs|bun|deno|perl|ruby|php)\s+(?:-\S+\s+)*(?:-[A-Za-z]*[cer]|--eval|--print|-p|eval)(?=[\s'"])/;

/** A program body that `dropData` kept, because it may act. */
const KEPT_PROGRAM =
  /\b(?:python[0-9.]*|pypy3?|node|nodejs|bun|deno|perl|ruby)\b[^\n;|]*<<-?\s*['"]?(\w+)['"]?[^\n]*\n(?!\s*\1\s*(?:\n|$))/;

/** May the matched SQL reach a database: a client, a driver, inline code, or a program that gets it as an argument? */
function sqlMayRun(re, text) {
  if (REACHES_DB.test(text) || INLINE_CODE.test(text) || KEPT_PROGRAM.test(text)) return true;
  if (/>\s*["']?[^\s;&|"']+\.(?:sql|ddl)\b/i.test(text)) return true; // a later command may feed that file to a database
  const one = new RegExp(re.source, re.flags.replace("g", ""));
  return simpleCommands(text).some((cmd) => one.test(cmd) && CODE_RUNNER.test(programOf(cmd)));
}

/** Every database the command opens is opened read-only (`mode=ro`), and it names no other way to one. */
function readsDbOnly(text) {
  const opens = text.match(/sqlite3\.connect\(/g)?.length ?? 0;
  if (opens === 0 || (text.match(/mode=ro\b/g)?.length ?? 0) < opens) return false;
  const rest = text
    .replace(/\bimport\s+[\w, ]+/g, "")
    .replace(/\bsqlite3\.\w+/g, "")
    .replace(/\b\w+\.(?:execute|cursor)\(/g, "")
    .replace(CODE_STRINGS, '""');
  return !REACHES_DB.test(rest);
}

/** Commands that only name a program: `which mkfs.fat`, `ls /usr/sbin/mkfs.fat`. */
const NAMES_ONLY =
  /^\s*(?:(?:sudo|command)\s+)?(?:which|whereis|type|ls|stat|file|man|dpkg|command\s+-v)\s[^"'`$]*$/;
const MKFS = /mkfs\./gi;

/**
 * The format is of a disk image this command makes itself: the last operand is a plain file outside /dev that an earlier
 * `truncate` or `fallocate` in the same text created, in the same spelling. A variable counts when its value is set in
 * the same text to such a path.
 */
function formatsOwnImage(text, at) {
  const rest = /^[^;&|\n>]*/.exec(text.slice(at))?.[0] ?? "";
  const last =
    rest
      .trim()
      .split(/\s+/)
      .pop()
      ?.replace(/^["']+|["')]+$/g, "") ?? "";
  if (last === "" || last.startsWith("-")) return false;
  let path = last;
  const v = /^\$\{?(\w+)\}?$/.exec(last);
  if (v) {
    const set = [...text.matchAll(new RegExp(`(?:^|[\\s;&|('"])${v[1]}=["']?([^\\s;&|"']+)`, "g"))];
    if (set.length === 0 || set.some((m) => !/^(?:\/(?!dev\/)|~\/)[\w./~-]+$/.test(m[1])))
      return false;
    path = set[0][1];
  }
  if (
    !/^(?:\/(?!dev\/)|~\/|\.\/)?[\w.-][\w./-]*$/.test(path.replace(/^~\//, "")) ||
    /^\/?dev\//.test(path) ||
    path.includes("..")
  )
    return false;
  const made = new RegExp(
    `\\b(?:truncate|fallocate)\\s[^;&|\\n]*["']?${escapeRe(last)}["']?(?=$|[\\s;&|"'])`,
  );
  return made.test(text.slice(0, at));
}

/** Every `mkfs.…` in the text is only named, or formats an image file the command just made. */
function formatsNothing(text) {
  for (const m of text.matchAll(MKFS)) {
    const start = Math.max(
      0,
      ...[";", "|", "&", "\n", "'", '"', "`", "("].map((c) => text.lastIndexOf(c, m.index) + 1),
    );
    const end = /[;|&\n'"`)]/.exec(text.slice(m.index));
    const cmd = text.slice(start, end ? m.index + end.index : undefined);
    if (NAMES_ONLY.test(`${cmd} `) && !/^\s*(?:sudo\s+)?(?:\S*\/)?mkfs\./i.test(cmd)) continue;
    if (formatsOwnImage(text, m.index)) continue;
    return false;
  }
  return true;
}

/** Every `chmod 777` opens only folders or files of its own under /tmp. */
function opensOnlyTmp(text) {
  const all = [...text.matchAll(/chmod\s+(?:-[a-zA-Z]*\s+)?777\s+([^;&|\n'"]*)/gi)];
  return (
    all.length > 0 &&
    all.every((m) => {
      const paths = m[1].trim().split(/\s+/).filter(Boolean);
      return paths.length > 0 && paths.every((p) => /^\/tmp\/[\w.-]/.test(p) && !p.includes(".."));
    })
  );
}

/**
 * True when the rule matched text that this command does not run. Only for the ids in `AS_RUN_RULES`; `re` is the
 * rule's own pattern.
 */
export function onlyMentions(ruleId, re, command) {
  if (!AS_RUN_RULES.has(ruleId)) return false;
  try {
    const text = dropData(command);
    if (!new RegExp(re.source, re.flags.replace("g", "")).test(text)) return true;
    if (ruleId.startsWith("SQL_")) return !sqlMayRun(re, text) || readsDbOnly(text);
    if (ruleId === "FS_FORMAT") return formatsNothing(text);
    if (ruleId === "FS_CHMOD_ROOT") return opensOnlyTmp(text);
    return false;
  } catch {
    return false;
  }
}
