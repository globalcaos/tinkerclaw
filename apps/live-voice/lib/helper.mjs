// "Fast Luna": the progress of ONE worker, read from its last answers and told in two spoken sentences.
// It runs behind the talk turn; its answer waits in the session's pending queue until the page has a silence.

const HEAD = 1_500;
const TAIL = 6_000;

/** The CLI's read output kept short: its card-step lines (top) and the newest answers (bottom). */
export function clipRead(text) {
  const s = String(text ?? "");
  if (s.length <= HEAD + TAIL) return s;
  return `${s.slice(0, HEAD)}\n…\n${s.slice(-TAIL)}`;
}

/**
 * Resolves the sentence to speak. `run` is lib/cli.mjs runTicket, `ask(text)` is a one-shot Luna call with
 * HELPER_INSTRUCTIONS. Never rejects: a failure becomes a spoken line saying so.
 */
export async function progressReport({ ticket, root, lang = "en", run, ask }) {
  const es = lang === "es";
  try {
    const r = await run(["read", ticket.key, "4"], root);
    if (r.code !== 0) throw new Error(`read exit ${r.code}`);
    const say = await ask(
      `Worker: ${ticket.title}. Answer in ${es ? "Spanish" : "English"}.\n\nIts latest answers:\n${clipRead(r.stdout)}`,
    );
    const t = String(say ?? "")
      .replace(/`/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!t) throw new Error("empty helper answer");
    return t.length > 500 ? `${t.slice(0, 499)}…` : t;
  } catch (err) {
    console.error("[live-voice] progress helper failed", err);
    return es
      ? `No he podido leer ${ticket.title}, señor.`
      : `I could not read ${ticket.title}, sir.`;
  }
}
