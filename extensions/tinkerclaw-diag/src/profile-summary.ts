/**
 * FORK 2026-11-28: turn a V8 `.cpuprofile` into self-time tables.
 *
 * Pure: no I/O, no inspector. The profiler (cpu-profiler.ts) and the tests both
 * feed it a plain profile object.
 */

export type CpuProfileCallFrame = {
  functionName: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
  scriptId?: string;
};

export type CpuProfileNode = {
  id: number;
  callFrame: CpuProfileCallFrame;
  hitCount?: number;
  children?: number[];
};

/** The shape `Profiler.stop` returns (Chrome DevTools protocol `Profiler.Profile`). */
export type CpuProfile = {
  nodes: CpuProfileNode[];
  /** Microseconds. */
  startTime: number;
  /** Microseconds. */
  endTime: number;
  samples?: number[];
  /** Microseconds since the previous sample (the first one: since startTime). */
  timeDeltas?: number[];
};

export type FunctionRow = {
  function: string;
  url: string;
  /** 1-based; null when V8 gives no position. */
  line: number | null;
  self_ms: number;
  self_pct: number;
};

export type FileRow = { url: string; self_ms: number; self_pct: number };
export type PackageRow = { name: string; self_ms: number; self_pct: number };

export type ProfileSummary = {
  duration_s: number;
  samples: number;
  idle_pct: number;
  gc_pct: number;
  program_pct: number;
  top_functions: FunctionRow[];
  by_file: FileRow[];
  by_package: PackageRow[];
};

const IDLE = "(idle)";
const GC = "(garbage collector)";
const PROGRAM = "(program)";
const ROOT = "(root)";
const PSEUDO = new Set([IDLE, GC, PROGRAM, ROOT]);

/** V8's pseudo frames carry no url; a real function may be called "(idle)" only in theory. */
function isPseudo(frame: CpuProfileCallFrame): boolean {
  return frame.url === "" && PSEUDO.has(frame.functionName);
}

/**
 * Self time per node id, in microseconds. A sample lasts until the next one
 * (DevTools does the same); the last one lasts until endTime. Falls back to
 * hitCount x mean interval when the profile has no sample stream.
 */
export function selfTimesUs(profile: CpuProfile): Map<number, number> {
  const self = new Map<number, number>();
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  if (samples.length > 0 && deltas.length === samples.length) {
    let ts = profile.startTime;
    for (let i = 0; i < samples.length; i++) {
      ts += deltas[i];
      const next = i + 1 < samples.length ? ts + deltas[i + 1] : profile.endTime;
      const dur = Math.max(0, next - ts);
      self.set(samples[i], (self.get(samples[i]) ?? 0) + dur);
    }
    return self;
  }
  const hits = profile.nodes.reduce((n, node) => n + (node.hitCount ?? 0), 0);
  const perHit = hits > 0 ? Math.max(0, profile.endTime - profile.startTime) / hits : 0;
  for (const node of profile.nodes) {
    if (node.hitCount) {
      self.set(node.id, node.hitCount * perHit);
    }
  }
  return self;
}

function stripFileScheme(url: string): string {
  let p = url.startsWith("file://") ? url.slice("file://".length) : url;
  try {
    p = decodeURIComponent(p);
  } catch {
    // keep the raw text
  }
  return p.replace(/\\/g, "/");
}

/** `abort-cutoff-C-K-sTlj.js` -> `abort-cutoff`; `abort.runtime.js` -> `abort.runtime`. */
function chunkName(file: string): string {
  const base = file.replace(/\.(?:m|c)?js$/, "");
  const hashed = /^(.+)-[A-Za-z0-9_-]{8}$/.exec(base);
  return hashed ? hashed[1] : base;
}

/**
 * Which plugin or package a script url belongs to:
 * `extensions/<id>`, `node_modules/<pkg>` (scoped kept whole), `node:<module>`,
 * `src/<top folder>`, `dist/<chunk>` (the built gateway: hashed chunk names with
 * the hash removed), `(native)` for frames with no url, else `(other)`.
 * A gateway installed from npm (node_modules/openclaw) is read like a built one.
 */
