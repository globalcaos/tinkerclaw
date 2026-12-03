/**
 * FORK 2026-11-20 — `credentials.githubToken` accepts a SecretRef.
 *
 * The gateway resolves SecretRefs into the runtime config snapshot before the
 * plugin registers (core test: src/secrets/runtime-plugin-config-secret-inputs.test.ts
 * covers the env and file providers for this path). These specs pin what the
 * plugin does with each shape it can receive: a plaintext token, a token the
 * gateway already resolved, nothing at all, and a ref object that did not
 * resolve, which must fail closed and name the ref without falling back to
 * anonymous calls.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveControlPanelConfig } from "../paths.js";
import {
  configurePollerCredentials,
  githubToken,
  PollerNotConfiguredError,
} from "./credentials.js";
import { githubTrafficDaily } from "./github-traffic.js";

function useCredentials(
  credentials: Parameters<typeof resolveControlPanelConfig>[0]["credentials"],
) {
  configurePollerCredentials(resolveControlPanelConfig({ credentials }).credentials);
}

afterEach(() => {
  configurePollerCredentials({});
  vi.unstubAllGlobals();
});

describe("githubToken credential", () => {
  it("keeps a plaintext token working", () => {
    useCredentials({ githubToken: "plain-test-token" });
    expect(githubToken()).toBe("plain-test-token");
  });

  it("uses the value the gateway resolved from an env ref", () => {
    // After activation the snapshot holds the string where the ref was.
    useCredentials({ githubToken: "resolved-from-env" });
    expect(githubToken()).toBe("resolved-from-env");
  });

  it("returns nothing when no token is configured, so the poller keeps its own message", async () => {
    useCredentials(undefined);
    expect(githubToken()).toBeUndefined();
    const run = githubTrafficDaily("views:example-owner/example-repo");
    await expect(run).rejects.toBeInstanceOf(PollerNotConfiguredError);
    await expect(run).rejects.toThrow(/needs a GitHub token/);
  });

  it.each([
    {
      kind: "env",
      ref: { source: "env" as const, provider: "default", id: "PULSE_GITHUB_TOKEN" },
      label: "env:default:PULSE_GITHUB_TOKEN",
    },
    {
      kind: "file",
      ref: { source: "file" as const, provider: "pulse", id: "/github/token" },
      label: "file:pulse:/github/token",
    },
  ])("fails closed on an unresolved $kind ref and names it", async ({ ref, label }) => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    useCredentials({ githubToken: ref });

    expect(() => githubToken()).toThrow(label);
    expect(() => githubToken()).toThrow(/did not resolve/);

    const run = githubTrafficDaily("views:example-owner/example-repo");
    await expect(run).rejects.toThrow(label);
    // A real failure, not the quiet "not configured" skip, and no request made.
    await expect(run).rejects.not.toBeInstanceOf(PollerNotConfiguredError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
