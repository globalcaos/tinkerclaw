import { describe, expect, it } from "vitest";
import { isKeeperGeminiBaseUrl, keeperGeminiRoot } from "./keeper-base.js";
import { resolveGoogleGeneratedVideoDownloadUrl } from "./video-generation-provider.js";

// Secret Keeper turn 11: the one extra origin, and nothing near it.
const KEEPER = "http://127.0.0.1:18921/gemini/v1beta";
const GOOGLE_URI = "https://generativelanguage.googleapis.com/v1beta/files/abc:download?alt=media";

describe("isKeeperGeminiBaseUrl", () => {
  it("accepts the keeper's proxy, with or without the API version", () => {
    expect(isKeeperGeminiBaseUrl(KEEPER)).toBe(true);
    expect(isKeeperGeminiBaseUrl("http://127.0.0.1:18921/gemini")).toBe(true);
    expect(keeperGeminiRoot(KEEPER)).toBe("http://127.0.0.1:18921/gemini");
  });

  it.each([
    ["another service on the keeper", "http://127.0.0.1:18921/openai/v1beta"],
    ["a name that only starts like it", "http://127.0.0.1:18921/geminix/v1beta"],
    ["localhost", "http://localhost:18921/gemini/v1beta"],
    ["another loopback address", "http://127.0.0.2:18921/gemini/v1beta"],
    ["IPv6 loopback", "http://[::1]:18921/gemini/v1beta"],
    ["no port", "http://127.0.0.1/gemini/v1beta"],
    ["https on loopback", "https://127.0.0.1:18921/gemini/v1beta"],
    ["user info", "http://u:p@127.0.0.1:18921/gemini/v1beta"],
    ["a query", "http://127.0.0.1:18921/gemini/v1beta?x=1"],
    ["a private address", "http://10.0.0.5:18921/gemini/v1beta"],
    ["any other host", "http://evil.example:18921/gemini/v1beta"],
    ["Google itself (it has its own rule)", "https://generativelanguage.googleapis.com/v1beta"],
    ["nothing", undefined],
  ])("refuses %s", (_label, url) => {
    expect(isKeeperGeminiBaseUrl(url)).toBe(false);
  });
});

describe("video download guard (video-generation-provider)", () => {
  it("never puts the key in the URL, with or without the keeper", () => {
    expect(resolveGoogleGeneratedVideoDownloadUrl({ uri: `${GOOGLE_URI}&key=leaked` })).toBe(
      GOOGLE_URI,
    );
  });

  it("sends Google's own download address through the keeper", () => {
    expect(
      resolveGoogleGeneratedVideoDownloadUrl({
        uri: GOOGLE_URI,
        configuredBaseUrl: "http://127.0.0.1:18921/gemini",
      }),
    ).toBe("http://127.0.0.1:18921/gemini/v1beta/files/abc:download?alt=media");
  });

  it.each([
    ["another loopback port", "http://127.0.0.1:9999/gemini/v1beta/files/abc:download"],
    [
      "another service on the keeper port",
      "http://127.0.0.1:18921/openai/v1beta/files/abc:download",
    ],
    ["localhost", "http://localhost:18921/gemini/v1beta/files/abc:download"],
    ["any other host", "https://evil.example/v1beta/files/abc:download"],
  ])("with the keeper configured, refuses %s", (_label, uri) => {
    expect(
      resolveGoogleGeneratedVideoDownloadUrl({
        uri,
        configuredBaseUrl: "http://127.0.0.1:18921/gemini",
      }),
    ).toBeUndefined();
  });

  it("without the keeper, a loopback address is refused as before", () => {
    expect(
      resolveGoogleGeneratedVideoDownloadUrl({
        uri: "http://127.0.0.1:18921/gemini/v1beta/files/abc:download",
      }),
    ).toBeUndefined();
  });
});
