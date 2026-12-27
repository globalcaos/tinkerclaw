// FORK 2026-12-22 (bug-log `cron-card-looks-read`, `quiet-job-green`): a cron card says what is not known. No green dot
// for a job that stopped reporting, and no card without a number because nobody could read its board. The page's own
// functions, lifted out of app.ts; all data is invented.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { beforeEach, describe, expect, it } from "vitest";

const srcRoot = ["tinker-ui/src", "src"]
  .map((p) => join(process.cwd(), p))
  .find((p) => existsSync(join(p, "app.ts")))!;
const APP = readFileSync(join(srcRoot, "app.ts"), "utf8");

/** One function of the exec panel, which sits two spaces deep. */
function lift(signature: string): string {
  const start = APP.indexOf(signature);
  if (start < 0) {
    throw new Error(`${signature} moved or was renamed`);
  }
  return APP.slice(start, APP.indexOf("\n  }\n", start) + 5);
}

type Rpc = (method: string, params: { jobId?: string }) => Promise<unknown>;

const job = (id: string, more: object = {}) => ({
  id,
  name: id,
  enabled: true,
  scheduleHuman: "03:00 daily",
  state: { lastRunStatus: "ok" },
  report: { status: "ok", deltas: [] },
  silent: false,
  overdue: false,
  daysSinceLastReport: 0,
  ...more,
});
const board = (jobId: string, more: object = {}) => ({
  jobId,
  readAt: null,
  lastIngestedDate: "2026-12-22",
  items: [],
  archived: [],
  ...more,
});

/** The Crons tab with the cards of `open` unfolded; `rpc` stands for the gateway, which rejects with a plain object. */
async function tab(rpc: Rpc, open: string[] = [], filter = "all"): Promise<() => Promise<void>> {
  const js = ts.transpileModule(
    [
      "let cronPanelJobs = []; let cronPanelModels; let cronPanelModelConfig; let modelConfigData;",
      'let cronPanelDefaultModelStatus = "";',
      "const cronPanelBoards = new Map(); const cronPanelBoardErrors = new Map();",
      "const cronPanelSummaries = new Map();",
      lift("  function cronErrorMessage("),
      lift("  function cronJobFilterView("),
      lift("  function cronVisibleJobs("),
      lift("  function cronBoardSummaryFrom("),
      lift("  function cronCardBodyHtml("),
      lift("  function cronCardHtml("),
      lift("  function cronCardElement("),
      lift("  function rerenderCronCard("),
      lift("  async function ensureCronBoard("),
      lift("  function paintCronBoard("),
      lift("  async function loadExecCrons("),
      "return loadExecCrons;",
    ].join("\n"),
    { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } },
  ).outputText;
  const scope = {
    req: rpc,
    ensureExecPanel: () => document.getElementById("exec-panel"),
    execAwaitGateway: async () => {},
    normalizeCronModelChoices: () => [],
    readCronModelConfigState: () => ({ hash: null }),
    renderCronDefaultModelControl: () => {},
    cronOrderJobs: (jobs: unknown) => jobs,
    cronFilter: filter,
    cronFilterAccepts: (view: { unreadCount: number }, key: string) =>
      key === "all" || view.unreadCount > 0,
    isCollapsed: (key: string) => !open.includes(key),
    cronCardFoldKey: (id: string) => id,
    cronCardChrome: (j: { name: string }) => ({ name: j.name, promptSkim: "tidies the house" }),
    cronBriefLeadHtml: () => "",
    cronSetupHtml: () => "",
    cronFallbackItemsHtml: () => "",
    cronSortOpenItems: (items: unknown[]) => items,
    cronItemHtml: (_job: string, item: { text: string }) => `<p>${item.text}</p>`,
    cronDismissedHtml: () => "",
    cronSkimTag: (kind: string) => kind,
    escapeHtml: (s: string) => s.replaceAll("<", "&lt;"),
    renderCronGroupedHtml: undefined as unknown,
    console: { error: () => {} },
  };
  const load = new Function(
    ...Object.keys(scope).filter((k) => k !== "renderCronGroupedHtml"),
    `const renderCronGroupedHtml = (jobs) => jobs.map(cronCardHtml).join("");\n${js}`,
  )(
    ...Object.entries(scope)
      .filter(([k]) => k !== "renderCronGroupedHtml")
      .map(([, v]) => v),
  ) as () => Promise<void>;
  await load();
  await new Promise((r) => setTimeout(r));
  return load;
}

