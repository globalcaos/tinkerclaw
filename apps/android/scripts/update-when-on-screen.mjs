// update-when-on-screen.mjs: install a published Jarvis build the moment the app is open on the phone.
// Silent installs only go through while the app is on screen (2026-10-21, again 2026-10-28), and the app
// itself only checks at a cold start and every 6 h, so jarvis-pi-publish.sh can end with "published, not
// installed" (exit 3). This waits, never wakes the phone itself (it acts only when node.list says the app is
// connected), pushes jarvis.update once the app is on screen, and exits 0 when the wanted build is installed.
// Since 2026-11-29 both facts come from the door's logs (see doorSays) and the phone gets ONE command, the
// update; the old way (device.info and jarvis.tinker.eval every minute) is the fallback without a stream log. Run it as a longjob so the result wakes the chat:
//   node apps/android/scripts/update-when-on-screen.mjs [versionCode, default: latest published] [hours, default 3]
// Exit 0 = installed; 3 = not installed in time (the app's own 6-hour check still will); 4 = gateway gone.
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";

const HOME = os.homedir();
const latest = () => {
  try {
    return String(JSON.parse(fs.readFileSync(`${HOME}/.openclaw/data/phone-door/app/latest.json`, "utf8")).versionCode);
  } catch {
    return "";
  }
};
const WANT = process.argv[2] || latest();
const HOURS = Number(process.argv[3] || 3);
if (!/^\d+$/.test(WANT)) {
  console.error("no versionCode given and none published in ~/.openclaw/data/phone-door/app/latest.json");
  process.exit(2);
}
const { WebSocket } = createRequire(`${HOME}/src/tinkerclaw/package.json`)("ws");
// 2026-11-28: the config may hold "${NAME}" instead of the token (the key keeper moved it to
// ~/.openclaw/.env). Resolve the name from the environment, then from that file.
const resolveRef = (v) => {
  const m = /^\$\{([A-Z0-9_]+)\}$/.exec(String(v ?? ""));
  if (!m) return v;
  if (process.env[m[1]]) return process.env[m[1]];
  const env = fs.readFileSync(`${HOME}/.openclaw/.env`, "utf8");
  const line = env.split("\n").find((l) => l.replace(/^export\s+/, "").startsWith(`${m[1]}=`));
  if (!line) throw new Error(`${m[1]} is not set in the environment or ~/.openclaw/.env`);
  return line.slice(line.indexOf("=") + 1).trim().replace(/^(['"])(.*)\1$/, "$2");
};
const TOKEN = resolveRef(JSON.parse(fs.readFileSync(`${HOME}/.openclaw/openclaw.json`, "utf8")).gateway.auth.token);
const ws = new WebSocket("ws://127.0.0.1:18789", { headers: { Origin: "http://127.0.0.1:18790", Authorization: `Bearer ${TOKEN}` } });
let n = 0;
const pend = new Map();
const req = (method, params, ms = 60_000) =>
  new Promise((res, rej) => {
    const id = `u${++n}`;
    const t = setTimeout(() => {
      pend.delete(id);
      rej(new Error(`${method} timeout`));
    }, ms);
    pend.set(id, { res, rej, t });
    ws.send(JSON.stringify({ type: "req", id, method, params }));
  });
const log = (...a) => console.log(new Date().toISOString(), ...a);
// 2026-11-29 (battery): the door answers, for free, the two questions this script asked the PHONE every
// minute. Each question was a command, and on the app builds before 478781 every command kept the link up
// three more minutes: a watcher waiting overnight held the link, and its event feed, open the whole time
// (44 MB in 11 minutes on 29 Nov 02:37). "Installed" = the door's audit holds the app's install report for the
// wanted build OR A NEWER ONE: a build published while this waits replaces the wanted one, and a watcher that
// only knew its own number then waited out its hours and reported a failure.
// "On screen" = the phone's page holds a socket (the page closes it when the app leaves the screen).
// onScreen is null when the door has no stream log: then the old questions are asked, as before.
const DOOR = `${HOME}/.openclaw/data/phone-door`;
function doorSays() {
  let installed = false;
  let onScreen = null;
  try {
    installed = fs
      .readFileSync(`${DOOR}/audit.jsonl`, "utf8")
      .split("\n")
      .some((l) => l.includes('"app-installed"') && Number(/"versionCode":"?(\d+)/.exec(l)?.[1]) >= Number(WANT));
  } catch {
    // no audit file: not installed as far as the door knows
  }
  try {
    const rows = [];
    for (const l of fs.readFileSync(`${DOOR}/streams.jsonl`, "utf8").split("\n")) {
      try {
        if (l) rows.push(JSON.parse(l));
      } catch {
        // a cut line
      }
    }
    if (rows.length) {
      const boot = rows[rows.length - 1].boot;
      const open = new Map();
      const apps = new Set(); // devices that held one of the app's own sockets in this run of the door
      for (const r of rows) {
        if (r.boot !== boot) continue;
        if (r.ev === "open") {
          open.set(r.id, r);
          if (r.kind === "native") apps.add(r.device);
        } else if (r.ev === "close") open.delete(r.id);
      }
      onScreen = [...open.values()].some((r) => r.kind === "page" && apps.has(r.device));
    }
  } catch {
    // no stream log: the door cannot tell
  }
  return { installed, onScreen };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const invoke = (nodeId, command, params, timeoutMs) =>
  req("node.invoke", { nodeId, command, params, timeoutMs, idempotencyKey: `${command}-${Date.now()}` }, timeoutMs + 30_000);

ws.on("close", () => {
  log("gateway socket closed");
  process.exit(4);
});
ws.on("message", async (raw) => {
  const f = JSON.parse(raw);
  if (f.type === "res" && pend.has(f.id)) {
    const p = pend.get(f.id);
    pend.delete(f.id);
    clearTimeout(p.t);
    return f.ok ? p.res(f.payload) : p.rej(new Error(JSON.stringify(f.error).slice(0, 200)));
  }
  if (f.type !== "event" || f.event !== "connect.challenge") return;
  await req("connect", {
    minProtocol: 3, maxProtocol: 3,
    client: { id: "webchat-ui", displayName: "update-when-on-screen", version: "1", platform: "cli", mode: "webchat" },
    role: "operator", scopes: ["operator.admin"], caps: [], auth: { token: TOKEN },
  });
  log(`waiting up to ${Number(HOURS.toFixed(2))} h for the phone to run ${WANT}`);
  const end = Date.now() + HOURS * 3_600_000;
  let pushedAt = 0;
  let lastSeen = "";
  let saidAt = Date.now();
  while (Date.now() < end) {
    const door = doorSays();
    if (door.installed) {
      log(`phone on ${WANT} or newer (the door's install record)`);
      process.exit(0);
    }
    // A line every 20 minutes: a longjob reads this log as its progress, and a healthy wait prints nothing else,
    // so the job's stall alarm woke the chat at 30 minutes for a watcher that was only waiting (2026-11-29).
    if (Date.now() - saidAt > 20 * 60_000) {
      saidAt = Date.now();
      log(`still waiting: the app is ${door.onScreen ? "on screen, not installed yet" : "not on screen"}`);
    }
    if (door.onScreen !== null) {
      // The door can tell: send nothing to the phone until its page is on screen, then the update alone.
      if (door.onScreen && Date.now() - pushedAt > 3 * 60_000) {
        try {
          const nodes = (await req("node.list", {})).nodes || [];
          const phone = nodes.find((x) => /android/i.test(x.platform || "") && x.connected && (x.commands || []).includes("jarvis.update"));
          if (phone) {
            pushedAt = Date.now();
            log("app on screen (the page holds a socket): pushing jarvis.update");
            await invoke(phone.nodeId, "jarvis.update", {}, 90_000).then(
              () => log("update pushed"),
              (e) => log("update push failed:", e.message),
            );
          }
        } catch (e) {
          log("round failed:", e.message);
        }
      }
      await sleep(3_000);
      continue;
    }
    try {
      const nodes = (await req("node.list", {})).nodes || [];
      const phone = nodes.find((x) => /android/i.test(x.platform || "") && (x.commands || []).includes("jarvis.update"));
      if (phone?.connected) {
        const info = await invoke(phone.nodeId, "device.info", {}, 20_000);
        const build = JSON.stringify(info).match(/"appBuild\\?":\s*\\?"(\d+)/)?.[1] ?? "?";
        if (build !== lastSeen) {
          log("phone runs", build);
          lastSeen = build;
        }
        if (build === WANT) {
          log(`phone on ${WANT}`);
          process.exit(0);
        }
        const onScreen = await invoke(phone.nodeId, "jarvis.tinker.eval", { javaScript: "1" }, 15_000).then(() => true, () => false);
        if (onScreen && Date.now() - pushedAt > 5 * 60_000) {
          pushedAt = Date.now();
          log("app on screen: pushing jarvis.update");
          await invoke(phone.nodeId, "jarvis.update", {}, 90_000).then(
            () => log("update pushed"),
            (e) => log("update push failed:", e.message),
          );
        }
      }
    } catch (e) {
      log("round failed:", e.message);
    }
    await sleep(60_000);
  }
  log(`phone still not on ${WANT} after ${HOURS} h; the app installs it at its next cold start or 6-hour check`);
  process.exit(3);
});
