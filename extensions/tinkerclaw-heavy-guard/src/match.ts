/**
 * FORK: tinkerclaw-heavy-guard — the rule engine (offload v2, 2026-12-08).
 *
 * Reads a heavy-rules JSON file (the owner's machine keeps ONE such file; a Claude Code PreToolUse hook and a
 * longjob placement step read the same file through a Python classifier of the same rule language) and answers, for
 * one shell command: is it heavy, which rule, what to run instead, and whether another machine has room for it.
 *
 * Rule language (shared with the Python classifier; keep both in step):
 *   - a rule's `match` / `unless` are regexes tested against ONE simple command written `<program> <args...>`,
 *     program = basename after wrappers (env, nice, timeout, sudo, nohup, ...) are dropped; `bash x.sh a` reads
 *     `x.sh a`; `bash -c '<s>'` is read as its own commands; `cd X` moves the folder later commands run in;
 *   - `exempt.programs` (a program regex) skips one simple command; `exempt.text` (anywhere in the raw text) skips all;
 *   - `prefilter`: a regex the raw text must hit before anything else runs (the cheap path for most commands);
 *   - `routes[route].instead`: the replacement, with {cwd} {cmd} {name} {job_q}; `routes[route].hosts`: the hosts in
 *     the host registry (pigov state.json) that must have room before a command is refused.
 * No imports on purpose: plain type-strippable TypeScript, so a parity check can load it with node directly.
 */

export type HeavyRoute = { hosts?: string[]; instead: string; say?: string };
export type HeavyRule = { id: string; route: string; why: string; match: string; unless?: string };
export type HeavyRulesFile = {
  prefilter?: string;
  exempt: { programs: string; text: string };
  routes: Record<string, HeavyRoute>;
  rules: HeavyRule[];
};
type Compiled = HeavyRulesFile & {
  pre: RegExp;
  xp: RegExp;
  xt: RegExp;
  compiled: Array<HeavyRule & { m: RegExp; u?: RegExp }>;
};
export type HostEntry = {
  up?: boolean;
  ts?: number;
  cores?: number;
  load1?: number;
  memAvailGB?: number;
  freeCores?: number;
};
export type HostState = { hosts?: Record<string, HostEntry> } | null;
export type Verdict = {
  heavy: boolean;
  refuse: boolean;
  rule?: string;
  route?: string;
  why?: string;
  hit?: string;
  cwd?: string;
  instead?: string;
  hosts?: string[];
  note?: string;
  whyNot?: string;
  message?: string;
};
/** home: the user's home; now: epoch seconds; isDir: a disk look the caller may give (the engine itself reads nothing). */
export type Env = { home: string; now?: number; isDir?: (p: string) => boolean };

