import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import AjvPkg from "ajv";
import { createSubsystemLogger, type OpenClawConfig } from "openclaw/plugin-sdk/core";
import {
  PrefrontalKitSearchParamsSchema,
  PrefrontalKitGetParamsSchema,
  PrefrontalKitInstallParamsSchema,
  PrefrontalKitPublishParamsSchema,
  PrefrontalKitListParamsSchema,
  PrefrontalKitRunParamsSchema,
  PrefrontalKitAuthorParamsSchema,
  PrefrontalKitComposeParamsSchema,
  PrefrontalKitMatchParamsSchema,
  PrefrontalKitOrchestrateParamsSchema,
  PrefrontalKitReadParamsSchema,
  type PrefrontalKitSearchParams,
  type PrefrontalKitGetParams,
  type PrefrontalKitInstallParams,
  type PrefrontalKitPublishParams,
  type PrefrontalKitListParams,
  type PrefrontalKitRunParams,
  type PrefrontalKitAuthorParams,
  type PrefrontalKitComposeParams,
  type PrefrontalKitMatchParams,
  type PrefrontalKitOrchestrateParams,
  type PrefrontalKitReadParams,
} from "openclaw/plugin-sdk/fork-prefrontal-schema";
import { makeFitnessLookup } from "openclaw/plugin-sdk/fork-recipe-engine";
import { createSkillLibrary } from "openclaw/plugin-sdk/fork-recipe-engine";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { createEventStore } from "openclaw/plugin-sdk/memory-engram";
import { callGateway } from "openclaw/plugin-sdk/testing";
import { fetch as undiciFetch } from "undici";
import { parse as parseYaml } from "yaml";
import {
  skillMdToRecipeSpec,
  buildBridgedKitMd,
  BRIDGED_SKILLS_DIRNAME,
} from "./cc-skills-bridge.js";
import { surfaceKitOutcome } from "./long-run-surface.js";
import { createProductionOrchestrationRuntime, waitForReply } from "./orchestration-deps.js";
import { runOrchestrationScript } from "./orchestration-script.js";
import { parsePlanMd } from "./plan-store.js";
import {
  applyMutationProposal,
  buildRewritePrompt,
  buildStepRewritePrompt,
  isApplyEnabled,
  isJarvisAuthored,
  type ApplyDeps,
  type ApplyProposalInput,
  type ApplyResult,
} from "./recipe-apply.js";
import { makeAskResolver, type AskEvent } from "./recipe-ask-resolver.js";
import {
  buildRecipeMd,
  isRecipeSlug,
  newStepText,
  oneLine,
  validateRecipeSpec,
  type RecipeSpec,
  type RecipeParamSpec,
} from "./recipe-author.js";
import { extractSection } from "./recipe-extract.js";
import {
  findRecipe,
  LOCAL_OWNER,
  locateRecipe,
  readFirstCandidate,
  readRecipeText,
  RECIPE_FILENAMES,
} from "./recipe-locate.js";
import {
  bumpVersion,
  compareSemver,
  makeRatingLookup,
  type Marketplace,
  type SemverBump,
} from "./recipe-marketplace.js";
import {
  loadRecipeIndex,
  matchRecipesDetailed,
  invalidateRecipeIndexCache,
  recipeIndexExtraDirs,
  recipeRef,
} from "./recipe-matcher.js";
import { optimizeRecipe } from "./recipe-optimize.js";
import { parseRecipeMd, recipeStepProse, firstSentence } from "./recipe-parse.js";
import { resolveContextMemoryTiers } from "./recipe-resolve-tiers.js";
import {
  loadRecipeText,
  parseKitStepsAndParallelism,
  parseUsesDirective,
  resolveRecipeOverlayDir,
  runRecipe,
  validateParams,
} from "./recipe-runner.js";
import { snapshotKit } from "./recipe-snapshot.js";
import { RecipeStore, type RecipeFileEntry, type RecipeKitFiles } from "./recipe-store.js";
import { normalizeRecipeText, splitFrontmatter } from "./recipe-text.js";
import { createVarStore, mergePrecedence, SECRET_MASK, type VarStore } from "./recipe-var-store.js";
import { fullSessionKey } from "./session-key.js";

const recipeApplyLog = createSubsystemLogger("recipe-apply");

const AjvCtor = AjvPkg as unknown as typeof import("ajv").default;
const ajv = new AjvCtor({ allErrors: true });
const vSearch = ajv.compile(PrefrontalKitSearchParamsSchema);
const vGet = ajv.compile(PrefrontalKitGetParamsSchema);
const vInstall = ajv.compile(PrefrontalKitInstallParamsSchema);
const vPublish = ajv.compile(PrefrontalKitPublishParamsSchema);
const vList = ajv.compile(PrefrontalKitListParamsSchema);
const vRun = ajv.compile(PrefrontalKitRunParamsSchema);
const vAuthor = ajv.compile(PrefrontalKitAuthorParamsSchema);
const vCompose = ajv.compile(PrefrontalKitComposeParamsSchema);
const vMatch = ajv.compile(PrefrontalKitMatchParamsSchema);
const vOrchestrate = ajv.compile(PrefrontalKitOrchestrateParamsSchema);
const vRead = ajv.compile(PrefrontalKitReadParamsSchema);

type Validator = ReturnType<typeof ajv.compile>;

function check<T>(v: Validator, p: unknown, name: string): T {
  if (!v(p))
    throw new Error(
      `${name}: invalid params: ${(v.errors ?? []).map((e) => `${e.instancePath || "(root)"} ${e.message}`).join("; ")}`,
    );
  return p as T;
}

/**
 * U1 fitness PRODUCER (seam A) — append ONE `recipe:<owner/slug>` attribution marker
 * into a session's engram event store so sleep-consolidation's attributeRecipe() can
 * credit the episode's outcome to the recipe (the producer that was missing, leaving
 * empirical fitness inert). Direct raw append (it does not flow through the ingestion
 * reconciler) so the marker always lands; a `turnId: 0` system_event with no
 * `[session_start]` content can neither flip inferOutcome (which keys off the LAST
 * event) nor split an episode. Best-effort: a failed append must never break a run.
 */
export function stampRecipeAttribution(
  engramBaseDir: string,
  sessionKey: string,
  recipeTag: string,
): void {
  try {
    createEventStore({ baseDir: engramBaseDir, sessionKey }).append({
      turnId: 0,
      sessionKey,
      kind: "system_event",
      content: `[recipe_attribution] ${recipeTag}`,
      tokens: 0,
      metadata: { tags: [recipeTag] },
    });
  } catch {
    // attribution must never break the run
  }
}

// ─── Canonical kit frontmatter shape ───────────────────────────────────────

interface RecipeFrontmatter {
  schema?: string;
  slug?: string;
  /** recipe/1.0 playbooks identify themselves with `id` instead of `slug`. */
  id?: string;
  title?: string;
  summary?: string;
  tags?: unknown[];
  category?: string;
  /** Optional sub-category label; groups recipes within a category in the tab. */
  subdivision?: string;
  [key: string]: unknown;
}

/**
 * Derive a canonical category from kit frontmatter.
 * Rules (in priority order):
 *  1. Explicit `category` field wins if present.
 *  2. First tag that exactly matches one of the 6 canonical categories.
 *  3. Pattern-match any tag against known keywords.
 *  4. Fall back to "operations".
 */
export function inferCategory(fm: RecipeFrontmatter): string {
  // 1. Explicit category field wins if present
  if (typeof fm.category === "string" && fm.category) return fm.category;

  const canonical = ["coding", "writing", "communication", "analysis", "operations", "security"];
  const tags = (fm.tags ?? []).map((t) => String(t).toLowerCase());

  // 2. First tag that matches one of the 6 canonical categories
  for (const t of tags) if (canonical.includes(t)) return t;

  // 3. Pattern-match tags
  if (tags.some((t) => /(code-review|coding|refactor|tdd|debug|codebase)/.test(t))) return "coding";
  if (tags.some((t) => /(research|analysis|investigation)/.test(t))) return "analysis";
  if (tags.some((t) => /(security|audit|secure)/.test(t))) return "security";
  if (
    tags.some((t) => /(gateway|cron|monitoring|orchestration|deploy|ops|devops|watchdog)/.test(t))
  )
    return "operations";
  if (tags.some((t) => /(write|writing|paper|manuscript|edit|summariz)/.test(t))) return "writing";
  if (tags.some((t) => /(slack|email|discord|telegram|calendar|whatsapp)/.test(t)))
    return "communication";

  return "operations";
}

/** Parsed result from a single kit.md file. */
export interface KitParsed {
  slug: string;
  title: string;
  summary: string;
  tags: string[];
  category: string;
  /** True when frontmatter carried an EXPLICIT `category` (vs. inferred/default). */
  categoryExplicit: boolean;
  /** Optional sub-category label from frontmatter (folder-derived one added by the walker). */
  subdivision?: string;
  /** False when the file had no `---` YAML frontmatter block — i.e. it is a doc, not a recipe. */
  hasFrontmatter: boolean;
}

/**
 * Parse a kit.md file and return the normalized frontmatter fields.
 * Falls back gracefully: missing fields get sensible defaults derived from path.
 *
 * `slugHint` lets the caller pass a filename-derived slug for recipes that live as
 * a bare `<name>.md` inside a category folder — there, `basename(dirname)` would
 * wrongly collapse every file to the folder name. Slug priority:
 *   frontmatter.slug > frontmatter.id > slugHint > basename(dirname).
 */
export async function parseKitMd(filePath: string, slugHint?: string): Promise<KitParsed> {
  const slugFromPath = slugHint || path.basename(path.dirname(filePath));
  let slug = slugFromPath;
  let title = slugFromPath;
  let summary = "";
  let tags: string[] = [];
  let category = "operations";
  let categoryExplicit = false;
  let subdivision: string | undefined;
  let hasFrontmatter = false;

  try {
    const { yaml } = splitFrontmatter(await readRecipeText(filePath));
    if (yaml !== null) {
      hasFrontmatter = true;
      const parsed = parseYaml(yaml) as RecipeFrontmatter | null;
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.slug === "string" && parsed.slug) slug = parsed.slug;
        else if (typeof parsed.id === "string" && parsed.id) slug = parsed.id;
        if (typeof parsed.title === "string" && parsed.title) title = parsed.title;
        else title = slug;
        if (typeof parsed.summary === "string") summary = parsed.summary;
        if (Array.isArray(parsed.tags))
          tags = (parsed.tags as unknown[]).filter((t) => typeof t === "string") as string[];
        categoryExplicit = typeof parsed.category === "string" && !!parsed.category;
        category = inferCategory(parsed);
        if (typeof parsed.subdivision === "string" && parsed.subdivision)
          subdivision = parsed.subdivision;
      }
    }
  } catch {
    // frontmatter parse failure — return slug/empty defaults
  }

  return { slug, title, summary, tags, category, categoryExplicit, subdivision, hasFrontmatter };
}

// ─── Frontmatter scalar read/write (U12 version/owner) ───────────────────────

