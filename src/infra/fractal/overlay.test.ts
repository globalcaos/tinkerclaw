import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// The tinker-bridge's copy of the reader (an extension does not import src/): both must read the same folder alike.
import {
  readFractalOverlays as bridgeRead,
  resolveFractalOverlayDir as bridgeDir,
} from "../../../extensions/tinkerclaw-tinker-bridge/src/fractal-overlay.js";
import {
  FRACTAL_OVERLAY_DIR_ENV,
  FRACTAL_OVERLAY_MAX_BYTES,
  readFractalOverlays,
  resolveFractalOverlayDir,
} from "./overlay.js";

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "fractal-overlay-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("readFractalOverlays (2026-12-26)", () => {
  it("is empty when the folder does not exist", () => {
    expect(readFractalOverlays(path.join(tmp(), "missing"))).toEqual({});
  });
  it("reads each <name>.md and skips other names, folders and files over the cap", () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, "lab-wiki.md"), "## Own\n");
    fs.writeFileSync(path.join(d, "Upper.md"), "no");
    fs.writeFileSync(path.join(d, "notes.txt"), "no");
    fs.mkdirSync(path.join(d, "dir.md"));
    fs.writeFileSync(path.join(d, "big.md"), "x".repeat(FRACTAL_OVERLAY_MAX_BYTES + 1));
    expect(readFractalOverlays(d)).toEqual({ "lab-wiki": "## Own\n" });
  });
  it("takes the folder from the environment, else the workspace", () => {
    expect(resolveFractalOverlayDir({ [FRACTAL_OVERLAY_DIR_ENV]: "/x/y" })).toBe("/x/y");
    expect(resolveFractalOverlayDir({})).toBe(
      path.join(os.homedir(), ".openclaw", "workspace", "fractal-overlays"),
    );
  });
  it("reads the same as the tinker-bridge copy: same folder, same names, same cap", () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, "lab-wiki.md"), "## Own\n");
    fs.writeFileSync(path.join(d, "Upper.md"), "no");
    fs.writeFileSync(path.join(d, "edge.md"), "x".repeat(FRACTAL_OVERLAY_MAX_BYTES));
    fs.writeFileSync(path.join(d, "big.md"), "x".repeat(FRACTAL_OVERLAY_MAX_BYTES + 1));
    expect(bridgeRead(d)).toEqual(readFractalOverlays(d));
    expect(Object.keys(readFractalOverlays(d))).toEqual(["edge", "lab-wiki"]);
    for (const env of [{}, { [FRACTAL_OVERLAY_DIR_ENV]: "/x/y" }]) {
      expect(bridgeDir(env)).toBe(resolveFractalOverlayDir(env));
    }
  });
});