const FRESH_S = 180;
const MIN_FREE = 2;
const MIN_MEM: Record<string, number> = { spark: 8 };
const HOST_NAMES: Record<string, string> = {
  build1: "Build1 (the team's work machine)",
  spark: "the Spark",
};
const SEPARATOR = /^(;|&&|\|\||\||&|\|&|;;|\(|\))$/;
const KEYWORDS = new Set(["{", "}", "!", "if", "then", "elif", "else", "while", "until", "do"]);
const WRAPPERS_PLAIN = new Set(["time", "nohup", "exec", "command", "builtin", "stdbuf", "setsid"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
const INTERPRETERS = /^(python[0-9.]*|node|tsx|bun|deno)$/;
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

export function compileRules(raw: HeavyRulesFile): Compiled {
  return {
    ...raw,
    pre: new RegExp(raw.prefilter || "."),
    xp: new RegExp(raw.exempt.programs),
    xt: new RegExp(raw.exempt.text),
    compiled: raw.rules.map((r) => ({
      ...r,
      m: new RegExp(r.match),
      u: r.unless ? new RegExp(r.unless) : undefined,
    })),
  };
}

const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** Drop heredoc bodies, unless a shell reads them (`bash <<EOF` runs its body; `cat > x.sh <<EOF` writes a file). */
export function stripHeredocs(cmd: string): string {
  const out: string[] = [];
  let end: string | null = null;
  for (const line of cmd.split("\n")) {
    if (end !== null) {
      if (line.trim() === end) end = null;
      continue;
    }
    out.push(line);
    const m = /(?<!<)<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
    if (m && !/(?:^|[\s;&|(])(?:\S*\/)?(?:bash|sh|zsh|dash)(?:\s[^<]*)?<</.test(line)) end = m[2];
  }
  return out.join("\n");
}

/** Shell words and operators; quotes removed, comments dropped, newlines become ';'. Null when a quote never closes. */
export function tokens(cmd: string): string[] | null {
  const out: string[] = [];
  let word = "";
  let inWord = false;
  const flush = () => {
    if (inWord) out.push(word);
    word = "";
    inWord = false;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      if (j < 0) return null;
      word += cmd.slice(i + 1, j);
      inWord = true;
      i = j;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        if (cmd[j] === "\\" && j + 1 < cmd.length && '"\\$`'.includes(cmd[j + 1])) j++;
        word += cmd[j];
      }
      if (j >= cmd.length) return null;
      inWord = true;
      i = j;
    } else if (c === "\\" && i + 1 < cmd.length) {
      if (cmd[i + 1] !== "\n") word += cmd[i + 1];
      inWord = true;
      i++;
    } else if (c === "$" && cmd[i + 1] === "(") {
      // keep a command substitution whole inside its word: simpleCommands reads it again
      let depth = 0;
      let j = i + 1;
      for (; j < cmd.length; j++) {
        if (cmd[j] === "(") depth++;
        else if (cmd[j] === ")" && --depth === 0) break;
      }
      word += cmd.slice(i, j + 1);
      inWord = true;
      i = j;
    } else if (c === "#" && !inWord) {
      const j = cmd.indexOf("\n", i);
      i = j < 0 ? cmd.length : j - 1;
    } else if (c === " " || c === "\t") {
      flush();
    } else if (c === "\n") {
      flush();
      out.push(";");
    } else if (";&|()".includes(c) && !(c === "&" && (word.endsWith(">") || word.endsWith("<")))) {
      flush();
      let op = c;
      while (
        i + 1 < cmd.length &&
        ";&|".includes(cmd[i + 1]) &&
        (op + cmd[i + 1]).length <= 2 &&
        c !== "(" &&
        c !== ")"
      ) {
        op += cmd[++i];
      }
      out.push(op);
    } else {
      word += c;
      inWord = true;
    }
  }
  flush();
  return out;
}

/** The simple commands of a command line, as word lists, in order; a $(...) is read before its command. */
export function simpleCommands(cmd: string): string[][] {
  const toks = tokens(stripHeredocs(cmd));
  if (!toks) return [];
  const out: string[][] = [];
  let cur: string[] = [];
  for (const t of toks) {
    if (SEPARATOR.test(t) || /^[;&|()]+$/.test(t)) {
      if (cur.length) out.push(cur);
      cur = [];
    } else {
      for (const m of t.matchAll(/\$\(([^()]*)\)/g)) out.push(...simpleCommands(m[1]));
      cur.push(t);
    }
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Drop assignments, keywords and wrappers in front of the real program. */
export function unwrap(words: string[]): string[] {
  let w = [...words];
  const dropFlags = (withValue: string[]) => {
    while (w.length && w[0].startsWith("-")) w = withValue.includes(w[0]) ? w.slice(2) : w.slice(1);
  };
  while (w.length) {
    const h = base(w[0]);
    if (ASSIGN.test(w[0]) || KEYWORDS.has(w[0])) w = w.slice(1);
    else if (WRAPPERS_PLAIN.has(h)) {
      w = w.slice(1);
      dropFlags([]);
    } else if (h === "env") {
      w = w.slice(1);
      while (w.length && (w[0].startsWith("-") || ASSIGN.test(w[0])))
        w = ["-u", "-C", "--chdir", "--unset"].includes(w[0]) ? w.slice(2) : w.slice(1);
    } else if (h === "nice" || h === "ionice") {
      w = w.slice(1);
      dropFlags(["-n", "-c", "-p", "--adjustment", "--class", "--classdata"]);
    } else if (h === "timeout") {
      w = w.slice(1);
      dropFlags(["-s", "-k", "--signal", "--kill-after"]);
      w = w.slice(1);
    } else if (h === "taskset" || h === "chrt") {
      w = w.slice(1);
      dropFlags([]);
      w = w.slice(1);
    } else if (h === "sudo" || h === "doas") {
      w = w.slice(1);
      dropFlags(["-u", "-g", "-C", "-D"]);
    } else break;
  }
  return w;
}

const REDIR_BARE = /^(\d*(>>?|<|>&|<&|>\|)|&>>?)$/;
const REDIR_GLUED = /^(\d*(>>?|<<?-?|>&|<&)|&>>?)\S+$/;

/** A simple command without its redirections (`2>&1`, `> log`, `2>/dev/null`): they say nothing about the work, and a
 *  replacement command must not pass them on as arguments. */
export function stripRedirects(words: string[]): string[] {
  const out: string[] = [];
  let skip = false;
  for (const x of words) {
    if (skip) skip = false;
    else if (REDIR_BARE.test(x)) skip = true;
    else if (!REDIR_GLUED.test(x)) out.push(x);
  }
  return out;
}

const quote = (s: string) =>
  s !== "" && /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'"'"'`)}'`;

/** A simple command as shell text another line can run: no leading keyword, leading assignments behind `env`. */
export function runnable(words: string[]): string {
  let w = [...words];
  while (w.length && KEYWORDS.has(w[0])) w = w.slice(1);
  if (w.length && ASSIGN.test(w[0])) w = ["env", ...w];
  return w.map(quote).join(" ");
}

function firstScript(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (["-m", "-c", "-e", "--eval", "-p", "--print"].includes(a)) return "";
    if (["-r", "--require", "--import", "-W", "-X"].includes(a)) {
      i++;
      continue;
    }
    if (!a.startsWith("-")) return a;
  }
  return "";
}

const normPath = (p: string): string => {
  const parts: string[] = [];
  for (const s of p.split("/")) {
    if (!s || s === ".") continue;
    if (s === "..") parts.pop();
    else parts.push(s);
  }
  return "/" + parts.join("/");
};
const expand = (p: string, home: string) =>
  p === "~" ? home : p.startsWith("~/") ? home + p.slice(1) : p;
const under = (p: string, roots: string[]) =>
  roots.some((r) => p === r || p.startsWith(r.replace(/\/$/, "") + "/"));

type Hit = { rule: Compiled["compiled"][number]; words: string[]; cwd: string | undefined };

export function findHit(
  r: Compiled,
  cmd: string,
  cwd: string | undefined,
  env: Env,
  depth = 0,
): Hit | null {
  if (depth > 6) return null;
  for (const raw of simpleCommands(cmd)) {
    const words = stripRedirects(raw);
    const w = unwrap(words);
    if (!w.length) continue;
    let prog = base(w[0]);
    let args = w.slice(1);
    if (prog === "cd" || prog === "pushd") {
      const dest = expand(args.find((a) => !a.startsWith("-")) ?? env.home, env.home);
      if (dest !== "-") cwd = normPath(dest.startsWith("/") ? dest : `${cwd ?? env.home}/${dest}`);
      continue;
    }
    if (SHELLS.has(prog)) {
      const ci = args.findIndex(
        (a, i) =>
          i < args.length - 1 && (a === "-c" || (/^-[^-]/.test(a) && a.slice(1).includes("c"))),
      );
      if (ci >= 0) {
        const hit = findHit(r, args[ci + 1], cwd, env, depth + 1);
        if (hit) return hit;
        continue;
      }
      const j = args.findIndex((a) => !a.startsWith("-"));
      if (j < 0) continue;
      prog = base(args[j]);
      args = args.slice(j + 1);
    }
    if (r.xp.test(prog)) continue;
    if (INTERPRETERS.test(prog)) {
      const script = firstScript(args);
      if (script && r.xp.test(base(script))) continue;
    }
    const line = [prog, ...args].join(" ");
    const rule = r.compiled.find((x) => x.m.test(line) && !(x.u && x.u.test(line)));
    if (rule) return { rule, words, cwd };
  }
  return null;
}

/** pigov's view of a host when it can take a job now (offload v2 freeCores first, else the old load formula). */
export function hostRoom(
  st: HostState,
  host: string,
  now: number,
): (HostEntry & { freeCores: number }) | null {
  const h = st?.hosts?.[host];
  if (!h?.up || now - (h.ts ?? 0) > FRESH_S) return null;
  const free =
    typeof h.freeCores === "number" ? h.freeCores : (h.cores ?? 0) * 0.85 - (h.load1 ?? 99);
  if (free < MIN_FREE || (h.memAvailGB ?? 0) < (MIN_MEM[host] ?? 4)) return null;
  return { ...h, freeCores: Math.round(free * 10) / 10 };
}

function folderFor(words: string[], cwd: string | undefined, env: Env) {
  const home = env.home;
  const tooWide = new Set([
    "/",
    home,
    "/tmp",
    "/home",
    "/var",
    "/usr",
    `${home}/Documents`,
    `${home}/src`,
    `${home}/.openclaw`,
  ]);
  const looks = (a: string) =>
    (a.startsWith("/") || a.startsWith("~/")) &&
    !a.includes("://") &&
    !/^\/(dev|proc|sys|usr|bin|etc|lib|run)(\/|$)/.test(a);
  const abs = words
    .map((a, i) => [i, a] as const)
    .filter(([, a]) => looks(a))
    .map(([i, a]) => [i, normPath(expand(a, home))] as const);
  let folder = cwd && !tooWide.has(normPath(cwd)) ? normPath(cwd) : undefined;
  if (abs.length && (!folder || abs.some(([, p]) => !under(p, [folder!])))) {
    // the parent of each named file; a folder stands for itself (ends in /, or env.isDir says so)
    const dirs = abs.map(([i, p]) =>
      words[i].endsWith("/") || env.isDir?.(p) ? p : p.slice(0, p.lastIndexOf("/")) || "/",
    );
    let common = dirs[0].split("/");
    for (const d of dirs.slice(1)) {
      const parts = d.split("/");
      let k = 0;
      while (k < common.length && common[k] === parts[k]) k++;
      common = common.slice(0, k);
    }
    const c = common.join("/") || "/";
    if (!tooWide.has(c)) folder = c;
  }
  const out = [...words];
  const outside: string[] = [];
  for (const [i, p] of abs) {
    if (folder && under(p, [folder])) out[i] = p === folder ? "." : p.slice(folder.length + 1);
    else outside.push(words[i]);
  }
  return { folder, out, outside };
}

const BUILD1_ROOTS = (home: string) => [
  `${home}/src`,
  `${home}/Documents/manhwa`,
  `${home}/Documents/ORBIS`,
  "/tmp",
];
const PRIVATE_ROOTS = (home: string) =>
  [".openclaw", ".config", ".ssh", "Downloads", "Pictures", "Desktop"].map((x) => `${home}/${x}`);

/** The whole answer for one command. `state` undefined = no host registry here: heavy is reported, nothing refused. */
export function verdict(
  rules: Compiled,
  cmd: string,
  cwd: string | undefined,
  state: HostState | undefined,
  env: Env,
): Verdict {
  const v: Verdict = { heavy: false, refuse: false };
  if (!cmd || !rules.pre.test(cmd) || rules.xt.test(cmd)) return v;
  const hit = findHit(rules, cmd, cwd, env);
  if (!hit) return v;
  const { rule, words } = hit;
  const route = rules.routes[rule.route] ?? { instead: "{cmd}" };
  const name = rule.id.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 40);
  let note = "";
  let runWords = words;
  let folder = hit.cwd;
  if (rule.route === "offload") {
    const f = folderFor(words, hit.cwd, env);
    folder = f.folder;
    runWords = f.out;
    if (f.outside.length)
      note = `It names files outside that folder (${f.outside.slice(0, 3).join(", ")}): offload copies only the folder, so copy them in first.`;
  }
  if (!folder) {
    folder = "<the job's folder>";
    note ||= "Put its inputs in one folder and run it from there: offload copies only that folder.";
  }
  const text = runnable(runWords);
  const q = folder.startsWith("<") ? folder : quote(folder);
  Object.assign(v, {
    heavy: true,
    rule: rule.id,
    route: rule.route,
    why: rule.why,
    hit: runnable(words),
    cwd: folder,
    note,
    instead: route.instead
      .replaceAll("{cwd}", q)
      .replaceAll("{cmd}", text)
      .replaceAll("{name}", name)
      .replaceAll("{job_q}", quote(`cd ${folder} && ${text}`)),
  });
  if (!state) {
    v.hosts = [];
    v.whyNot = "no host registry here: no opinion";
    return v;
  }
  let wanted = route.hosts ?? [];
  if (
    rule.route === "offload" &&
    folder.startsWith("/") &&
    !(under(folder, BUILD1_ROOTS(env.home)) && !under(folder, PRIVATE_ROOTS(env.home)))
  )
    wanted = wanted.filter((h) => h !== "build1");
  const now = env.now ?? Date.now() / 1000;
  const room = wanted
    .map((h) => [h, hostRoom(state, h, now)] as const)
    .filter(([, s]) => s) as Array<readonly [string, HostEntry & { freeCores: number }]>;
  v.hosts = room.map(([h]) => h);
  if (wanted.length && !room.length) {
    v.whyNot = "no other machine has room now: it may run here";
    return v;
  }
  v.refuse = true;
  const where = room.length
    ? `; ${HOST_NAMES[room[0][0]] ?? room[0][0]} has ${room[0][1].freeCores} free cores`
    : "";
  v.message = [
    `Refused on the Pi (heavy-guard, rule ${rule.id}): \`${v.hit}\` is ${rule.why}. The Pi has 4 cores and serves every chat${where}.`,
    `Run this instead (${route.say ?? ""}):`,
    `  ${v.instead}`,
    note,
    "Must it run on the Pi (a device here, the gateway, files outside its folder)? End the command with `# pi-only: <why>`.",
  ]
    .filter(Boolean)
    .join("\n");
  return v;
}