/**
 * Read a single scalar YAML frontmatter field (e.g. `version`, `owner`) from a
 * kit.md. Tolerates quoted (`version: "1.2.3"`) or bare (`owner: globalcaos`)
 * values. Returns undefined when there is no frontmatter or the key is absent.
 */
export function readFrontmatterField(recipeMd: string, key: string): string | undefined {
  const { yaml } = splitFrontmatter(recipeMd);
  if (yaml === null) {
    return undefined;
  }
  const re = new RegExp(`^${key}:\\s*(.+?)\\s*$`, "m");
  const m = re.exec(yaml);
  if (!m) return undefined;
  return m[1].replace(/^["']|["']$/g, "").trim() || undefined;
}

/**
 * Return `recipeMd` with the frontmatter scalar `key` set to `value` (quoted). If the
 * key exists it is replaced in place; if absent it is appended just before the
 * closing `---`. No-op-safe on a doc without frontmatter (returns it unchanged).
 * The result has LF line endings, whatever the input had.
 */
export function setFrontmatterField(recipeMd: string, key: string, value: string): string {
  const { yaml, body } = splitFrontmatter(recipeMd);
  if (yaml === null) {
    return recipeMd;
  }
  const re = new RegExp(`^${key}:.*$`, "m");
  const line = `${key}: ${JSON.stringify(value)}`;
  const block = re.test(yaml) ? yaml.replace(re, () => line) : yaml ? `${yaml}\n${line}` : line;
  return `---\n${block}\n---\n${body}`;
}

/** The text with the last number of its version one higher; a version that is not `1.2.3` stays as it is. */
function withNextPatchVersion(recipeMd: string): string {
  try {
    const version = readFrontmatterField(recipeMd, "version") ?? "1.0.0";
    return setFrontmatterField(recipeMd, "version", bumpVersion(version, "patch"));
  } catch {
    return recipeMd;
  }
}

// ─── Own-kits walker ────────────────────────────────────────────────────────

interface OwnKitEntry {
  owner: string;
  slug: string;
  title: string;
  summary: string;
  tags: string[];
  category: string;
  subdivision?: string;
  path: string;
  source: "ours";
}

/** Strip a recipe filename to its slug hint: `if-then-else.recipe.md` → `if-then-else`. */
function recipeFileSlug(fileName: string): string {
  return fileName.replace(/\.recipe\.md$/i, "").replace(/\.md$/i, "");
}

/**
 * Recursively walk `ownRecipesDir` and return every recipe as a tab-visible entry.
 *
 * Two coexisting layouts are both surfaced (the fix for the "invisible in the
 * recipes tab" class of bugs, 2026-07-08):
 *   1. **Self-contained kit dir** — `<slug>/{recipe.md,kit.md}`. slug = frontmatter
 *      or the dir name; category = frontmatter/inferred.
 *   2. **Category folder** — a directory whose NAME is the category (e.g. `coding/`,
 *      `writing/`), holding bare `<name>.md` playbooks and/or nested SUBDIVISION
 *      folders (`writing/papers/*.md`). Every `.md` at any depth becomes visible;
 *      slug = frontmatter id/slug or the filename; category = the TOP folder name;
 *      subdivision = the nested folder path beneath it (frontmatter `subdivision`
 *      overrides). This is the owner's contract: subfolders are
 *      subdivisions of the same category.
 * A bare `<name>.md` sitting at the recipes root is also surfaced (category from
 * frontmatter). DUAL-READ within a kit dir: recipe.md first, kit.md legacy.
 */
export async function listOwnKits(ownRecipesDir: string): Promise<OwnKitEntry[]> {
  const out: OwnKitEntry[] = [];

  const push = (parsed: KitParsed, filePath: string, category: string, subdivision?: string) => {
    out.push({
      owner: "globalcaos",
      slug: parsed.slug,
      title: parsed.title,
      summary: parsed.summary,
      tags: parsed.tags,
      category,
      subdivision: parsed.subdivision ?? subdivision,
      path: filePath,
      source: "ours",
    });
  };

  // Walk one directory. `category` is null at the recipes root and becomes the
  // top-level folder name once we descend into one; `subParts` accumulates nested
  // folder names below the category folder (the subdivision path).
  const walk = async (dir: string, category: string | null, subParts: string[]): Promise<void> => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(
      entries.map(async (ent) => {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          // A self-contained kit dir (has recipe.md / kit.md) is a single recipe.
          let kitMd = "";
          for (const fname of ["recipe.md", "kit.md"]) {
            try {
              await fs.access(path.join(full, fname));
              kitMd = path.join(full, fname);
              break;
            } catch {
              // try next
            }
          }
          if (kitMd) {
            const parsed = await parseKitMd(kitMd);
            // Inside a category folder the FOLDER wins; at root the frontmatter does.
            const cat = category ?? parsed.category;
            const sub = category ? subParts.join("/") || undefined : undefined;
            push(parsed, kitMd, cat, sub);
            return;
          }
          // Otherwise it is a category folder (at root) or a subdivision folder.
          const nextCategory = category ?? ent.name;
          const nextSub = category ? [...subParts, ent.name] : [];
          await walk(full, nextCategory, nextSub);
          return;
        }
        // A bare recipe file.
        if (!ent.name.endsWith(".md") || ent.name === "CATALOG.md") return;
        const parsed = await parseKitMd(full, recipeFileSlug(ent.name));
        // Docs (AUTHORING.md, README.md, …) have no YAML frontmatter — not recipes.
        if (!parsed.hasFrontmatter) return;
        // Category folder wins over inferred category; frontmatter still wins at root
        // and when it explicitly declares a category.
        const cat = parsed.categoryExplicit ? parsed.category : (category ?? parsed.category);
        const sub = category ? subParts.join("/") || undefined : undefined;
        push(parsed, full, cat, sub);
      }),
    );
  };

  await walk(ownRecipesDir, null, []);
  // De-dupe by slug (first-writer-wins) and sort for deterministic ordering.
  const seen = new Set<string>();
  const deduped = out.filter((e) => (seen.has(e.slug) ? false : (seen.add(e.slug), true)));
  deduped.sort((a, b) => a.slug.localeCompare(b.slug));
  return deduped;
}

// ─── Shared kit-write (guarded) + recipe-rewrite spawn ──────────────────────

/** Looking at a recipe file and writing it are one step for whoever writes the same file next. */
const recipeWrites = new KeyedAsyncQueue();

/**
 * Validate + persist a RecipeSpec to the own-kits dir, enforcing the authorship guard: an existing
 * kit is only overwritten when it carries `authoredBy: jarvis-*` AND overwrite is true. Hand-
 * curated kits are NEVER clobbered. Shared by the prefrontal.recipe.author RPC and the J5
 * self-apply loop so the guard lives in ONE place. Throws on invalid spec or guard violation.
 * The recipe keeps the version of the one it replaces.
 */
export async function persistKitSpec(
  spec: RecipeSpec,
  ownRecipesDir: string,
  overwrite: boolean,
): Promise<{ slug: string; path: string; replaced: boolean; note: string }> {
  const v = validateRecipeSpec(spec);
  if (!v.ok) {
    throw new Error(`invalid spec — ${v.errors.join("; ")}`);
  }
  // New authored recipes are written as recipe.md (canonical). What already goes by this
  // slug may be a legacy kit.md or a file in a category folder.
  const target = path.join(ownRecipesDir, spec.slug, "recipe.md");
  return recipeWrites.enqueue(target, async () => {
    const held = await findRecipe(ownRecipesDir, spec.slug);
    if (held) {
      // Never clobber a hand-curated, version-controlled kit. Only kits authored by this fork
      // (authoredBy: jarvis-*) are overwritable, and only with explicit overwrite.
      if (!isJarvisAuthored(held.text)) {
        throw new Error(
          `"${spec.slug}" is a curated kit — refusing to overwrite. Pick a different slug.`,
        );
      }
      if (!overwrite) {
        throw new Error(
          `authored kit "${spec.slug}" already exists — pass overwrite:true to replace it`,
        );
      }
    }
    const version = held ? readFrontmatterField(held.text, "version") : undefined;
    const built = buildRecipeMd(spec);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(
      target,
      version ? setFrontmatterField(built, "version", version) : built,
      "utf-8",
    );
    invalidateRecipeIndexCache(); // next turn's matcher re-scans the catalog
    return {
      slug: spec.slug,
      path: target,
      replaced: held !== null,
      note: held ? `overwrote existing kit "${spec.slug}"` : `authored new kit "${spec.slug}"`,
    };
  });
}

/** What makes a question the same one: not its case, and not its spacing. */
const wordsOf = (query: string): string => query.trim().toLowerCase().replace(/\s+/g, " ");

/** The slug of a question before slugs had a hash. Questions that differ in a sign, or late, have the same one. */
const composeSlugWithoutHash = (query: string): string =>
  `composed-${wordsOf(query)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "")}`
    .slice(0, 64)
    .replace(/-$/, "");

/**
 * SS3: build a traversal-safe, validateRecipeSpec-valid slug (`^[a-z0-9][a-z0-9-]{1,63}$`)
 * from a free-text compose query. Always prefixed `composed-` so it starts with a
 * letter and never collides with a hand-curated single-word slug. A re-compose writes over
 * the recipe of its slug, so a query the slug does not spell out in full adds its hash.
 */
export function composeSlug(query: string): string {
  const words = wordsOf(query);
  const slug = `composed-${words.replace(/[^a-z0-9]+/g, "-")}`;
  if (/^[a-z0-9]+(?: [a-z0-9]+)*$/.test(words) && slug.length <= 64) {
    return slug;
  }
  const hash = createHash("sha256").update(words).digest("hex").slice(0, 10);
  return `${slug.slice(0, 53).replace(/-+$/, "")}-${hash}`;
}

const recipeRewrites = new KeyedAsyncQueue();

/**
 * Spawn a one-shot subagent to rewrite a recipe and return its final text. Mirrors the
 * overseer/curiosity spawn → wait → history pattern. Returns undefined on any failure so the
 * self-apply loop falls back to keeping the original recipe. Never throws.
 */
async function spawnRecipeRewrite(task: string): Promise<string | undefined> {
  try {
    const spawn = await callGateway<{ ok?: boolean; childSessionKey?: string; runId?: string }>({
      method: "fork.subagents.spawn",
      params: {
        task,
        label: "recipe-evolve",
        parentSessionKey: "agent:main:main",
        runTimeoutSeconds: 90,
        expectsCompletionMessage: false,
      },
      timeoutMs: 100_000,
    });
    if (!spawn?.ok || !spawn.childSessionKey || !spawn.runId) return undefined;
    const wait = await callGateway<{ status?: "ok" | "timeout" | "error" }>({
      method: "agent.wait",
      params: { runId: spawn.runId, timeoutMs: 90_000 },
      timeoutMs: 95_000,
    });
    if (wait?.status === "error" || wait?.status === "timeout") return undefined;
    const hist = await callGateway<{ messages?: Array<{ role?: string; content?: unknown }> }>({
      method: "chat.history",
      params: { sessionKey: spawn.childSessionKey, limit: 30 },
      timeoutMs: 10_000,
    });
    const msgs = Array.isArray(hist?.messages) ? hist.messages : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i]?.role !== "assistant") continue;
      const c = msgs[i]?.content;
      const text =
        typeof c === "string"
          ? c
          : Array.isArray(c)
            ? c
                .map((b) =>
                  typeof (b as { text?: unknown })?.text === "string"
                    ? (b as { text: string }).text
                    : "",
                )
                .join("")
            : "";
      return text.trim() ? text : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

