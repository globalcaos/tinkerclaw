/**
 * FORK 2026-12-09 (gateway RAM, lane CHURN): the shell splitter copies words out as slices, and a
 * tool call is attributed once per registry. Both must give exactly what they gave before.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  __attributionMemoStatsForTest,
  __resetAttributionMemoForTest,
  __splitShellSegmentsForTest,
  attributeToolUsage,
  type UsageRegistry,
} from "./usage-attribution.js";

type Word = { text: string; redirectTarget: boolean; heredoc?: boolean };

/** The splitter as it was before 2026-12-09 (one character at a time), the reference. */
function referenceSplit(src: string): Word[][] {
  const segments: Word[][] = [];
  let words: Word[] = [];
  let cur = "";
  let started = false;
  let quote: '"' | "'" | null = null;
  let pendingRedirect = false;
  const heredocs: Array<{ delim: string; strip: boolean }> = [];
  const endWord = () => {
    if (started) {
      words.push({ text: cur, redirectTarget: pendingRedirect });
      pendingRedirect = false;
    }
    cur = "";
    started = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) {
      segments.push(words);
    }
    words = [];
    pendingRedirect = false;
  };
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (quote) {
      if (c === quote) {
        quote = null;
      } else if (c === "\\" && quote === '"' && i + 1 < src.length) {
        i += 1;
        cur += src[i];
      } else {
        cur += c;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      started = true;
      continue;
    }
    if (c === "\\" && i + 1 < src.length) {
      i += 1;
      if (src[i] !== "\n") {
        cur += src[i];
        started = true;
      }
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      endWord();
      continue;
    }
    if (c === "&" && src[i + 1] === ">") {
      endWord();
      continue;
    }
    if (c === "\n" && heredocs.length > 0) {
      endSegment();
      let pos = i + 1;
      for (const h of heredocs) {
        const body: string[] = [];
        while (pos < src.length) {
          const nl = src.indexOf("\n", pos);
          const lineEnd = nl < 0 ? src.length : nl;
          const raw = src.slice(pos, lineEnd);
          pos = lineEnd + 1;
          if ((h.strip ? raw.replace(/^\t+/, "") : raw) === h.delim) {
            break;
          }
          body.push(raw);
        }
        for (const seg of referenceSplit(body.join("\n"))) {
          segments.push(seg.map((w) => ({ ...w, heredoc: true })));
        }
      }
      heredocs.length = 0;
      i = pos - 1;
      continue;
    }
    if (c === "\n" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")" || c === "`") {
      endSegment();
      continue;
    }
    if (c === ">") {
      if (started && /^\d+$/.test(cur)) {
        cur = "";
        started = false;
      } else {
        endWord();
      }
      if (src[i + 1] === ">" || src[i + 1] === "|") {
        i += 1;
      }
      if (src[i + 1] === "&") {
        i += 1;
        while (i + 1 < src.length && /[0-9-]/.test(src[i + 1])) {
          i += 1;
        }
        continue;
      }
      pendingRedirect = true;
      continue;
    }
    if (c === "<") {
      endWord();
      if (src[i + 1] === "<" && src[i + 2] !== "<") {
        let j = i + 2;
        const strip = src[j] === "-";
        if (strip) {
          j += 1;
        }
        while (src[j] === " " || src[j] === "\t") {
          j += 1;
        }
        let delim = "";
        while (j < src.length && !/[\s;&|()<>]/.test(src[j])) {
          if (src[j] !== "'" && src[j] !== '"' && src[j] !== "\\") {
            delim += src[j];
          }
          j += 1;
        }
        if (delim) {
          heredocs.push({ delim, strip });
          i = j - 1;
          continue;
        }
      }
      while (src[i + 1] === "<" || src[i + 1] === "-") {
        i += 1;
      }
      continue;
    }
    cur += c;
    started = true;
  }
  endSegment();
  return segments;
}

