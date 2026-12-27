import { afterEach, describe, expect, it } from "vitest";
import {
  FRACTAL_ARC_MARKER,
  RUN_INDEX_CAP,
  carriesSubjectArc,
  clearRunWorkerIndex,
  forkParentRunId,
  forkSourceFor,
  noteRunSession,
  noteRunWorker,
} from "./fork-parent.js";

const sessions: Record<string, string> = { "tinker-sp-chat": "cli-chat-1" };
const claudeSessionOf = (key: string) => sessions[key];

afterEach(() => clearRunWorkerIndex());

describe("forkParentRunId", () => {
  it("names the run a Fractal run reflects on, and nothing else", () => {
    expect(forkParentRunId("fractal-abc")).toBe("abc");
    expect(forkParentRunId("abc")).toBeNull();
    expect(forkParentRunId("fractal-")).toBeNull();
    expect(forkParentRunId(undefined)).toBeNull();
  });
});

describe("forkSourceFor", () => {
  it("forks the CLI session that served the parent run, for a fresh Fractal session", () => {
    noteRunWorker("abc", "tinker-sp-chat");
    expect(
      forkSourceFor({ runId: "fractal-abc", hasOwnConversation: false, claudeSessionOf }),
    ).toEqual({
      parentRunId: "abc",
      parentWorkerKey: "tinker-sp-chat",
      resumeSessionId: "cli-chat-1",
    });
  });

  it("keeps a session that already has a conversation on it (the 2026-10-08 same-session turn)", () => {
    noteRunWorker("abc", "tinker-sp-chat");
    expect(
      forkSourceFor({ runId: "fractal-abc", hasOwnConversation: true, claudeSessionOf }),
    ).toBeNull();
  });

  it("starts fresh when the parent run is unknown or its worker never got a CLI session", () => {
    expect(
      forkSourceFor({ runId: "fractal-abc", hasOwnConversation: false, claudeSessionOf }),
    ).toBeNull();
    noteRunWorker("xyz", "tinker-sp-unborn");
    expect(
      forkSourceFor({ runId: "fractal-xyz", hasOwnConversation: false, claudeSessionOf }),
    ).toBeNull();
  });

  it("never forks an ordinary run", () => {
    noteRunWorker("abc", "tinker-sp-chat");
    expect(forkSourceFor({ runId: "abc", hasOwnConversation: false, claudeSessionOf })).toBeNull();
  });
});

// FORK 2026-12-22 (bug id fork-of-a-rewound-chat): a Fractal run can wait for minutes, and until it starts the chat can
// be bound to another CLI session: Rewind and EVICT write a copy, /clear starts an empty one.
describe("a chat that moved to another CLI session before the Fractal run started", () => {
  const forkOf = (runId: string, boundNow: string) =>
    forkSourceFor({
      runId: `fractal-${runId}`,
      hasOwnConversation: false,
      claudeSessionOf: () => boundNow,
    })?.resumeSessionId;

  it("still gives the conversation the parent run ended in", () => {
    noteRunWorker("abc", "tinker-sp-chat");
    noteRunSession("abc", "cli-chat-1");
    expect(forkOf("abc", "cli-chat-rewound")).toBe("cli-chat-1");
  });

  it("gives each run its own one, also when a later run of the chat ended in the new session", () => {
    noteRunWorker("abc", "tinker-sp-chat");
    noteRunSession("abc", "cli-chat-1");
    noteRunWorker("def", "tinker-sp-chat");
    noteRunSession("def", "cli-chat-rewound");
    expect(forkOf("abc", "cli-chat-rewound")).toBe("cli-chat-1");
    expect(forkOf("def", "cli-chat-rewound")).toBe("cli-chat-rewound");
  });

  it("goes by the chat when the run's own session was not recorded", () => {
    noteRunWorker("abc", "tinker-sp-chat");
    noteRunSession("abc", undefined);
    noteRunSession(undefined, "cli-chat-1");
    noteRunSession("never-started", "cli-chat-1");
    expect(forkOf("abc", "cli-chat-now")).toBe("cli-chat-now");
    expect(forkOf("never-started", "cli-chat-now")).toBeUndefined();
  });
});

describe("noteRunWorker", () => {
  it("forgets the oldest run past the cap", () => {
    for (let i = 0; i <= RUN_INDEX_CAP; i++) {
      noteRunWorker(`run-${i}`, "tinker-sp-chat");
    }
    const source = (runId: string) =>
      forkSourceFor({ runId: `fractal-${runId}`, hasOwnConversation: false, claudeSessionOf });
    expect(source("run-0")).toBeNull();
    expect(source(`run-${RUN_INDEX_CAP}`)?.resumeSessionId).toBe("cli-chat-1");
  });
});

// FORK 2026-12-17 (mega-chat subjects): a root's reflection starts fresh on its subject's arc, never as a fork of the
// root's CLI conversation, which carries every subject.
describe("a mega-chat root's subject arc", () => {
  const arcPrompt = `⟦AGENT:🌿 Fractal · prompt 3⟧ ${FRACTAL_ARC_MARKER} Subject t-aaaa1 just got its final answer`;

  it("matches tinker-ui's marker", () => {
    expect(FRACTAL_ARC_MARKER).toBe("⟦fractal-arc⟧");
  });

  it("is found on the line of the Fractal tag, also after context a hook put first", () => {
    expect(carriesSubjectArc(`${arcPrompt}\n\nbody`)).toBe(true);
    expect(carriesSubjectArc(`[Thu 2026-12-17 22:49 GMT+1]\n<ctx/>\n${arcPrompt}`)).toBe(true);
  });

  it("is not a marker quoted away from the tag, nor an ordinary Fractal prompt", () => {
    expect(
      carriesSubjectArc(
        `⟦AGENT:🌿 Fractal⟧ The turn above is finished.\nhe typed ${FRACTAL_ARC_MARKER}`,
      ),
    ).toBe(false);
    expect(carriesSubjectArc("⟦AGENT:🌿 Fractal⟧ The turn above is finished.")).toBe(false);
    expect(carriesSubjectArc(undefined)).toBe(false);
  });

  it("starts fresh even when the parent run's CLI session is known", () => {
    noteRunWorker("abc", "tinker-sp-chat");
    expect(
      forkSourceFor({
        runId: "fractal-abc",
        hasOwnConversation: false,
        subjectArc: true,
        claudeSessionOf,
      }),
    ).toBeNull();
    // The same run without the arc forks, as before.
    expect(
      forkSourceFor({ runId: "fractal-abc", hasOwnConversation: false, claudeSessionOf })
        ?.resumeSessionId,
    ).toBe("cli-chat-1");
  });
});