// ─── RPC deps + factory ─────────────────────────────────────────────────────

export interface KitRpcsDeps {
  store: RecipeStore;
  baseUrl: string;
  apiKey: string | null;
  recipeInstallSandbox: string;
  ownRecipesDir: string;
  /** The gateway's settings: they name the agent whose chat a short session key means. */
  config?: OpenClawConfig;
  /** Optional plan store — required for prefrontal.kit.run in live mode */
  // oxlint-disable-next-line typescript-eslint/no-explicit-any
  planStore?: any;
  /**
   * FORK 2026-06-01 (U12): the recipe marketplace facade (recipe-marketplace.ts).
   * When wired, publish bumps + immutability-checks against it and get/install
   * resolve a version-constraint through it. Omitted → version logic is skipped
   * (back-compat: publish POSTs the kit verbatim, get/install pass ref straight
   * to Journey), so a marketplace-less deploy keeps working.
   */
  marketplace?: Marketplace;
  /**
   * FORK 2026-06-01 (U12): the identity that may publish/overwrite kits. Used for
   * the publish owner-permission check (a kit whose frontmatter `owner:` differs
   * is refused). Default "globalcaos".
   */
  currentOwner?: string;
  /**
   * FORK 2026-06-01 (Wire-seam 5): injectable Journey JSON fetch seam. Defaults to
   * the undici-backed implementation built in the factory. Mirrors recipe-
   * marketplace's injectable MarketplaceFetch so the RPCs are unit-testable
   * offline; production passes nothing and gets the real network path.
   */
  fetchJsonImpl?: (p: string, init?: Parameters<typeof undiciFetch>[1]) => Promise<unknown>;
  /**
   * FORK 2026-06 (U1): engram base dir for the on-disk recipe-fitness store. When
   * supplied, prefrontal.recipe.match + the recipe.search local fallback fold each
   * candidate's empirical-fitness boost into the score (via makeFitnessLookup),
   * matching the turn-start seed in index.ts. Omitted → pure lexical scoring
   * (back-compat: a fitness-less deploy / offline test keeps working).
   */
  engramBaseDir?: string;
  /**
   * Opt-in gates for the three RPCs that reach beyond local recipe state. Each is
   * OFF unless the operator enables it in the plugin config (index.ts maps the
   * config keys named below onto these fields):
   *   allowOrchestrationScripts ← orchestration.allowScripts
   *     prefrontal.recipe.orchestrate evaluates a caller-supplied JavaScript body
   *     inside the gateway process with full privileges.
   *   allowRecipePublish        ← marketplace.allowPublish
   *     prefrontal.recipe.publish uploads a local recipe to JourneyKits.
   *   allowRemoteRecipeInstall  ← marketplace.allowRemoteInstall
   *     prefrontal.recipe.install downloads recipe files from JourneyKits.
   */
  allowOrchestrationScripts?: boolean;
  /**
   * Most orchestration units in flight at once: min(agents.defaults.subagents.maxConcurrent,
   * maxChildrenPerAgent). A spawn past maxChildrenPerAgent is refused, not queued. (2026-10-09)
   */
  orchestrationMaxInFlight?: number;
  allowRecipePublish?: boolean;
  allowRemoteRecipeInstall?: boolean;
}

/**
 * Resolve `candidate` to a real path and return it only when it is a `.md` file
 * inside one of `roots` (roots are realpath'd too, so a symlink cannot step out).
 */
async function resolveRecipePathInsideRoots(
  candidate: string,
  roots: string[],
): Promise<string | null> {
  if (!candidate.trim().toLowerCase().endsWith(".md")) {
    return null;
  }
  let real: string;
  try {
    real = await fs.realpath(path.resolve(candidate.trim()));
  } catch {
    return null;
  }
  for (const root of roots) {
    let realRoot: string;
    try {
      realRoot = await fs.realpath(root);
    } catch {
      continue;
    }
    const rel = path.relative(realRoot, real);
    if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return real;
    }
  }
  return null;
}

/** What JourneyKits answers for one recipe to install. */
interface InstallPayload {
  files?: RecipeFileEntry[];
  risk?: Array<{ source: string; level: string; alertCount?: number }>;
  preflightChecks?: Array<string | { cmd?: string }>;
  nextSteps?: string[];
}

/** One recipe of an installation, fetched and judged but not written. */
interface FetchedKit {
  ref: string;
  owner: string;
  slug: string;
  install: InstallPayload;
}

const kitFiles = ({ owner, slug, install }: FetchedKit): RecipeKitFiles => ({
  owner,
  slug,
  files: install.files ?? [],
});

/** As versions where both tags are versions, else by the text with its numbers read as numbers. */
function isNewerRelease(tag: string, than: string): boolean {
  return (compareSemver(tag, than) || tag.localeCompare(than, "en", { numeric: true })) > 0;
}

/** Thrown when an opt-in RPC is called while its config gate is off. */
function refuseDisabled(method: string, configKey: string): never {
  throw new Error(
    `${method} is disabled. Set plugins.entries.tinkerclaw-prefrontal.config.${configKey} = true to enable it.`,
  );
}

// ─── BROCA visibility (2026-06-06): recipe.read return contract ──────────────
// These interfaces mirror tinker-ui/src/panels/broca.ts VERBATIM — the UI is
// coded against these exact keys. Keep in sync with the panel.
interface BrocaPort {
  name: string;
  from: string;
}
interface BrocaStep {
  n: number;
  title: string;
  prose?: string;
  skillId?: string;
  usesKitRef?: string;
  ins?: BrocaPort[];
  out?: unknown;
  when?: string;
  returns?: boolean;
}
interface BrocaRecipe {
  slug: string;
  title: string;
  summary?: string;
  category?: string;
  signature?: string;
  steps: BrocaStep[];
  lineage?: {
    composedFrom?: string;
    composedSkills?: string[];
    composedRecipes?: string[];
    sourceQuery?: string;
  };
}

/**
 * Extract the optional lineage block from a recipe's frontmatter (the nested
 * `lineage:` shape recipe-snapshot.injectLineageFrontmatter stamps). Returns
 * undefined when absent/malformed.
 */
function extractLineage(md: string): BrocaRecipe["lineage"] | undefined {
  const { yaml } = splitFrontmatter(md);
  if (yaml === null) {
    return undefined;
  }
  let obj: Record<string, unknown> | null = null;
  try {
    obj = parseYaml(yaml) as Record<string, unknown> | null;
  } catch {
    return undefined;
  }
  const l = obj?.lineage;
  if (!l || typeof l !== "object") return undefined;
  const ln = l as Record<string, unknown>;
  const out: NonNullable<BrocaRecipe["lineage"]> = {};
  if (typeof ln.composedFrom === "string") out.composedFrom = ln.composedFrom;
  if (typeof ln.sourceQuery === "string") out.sourceQuery = ln.sourceQuery;
  if (Array.isArray(ln.composedSkills))
    out.composedSkills = ln.composedSkills.filter((x): x is string => typeof x === "string");
  if (Array.isArray(ln.composedRecipes))
    out.composedRecipes = ln.composedRecipes.filter((x): x is string => typeof x === "string");
  return Object.keys(out).length > 0 ? out : undefined;
}

