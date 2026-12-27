import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  COMPOSER_FILE_MAX_BYTES,
  COMPOSER_FILE_MAX_COUNT,
  attachmentForSend,
  composerFileKind,
  composerFilePromptText,
  composerFileTooBig,
  composerFilesWouldExceed,
  formatComposerFileSize,
  stripComposerFileMarks,
} from "./composer-files.ts";
import { partsOff } from "./look-parts.ts";
import { readLookSetting } from "./look-settings.ts";

describe("composerFileKind", () => {
  it("trusts an image MIME over a misleading name", () => {
    expect(composerFileKind("notes.bin", "image/png")).toBe("image");
    expect(composerFileKind("photo.png", "application/pdf")).toBe("file");
  });
  it("falls back to the extension when MIME is empty", () => {
    expect(composerFileKind("scan.JPEG", "")).toBe("image");
    expect(composerFileKind("brief.docx", "")).toBe("file");
  });
});

describe("caps", () => {
  it("rejects an empty or oversized file", () => {
    expect(composerFileTooBig(0)).toBe(true);
    expect(composerFileTooBig(COMPOSER_FILE_MAX_BYTES)).toBe(false);
    expect(composerFileTooBig(COMPOSER_FILE_MAX_BYTES + 1)).toBe(true);
  });
  it("keeps the total under one websocket frame and the count small", () => {
    expect(Math.ceil(COMPOSER_FILE_MAX_BYTES / 3) * 4).toBeLessThan(24 * 1024 * 1024);
    expect(
      composerFilesWouldExceed({
        currentCount: COMPOSER_FILE_MAX_COUNT,
        addCount: 1,
        currentBytes: 0,
        addBytes: 10,
      }),
    ).toMatch(/At most 8/);
    expect(
      composerFilesWouldExceed({
        currentCount: 0,
        addCount: 1,
        currentBytes: COMPOSER_FILE_MAX_BYTES - 10,
        addBytes: 20,
      }),
    ).toMatch(/over/);
    expect(
      composerFilesWouldExceed({
        currentCount: 1,
        addCount: 1,
        currentBytes: 100,
        addBytes: 100,
      }),
    ).toBeNull();
  });
});

describe("formatComposerFileSize", () => {
  it("uses KB below a megabyte and MB above", () => {
    expect(formatComposerFileSize(0)).toBe("0 KB");
    expect(formatComposerFileSize(300)).toBe("1 KB");
    expect(formatComposerFileSize(3.4 * 1024 * 1024)).toBe("3.4 MB");
  });
});

describe("composerFilePromptText", () => {
  it("keeps the typed instruction first and names the file", () => {
    expect(composerFilePromptText("Summarise this.", [{ name: "brief.pdf" }])).toBe(
      "Summarise this.\n\n📎 brief.pdf attached.",
    );
  });
  it("lists several names, and with nothing typed asks the agent to read them", () => {
    expect(composerFilePromptText("  ", [{ name: "a.pdf" }, { name: "b.xlsx" }])).toBe(
      "📎 2 files attached: a.pdf, b.xlsx. Read these files.",
    );
  });
  it("does not stack a second mark when a failed send's text comes back", () => {
    const first = composerFilePromptText("Read it.", [{ name: "a.pdf" }]);
    expect(composerFilePromptText(first, [{ name: "a.pdf" }])).toBe(first);
    expect(stripComposerFileMarks(first)).toBe("Read it.");
  });
});

describe("composer markup", () => {
  it("has no paperclip by default; files still attach by drop or paste", () => {
    // 2026-12-22: the paperclip came back as the look's part `paperclip` (look-part-paperclip.ts), off unless chosen.
    expect(partsOff().paperclip).toBe(false);
    expect(readLookSetting(undefined)!.defaults.parts.paperclip).toBe(false);
    const srcRoot = [
      process.cwd(),
      join(process.cwd(), "tinker-ui", "src"),
      join(import.meta.dirname),
    ].find((p) => existsSync(join(p, "app.ts")));
    if (!srcRoot) {
      throw new Error("could not locate tinker-ui/src/app.ts");
    }
    const app = readFileSync(join(srcRoot, "app.ts"), "utf8");
    const css = ["base.css", "look.css", "phone.css"]
      .map((name) => readFileSync(join(srcRoot, "styles", name), "utf8"))
      .join("\n");
    expect(app).not.toMatch(/id="file-btn"/);
    expect(app).not.toMatch(/id="file-input"/);
    expect(app).not.toMatch(/class="file-btn"/);
    expect(css).not.toMatch(/\.file-btn/);
    expect(app).toMatch(/addEventListener\("drop"/);
    expect(app).toMatch(/addEventListener\("paste"/);
    expect(app).toMatch(/addComposerFiles\(/);
  });
});

describe("attachmentForSend", () => {
  it("sends images as image and everything else as file, with a fallback MIME", () => {
    expect(
      attachmentForSend({ id: 1, name: "p.png", mime: "image/png", bytes: 4, base64: "xxxx" }),
    ).toEqual({
      type: "image",
      mimeType: "image/png",
      fileName: "p.png",
      content: "xxxx",
    });
    expect(
      attachmentForSend({ id: 2, name: "notes.docx", mime: "", bytes: 4, base64: "yyyy" }),
    ).toEqual({
      type: "file",
      mimeType: "application/octet-stream",
      fileName: "notes.docx",
      content: "yyyy",
    });
  });
});
