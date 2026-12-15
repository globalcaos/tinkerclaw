import { describe, expect, it, vi } from "vitest";
import { createRoleShadowConsumer, roleShadowRow } from "../src/role-shadow-record.js";

// FORK 2026-12-13 — the role policy's shadow event becomes one fresh point of kind role-shadow.
const event = (data: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  runId: "run-7",
  seq: 3,
  stream: "thalamus-role",
  sessionKey: "agent:main:tinker:ticket",
  data: { phase: "role-shadow", ...data },
  ...over,
});

describe("role-shadow record", () => {
  it("one event → one row with both picks, acted only when enforce applied", () => {
    const row = roleShadowRow(
      event({
        mode: "shadow",
        site: "chat",
        role: "worker",
        roleReason: "ticket or chain master: durable owner of an objective",
        reason: "worker pair",
        policy: { model: "claude-code/claude-opus-5-5", effort: "medium" },
        live: { model: "openai-codex/gpt-6.3-astra", effort: "high", effortStage: "pre-directive" },
        same: { model: false, effort: null },
        pinned: false,
        keepLive: false,
        applied: false,
        appliedModel: false,
        appliedEffort: null,
        axes: {
          complexity: "medium",
          verifiability: "partial",
          effortWhy: "medium complexity x partial check",
        },
        delegation: { best: "alone" },
        objective: { ticketKey: "agent:main:tinker:ticket", via: "ticket", createdAt: 2_000 },
        shadowSince: 1_000,
        t: 5,
      }),
    );
    expect(row).toEqual({
      id: "role-shadow:chat:run-7",
      session: "agent:main:tinker:ticket",
      runId: "run-7",
      kind: "role-shadow",
      acted: false,
      reason: "worker pair",
      model: "claude-code/claude-opus-5-5",
      family: "anthropic",
      detail: {
        mode: "shadow",
        site: "chat",
        role: "worker",
        roleReason: "ticket or chain master: durable owner of an objective",
        policy: { model: "claude-code/claude-opus-5-5", effort: "medium" },
        live: { model: "openai-codex/gpt-6.3-astra", effort: "high", effortStage: "pre-directive" },
        same: { model: false, effort: null },
        pinned: false,
        keepLive: false,
        appliedModel: false,
        appliedEffort: null,
        axes: {
          complexity: "medium",
          verifiability: "partial",
          effortWhy: "medium complexity x partial check",
        },
        delegation: { options: [], best: "alone", provenance: null },
        objective: { ticketKey: "agent:main:tinker:ticket", via: "ticket", createdAt: 2_000 },
        shadowSince: 1_000,
        spawnDepth: null,
      },
    });
    expect(roleShadowRow(event({ applied: true }))?.acted).toBe(true);
  });

  it("unknown fields stay null and extra fields never reach the row", () => {
    const row = roleShadowRow(event({ prompt: "secret task text", policy: { model: null } }));
    expect(JSON.stringify(row)).not.toContain("secret task text");
    expect(row?.detail).toMatchObject({
      role: null,
      policy: { model: null, effort: null },
      same: { model: null, effort: null },
      delegation: null,
    });
    expect(row?.model).toBeUndefined();
  });

  it("10: delegation and every nested object are projected field by field", () => {
    const row = roleShadowRow(
      event({
        delegation: {
          options: [
            { kind: "alone", cost: 10, note: "SECRET-NESTED-1" },
            { kind: "delegate", cost: null },
            { kind: "made-up", cost: 3 },
          ],
          best: "alone",
          provenance: {
            coldStart: "observed",
            unitTokens: "estimated",
            brief: "estimated",
            verify: "estimated",
            rework: "estimated",
            leak: "SECRET-NESTED-2",
          },
          leak: "SECRET-NESTED-3",
        },
        policy: { model: "m", effort: "e", why: "SECRET-NESTED-4" },
        axes: { complexity: "low", extra: "SECRET-NESTED-5" },
        objective: { ticketKey: "k", via: "ticket", createdAt: 1, title: "SECRET-NESTED-6" },
      }),
    );
    expect(JSON.stringify(row)).not.toMatch(/SECRET-NESTED/);
    expect(row?.detail.delegation).toEqual({
      options: [
        { kind: "alone", cost: 10 },
        { kind: "delegate", cost: null },
      ],
      best: "alone",
      provenance: {
        coldStart: "observed",
        unitTokens: "estimated",
        brief: "estimated",
        verify: "estimated",
        rework: "estimated",
      },
    });
  });

  it("B3: the row key is the real run id and site, so a restart cannot overwrite another turn's row", () => {
    const a = roleShadowRow(event({ site: "chat" }, { seq: 1 }));
    const b = roleShadowRow(event({ site: "chat" }, { seq: 1, runId: "run-8" }));
    const replay = roleShadowRow(event({ site: "chat" }, { seq: 9 }));
    expect(a?.id).toBe("role-shadow:chat:run-7");
    expect(b?.id).not.toBe(a?.id);
    expect(replay?.id).toBe(a?.id);
  });

  it("ignores every other stream and phase", () => {
    const record = vi.fn();
    const consume = createRoleShadowConsumer({ record });
    consume(event({}, { stream: "thalamus" }));
    consume(event({ phase: "decision" }));
    consume({ runId: "r", stream: "lifecycle", data: { phase: "end" } });
    expect(record).not.toHaveBeenCalled();
    consume(event({ reason: "slave pair" }));
    expect(record).toHaveBeenCalledTimes(1);
  });
});