export function createRecipeRpcs(deps: KitRpcsDeps) {
  const fetchJson =
    deps.fetchJsonImpl ??
    (async (p: string, init?: Parameters<typeof undiciFetch>[1]) => {
      const headers: Record<string, string> = {
        ...((init?.headers as Record<string, string> | undefined) ?? {}),
        Accept: "application/json",
      };
      if (deps.apiKey) headers.Authorization = `Bearer ${deps.apiKey}`;
      const res = await undiciFetch(`${deps.baseUrl}${p}`, { ...init, headers });
      if (!res.ok) throw new Error(`Journey ${p} -> ${res.status} ${res.statusText}`);
      return res.json();
    });

  /** The folders that hold this fork's recipes, as the runner asks them. */
  const library = () => ({ overlay: resolveRecipeOverlayDir(), shipped: deps.ownRecipesDir });

  // FORK 2026-06 (U1) + 2026-06-01 (U12): build the matcher's empirical-fitness +
  // marketplace-rating lookups for the local-match RPCs (recipe.match + the
  // recipe.search local fallback). Built FRESH per call so a fitness write between
  // calls is reflected (makeFitnessLookup memoizes only within one lookup). Returns
  // `{}` (no lookups) when neither seam is wired, so an offline test / fitness-less
  // deploy keeps pure-lexical scoring. Mirrors the index.ts turn-start seed wiring.
  const buildMatchSignals = (): {
    feedback?: (slug: string) => number | undefined;
    rating?: (slug: string) => number | undefined;
  } => ({
    ...(deps.engramBaseDir ? { feedback: makeFitnessLookup(deps.engramBaseDir) } : {}),
    ...(deps.marketplace ? { rating: makeRatingLookup(deps.marketplace) } : {}),
  });

  /**
   * FORK 2026-06-01 (U12): resolve an optional `ref` to a concrete published
   * version when (a) a marketplace is wired and (b) ref looks like a version
   * constraint. Returns the raw ref unchanged when no marketplace, no ref, or the
   * marketplace cannot resolve it (so non-version refs and marketplace-less
   * deploys are untouched). Never throws.
   */
  const resolveRef = async (
    kitRef: string,
    ref: string | undefined,
  ): Promise<string | undefined> => {
    if (!deps.marketplace || !ref) return ref;
    try {
      const resolved = await deps.marketplace.resolveVersion(kitRef, ref);
      return resolved ?? ref;
    } catch {
      return ref;
    }
  };

  /** This fork's own recipe with its file; null for a slug it does not have. */
  const readOwnRecipe = async (slug: string): Promise<{ path: string; text: string } | null> =>
    isRecipeSlug(slug)
      ? readFirstCandidate({
          slug,
          candidates: RECIPE_FILENAMES.map((name) => path.join(deps.ownRecipesDir, slug, name)),
        })
      : null;

  /**
   * FORK 2026-12-22: the slug to compose a question under. One that was composed before slugs had a hash is renewed where it
   * stands: beside a second recipe of the same words the matcher is sure of neither. The summary holds the whole question.
   */
  const slugToCompose = async (query: string): Promise<string> => {
    const slug = composeSlugWithoutHash(query);
    const old = await readOwnRecipe(slug);
    const summary = old ? (await parseKitMd(old.path)).summary : "";
    return wordsOf(summary).endsWith(` for: ${wordsOf(query)}`) ? slug : composeSlug(query);
  };

  /**
   * FORK 2026-12-22: the write half of both rewriting calls. The model takes minutes and proposals for one recipe come
   * together, so one works at a time, and the file is written only while it still holds the text that was read.
   */
  const rewriteOwnRecipe = (
    input: ApplyProposalInput,
    model: Pick<ApplyDeps, "rewrite" | "rewriteStep">,
  ): Promise<ApplyResult> =>
    recipeRewrites.enqueue(input.recipeId, () =>
      applyMutationProposal(input, {
        ...model,
        loadKitText: readOwnRecipe,
        snapshot: (slug, text) =>
          snapshotKit(deps.ownRecipesDir, slug, text, new Date().toISOString()),
        write: (file, next, was) =>
          recipeWrites.enqueue(file, async () => {
            try {
              if ((await readRecipeText(file)) !== was) {
                return { ok: false, note: "the recipe changed while it was being rewritten" };
              }
              await fs.writeFile(file, withNextPatchVersion(next), "utf-8");
              return { ok: true, note: `wrote ${file}` };
            } catch (err) {
              return { ok: false, note: err instanceof Error ? err.message : String(err) };
            }
          }),
        log: {
          info: (m) => recipeApplyLog.info(m),
          warn: (m) => recipeApplyLog.warn(m),
        },
      }),
    );

  /**
   * FORK 2026-06-01 (U11): bridge ONE Claude-Code SKILL.md into a recipe/1.0 and
   * write it (sandboxed) into the bridged-skills dir. Reuses the existing
   * cc-skills-bridge transpiler + the buildRecipeMd/validateRecipeSpec guards (no fork).
   * Throws on a malformed skill BEFORE any write (validation lives in
   * skillMdToRecipeSpec). Returns the slug + on-disk path. The file is named after the
   * skill, and names repeat: `source` is kept in it, and only a skill of the same source
   * takes its place.
   */
  const bridgeSkill = async (
    skillMd: string,
    source: string,
  ): Promise<{ slug: string; path: string }> => {
    const spec = skillMdToRecipeSpec(skillMd); // throws on malformed skill (pre-write)
    const v = validateRecipeSpec(spec);
    if (!v.ok) {
      throw new Error(`cc-skills-bridge: transpiled spec is invalid — ${v.errors.join("; ")}`);
    }
    const md = setFrontmatterField(buildBridgedKitMd(spec), "source", source);
    const dir = path.join(deps.recipeInstallSandbox, BRIDGED_SKILLS_DIRNAME, spec.slug);
    // Bridged imports are our-authored content → recipe.md (canonical). The
    // matcher dual-reads, so a legacy bridged kit.md still loads.
    const target = path.join(dir, "recipe.md");
    return recipeWrites.enqueue(target, async () => {
      const held = await readFirstCandidate({
        slug: spec.slug,
        candidates: RECIPE_FILENAMES.map((name) => path.join(dir, name)),
      });
      // Imports had no such line at first. One without it counts as one from here, and gets the line.
      const heldSource = held && readFrontmatterField(held.text, "source");
      if (held && heldSource && setFrontmatterField(held.text, "source", source) === md) {
        return { slug: spec.slug, path: held.path };
      }
      if (held && heldSource && heldSource !== source) {
        throw new Error(
          `cc-skills-bridge: another skill named "${spec.slug}" is already imported (${held.path}). Rename one of them, or delete that file first.`,
        );
      }
      await deps.store.writeKitFiles({
        owner: BRIDGED_SKILLS_DIRNAME,
        slug: spec.slug,
        files: [{ path: "recipe.md", content: md }],
      });
      invalidateRecipeIndexCache(); // matcher re-scans the installed recipes next turn
      return { slug: spec.slug, path: target };
    });
  };

  /**
   * Split a declared dependency ref into its `owner/slug` and an optional trailing
   * `@<constraint>` (e.g. `globalcaos/foo@^1.2.0` → ["globalcaos/foo", "^1.2.0"]).
   * A dep with no `@` carries no declared constraint (→ undefined), which the
   * installer resolves as `latest`. Bare slugs normalize to `globalcaos/<slug>`.
   */
  const splitDepRef = (raw: string): { ref: string; constraint: string | undefined } => {
    const at = raw.indexOf("@");
    const refPart = at >= 0 ? raw.slice(0, at) : raw;
    const constraint = at >= 0 ? raw.slice(at + 1).trim() || undefined : undefined;
    const ref = refPart.includes("/") ? refPart : `${LOCAL_OWNER}/${refPart}`;
    return { ref, constraint };
  };

  /** The text of this recipe once its payload is written. */
  const recipeTextAfter = async (kit: FetchedKit): Promise<string> => {
    for (const name of RECIPE_FILENAMES) {
      const text = await deps.store.contentAfterWrite(kitFiles(kit), name);
      if (text !== null) {
        return normalizeRecipeText(text);
      }
    }
    return "";
  };

  /**
   * FORK 2026-06-01 (U11): transitive dependency resolver for recipe.install.
   * Parses a fetched kit for the two composition kinds a recipe declares its deps
   * with — frontmatter `composes: [slug, ...]` (merged sub-recipes) and a leading
   * `uses: <ref>` directive in any step body (runtime sub-kit) — and fetches each
   * one, recursively. Cycle-guarded by the `seen` set
   * (a ref already fetched this call is never re-fetched), so a → b → a
   * terminates. Bare slugs normalize to `globalcaos/<slug>` (matching the runner's
   * parseUsesDirective contract). Each dep resolves with its OWN declared
   * constraint (a trailing `@<constraint>` on the composes/uses ref) or `latest` —
   * the root's `p.ref` constraint is NEVER inherited by a transitive dep.
   * FORK 2026-12-22: nothing is written here, so a refused dep leaves what is
   * installed as it was. A dep the library holds is left out: that is the one the
   * runner takes.
   */
  const fetchDeps = async (
    kit: FetchedKit,
    fetchOne: (ref: string, constraint: string | undefined) => Promise<FetchedKit>,
    seen: Set<string>,
  ): Promise<FetchedKit[]> => {
    const fetched: FetchedKit[] = [];
    const recipeMd = await recipeTextAfter(kit);

    // Each dep carries its OWN declared version constraint (from `@<constraint>`),
    // not the root install's constraint.
    const deps2: Array<{ ref: string; constraint: string | undefined }> = [];
    // 1) frontmatter composes: [...]
    const { yaml } = splitFrontmatter(recipeMd);
    if (yaml !== null) {
      try {
        const parsed = parseYaml(yaml) as Record<string, unknown> | null;
        if (parsed && Array.isArray(parsed.composes)) {
          for (const c of parsed.composes) {
            if (typeof c === "string" && c.trim()) {
              deps2.push(splitDepRef(c.trim()));
            }
          }
        }
      } catch {
        // malformed frontmatter — skip composes, still try uses below
      }
    }
    // 2) `uses: <ref>` directives in step bodies (reuse the runner's parsers).
    for (const step of parseKitStepsAndParallelism(recipeMd).steps) {
      const usesRef = parseUsesDirective(step.body);
      if (usesRef) deps2.push({ ref: usesRef, constraint: undefined });
    }

    for (const dep of deps2) {
      if (seen.has(dep.ref)) {
        continue; // cycle / already-fetched guard
      }
      seen.add(dep.ref);
      if (await locateRecipe(dep.ref, library())) {
        continue;
      }
      const got = await fetchOne(dep.ref, dep.constraint);
      // Recurse into the dep's OWN deps.
      fetched.push(got, ...(await fetchDeps(got, fetchOne, seen)));
    }
    return fetched;
  };

  return {
    "prefrontal.recipe.search": async (raw: unknown) => {
      const p = check<PrefrontalKitSearchParams>(vSearch, raw, "prefrontal.recipe.search");
      try {
        const j: any = await fetchJson(
          `/api/kits/search?q=${encodeURIComponent(p.query)}${p.limit ? `&limit=${p.limit}` : ""}`,
        );
        // Journey API returns a flat array; guard against wrapped {results:[...]} shape too
        const arr: any[] = Array.isArray(j) ? j : (j.results ?? []);
        // Dedupe by kitRef — keep the entry with the newest releaseTag
        const seen = new Map<string, any>();
        for (const r of arr) {
          const k = r.kitRef;
          if (!k) continue;
          const cur = seen.get(k);
          if (!cur || isNewerRelease(String(r.releaseTag ?? ""), String(cur.releaseTag ?? ""))) {
            seen.set(k, r);
          }
        }
        return { results: [...seen.values()], source: "journey" as const };
      } catch (err) {
        // FORK 2026-06-01 (U11): Journey unreachable → degrade to the LOCAL catalog
        // (same Risk-7 graceful-degradation posture as the marketplace) instead of
        // hard-failing the search. The local matcher scores the query against the
        // own-kits catalog (+ installed recipes) so a network outage still surfaces
        // the recipes Jarvis already has. Never throws on the fallback path.
        const index = await loadRecipeIndex(
          deps.ownRecipesDir,
          recipeIndexExtraDirs(deps.recipeInstallSandbox),
        );
        // FORK 2026-06 (U1) + 2026-06-01 (U12): same fitness+rating signals as the
        // turn-start seed so the local fallback ranks proven/popular recipes higher.
        const { matches } = matchRecipesDetailed(p.query, index, {
          max: p.limit ?? 10,
          ...buildMatchSignals(),
        });
        return {
          results: matches.map((m) => ({
            kitRef: recipeRef(m.entry),
            slug: m.entry.slug,
            title: m.entry.title,
            summary: m.entry.summary,
            score: m.score,
            source: "local" as const,
          })),
          source: "local" as const,
          fallbackReason: err instanceof Error ? err.message : String(err),
        };
      }
    },

    "prefrontal.recipe.get": async (raw: unknown) => {
      const p = check<PrefrontalKitGetParams>(vGet, raw, "prefrontal.recipe.get");
      // FORK 2026-06-01 (U12): when a marketplace is wired AND ref is a version
      // constraint (range/latest/exact), resolve it to a concrete published version
      // first so the fetch pins a real release. resolveVersion never throws (Risk 7
      // degrades to cache/null); a null resolution falls through to the raw ref so
      // a non-version ref (e.g. a git sha) still works.
      const ref = await resolveRef(p.kitRef, p.ref);
      const j: any = await fetchJson(
        `/api/kits/${p.kitRef}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`,
      );
      return { kit: j };
    },

    "prefrontal.recipe.install": async (raw: unknown) => {
      const p = check<PrefrontalKitInstallParams>(vInstall, raw, "prefrontal.recipe.install");

      // FORK 2026-06-01 (U11): CC SKILL.md import path. When `skillMd` is provided,
      // transpile it to a recipe/1.0 and write it into the bridged-skills dir
      // instead of fetching from Journey. Malformed skills throw before any write.
      if (typeof p.skillMd === "string" && p.skillMd.trim()) {
        const { slug, path: writtenPath } = await bridgeSkill(p.skillMd, p.kitRef);
        return {
          ok: true,
          bridged: true,
          slug,
          installedPath: writtenPath,
          preflightResults: [],
          nextSteps: [],
        } as const;
      }

      // ── Journey install path (with transitive dep resolution) ────────────────
      if (deps.allowRemoteRecipeInstall !== true) {
        refuseDisabled(
          "prefrontal.recipe.install (JourneyKits download)",
          "marketplace.allowRemoteInstall",
        );
      }
      // FORK 2026-06-01 (U12): resolve a version-constraint to a concrete release
      // before fetching the install payload (marketplace-less → ref passes through).
      const seen = new Set<string>([p.kitRef]);

      // fetchOne: fetch + risk-gate + path check for a single ref. Shared by the
      // root and the transitive dep walk so both checks apply uniformly.
      // `constraint` is the version constraint THIS ref resolves with — the root
      // passes p.ref; each transitive dep passes its OWN declared constraint (or
      // undefined → latest), so the root's pin never leaks onto a sub-recipe.
      const fetchOne = async (
        kitRef: string,
        constraint: string | undefined,
      ): Promise<FetchedKit> => {
        const version = (await resolveRef(kitRef, constraint)) ?? "latest";
        const install = (await fetchJson(
          `/api/kits/${kitRef}/install?target=openclaw&ref=${encodeURIComponent(version)}`,
        )) as InstallPayload;
        const blocking = install.risk?.find(
          (r) => r.level === "Critical" || r.level === "High Risk",
        );
        if (blocking && !p.allowRisky) {
          throw new Error(
            `prefrontal.kit.install refused: kit ${kitRef} reports ${blocking.level} (${blocking.source}, alerts=${blocking.alertCount ?? "?"}). Re-run with allowRisky:true to override.`,
          );
        }
        const [owner, slug] = kitRef.split("/");
        await deps.store.checkFiles({ owner, slug, files: install.files ?? [] });
        return { ref: kitRef, owner, slug, install };
      };

      // ONLY the root kitRef honours the caller's p.ref constraint; each transitive
      // composes:/uses: dependency resolves with its own declared one.
      const root = await fetchOne(p.kitRef, p.ref);
      const needed = await fetchDeps(root, fetchOne, seen);
      // FORK 2026-12-22: everything is fetched and judged by now. The root comes last, so
      // that no failure leaves a new recipe without what it needs.
      for (const kit of [root, ...needed].toReversed()) {
        await deps.store.writeKitFiles(kitFiles(kit));
      }
      const dependenciesInstalled = needed.map((kit) => kit.ref);
      invalidateRecipeIndexCache(); // newly written kits are matchable next turn

      const { install, owner, slug } = root;
      const preflightResults: Array<{ check: string; ok: boolean; output: string }> = [];
      for (const pf of install.preflightChecks ?? []) {
        preflightResults.push({
          check: typeof pf === "string" ? pf : (pf.cmd ?? JSON.stringify(pf)),
          ok: false,
          output: "preflight execution not wired in this build",
        });
      }

      return {
        ok: true,
        installedPath: `${deps.recipeInstallSandbox}/${owner}/${slug}`,
        dependenciesInstalled,
        preflightResults,
        nextSteps: install.nextSteps ?? [],
      } as const;
    },

    "prefrontal.recipe.list": async (raw: unknown) => {
      const p = check<PrefrontalKitListParams>(vList, raw, "prefrontal.recipe.list");

      // ── Downloaded kits (existing path) ──────────────────────────────────
      const downloadedEntries = await deps.store.list({ owner: p.owner });
      const downloadedKits = await Promise.all(
        downloadedEntries.map(async (e) => {
          const parsed = await parseKitMd(e.path);
          return {
            kitRef: `${e.owner}/${e.slug}`,
            owner: e.owner,
            slug: e.slug,
            title: parsed.title || e.slug,
            summary: parsed.summary,
            tags: parsed.tags,
            category: parsed.category,
            source: "downloaded" as const,
            path: e.path,
          };
        }),
      );

      // ── Source-tree (own) kits — skip if owner filter set (not ours) ──────
      let ownKits: ReturnType<typeof listOwnKits> extends Promise<infer T> ? T : never = [];
      if (!p.owner || p.owner === "globalcaos") {
        ownKits = await listOwnKits(deps.ownRecipesDir);
      }
      const ownKitsMapped = ownKits.map((e) => ({
        kitRef: `${e.owner}/${e.slug}`,
        owner: e.owner,
        slug: e.slug,
        title: e.title,
        summary: e.summary,
        tags: e.tags,
        category: e.category,
        subdivision: e.subdivision,
        source: "ours" as const,
        path: e.path,
      }));

      // ── Merge: our kits first, then downloaded ────────────────────────────
      const kits = [...ownKitsMapped, ...downloadedKits];
      return { kits };
    },

    "prefrontal.recipe.read": async (raw: unknown) => {
      const p = check<PrefrontalKitReadParams>(vRead, raw, "prefrontal.recipe.read");
      // Resolve a LOCAL recipe md (ours, then downloaded), mirroring recipe.list.
      // An explicit `path` is only honoured for a .md file that resolves (symlinks
      // followed) inside one of the recipe directories this plugin owns; any other
      // path is refused rather than read.
      let md: string | null = null;
      if (typeof p.path === "string" && p.path.trim()) {
        const target = await resolveRecipePathInsideRoots(p.path, [
          deps.ownRecipesDir,
          deps.recipeInstallSandbox,
          resolveRecipeOverlayDir(),
        ]);
        if (!target) {
          throw new Error(
            "prefrontal.recipe.read: path must be a .md file inside the recipe directories (own recipes, install sandbox or ~/.openclaw/recipes)",
          );
        }
        try {
          md = await readRecipeText(target);
        } catch {
          md = null;
        }
      }
      const wanted = p.kitRef ?? p.slug;
      if (md === null && wanted) {
        // The file the runner would run for this reference (edited copy first).
        const found = await locateRecipe(wanted, {
          ...library(),
          installed: deps.recipeInstallSandbox,
        });
        md = found?.text ?? null;
      }
      if (md === null && p.slug && !p.kitRef) {
        // A slug alone may also mean an installed recipe, whoever its owner is.
        try {
          const match = (await deps.store.list()).find((e) => e.slug === p.slug);
          if (match) {
            md = await readRecipeText(match.path);
          }
        } catch {
          // downloaded lookup failed — fall through to Journey
        }
      }

      if (md !== null) {
        const spec = parseRecipeMd(md);
        const steps: BrocaStep[] = spec.steps.map((st, i) => {
          const proseRaw = st.doneWhen ?? firstSentence(recipeStepProse(st.body));
          const usesKitRef = parseUsesDirective(st.body);
          const step: BrocaStep = { n: i + 1, title: st.title };
          if (proseRaw && proseRaw.trim()) step.prose = proseRaw.trim();
          if (st.invokeSkill) step.skillId = st.invokeSkill;
          if (usesKitRef) step.usesKitRef = usesKitRef;
          if (st.in) step.ins = st.in.map((port) => ({ name: port.name, from: port.from }));
          if (st.out !== undefined) step.out = st.out;
          if (st.when) step.when = st.when;
          if (st.earlyExit) step.returns = true;
          return step;
        });
        const recipe: BrocaRecipe = { slug: spec.slug, title: spec.title, steps };
        if (spec.summary) recipe.summary = spec.summary;
        if (spec.category) recipe.category = spec.category;
        const lineage = extractLineage(md);
        if (lineage) recipe.lineage = lineage;
        return { recipe };
      }

      // Fallback: not a local recipe → Journey recipe.get (same path recipe.get uses).
      if (!p.kitRef) {
        throw new Error(
          "prefrontal.recipe.read: no local recipe for the given slug/path and no kitRef to fetch from Journey",
        );
      }
      const ref = await resolveRef(p.kitRef, undefined);
      const kit: any = await fetchJson(
        `/api/kits/${p.kitRef}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`,
      );
      return { recipe: kit };
    },

    "prefrontal.recipe.publish": async (raw: unknown) => {
      if (deps.allowRecipePublish !== true) {
        refuseDisabled("prefrontal.recipe.publish", "marketplace.allowPublish");
      }
      const p = check<PrefrontalKitPublishParams>(vPublish, raw, "prefrontal.recipe.publish");
      if (!deps.apiKey)
        throw new Error(
          "prefrontal.recipe.publish: missing apiKey (set integrations.journey.apiKey in openclaw.json)",
        );
      // DUAL-READ: a recipe def is recipe.md (canonical) or kit.md (legacy).
      let body = "";
      {
        let readErr: unknown;
        for (const fname of ["recipe.md", "kit.md"]) {
          try {
            body = await readRecipeText(path.join(deps.ownRecipesDir, p.slug, fname));
            readErr = undefined;
            break;
          } catch (err) {
            readErr = err;
          }
        }
        if (readErr) throw readErr;
      }

      // FORK 2026-06-01 (U12): versioning + immutability + owner permission. The
      // publish becomes the place recipe-as-artifact semantics are enforced:
      //   1. OWNER check — refuse to publish a kit whose frontmatter `owner:`
      //      differs from the publishing identity (currentOwner, default
      //      "globalcaos"). Stops accidentally re-publishing someone else's recipe.
      //   2. VERSION bump — read the frontmatter `version:` and bump it per `level`
      //      (default patch). A missing/garbage version starts the chain at 1.0.0.
      //   3. IMMUTABILITY — if a marketplace is wired and the BUMPED version is
      //      already published (hasVersion), refuse: versions are immutable, a bad
      //      recipe is yanked + re-bumped, never overwritten in place.
      const owner = readFrontmatterField(body, "owner") ?? "globalcaos";
      const me = deps.currentOwner ?? "globalcaos";
      if (owner !== me) {
        throw new Error(
          `prefrontal.recipe.publish: owner permission denied — "${p.slug}" is owned by "${owner}", not "${me}".`,
        );
      }

      const currentVersion = readFrontmatterField(body, "version");
      const level: SemverBump = p.level ?? "patch";
      let nextVersion: string;
      if (currentVersion === undefined) {
        // No version at all → this is the recipe's FIRST publish; start the chain
        // at 1.0.0 (same as the garbage/unparseable path below).
        nextVersion = "1.0.0";
      } else {
        try {
          nextVersion = bumpVersion(currentVersion, level);
        } catch {
          // Unparseable existing version → start a clean chain at 1.0.0.
          nextVersion = "1.0.0";
        }
      }

      const kitRef = `${owner}/${p.slug}`;
      if (deps.marketplace && (await deps.marketplace.hasVersion(kitRef, nextVersion))) {
        throw new Error(
          `prefrontal.recipe.publish: ${kitRef}@${nextVersion} is already published — versions are immutable (yank + re-bump instead of overwriting).`,
        );
      }

      // Rewrite the frontmatter `version:` line to the bumped value (in-memory; the
      // on-disk kit.md is the source of truth and stays at the author's edit).
      const bumpedKitMd = setFrontmatterField(body, "version", nextVersion);

      const j: any = await fetchJson(`/api/kits/publish`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${deps.apiKey}`,
        },
        body: JSON.stringify({
          slug: p.slug,
          visibility: p.visibility,
          orgId: p.orgId,
          version: nextVersion,
          recipeMd: bumpedKitMd,
        }),
      });
      // Pre-seed the marketplace cache so a later resolve sees the new version.
      try {
        deps.marketplace?.recordMarketplaceCache({
          kitRef,
          versions: [nextVersion],
        });
      } catch {}
      return { ...(j && typeof j === "object" ? j : {}), version: nextVersion, kitRef };
    },

    "prefrontal.recipe.run": async (raw: unknown) => {
      const p = { ...check<PrefrontalKitRunParams>(vRun, raw, "prefrontal.recipe.run") };
      // the same key as prefrontal.plan.get and plan.step use for the plan of this run
      p.sessionKey = fullSessionKey(p.sessionKey, deps.config);

      // SS3: the stdlib skill library an `invoke skill:` step resolves against —
      // the SAME on-disk engram library the fork.skill.* RPCs read (so a skill
      // deposited via compose/extraction is invocable here). Read-only in the
      // runner; outcomes route back via onSkillOutcome → fork.skill.recordOutcome.
      // Needed at SEED time too: compileSteps lifts a skill's outputSchema so the
      // port-wiring check validates downstream `in:` ports (also in dry-run).
      // SS4/U1: ONE engram base dir for this run so the skill library, the
      // recipe-fitness PRODUCER (onTag, below) and the fitnessSuccessRate CONSUMER
      // (runRecipe, below) all hit the SAME on-disk store the gateway ingests turn
      // events into — co-locating the attribution marker with the run's episode.
      const engramBaseDir =
        deps.engramBaseDir ??
        path.join(process.env.OPENCLAW_HOME ?? path.join(homedir(), ".openclaw"), "engram");
      const skillLibrary = createSkillLibrary({ baseDir: engramBaseDir });

      // SS1 follow-up (U1 fitness CONSUMER): fold the recipe's empirical success
      // rate into runRecipe so the J16-derived re-dispatch + recovery budgets respond
      // to how reliable THIS recipe has been. Keyed by the full owner/slug kitRef —
      // the same id recipe-fitness.attributeRecipe stores under. undefined (no record
      // / no engram) → the runner's neutral 0.5 default (back-compat).
      const fitnessSuccessRate = makeFitnessLookup(engramBaseDir)(p.kitRef);

      // BROCA Unit 3 (§4): the private value store + resolution-precedence merge.
      // varBaseDir is the `.openclaw` ROOT (NOT /engram) so recipe-vars.json sits
      // outside every ~/.openclaw/.gitignore whitelist → unpushable to the public
      // fork by construction (PII boundary). Recipe .md files carry param names +
      // types + prompts ONLY; real values live here, chmod 600.
      const varBaseDir = process.env.OPENCLAW_HOME ?? `${homedir()}/.openclaw`;
      const varStore: VarStore = createVarStore(varBaseDir);

      // Load the recipe's DECLARED params (Unit 1's `params:` frontmatter) so we can
      // resolve them. parseRecipeMd is tolerant; the runner's static gate is the hard
      // check. A load failure here is non-fatal: undefined decls → un-parameterized
      // recipe → the merge/validate are no-ops (overlay, back-compat).
      let declaredParams: Record<string, RecipeParamSpec> | undefined;
      try {
        const md = await loadRecipeText(
          p.kitRef,
          deps.ownRecipesDir ?? "",
          deps.recipeInstallSandbox ?? "",
        );
        declaredParams = parseRecipeMd(md).params;
      } catch {
        declaredParams = undefined;
      }

      // FORK 2026-12-22: the one place that decides which values of this run are secret: the recipe declares it, or the
      // store keeps the name secret, for this recipe or for all. The declarations carry it on to the recall, the check
      // and the question.
      const isSecret = (name: string): boolean =>
        declaredParams?.[name]?.secret === true ||
        varStore.isSecret(p.kitRef, name) ||
        varStore.isSecret("global", name);
      for (const [name, spec] of Object.entries(declaredParams ?? {})) {
        spec.secret = isSecret(name);
      }

      // Precedence merge (§4.3): call-site > recipe-scope > global > env > default.
      // Then Unit 2's validateParams coerces/defaults/rejects. Fail BEFORE any spawn
      // (both dry-run and live) on a validation error; a value that is only missing
      // goes on to the runner when the run can ask for it.
      const { resolvedParams, provenance } = mergePrecedence(
        declaredParams,
        p.parameters,
        varStore,
        p.kitRef,
      );

      // BROCA CONTEXT+MEMORY tiers (Seam 3): for any declared NON-SECRET param P0
      // left 'unresolved', try to resolve it from the run intent/conversation
      // (CONTEXT) then the episodic engram (MEMORY) BEFORE validateParams — so
      // Jarvis never asks a human for a value it was probably just told / has
      // recalled. Secrets are excluded up front (they flow through the confirmed
      // ASK). RUN-SCOPED: the resolved values are NOT persisted to the VarStore;
      // the masked provenance trail below records the tier ('context'/'memory')
      // automatically. Best-effort — never throws into the run.
      await resolveContextMemoryTiers({
        declaredParams,
        resolvedParams,
        provenance,
        intent: p.intent,
        sessionKey: p.sessionKey,
        fitnessSuccessRate,
        stepCount: 1,
        callGateway,
      }).catch(() => {});

      const canAsk = p.askIfMissing === true && p.dryRun !== true;
      const validation = validateParams(declaredParams, resolvedParams, { missingOk: canAsk });
      if (!validation.ok) {
        return {
          ok: false,
          planId: "",
          errorMessage: `prefrontal.recipe.run: invalid parameters:\n - ${validation.errors.join("\n - ")}`,
        };
      }
      const mergedParameters = validation.values;

      // Provenance trail (§4.4): one masked, fire-and-forget trailEvent recording the
      // source of each resolved param — secret values are NEVER shown (mask only),
      // proving values come from the private store, never the public recipe file.
      // Same loopback callGateway + fire-and-forget pattern as onCheckpoint below.
      if (declaredParams && Object.keys(provenance).length > 0) {
        const lines = Object.entries(provenance).map(([name, src]) => {
          const shown = isSecret(name)
            ? `${SECRET_MASK} [secret]`
            : (mergedParameters[name] ?? "(unresolved)");
          return `${name} ← ${src}: ${shown}`;
        });
        void callGateway({
          method: "fork.prefrontal.trailEvent",
          params: {
            kind: "recipe-params",
            label: `${p.kitRef}:params`,
            message: `resolved params — ${lines.join("; ")}`,
            sessionKey: p.sessionKey,
            payload: {
              recipeId: p.kitRef,
              provenance,
            },
          },
        }).catch(() => {});
      }

      // BROCA P1.1 (2026-06-07, ask-for-missing / Seam 5 Wiring-B): when the caller
      // opts in with askIfMissing:true, arm the runner's durable-pause branch — set
      // interactiveMode, wire a fire-and-forget onAskVar loopback (names + prompts
      // ONLY, never a value) that surfaces the missing-var prompt(s) to the operator,
      // and inject the durable resolver that owns the chat.history poll + VarStore
      // persist (so the runner stays gateway-decoupled). When the flag is ABSENT we
      // pass ONLY interactiveMode:false and omit onAskVar/_askResolver, so the SHIPPED
      // missing-var clear-fail is byte-identical. Spread into BOTH the dry-run and the
      // live runRecipe opts. (The resolver reuses the same varStore + declaredParams
      // already resolved at ingress.)
      //
      // FORK 2026-12-22: the resolver returns a secret as a mask, and a mask must not reach a worker as the value. What
      // the resolver hands to the store is what the run gets: every plain answer, and a secret once it is confirmed.
      const accepted: Record<string, string> = {};
      const resolveAsk = makeAskResolver({
        callGateway: (args) => callGateway(args as Parameters<typeof callGateway>[0]),
        varStore: {
          ...varStore,
          set: (scope, name, value, secret) => {
            accepted[name] = value;
            // A wrong answer ends this run. In the store it would also end every later one before it could ask again.
            const spec = declaredParams?.[name];
            if (!spec || validateParams({ [name]: spec }, { [name]: value }).ok) {
              varStore.set(scope, name, value, secret);
            }
          },
        },
        declaredParams,
      });
      const askWiring = {
        interactiveMode: p.askIfMissing === true,
        ...(p.askIfMissing === true
          ? {
              onAskVar: (ev: {
                sessionKey: string;
                kitRef: string;
                missingVars: { name: string; prompt: string }[];
              }) => {
                const secret = ev.missingVars.some((m) => declaredParams?.[m.name]?.secret);
                void callGateway({
                  method: "fork.prefrontal.trailEvent",
                  params: {
                    kind: "missing-var",
                    label: `${ev.kitRef}:ask`,
                    message:
                      `Recipe needs: ${ev.missingVars
                        .map((m) => `${m.name} — ${m.prompt}`)
                        .join("; ")}. ` +
                      (ev.missingVars.length > 1
                        ? "Reply with one line per value, as name: value."
                        : "Reply with the value.") +
                      (secret
                        ? " A secret counts once you confirm it in a second message: yes."
                        : ""),
                    sessionKey: ev.sessionKey,
                    payload: { recipeId: ev.kitRef, missingVars: ev.missingVars },
                  },
                }).catch(() => {});
              },
              _askResolver: async (ev: AskEvent) => ((await resolveAsk(ev)) ? accepted : null),
            }
          : {}),
      };

      if (p.dryRun) {
        // Dry-run: return the dispatch plan without spawning anything.
        const result = await runRecipe({
          kitRef: p.kitRef,
          sessionKey: p.sessionKey,
          intent: p.intent,
          // The preview returns the tasks with the values filled in, so a secret goes in as its mask.
          parameters: Object.fromEntries(
            Object.entries(mergedParameters).map(([name, value]) => [
              name,
              isSecret(name) ? SECRET_MASK : value,
            ]),
          ),
          dryRun: true,
          ownRecipesDir: deps.ownRecipesDir,
          recipeInstallSandbox: deps.recipeInstallSandbox,
          skillLibrary,
          fitnessSuccessRate,
          ...askWiring,
        });
        return {
          ok: result.ok,
          planId: result.planId,
          dryRun: true,
          dryRunPlan: result.dryRunPlan,
          errorMessage: result.errorMessage,
        };
      }

      // Live mode: this call answers when the whole run has ended. Until then the plan board shows its steps, and so does
      // prefrontal.plan.get.
      const runResult = await runRecipe({
        kitRef: p.kitRef,
        sessionKey: p.sessionKey,
        intent: p.intent,
        parameters: mergedParameters,
        savedValues: (kitRef, open) => mergePrecedence(open, {}, varStore, kitRef).resolvedParams,
        dryRun: false,
        workerReply: (worker, timeoutMs) => waitForReply(callGateway, worker, timeoutMs),
        planStore: deps.planStore,
        ownRecipesDir: deps.ownRecipesDir,
        recipeInstallSandbox: deps.recipeInstallSandbox,
        skillLibrary,
        fitnessSuccessRate,
        // BROCA P1.1 (2026-06-07, ask-for-missing / Seam 5 Wiring-B): the same
        // interactiveMode/onAskVar/_askResolver wiring computed once above — armed
        // only when askIfMissing:true (else interactiveMode:false + no sinks, so the
        // shipped clear-fail is byte-identical).
        ...askWiring,
        // FORK 2026-05-30 (Upgrade 5): durable checkpointing. Auto-resume an
        // interrupted plan, or one left waiting for an answer, only when resume:true is
        // explicitly passed (no silent re-attach — the architect's policy). `resume` is
        // now part of PrefrontalKitRunParamsSchema, so the defensive cast is gone.
        resume: p.resume === true,
        // FORK 2026-05-30 (Upgrade 5): forward in-flight checkpoint heartbeats so a
        // long-polling step is observably alive in the recipe trail. Same loopback
        // callGateway + fire-and-forget pattern as onRecipeState above — a stalled
        // heartbeat never blocks or fails the run. (Wire-seam 4.)
        onCheckpoint: (ev) => {
          void callGateway({
            method: "fork.prefrontal.trailEvent",
            params: {
              kind: "checkpoint",
              label: `${p.kitRef}:step-${ev.stepIndex}`,
              message: `step ${ev.stepIndex + 1} still running (${Math.round(ev.elapsedMs / 1000)}s)`,
              sessionKey: ev.sessionKey,
              payload: {
                recipeId: p.kitRef,
                stepIndex: ev.stepIndex,
                elapsedMs: ev.elapsedMs,
              },
            },
          }).catch(() => {});
        },
        // FORK 2026-05-31: forward live recipe-state to the RECIPES panel via the
        // setRecipe broadcast RPC (same loopback callGateway pattern as
        // surfaceKitOutcome below). Fire-and-forget — observability never blocks
        // or fails the run. This is the producer half of the dull-panel fix: the
        // recipe-runner was previously silent, so the rich recipe header never had a
        // data source and the panel always fell back to "Thinking → Acting".
        onRecipeState: (state) => {
          void callGateway({
            method: "fork.prefrontal.setRecipe",
            params: {
              recipeId: state.recipeId,
              step: state.step,
              totalSteps: state.totalSteps,
              stepName: state.stepName,
              parallelismCap: state.parallelismCap,
              inFlightLabels: state.inFlightLabels,
              sessionKey: state.sessionKey,
              // BROCA visibility (2026-06-06): forward the per-turn id + the current
              // step's skill so the panel can scope + color the composition.
              turnId: state.turnId,
              skillId: state.skillId,
            },
          }).catch(() => {});
        },
        // FORK 2026-06 (Upgrade 1): recipe-ATTRIBUTION producer. recipe-runner stamps a
        // `recipe:<owner/slug>` TagStamp at run start AND at each task dispatch; we
        // forward each one to the engram trail/ingestion seam (same loopback
        // callGateway + fire-and-forget pattern as onRecipeState/onCheckpoint above).
        // The tag rides into the run's episode events so recipe-fitness.attributeRecipe()
        // can attribute the episode's outcome to this recipe at consolidation — the
        // missing producer that left empirical fitness inert. Never blocks/fails the run.
        onTag: (ev) => {
          void callGateway({
            method: "fork.prefrontal.trailEvent",
            params: {
              kind: "recipe-tag",
              label: ev.tag,
              message:
                ev.phase === "start"
                  ? `recipe attribution ${ev.tag}`
                  : `recipe attribution ${ev.tag} (step ${(ev.stepIndex ?? 0) + 1})`,
              sessionKey: ev.sessionKey,
              payload: {
                recipeTag: ev.tag,
                phase: ev.phase,
                ...(typeof ev.stepIndex === "number" ? { stepIndex: ev.stepIndex } : {}),
                // The canonical attribution tag the cerebellum reads off episode
                // events (recipe-fitness.attributeRecipe matches `recipe:` prefix).
                tags: [ev.tag],
              },
            },
          }).catch(() => {});
          // U1 fitness PRODUCER (seam A): the trail event above is observability-only
          // and never reached the engram event store — which is why empirical fitness
          // stayed inert. On run START, append ONE attribution marker into THIS
          // session's engram store so the tag rides into the run's episode and
          // recipe-fitness.attributeRecipe() can credit the episode outcome to this
          // recipe at consolidation. Once per run (start only); best-effort.
          if (ev.phase === "start") {
            stampRecipeAttribution(engramBaseDir, ev.sessionKey, ev.tag);
          }
        },
        // SS1: forward typed-output schema-mismatch re-dispatch trails to the
        // prefrontal trail (same loopback + fire-and-forget pattern as the sinks
        // above) so a validation failure + its correction attempts are observable,
        // never silent. Wire-seam for SS1's "no silent failure" guarantee.
        onTrail: (ev) => {
          void callGateway({
            method: "fork.prefrontal.trailEvent",
            params: {
              kind: ev.kind,
              label: ev.label,
              message: ev.message,
              sessionKey: ev.sessionKey,
              payload: ev.payload,
            },
          }).catch(() => {});
        },
        // SS3: skill-fitness loopback — a skill step's terminal outcome routes to
        // fork.skill.recordOutcome so the library's Laplace fitness compounds with
        // real use. Same loopback callGateway + fire-and-forget pattern as above.
        onSkillOutcome: (skillId, success) => {
          void callGateway({
            method: "fork.skill.recordOutcome",
            params: { skillId, success },
          }).catch(() => {});
        },
        // OVERSEER keep-going wire: when the overseer loop decides the run isn't
        // done, re-prompt the (possibly idle) parent session to drive Jarvis
        // onward. Same loopback callGateway + fire-and-forget pattern as the sinks
        // above — a stalled re-prompt never blocks or fails the run. The message
        // IS prefixed with the ⟦OVERSEER⟧ marker so it renders as the electric-blue
        // right-anchored Overseer bubble. This targets the run's own internal
        // session (the Tinker-UI chat), so marking it is safe and the
        // fire-and-forget contract is unchanged.
        onKeepGoing: (sessionKey, message) => {
          void callGateway({
            method: "sessions.send",
            params: { key: sessionKey, message: `⟦OVERSEER⟧ ${message}` },
          }).catch(() => {});
        },
      });

      // Surface progress/completion back into the (possibly closed) parent turn.
      // Only worth doing when the run actually produced step results.
      if (runResult.results && runResult.results.length > 0) {
        void surfaceKitOutcome(
          {
            sessionKey: p.sessionKey,
            kitRef: p.kitRef,
            ok: runResult.ok,
            results: runResult.results,
          },
          { callGateway: (args) => callGateway(args as Parameters<typeof callGateway>[0]) },
        ).catch(() => {});
      }

      return {
        ok: runResult.ok,
        planId: runResult.planId,
        errorMessage: runResult.errorMessage,
        results: runResult.results,
        returnValue: runResult.returnValue,
        note: runResult.ok ? "kit runner completed; check plan board for step results" : undefined,
      };
    },

    // SS0 (2026-06-04): run a Jarvis-authored orchestration script natively over
    // the A1 runtime (agent/parallel/pipeline/phase) — the native replacement for
    // the borrowed Claude Code Workflow tool. Same trust boundary as recipe.run:
    // Jarvis's own self-hosted gateway, a single trusted principal; the script runs
    // with Jarvis's privileges (NOT a sandbox, by design). RESTART-UNVERIFIED — the
    // production spawn path (orchestration-deps) mirrors reasoning-runtime.ts and is
    // type-clean but awaits a live-restart smoke test.
    "prefrontal.recipe.orchestrate": async (raw: unknown) => {
      if (deps.allowOrchestrationScripts !== true) {
        refuseDisabled("prefrontal.recipe.orchestrate", "orchestration.allowScripts");
      }
      const p = check<PrefrontalKitOrchestrateParams>(
        vOrchestrate,
        raw,
        "prefrontal.recipe.orchestrate",
      );
      const runtime = createProductionOrchestrationRuntime({
        callGateway,
        parentSessionKey: p.sessionKey,
        chatSessionKey: p.chatSessionKey,
        runTimeoutSeconds: p.runTimeoutSeconds,
        maxInFlight: deps.orchestrationMaxInFlight,
        onPhase: (title) => {
          void callGateway({
            method: "fork.prefrontal.setRecipe",
            params: {
              recipeId: p.label ?? "orchestrate",
              stepName: title,
              sessionKey: p.sessionKey,
            },
          }).catch(() => {});
        },
      });
      const logs: string[] = [];
      const result = await runOrchestrationScript(runtime, p.script, p.args, (message) => {
        logs.push(message);
        void callGateway({
          method: "fork.prefrontal.trailEvent",
          params: { kind: "orchestrate-log", message, sessionKey: p.sessionKey },
        }).catch(() => {});
      });
      return { ok: true, result, logs };
    },

    // FORK 2026-05-29: compose a recipe on the fly. Validates the spec, builds a
    // kit/1.0 doc, and writes it to the own-kits dir so the turn-start matcher
    // picks it up immediately. This is the NO-MATCH escape hatch — Jarvis turns a
    // recipe gap into a reusable recipe in one call.
    // SS3 (2026-06-04): mechanically compose a recipe from stdlib skills. Search the
    // skill library for `query`, emit ONE `invoke skill:` step per hit in rank order,
    // then validate + persist as an authored recipe (buildRecipeMd stamps
    // authoredBy: jarvis-* so the authorship guard allows it). Deterministic +
    // testable with a stubbed fork.skill.search; LLM-override is a later additive (O3).
    "prefrontal.recipe.compose": async (raw: unknown) => {
      const p = check<PrefrontalKitComposeParams>(vCompose, raw, "prefrontal.recipe.compose");
      const k = p.k ?? 4;
      // Loopback re-negotiates scopes (does NOT inherit) — fork.skill.* default-deny
      // to admin, so pass operator.admin (single trusted principal, same as spawn).
      const hits = await callGateway<{ skills?: Array<{ skillId: string; name?: string }> }>({
        method: "fork.skill.search",
        params: { query: p.query, k },
        scopes: ["operator.admin"],
      });
      const skills = (hits?.skills ?? []).slice(0, k);
      if (skills.length === 0) {
        return { ok: false, note: `compose: no matching skills for "${p.query}"` };
      }
      // A query is often a whole message, and a recipe has one line for each of these.
      const query = oneLine(p.query);
      const spec: RecipeSpec = {
        slug: await slugToCompose(p.query),
        title: `composed: ${query}`.slice(0, 120),
        summary: `Auto-composed from ${skills.length} stdlib skill(s) for: ${query}`,
        tags: ["composed", ...p.query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 4)],
        steps: skills.map((s) => ({
          title: oneLine(s.name ?? s.skillId),
          invokeSkill: s.skillId,
          body: `Apply skill ${s.skillId} to the task.`,
        })),
      };
      const v = validateRecipeSpec(spec);
      if (!v.ok) {
        return { ok: false, note: `compose: invalid spec: ${v.errors.join("; ")}` };
      }
      let r: { slug: string; path: string; replaced: boolean };
      try {
        // overwrite:true — a re-compose of the same query updates its own authored
        // recipe (never clobbers a hand-curated kit; the guard enforces that).
        r = await persistKitSpec(spec, deps.ownRecipesDir, true);
      } catch (err) {
        return {
          ok: false,
          note: `compose: persist failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      // SS3 (O2): snapshot the composed recipe with lineage in the FRONTMATTER (the
      // never-delete archive = reversibility + provenance). Best-effort.
      try {
        await snapshotKit(
          deps.ownRecipesDir,
          r.slug,
          buildRecipeMd(spec),
          new Date().toISOString(),
          {
            composedFrom: "compose",
            sourceQuery: p.query,
            composedSkills: skills.map((s) => s.skillId),
          },
        );
      } catch {
        // snapshot is provenance, never blocks the compose result
      }
      return {
        ok: true,
        slug: r.slug,
        kitRef: `globalcaos/${r.slug}`,
        composedSkills: skills.map((s) => s.skillId),
      };
    },

    "prefrontal.recipe.author": async (raw: unknown) => {
      const p = check<PrefrontalKitAuthorParams>(vAuthor, raw, "prefrontal.recipe.author");
      const steps = p.steps.map((step) => ({ ...step, body: newStepText(step.body) }));
      const spec = { ...p, steps } as unknown as RecipeSpec;
      // Guarded write (validate + authorship-guard + persist) lives in persistKitSpec.
      let r: { slug: string; path: string; replaced: boolean };
      try {
        r = await persistKitSpec(spec, deps.ownRecipesDir, p.overwrite === true);
      } catch (err) {
        throw new Error(
          `prefrontal.kit.author: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return {
        ok: true,
        slug: r.slug,
        kitRef: `globalcaos/${r.slug}`,
        path: r.path,
        stepCount: spec.steps.length,
        replaced: r.replaced,
        note: r.replaced
          ? `overwrote existing kit "${r.slug}"`
          : `authored new kit "${r.slug}" — matchable on the next turn`,
      };
    },

    // FORK 2026-10-06 (Broca retrieval v2, phase D): lift ONE numbered step of a recipe into a recipe of its own and leave
    // `uses: <slug>` where it was (recipe-extract.ts says what it proves, what it refuses and how a failure is rolled
    // back). The parent is found in the overlay (`~/.openclaw/recipes`) first, then the shipped dir, as the runner reads
    // them; the new recipe is created beside it. A refusal is a typed result carrying every reason, with nothing written.
    "prefrontal.recipe.extract": async (raw: unknown) => {
      const p = (raw ?? {}) as Record<string, unknown>;
      for (const k of ["from", "section", "slug", "title"] as const) {
        if (typeof p[k] !== "string" || !(p[k] as string).trim()) {
          throw new Error(`prefrontal.recipe.extract: ${k} (non-empty string) required`);
        }
      }
      const r = await extractSection(
        [resolveRecipeOverlayDir(), deps.ownRecipesDir],
        {
          from: (p.from as string).trim(),
          section: (p.section as string).trim(),
          slug: (p.slug as string).trim(),
          title: oneLine(p.title as string),
        },
        {},
      );
      if (!r.ok) return { ok: false, refused: r.refused };
      invalidateRecipeIndexCache(); // the matcher sees the new recipe on the next turn
      return {
        ...r,
        note: `lifted step ${r.step} ("${r.stepTitle}") of ${p.from as string} into ${r.kitRef}; the parent now has uses: ${r.slug} there. Previous text archived at ${r.archive}`,
      };
    },

    // FORK 2026-05-31: J5 self-apply — apply ONE autoPromotable recipe-evolution proposal.
    // Snapshot the current recipe (rollback net) → LLM rewrites it applying the op+intent →
    // validate → guarded write (persistKitSpec, which refuses hand-curated kits). Gated by
    // RECIPE_AUTOAPPLY_ENABLED; never throws into the caller (returns a typed result).
    "prefrontal.recipe.applyProposal": async (raw: unknown) => {
      const p = (raw ?? {}) as {
        recipeId?: unknown;
        op?: unknown;
        intent?: unknown;
        rationale?: unknown;
      };
      if (typeof p.recipeId !== "string" || !p.recipeId.trim()) {
        throw new Error("prefrontal.recipe.applyProposal: recipeId (non-empty string) required");
      }
      if (!isApplyEnabled()) {
        return { ok: true, applied: false, reason: "disabled" };
      }
      const input: ApplyProposalInput = {
        recipeId: p.recipeId,
        op: typeof p.op === "string" ? p.op : "tighten_criteria",
        intent: typeof p.intent === "string" ? p.intent : "",
        rationale: typeof p.rationale === "string" ? p.rationale : "",
      };
      const result = await rewriteOwnRecipe(input, {
        rewrite: (currentText, op, intent) =>
          spawnRecipeRewrite(buildRewritePrompt(currentText, op, intent)),
      });
      // FORK 2026-05-31: surface the autonomous recipe rewrite in the RECIPES
      // panel decision trail (apply on success, reject on any skip reason), so the
      // unsupervised self-edit loop is legible instead of RPC-only. Fire-and-forget
      // via the trailEvent RPC; never blocks or fails the proposal.
      try {
        void callGateway({
          method: "fork.prefrontal.trailEvent",
          params: result.applied
            ? {
                kind: "recipe-apply",
                label: result.recipeId,
                message: `rewrote ${result.recipeId} (${input.op})`,
                payload: {
                  recipeId: result.recipeId,
                  applied: true,
                  op: input.op,
                  ...(result.archivePath ? { archivePath: result.archivePath } : {}),
                },
              }
            : {
                kind: "recipe-reject",
                label: result.recipeId,
                message: `declined ${result.recipeId} rewrite — ${result.reason}`,
                payload: {
                  recipeId: result.recipeId,
                  applied: false,
                  reason: result.reason,
                },
              },
        }).catch(() => {});
      } catch {}
      return { ok: true, ...result };
    },

    // SS4 (2026-06-06): the self-sharpening RPC. Read this recipe's LIVE plan archive
    // → per-step struggle → propose a rewrite_step_text per struggling step → apply
    // each ONLY when RECIPE_AUTOAPPLY_ENABLED (proposes-only by default). Mirrors
    // applyProposal: snapshot-reversible, authorship-guarded, validate-or-skip;
    // patch version bump. Never throws into the caller.
    "prefrontal.recipe.optimize": async (raw: unknown) => {
      const p = (raw ?? {}) as { kitRef?: unknown };
      if (typeof p.kitRef !== "string" || !p.kitRef.trim()) {
        throw new Error("prefrontal.recipe.optimize: kitRef (non-empty string) required");
      }
      const kitRef = p.kitRef.trim();
      const slug = kitRef.includes("/") ? kitRef.split("/")[1] : kitRef;
      const current = await readOwnRecipe(slug);
      const major = Number.parseInt(
        readFrontmatterField(current?.text ?? "", "version") ?? "1",
        10,
      );

      const result = await optimizeRecipe(kitRef, {
        // Read the plan archive for THIS recipe: scan archive/<date>/*.md under the
        // plan-store root, parse each, keep those whose frontmatter kitRef matches.
        readArchivedPlans: async () => {
          if (!deps.planStore) return [];
          const plans: import("openclaw/plugin-sdk/fork-prefrontal-schema").Plan[] = [];
          const archiveRoot = path.join(deps.planStore.rootDirPublic(), "archive");
          let dateDirs: string[] = [];
          try {
            dateDirs = await fs.readdir(archiveRoot);
          } catch {
            return [];
          }
          for (const date of dateDirs) {
            let files: string[] = [];
            try {
              files = await fs.readdir(path.join(archiveRoot, date));
            } catch {
              continue;
            }
            for (const f of files) {
              if (!f.endsWith(".md")) continue;
              try {
                const text = await fs.readFile(path.join(archiveRoot, date, f), "utf-8");
                const plan = parsePlanMd(text);
                if (plan.kitRef === kitRef) plans.push(plan);
              } catch {
                // skip an unreadable / malformed archive file
              }
            }
          }
          return plans;
        },
        baseVersion: Number.isFinite(major) ? major : 1,
        stepTitles: current
          ? parseKitStepsAndParallelism(current.text).steps.map((step) => step.title)
          : undefined,
        applyProposal: (input) =>
          rewriteOwnRecipe(input, {
            rewrite: async () => undefined, // unused on the step path
            rewriteStep: (stepBody, stepTitle, dominantKind, message) =>
              spawnRecipeRewrite(
                buildStepRewritePrompt(stepBody, stepTitle, dominantKind, message),
              ),
          }),
      });

      // Surface the optimize pass in the RECIPES panel decision trail (best-effort).
      try {
        void callGateway({
          method: "fork.prefrontal.trailEvent",
          params: {
            kind: result.applied.length > 0 ? "recipe-optimize" : "recipe-optimize-proposed",
            label: kitRef,
            message:
              result.applied.length > 0
                ? `sharpened ${result.applied.filter((a) => a.applied).length} step(s) of ${kitRef}`
                : `proposed ${result.proposed.length} step rewrite(s) for ${kitRef} (apply OFF)`,
            payload: {
              kitRef,
              proposed: result.proposed.length,
              applied: result.applied.filter((a) => a.applied).length,
              strugglingStepIndexes: result.struggleBefore.strugglingStepIndexes,
            },
          },
        }).catch(() => {});
      } catch {}

      return { ok: true, ...result };
    },

    // FORK 2026-05-29: LLM-free best-fit lookup. Returns ranked local-catalog
    // candidates + a confidence so the caller can decide use-vs-author.
    "prefrontal.recipe.match": async (raw: unknown) => {
      const p = check<PrefrontalKitMatchParams>(vMatch, raw, "prefrontal.recipe.match");
      // FORK 2026-06-01 (U11): include installed recipes in the match catalog.
      const index = await loadRecipeIndex(
        deps.ownRecipesDir,
        recipeIndexExtraDirs(deps.recipeInstallSandbox),
      );
      // FORK 2026-06 (U1) + 2026-06-01 (U12): fold empirical-fitness + marketplace-
      // rating into the score so recipe.match returns the same proven/popular-aware
      // ranking the turn-start seed uses (single scoring policy across both seams).
      const { matches, confidence } = matchRecipesDetailed(p.prompt, index, {
        max: p.limit ?? 5,
        ...buildMatchSignals(),
      });
      return {
        confidence,
        catalogSize: index.length,
        recommendAuthor: matches.length === 0,
        matches: matches.map((m) => ({
          kitRef: recipeRef(m.entry),
          slug: m.entry.slug,
          title: m.entry.title,
          summary: m.entry.summary,
          score: m.score,
          composes: m.entry.composes,
        })),
      };
    },
  } as const;
}