const CASES = [
  "",
  "ls",
  "ls -la ~/x/skills/a/SKILL.md",
  `python3 -I "$HOME/skills/x/scripts/run.py" --flag 'quoted arg' && echo done`,
  `echo "a \\"b\\" c" | tee out.txt > /dev/null 2>&1`,
  `S=~/a/skills/b/scripts/r.py; python3 -I $S; echo \${S}`,
  `cat <<'EOF' > /tmp/f.py\nimport os\nprint("x")\nEOF\npython3 /tmp/f.py`,
  `cat <<-EOT\n\tbody line\n\tEOT\nls`,
  "a\\\nb c\\ d",
  `ab"cd"ef'gh'ij`,
  "cmd &> log; other 2> err >> app | x",
  "x >&2; y 1>&2-; z >| f",
  "(sub && shell) || `back tick`",
  "trailing backslash \\",
  `unterminated "quote with spaces`,
  "tabs\tand\rreturns\tmixed",
  "<< noDelim",
  "cat <<<'here string'",
];

const ALPHABET = [
  "a",
  "b",
  " ",
  "\t",
  '"',
  "'",
  "\\",
  "\n",
  ";",
  "|",
  "&",
  ">",
  "<",
  "(",
  ")",
  "`",
  "-",
  "1",
  "E",
  "$",
  "~",
  "/",
];

describe("splitShellSegments (slices) matches the per-character reference", () => {
  it("on the hand-written cases", () => {
    for (const src of CASES) {
      expect(__splitShellSegmentsForTest(src), JSON.stringify(src)).toEqual(referenceSplit(src));
    }
  });

  it("on 5,000 random strings over the characters it treats specially", () => {
    let seed = 12_345;
    const rand = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    for (let n = 0; n < 5_000; n++) {
      const len = Math.floor(rand() * 40);
      let src = "";
      for (let k = 0; k < len; k++) {
        src += ALPHABET[Math.floor(rand() * ALPHABET.length)];
      }
      expect(__splitShellSegmentsForTest(src), JSON.stringify(src)).toEqual(referenceSplit(src));
    }
  });
});

describe("attributeToolUsage memo", () => {
  let probes = 0;
  const makeRegistry = (): UsageRegistry => ({
    skillDirByName: () => undefined,
    recipeByPath: () => undefined,
    recipeBySlug: () => undefined,
    pluginForTool: (name) => {
      probes += 1;
      return name === "owned_tool" ? { pluginId: "p1" } : undefined;
    },
    isRecipePath: () => false,
  });

  beforeEach(() => {
    __resetAttributionMemoForTest();
    probes = 0;
  });

  it("attributes one tool call once per registry and hands out copies", () => {
    const reg = makeRegistry();
    const call = { name: "owned_tool", args: { a: 1 }, toolCallId: "tc1" };
    const first = attributeToolUsage(call, reg);
    expect(first).toEqual([{ kind: "plugin", name: "p1", via: "plugin-tool", toolCallId: "tc1" }]);
    first[0].name = "mutated by a caller";
    const second = attributeToolUsage({ ...call, args: { a: 1 } }, reg);
    expect(second).toEqual([{ kind: "plugin", name: "p1", via: "plugin-tool", toolCallId: "tc1" }]);
    expect(probes).toBe(1);
    expect(__attributionMemoStatsForTest().hits).toBe(1);
  });

  it("recomputes when the arguments, the name or the registry differ", () => {
    const reg = makeRegistry();
    attributeToolUsage({ name: "owned_tool", args: { a: 1 }, toolCallId: "tc2" }, reg);
    attributeToolUsage({ name: "owned_tool", args: { a: 2 }, toolCallId: "tc2" }, reg);
    attributeToolUsage({ name: "other_tool", args: { a: 2 }, toolCallId: "tc2" }, reg);
    attributeToolUsage({ name: "other_tool", args: { a: 2, b: 3 }, toolCallId: "tc2" }, reg);
    expect(probes).toBe(4);
    attributeToolUsage(
      { name: "other_tool", args: { a: 2, b: 3 }, toolCallId: "tc2" },
      makeRegistry(),
    );
    expect(probes).toBe(5);
  });

  it("does not memoize a call without an id", () => {
    const reg = makeRegistry();
    attributeToolUsage({ name: "owned_tool", args: {} }, reg);
    attributeToolUsage({ name: "owned_tool", args: {} }, reg);
    expect(probes).toBe(2);
  });
});
