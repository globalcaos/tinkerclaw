// Standalone integration check: node test-viewport.mjs (requires Playwright and Chromium).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "viewport-"));
const file = join(dir, "demo.html");
writeFileSync(
  file,
  `<!doctype html><style>
body{margin:0}main{height:600px;overflow:hidden}section{height:100px;overflow:auto}
div{height:40px}#detail:target div{height:180px}
</style><main><section id="detail"><div>top</div><div>bottom</div></section></main>
<script>if(location.hash==='#lost')location.hash='detail';</script>`,
);
function run(...args) {
  const result = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "check-viewport.mjs"), file, dir, ...args],
    { encoding: "utf8", timeout: 60000 },
  );
  assert.ifError(result.error);
  return result;
}
// The panel itself still fits when a scrolling child has hidden its last row.
const nested = run("main", "--hash", "detail");
assert.equal(nested.status, 1, nested.stdout || nested.stderr);
assert.match(nested.stdout, /#detail FAIL.*main.*#detail overflow 0x260px/);
const ok = run("main", "#detail", "div");
assert.equal(ok.status, 0, ok.stderr);
for (const height of [620, 720]) {
  const png = readFileSync(join(dir, `0-1280x${height}.png`));
  assert.equal(png.readUInt32BE(16), 1280);
  assert.equal(png.readUInt32BE(20), height);
}
const clipped = run("main", "#detail", "div", "--hash", "detail");
assert.equal(clipped.status, 1, clipped.stderr);
assert.match(clipped.stdout, /0-1280x620.*PASS/);
assert.match(clipped.stdout, /1-1280x620.*FAIL.*#detail.*260/);
assert.match(clipped.stdout, /div.*clipped/);
const absent = run("#missing", "--hash", "lost");
assert.equal(absent.status, 1, absent.stderr);
assert.match(absent.stdout, /#missing.*missing/);
assert.match(absent.stdout, /state not retained: lost/);
// The detail tab doesn't exist on first load. Test shared controls everywhere and
// its fields only at the requested hashes, including a nested, ellipsized button.
writeFileSync(
  file,
  `<!doctype html><header>Mode</header><main hidden><button><b id="label">Coordinates</b></button></main>
<script>
if (location.hash) document.querySelector('main').hidden = false;
if (location.hash === '#cut') document.querySelector('b').style.cssText =
  'display:block;width:25px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
if (location.hash === '#missing') document.querySelector('main').remove();
</script>`,
);
const tab = ["header", "--on-hash", "main", "--on-hash", "button"];
assert.equal(run(...tab).status, 2);
const states = run(...tab, "--hash", "detail", "--hash", "cut", "--hash", "missing");
assert.equal(states.status, 1, states.stderr);
for (const height of [620, 720]) {
  const rows = states.stdout.split("\n").filter((line) => line.includes(`1280x${height}`));
  assert.equal(rows.length, 4, states.stdout);
  assert.match(rows[0], /PASS.*header:1$/);
  assert.match(rows[1], /#detail PASS.*header:1 main:1 button:1/);
  assert.match(rows[2], /#cut FAIL.*#label overflow/);
  assert.match(rows[3], /#missing FAIL.*main missing.*button missing/);
}
// Fitting the page must not hide a primary action behind a generic menu.
writeFileSync(
  file,
  `<!doctype html><main>
<button onclick="document.querySelector('input').hidden=false">⚙ Network parameters <kbd>S</kbd></button>
<input id="width" hidden>
</main><script>
const button = document.querySelector('button');
if (location.hash === '#generic') button.textContent = 'Settings';
if (location.hash === '#aria') {button.setAttribute('aria-label', 'Network parameters'); button.textContent = '⚙';}
if (location.hash === '#cut') button.style.cssText = 'width:42px;overflow:hidden;white-space:nowrap';
if (location.hash === '#dead') button.onclick = null;
if (location.hash === '#already') document.querySelector('input').hidden=false;
</script>`,
);
const action = ["main", "--open", "Network parameters", "--expect", "#width"];
const opened = run(...action);
assert.equal(opened.status, 0, opened.stderr || opened.stdout);
for (const height of [620, 720]) {
  assert.ok(readFileSync(join(dir, `0-1280x${height}-open.png`)).length);
}
const bad = run(
  ...action,
  ...["generic", "aria", "cut", "dead", "already"].flatMap((s) => ["--hash", s]),
);
assert.equal(bad.status, 1, bad.stderr);
for (const height of [620, 720]) {
  const rows = bad.stdout.split("\n").filter((line) => line.includes(`1280x${height}`));
  assert.equal(rows.length, 6, bad.stdout);
  assert.match(rows[0], /PASS/);
  assert.match(rows[1], /#generic FAIL.*Network parameters/);
  assert.match(rows[2], /#aria FAIL.*Network parameters/);
  assert.match(rows[3], /#cut FAIL.*overflow/);
  assert.match(rows[4], /#dead FAIL.*#width/);
  assert.match(rows[5], /#already FAIL.*already visible/);
}
console.log(
  "PASS: viewport, nested clipping, tab selectors, hash, visible action and opening its field",
);
