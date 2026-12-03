// Blue counts warmed in the background (2026-11-28): after a server restart the counts cache was empty, /api/books and
// /api/history carried no counts, and a device with none saved showed no blue name for the ~10 s /api/blue took to scan
// 24 chapters. server.py warm_blue() now keeps every listed count known, so the lists carry it without any /api/blue
// call. No browser: runs anywhere, the Pi included.   node test/blue-warm.mjs
import { testServer, makeDoc, check, wait, finish, PARAS } from "./contract-lib.mjs";

process.env.PDF_REVIEW_WARM_S = "1";
const srv = testServer("blue-warm", 18880);
await srv.start();
const nw = (s) => `<div class="nw" markdown="1">\n\n${s}\n\n</div>`;
const A = makeDoc(srv, "warm", [PARAS[0], nw("A new paragraph written this round, still blue until it is approved."), PARAS[2]]);
const name = A.served.split("/").pop();
const blueOf = async () => (await (await fetch(`${srv.base}/api/history`)).json()).files.find((f) => f.name === name)?.blue;
let n;
for (let i = 0; i < 40 && n === undefined; i++) { await wait(250); n = await blueOf(); }
check(n === 1, "/api/history carries the blue count with no /api/blue call (the warmer scanned it)", String(n));
await srv.stop();
finish();
