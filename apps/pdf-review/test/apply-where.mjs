// The robot only after Apply, and where the comments went (2026-12-23: the robot showed before Apply was pressed, and
// the owner could not see which chat applied the comments). As the laptop and as the phone:
//   W1 a comment closed with Done sends no wake and shows no robot: plain icon, nothing locked, no count; Done reads Done
//   W2 ✎ Apply comments wakes the chat once; then the robot is on the comment's icon
//   W3 after Apply the viewer says where: a note "Sent to «chat»", the button's title names the chat and the round's
//      state, and the locked comment, on its card and in the Comments list, carries a link to that chat
//   W4 when the rebuilt PDF arrives the robot goes and a note says the chat applied the comments
//   W5 a page running an older viewer build than the server's reloads itself, once (2026-12-23 02:59: the fix was on the
//      server, his tab still ran the old code the service worker kept)
// Its own server and document (contract-lib.mjs), never the live viewer; /api/origin and /api/redo answered here.
//   MODE=desktop|phone node test/apply-where.mjs
import { testServer, makeDoc, rebuild, count, launch, context, open, comment, check, finish, until, wait, PHONE } from "./contract-lib.mjs";

const srv = testServer("apply-where", 18895 + (PHONE ? 100 : 0));
await srv.start();
const doc = makeDoc(srv, "where");
const CHAT = "Test chat for Apply";
const HREF = "/tinker/?tab=agent%3Amain%3Atinker%3Atest";
const N1 = "a note closed with Done";
const browser = await launch();
const errors = [];
try {
  const ctx = await context(browser);
  let pending = 0;
  const origin = () => ({ session: "agent:main:tinker:test", chat: CHAT, chatHref: HREF, applying: pending,
    rounds: pending ? [{ at: "23:03", state: "with-chat" }] : [] });
  await ctx.route(/\/api\/origin/, (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(origin()) }));
  const page = await open(ctx, doc.url, errors);
  const wakes = [];
  await page.route(/\/api\/redo/, (r) => {
    wakes.push(Date.now());
    pending++;
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, applying: pending, chat: CHAT, chatHref: HREF }) });
  });
  // Every text the save note shows, kept (each stays 6 s).
  await page.evaluate(() => {
    window.__notes = [];
    const el = document.getElementById("saveState");
    new MutationObserver(() => { if (!el.hidden && el.textContent) window.__notes.push(el.textContent); })
      .observe(el, { childList: true, characterData: true, subtree: true, attributes: true });
  });
  const notes = () => page.evaluate(() => window.__notes.join(" | "));
  const robotUrl = await page.evaluate(() => getComputedStyle(document.getElementById("redoDocument"), "::before").backgroundImage);
  const state = () => page.evaluate((robotUrl) => {
    const redo = document.getElementById("redoDocument");
    const icons = [...document.querySelectorAll("#viewer .annotationCommentButton")].filter((e) => e.getBoundingClientRect().width > 0);
    return {
      robots: icons.filter((e) => getComputedStyle(e, "::before").backgroundImage === robotUrl).length, icons: icons.length,
      locked: document.querySelectorAll("#viewer .applyLocked").length, count: redo.dataset.count ?? null, title: redo.title,
      done: document.querySelector("#commentManagerSaveButton span")?.textContent ?? document.getElementById("commentManagerSaveButton")?.textContent,
      links: [...document.querySelectorAll("a.applyWith")].map((a) => `${a.textContent}|${a.getAttribute("href")}`).join(" ; "),
    };
  }, robotUrl);

  // ---- W1 ---------------------------------------------------------------------------------------------------
  await comment(page, "Alpha", N1, { close: false });
  check(((await state()).done || "").trim() === "Done", "W1 the comment box's button reads Done", JSON.stringify(await state()));
  await page.click("#commentManagerSaveButton");
  check(await until(() => count(doc.pdf, N1) === 1, 30000), "W1 the note is saved");
  await wait(3000);
  let s = await state();
  check(wakes.length === 0, "W1 Done sent no wake", `${wakes.length} wakes`);
  check(s.icons > 0 && s.robots === 0 && s.locked === 0 && s.count === null, "W1 no robot before Apply", JSON.stringify(s));
  check(s.title.includes(CHAT), "W1 the Apply button already says which chat it goes to", s.title);

  // ---- W2 ---------------------------------------------------------------------------------------------------
  await page.evaluate(() => document.getElementById("redoDocument").click());
  check(await until(async () => wakes.length === 1 && (await state()).count === "1", 30000), "W2 Apply woke the chat once", `${wakes.length} wakes`);
  await wait(800);
  s = await state();
  check(s.robots > 0 && s.locked > 0, "W2 after Apply the robot is on the comment", JSON.stringify(s));

  // ---- W3 ---------------------------------------------------------------------------------------------------
  check((await notes()).includes(`Sent to «${CHAT}»`), "W3 a note says where the comments went", await notes());
  check(s.title.includes(CHAT) && s.title.includes("with the chat"), "W3 the button's title names the chat and the round's state", s.title);
  // The Comments list: open it, each locked comment there carries the link.
  await page.evaluate(() => document.getElementById("editorCommentButton")?.click());
  await wait(1200);
  const list = await page.evaluate(() => [...document.querySelectorAll("#editorCommentsSidebarList li[data-uid]")].map((li) => ({
    locked: li.classList.contains("applyLocked"), link: li.querySelector("a.applyWith")?.getAttribute("href") || "", text: li.querySelector("a.applyWith")?.textContent || "" })));
  check(list.length > 0 && list.every((l) => l.locked && l.link === HREF && l.text.includes(CHAT)), "W3 each locked comment in the list links to the chat", JSON.stringify(list));
  await page.evaluate(() => document.getElementById("editorCommentsSidebarCloseButton")?.click());
  await wait(500);
  if (!PHONE) {
    const icon = await page.evaluate(() => { const e = [...document.querySelectorAll("#viewer .annotationCommentButton")].find((e) => e.getBoundingClientRect().width > 0); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    await page.mouse.click(icon.x, icon.y);
    await wait(1000);
    const after = await page.evaluate(() => { const c = [...document.querySelectorAll(".commentPopup")].find((c) => c.getBoundingClientRect().width > 0); const a = c?.querySelector("a.applyWith"); return a ? `${a.textContent}|${a.getAttribute("href")}` : null; });
    check(!!after && after.includes(CHAT) && after.endsWith(HREF), "W3 the open card links to the chat under the note", String(after));
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
    await page.keyboard.press("Escape").catch(() => {});
    await page.mouse.click(5, 300).catch(() => {});
  }

  // ---- W4 ---------------------------------------------------------------------------------------------------
  pending = 0;
  rebuild(doc, { from: "Echo closes", to: "Echo closes the page, rebuilt by the round." });
  check(await until(async () => {
    const t = await state();
    return t.locked === 0 && t.count === null && (await page.evaluate(() => document.querySelector("#viewer").textContent.includes("rebuilt by the round")));
  }, 60000), "W4 the rebuilt PDF arrives and the robot goes", JSON.stringify(await state()));
  check((await notes()).includes(`«${CHAT}» applied your comments`), "W4 a note says the chat applied them", await notes());
  check(!(await state()).links, "W4 the chat links go with the lock", (await state()).links);

  // ---- W5 ---------------------------------------------------------------------------------------------------
  let loads = 0;
  page.on("load", () => loads++);
  const builds = [];
  await page.route(/\/api\/build/, (r) => { builds.push(1); return r.fulfill({ status: 200, contentType: "application/json", body: '{"build":"00000000"}' }); });
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  check(await until(() => loads >= 1, 20000), "W5 a page on an older build reloads itself", `${loads} loads, ${builds.length} build checks`);
  await wait(5000);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))).catch(() => {});
  await wait(3000);
  check(loads === 1, "W5 it reloads once, not in a loop", `${loads} loads`);
  check(!errors.length, "no page errors", errors.join(" | "));
} catch (err) {
  check(false, "the test ran", String(err.stack || err));
} finally {
  await browser.close();
  await srv.stop();
}
finish();
