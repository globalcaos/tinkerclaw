// Child process for store-layout.processes.test.ts. Runs the real store code against a store
// file shared with other processes. Usage (through the tsx loader):
//   writer <storePath> <writerId> <rounds>   increments its own counter, appends to a shared
//                                            entry, and moves its own entry between files
//   migrate <storePath>                      one no-op save (converts a single-file store)
import { saveSessionStore, updateSessionStore } from "./store.js";
import type { SessionEntry } from "./types.js";

const [mode, storePath, writerId, roundsRaw] = process.argv.slice(2);
if (!mode || !storePath) {
  throw new Error("usage: <mode> <storePath> [writerId] [rounds]");
}

const DAY_MS = 24 * 60 * 60 * 1000;

if (mode === "migrate") {
  await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
  process.stdout.write("migrated\n");
} else if (mode === "writer") {
  const id = writerId ?? "w";
  const rounds = Number(roundsRaw ?? "20");
  const ownKey = `agent:main:tinker:writer-${id}`;
  for (let round = 1; round <= rounds; round += 1) {
    await updateSessionStore(
      storePath,
      (store) => {
        const own =
          store[ownKey] ?? ({ sessionId: `s-${id}`, updatedAt: Date.now() } as SessionEntry);
        const count = Number(own.label ?? "0") + 1;
        own.label = String(count);
        // Odd rounds park the entry in the cold file (marked deleted), even rounds bring it back.
        if (round % 2 === 1) {
          own.updatedAt = Date.now() - 40 * DAY_MS;
          own.deletedAt = Date.now() - 39 * DAY_MS;
        } else {
          own.updatedAt = Date.now();
          delete own.deletedAt;
        }
        store[ownKey] = own;
        const shared = store["agent:main:tinker:shared"];
        if (shared) {
          shared.subject = `${shared.subject ?? ""}${id}${round},`;
          shared.updatedAt = Date.now();
        }
      },
      { skipMaintenance: true },
    );
  }
  process.stdout.write("done\n");
} else if (mode === "seed") {
  await saveSessionStore(
    storePath,
    { "agent:main:tinker:shared": { sessionId: "shared", updatedAt: Date.now(), subject: "" } },
    { skipMaintenance: true },
  );
} else {
  throw new Error(`unknown mode ${mode}`);
}
