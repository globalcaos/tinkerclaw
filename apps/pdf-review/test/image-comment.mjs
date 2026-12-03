// A click on a picture opens the comment card (2026-11-23). One call: node test/image-comment.mjs
// Builds papers/open/zz-hltest/imgc.pdf (text + one picture), clicks the picture, saves a note, and checks that
// pdf-comments.py reports it as an image note. Then a click with an empty note must leave no highlight behind.
import { chromium } from "../../../node_modules/playwright-core/index.mjs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PY = path.join(ROOT, ".venv/bin/python");
const OUT = path.join(ROOT, "papers/open/zz-hltest/imgc.pdf");
const NOTE = "IMAGE COMMENT NOTE";
execFileSync(PY, ["-c", `
import pymupdf as f
d = f.open(); p = d.new_page()
p.insert_text((72, 72), "A page with one picture below.", fontsize=14)
pm = f.Pixmap(f.csRGB, f.IRect(0, 0, 120, 80), 0); pm.set_rect(pm.irect, (40, 120, 200))
p.insert_image(f.Rect(72, 120, 372, 320), pixmap=pm)
d.save(${JSON.stringify(OUT)})`]);

const b = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--password-store=basic"] });
const pg = await b.newPage({ viewport: { width: 1300, height: 900 } });
const errors = [];
pg.on("pageerror", (e) => errors.push(String(e)));
await pg.goto("http://127.0.0.1:18820/viewer/web/viewer.html?file=/papers/open/zz-hltest/imgc.pdf");
for (let i = 0; i < 40 && !(await pg.evaluate(() => document.querySelector(".textLayerImagePlaceholder") !== null)); i++) await pg.waitForTimeout(250);
const center = async () => pg.evaluate(() => { const r = document.querySelector(".textLayerImagePlaceholder").getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
let ok = true;

// 1. empty note: the highlight goes again
await pg.mouse.click(...(await center()));
await pg.waitForTimeout(800);
const opened = await pg.locator("#commentManagerTextInput:visible").count();
console.log("card opens on a picture click:", opened === 1); ok &&= opened === 1;
await pg.keyboard.press("Escape");
await pg.waitForTimeout(800);
const left = await pg.locator(".highlightEditor").count();
console.log("empty card leaves no highlight:", left === 0); ok &&= left === 0;

// 2. a note: saved on the picture
await pg.mouse.click(...(await center()));
await pg.waitForTimeout(800);
await pg.fill("#commentManagerTextInput", NOTE);
await pg.click("#commentManagerSaveButton");
await pg.waitForTimeout(4000);
await b.close();
const disk = execFileSync(PY, [path.join(ROOT, "pdf-comments.py"), OUT]).toString();
const good = disk.includes(NOTE) && disk.includes("[image on page 1");
console.log("on disk:", disk.trim()); ok &&= good;
console.log("page errors:", errors);
process.exit(ok && !errors.length ? 0 : 1);
