import { describe, expect, it } from "vitest";
import { authorizeGatewayMethod } from "./server-methods.js";

// 2026-12-11, Goku: a hive-door team member connects with read+write scopes. Their model picker
// got an empty list (config.models was admin-only) and their picks never stuck (sessions.patch
// was admin-only). These cases pin the narrow opening and everything that must stay shut.
const client = (scopes: string[]) =>
  ({ connect: { role: "operator", scopes } }) as unknown as Parameters<
    typeof authorizeGatewayMethod
  >[1];
const team = client(["operator.read", "operator.write"]);

describe("authorizeGatewayMethod: the model picker of a read+write operator", () => {
  it("lists the models", () => {
    expect(authorizeGatewayMethod("config.models", team)).toBeNull();
    expect(authorizeGatewayMethod("config.models", client(["operator.read"]))).toBeNull();
  });

  it("stores a model-only or effort-only pick", () => {
    expect(authorizeGatewayMethod("sessions.patch", team, { key: "k", model: "m" })).toBeNull();
    expect(authorizeGatewayMethod("sessions.patch", team, { key: "k", model: null })).toBeNull();
    expect(
      authorizeGatewayMethod("sessions.patch", team, { key: "k", model: "m", paidModelOk: true }),
    ).toBeNull();
    expect(
      authorizeGatewayMethod("sessions.patch", team, { key: "k", thinkingLevel: "high" }),
    ).toBeNull();
  });

  it("keeps every other patch admin-only", () => {
    for (const params of [
      { key: "k", label: "x" },
      { key: "k", model: "m", execHost: "gateway" },
      { key: "k", model: "m", thinkingLevel: "high" },
      { key: "k" },
      undefined,
    ]) {
      expect(authorizeGatewayMethod("sessions.patch", team, params)?.message).toBe(
        "missing scope: operator.admin",
      );
    }
  });

  it("needs the write scope for a pick", () => {
    expect(
      authorizeGatewayMethod("sessions.patch", client(["operator.read"]), { key: "k", model: "m" })
        ?.message,
    ).toBe("missing scope: operator.admin");
  });

  it("leaves other config.* methods admin-only", () => {
    expect(authorizeGatewayMethod("config.apply", team)?.message).toBe(
      "missing scope: operator.admin",
    );
  });
});