const text = () => document.getElementById("exec-crons-body")!.textContent.replace(/\s+/g, " ");
const card = (id: string) => document.querySelector<HTMLElement>(`.cron-card[data-job="${id}"]`)!;
const dot = (id: string) => card(id).querySelector<HTMLElement>(".exec-cron-dot")!;
const refused = { code: "internal_error", message: "ENOSPC: no space left on device" };

beforeEach(() => {
  document.body.innerHTML = '<div id="exec-panel"><div id="exec-crons-body"></div></div>';
});

describe("the dot of a job that stopped reporting", () => {
  const quiet = { overdue: true, daysSinceLastReport: 90 };
  const jobs = [
    job("fresh"),
    job("quiet", quiet),
    job("quiet-and-failing", { ...quiet, state: { lastRunStatus: "error" } }),
    job("never", { silent: true, report: null, daysSinceLastReport: null }),
  ];

  it("is not green, and the card says how old its last report is", async () => {
    await tab(async (method) => (method === "cronpanel.list" ? { jobs } : { summaries: [] }));
    expect(jobs.map((j) => [j.id, dot(j.id).className.split("-dot-")[1], dot(j.id).title])).toEqual(
      [
        ["fresh", "ok", "ok"],
        ["quiet", "silent", "last report 90 days ago"],
        ["quiet-and-failing", "err", "last run failed — last report 90 days ago"],
        ["never", "silent", "silent — no report ever"],
      ],
    );
    expect(card("quiet").textContent).toContain("last report 90 days ago");
    expect(card("fresh").textContent).toContain("tidies the house");
  });
});

describe("the cards when a board cannot be read", () => {
  const jobs = [job("one"), job("two")];
  const pill = (id: string) => card(id).querySelector<HTMLElement>(".cron-card-unread");

  it("all of them: every card has a question mark, and the reason stands above", async () => {
    await tab(async (method) => {
      if (method === "cronpanel.list") {
        return { jobs };
      }
      throw refused;
    });
    expect(text()).toContain("no space left on device");
    expect(pill("one")!.textContent).toBe("?");
    expect(pill("two")!.title).toContain("no space left on device");
  });

  it("one of them: the other one keeps its number", async () => {
    const summary = { jobId: "two", unread: true, openCount: 3, flagCount: 0, dismissedCount: 0 };
    const rpc: Rpc = async (method) =>
      method === "cronpanel.list"
        ? { jobs }
        : { summaries: [summary], errors: [{ jobId: "one", message: refused.message }] };
    await tab(rpc);
    expect([pill("one")!.textContent, pill("two")!.textContent]).toEqual(["?", "3"]);

    // Under the chip "Unread" the card is not listed, so the reason has to stand there, also above an empty list.
    await tab(rpc, [], "unread");
    expect([card("one"), card("two")]).toEqual([null, expect.anything()]);
    expect(text()).toContain("no space left on device");
    await tab(
      async (method) => {
        if (method === "cronpanel.list") {
          return { jobs };
        }
        throw refused;
      },
      [],
      "unread",
    );
    expect(text()).toMatch(/no space left on device.*Nothing matches/);
  });

  it("an open card gives the reason as text, and the question mark goes when the board comes back", async () => {
    let broken = true;
    const rpc: Rpc = async (method, params) => {
      if (method === "cronpanel.list") {
        return { jobs: [job("one")] };
      }
      if (method === "cronpanel.board.get" && !broken) {
        return { board: board(params.jobId!) };
      }
      if (method.startsWith("cronpanel.board")) {
        throw refused;
      }
      return {};
    };
    await tab(rpc, ["one"]);
    expect(card("one").textContent).toContain(
      "board unavailable (ENOSPC: no space left on device)",
    );

    // The list fails once more, but the card gets its own board: nothing is unknown any more.
    broken = false;
    await tab(rpc, ["one"]);
    expect(pill("one")).toBeNull();
    expect(text()).not.toContain("no space left on device");
  });

  it("a board whose file was damaged says where the old one is", async () => {
    const damagedCopy = "one.json.damaged-2026-12-22T03-00-00-000Z";
    await tab(
      async (method, params) =>
        method === "cronpanel.list"
          ? { jobs: [job("one")] }
          : method === "cronpanel.board.get"
            ? { board: board(params.jobId!, { damagedCopy }) }
            : {},
      ["one"],
    );
    expect(card("one").textContent).toContain(damagedCopy);
  });
});
