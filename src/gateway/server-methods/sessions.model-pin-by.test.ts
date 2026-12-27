import { describe, expect, it } from "vitest";
import { modelPinByOf } from "./sessions.js";

const by = (platform: string, mode: string) =>
  modelPinByOf({ connect: { client: { platform, mode } } });

describe("modelPinByOf", () => {
  it("marks in-process, CLI and backend clients as an agent", () => {
    expect(modelPinByOf(undefined)).toEqual({ modelPinBy: "agent" });
    expect(by("cli", "cli")).toEqual({ modelPinBy: "agent" });
    expect(by("linux", "cli")).toEqual({ modelPinBy: "agent" });
    expect(by("linux", "backend")).toEqual({ modelPinBy: "agent" });
  });
  it("leaves the owner's page and apps unmarked", () => {
    expect(by("web", "webchat")).toEqual({});
    expect(by("android", "ui")).toEqual({});
    expect(by("android", "node")).toEqual({});
  });
});
