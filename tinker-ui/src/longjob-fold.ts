/**
 * FORK 2026-12-25 (overtaken longjob tries) — a failed longjob wake ("❌ Apply comments — exit 75 after 1s")
 * that a LATER success of the same job ("✅ Apply comments — finished in 59s") follows in the same chat is
 * overtaken: it is not drawn as its own row, and the success row carries a quiet "N earlier tries failed" fold
 * listing the folded headlines. Folded, never deleted.
 *
 * Rules:
 *  - a ❌ row is overtaken only by a ✅ row with the same job title that comes AFTER it;
 *  - a ❌ with no later ✅ of the same title stays a row (a failure is never lost);
 *  - a ❌ after a ✅ is not overtaken by that earlier ✅.
 * The job title is the headline text after the ❌/✅ mark, up to " — ".
 */

/** `key` = what the job worked on (the task's "[tag] …" line, clock times removed). Rows fold only when title AND key
 * match, so a success on one file never hides a failure on another; a row with a null key never folds. */
export type LongjobRow = { idx: number; headline: string; key?: string | null };

/** The fold key of a wake body: its first "[tag] …" sentence with clock times removed, or null when it has none. */
export function longjobTaskKey(body: string): string | null {
  const m = /\[[a-z0-9][a-z0-9-]*\](?:[^.\n]|\.(?=\S))*/iu.exec(body);
  if (!m) {
    return null;
  }
  return m[0]
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export type LongjobFold = {
  /** idx of every ❌ row a later ✅ of the same job overtook. */
  overtaken: Set<number>;
  /** idx of a ✅ row → the headlines of the ❌ rows it overtook, oldest first. */
  foldedInto: Map<number, string[]>;
};

const STATUS_RE = /^([✅❌])️?\s+(.*)$/u;

/** The status mark and job title of a longjob headline; null for any other status (⚠, ⏹) or shape. */
export function longjobStatusTitle(
  headline: string,
): { status: "ok" | "fail"; title: string } | null {
  const m = STATUS_RE.exec(headline.trim());
  if (!m) {
    return null;
  }
  const cut = m[2].indexOf(" — ");
  const title = (cut >= 0 ? m[2].slice(0, cut) : m[2]).trim();
  if (!title) {
    return null;
  }
  return { status: m[1] === "✅" ? "ok" : "fail", title };
}

export function foldOvertakenLongjobs(rows: readonly LongjobRow[]): LongjobFold {
  const overtaken = new Set<number>();
  const foldedInto = new Map<number, string[]>();
  const pending = new Map<string, LongjobRow[]>();
  for (const row of rows) {
    const st = longjobStatusTitle(row.headline);
    if (!st || row.key === null) {
      continue;
    }
    const k = `${st.title}\u0000${row.key ?? ""}`;
    if (st.status === "fail") {
      const list = pending.get(k) ?? [];
      list.push(row);
      pending.set(k, list);
      continue;
    }
    const failed = pending.get(k);
    if (failed && failed.length > 0) {
      for (const f of failed) {
        overtaken.add(f.idx);
      }
      foldedInto.set(
        row.idx,
        failed.map((f) => f.headline),
      );
    }
    pending.delete(k);
  }
  return { overtaken, foldedInto };
}