export function packageOf(url: string): string {
  if (!url) {
    return "(native)";
  }
  if (url.startsWith("node:")) {
    const parts = url.slice("node:".length).split("/");
    return parts[0] === "internal" && parts.length > 1
      ? `node:internal/${parts[1]}`
      : `node:${parts[0]}`;
  }
  const p = stripFileScheme(url);
  const nm = p.lastIndexOf("/node_modules/");
  // An npm install keeps the whole gateway in node_modules/openclaw: that is the gateway, not a
  // dependency, and one row for all of it would say nothing.
  if (nm >= 0 && !p.startsWith("openclaw/", nm + "/node_modules/".length)) {
    const segs = p.slice(nm + "/node_modules/".length).split("/");
    const name = segs[0].startsWith("@") && segs.length > 1 ? `${segs[0]}/${segs[1]}` : segs[0];
    return `node_modules/${name}`;
  }
  const ext = /\/extensions\/([^/]+)\/.+$/.exec(p);
  if (ext) {
    return `extensions/${ext[1]}`;
  }
  const src = p.lastIndexOf("/src/");
  const dist = p.lastIndexOf("/dist/");
  if (src >= 0 || dist >= 0) {
    const inDist = dist > src;
    const segs = p.slice((inDist ? dist : src) + (inDist ? "/dist/" : "/src/").length).split("/");
    if (!inDist) {
      return `src/${segs[0]}`;
    }
    return segs.length > 1 ? `dist/${segs[0]}` : `dist/${chunkName(segs[0])}`;
  }
  return "(other)";
}

const round = (n: number, digits: number) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function ranked<K>(map: Map<K, number>, limit: number): Array<[K, number]> {
  // Stable for ties so the same profile always prints the same table.
  return [...map.entries()]
    .toSorted((a, b) => b[1] - a[1] || byCodePoint(String(a[0]), String(b[0])))
    .slice(0, limit);
}

export function summarizeProfile(profile: CpuProfile, opts: { top?: number } = {}): ProfileSummary {
  const top = opts.top ?? 40;
  const self = selfTimesUs(profile);
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));

  let total = 0;
  const pseudo = new Map<string, number>();
  const fnTime = new Map<string, number>();
  const fnFrame = new Map<string, CpuProfileCallFrame>();
  const fileTime = new Map<string, number>();
  const pkgTime = new Map<string, number>();

  for (const [id, us] of self) {
    const node = byId.get(id);
    if (!node || us <= 0) {
      continue;
    }
    total += us;
    const f = node.callFrame;
    if (isPseudo(f)) {
      pseudo.set(f.functionName, (pseudo.get(f.functionName) ?? 0) + us);
      continue;
    }
    const key = `${f.functionName}\u0000${f.url}\u0000${f.lineNumber}\u0000${f.columnNumber}`;
    fnTime.set(key, (fnTime.get(key) ?? 0) + us);
    if (!fnFrame.has(key)) {
      fnFrame.set(key, f);
    }
    const file = f.url || "(native)";
    fileTime.set(file, (fileTime.get(file) ?? 0) + us);
    const pkg = packageOf(f.url);
    pkgTime.set(pkg, (pkgTime.get(pkg) ?? 0) + us);
  }

  const pct = (us: number) => (total > 0 ? round((us / total) * 100, 2) : 0);
  const ms = (us: number) => round(us / 1000, 1);

  return {
    duration_s: round(Math.max(0, profile.endTime - profile.startTime) / 1e6, 3),
    samples: profile.samples?.length ?? 0,
    idle_pct: pct(pseudo.get(IDLE) ?? 0),
    gc_pct: pct(pseudo.get(GC) ?? 0),
    program_pct: pct(pseudo.get(PROGRAM) ?? 0),
    top_functions: ranked(fnTime, top).map(([key, us]) => {
      const f = fnFrame.get(key)!;
      return {
        function: f.functionName || "(anonymous)",
        url: f.url,
        line: f.lineNumber >= 0 ? f.lineNumber + 1 : null,
        self_ms: ms(us),
        self_pct: pct(us),
      };
    }),
    by_file: ranked(fileTime, top).map(([url, us]) => ({
      url,
      self_ms: ms(us),
      self_pct: pct(us),
    })),
    by_package: ranked(pkgTime, Number.POSITIVE_INFINITY).map(([name, us]) => ({
      name,
      self_ms: ms(us),
      self_pct: pct(us),
    })),
  };
}
