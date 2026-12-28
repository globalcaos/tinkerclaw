import { describe, expect, it } from "vitest";
import { FS_PATH_CODE_RE, mediaLinesToFsPaths } from "./md-links.js";

describe("mediaLinesToFsPaths", () => {
  it("turns a MEDIA line with an absolute path into a backtick path", () => {
    const pdf = "/home/user/.openclaw/workspace/reports/x/sample_report_v1.pdf";
    expect(mediaLinesToFsPaths(`Te lo adjunto.\n\nMEDIA:${pdf}`)).toBe(
      `Te lo adjunto.\n\n📎 \`${pdf}\``,
    );
  });
  it("yields a path the .fs-link pass makes clickable once rendered", () => {
    const pdf = "/home/user/.openclaw/media/outbound/report---0a1b2c3d.pdf";
    const out = mediaLinesToFsPaths(`MEDIA:${pdf}`);
    const code = `<code>${/`([^`]+)`/.exec(out)?.[1]}</code>`;
    expect(code.replace(FS_PATH_CODE_RE, (_f, _a, p: string) => `[${p}]`)).toBe(`[${pdf}]`);
  });
  it("handles ~ paths, a space after the colon and trailing spaces", () => {
    expect(mediaLinesToFsPaths("MEDIA: ~/Documents/Informe final.pdf  ")).toBe(
      "📎 `~/Documents/Informe final.pdf`",
    );
  });
  it("leaves a MEDIA line inside a code fence alone", () => {
    const text = "```\nMEDIA:/tmp/a.pdf\n```";
    expect(mediaLinesToFsPaths(text)).toBe(text);
  });
  it("leaves MEDIA mid-sentence, URLs and relative paths alone", () => {
    const text = "Pon `MEDIA:/tmp/a.pdf` al final.\nMEDIA:https://example.com/a.pdf\nMEDIA:a.pdf";
    expect(mediaLinesToFsPaths(text)).toBe(text);
  });
});
