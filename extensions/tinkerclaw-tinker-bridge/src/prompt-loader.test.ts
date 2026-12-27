// FORK 2026-12-22: the prompt fragments the model gets, read through loadPromptFile from a temporary home and plugin root.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPromptFile } from "./prompt-loader.js";

let folder: string;
let override: string;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-loader-"));
  override = path.join(folder, "home", ".openclaw", "workspace", "habits.md");
  const bundled = path.join(folder, "plugins", "some-plugin", "prompts", "habits.md");
  for (const file of [override, bundled]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  fs.writeFileSync(bundled, "---\ntitle: shipped\n---\nThe shipped habits.\n");
  vi.stubEnv("HOME", path.join(folder, "home"));
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", path.join(folder, "plugins"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(folder, { recursive: true, force: true });
});

const load = (substitutions?: Record<string, string>) =>
  loadPromptFile({ plugin: "some-plugin", subdir: "prompts", file: "habits.md", substitutions });

const loadOwn = (text: string, substitutions?: Record<string, string>) => {
  fs.writeFileSync(override, text);
  return load(substitutions);
};

describe("the header of a prompt file", () => {
  const BODY = "Say what you do.\n---\nThen do it.";

  it.each([
    ["as we ship it", "---\ntitle: x\n---\n"],
    ["with Windows line ends", "---\r\ntitle: x\r\nnote: y\r\n---\r\n"],
    ["behind a byte order mark", "\uFEFF---\ntitle: x\n---\n"],
    ["without any field", "---\n---\n"],
    ["without any field, with Windows line ends", "---\r\n---\r\n\r\n"],
    ["with a blank behind its lines", "--- \ntitle: x\n--- \n"],
  ])("does not reach the model: %s", (_name, header) => {
    expect(loadOwn(header + BODY)).toBe(`\n\n${BODY}`);
  });

  it.each([
    ["a text without a header", "Say it.\n---\nDo it.\n---\n"],
    ["a line of more than three dashes", "----\nSay it.\n----\nDo it."],
    ["a header that is never closed", "---\nSay it.\n--- and\nDo it."],
  ])("is not found in %s", (_name, text) => {
    expect(loadOwn(text)).toBe(`\n\n${text.trimEnd()}`);
  });
});

describe("an own prompt file that says nothing", () => {
  it.each([
    ["an empty one", " \n"],
    ["one with a header only", "---\ntitle: x\n---\n"],
    ["one that ends at the header's last line", "---\ntitle: x\n---"],
    ["one whose placeholder is empty", "---\ntitle: x\n---\n{{PART}}\n"],
  ])("leaves the shipped one in force: %s", (_name, text) => {
    expect(loadOwn(text, { PART: "" })).toBe("\n\nThe shipped habits.");
  });

  it("is none when there is nothing else to say", () => {
    fs.rmSync(path.join(folder, "plugins"), { recursive: true });
    expect(loadOwn("---\ntitle: x\n---\n")).toBe("");
  });
});
