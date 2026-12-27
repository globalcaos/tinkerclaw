#!/usr/bin/env node
// Watch a domain's RDAP record for the transitions that matter when you're
// trying to catch a drop. Prints a verdict line; exits 10 if something changed.
//
//   node domain-drop-watch.mjs fastpaper.com
//
// State snapshot lives in $DOMAIN_WATCH_DIR (default ~/.local/state/domain-watch) so changes survive restarts.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";

const domain = (process.argv[2] || "fastpaper.com").toLowerCase();
const stateFile = `${process.env.DOMAIN_WATCH_DIR || `${process.env.HOME}/.local/state/domain-watch`}/${domain}.json`;

// The registry statuses that mark the drop pipeline, in order of progression.
const MILESTONES = [
  ["pending delete", "🚨 PENDING DELETE — drops in ~5 days. Arm your backorders NOW."],
  [
    "redemption period",
    "⏳ REDEMPTION — owner can still reclaim; no one else can. Drop ~35 days out.",
  ],
  ["auto renew period", "⏳ AUTO-RENEW GRACE — registrar fronted the renewal, owner has not paid."],
];

async function rdap(d) {
  const res = await fetch(`https://rdap.org/domain/${d}`, {
    redirect: "follow",
    headers: { accept: "application/rdap+json" },
  });
  if (!res.ok) throw new Error(`RDAP HTTP ${res.status}`);
  return res.json();
}

const j = await rdap(domain);
const events = Object.fromEntries((j.events || []).map((e) => [e.eventAction, e.eventDate]));
const status = (j.status || []).map((s) => s.toLowerCase()).sort();
const ns = (j.nameservers || []).map((n) => n.ldhName.toLowerCase()).sort();

const now = {
  status,
  expiration: events.expiration || null,
  nameservers: ns,
};

let prev = null;
if (existsSync(stateFile)) {
  try {
    prev = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    /* corrupt snapshot, treat as first run */
  }
}

const changes = [];
if (prev) {
  if (prev.status.join(",") !== now.status.join(",")) {
    changes.push(`status: [${prev.status}] → [${now.status}]`);
  }
  if (prev.expiration !== now.expiration) {
    changes.push(`expiry: ${prev.expiration} → ${now.expiration}`);
  }
  if (prev.nameservers.join(",") !== now.nameservers.join(",")) {
    changes.push(`nameservers: [${prev.nameservers}] → [${now.nameservers}]`);
  }
}

mkdirSync(dirname(stateFile), { recursive: true });
writeFileSync(stateFile, JSON.stringify(now, null, 2));

// Which pipeline stage are we in?
const hit = MILESTONES.find(([needle]) => status.some((s) => s.includes(needle)));
const stage = hit ? hit[1] : "holding — no drop-pipeline status yet.";

console.log(`domain: ${domain}`);
console.log(`status: ${status.join(", ") || "(none)"}`);
console.log(`expiry: ${now.expiration}`);
console.log(`stage:  ${stage}`);

if (!prev) {
  console.log("baseline: first run, snapshot saved.");
  process.exit(0);
}
if (changes.length === 0) {
  console.log("changes: none since last check.");
  process.exit(0);
}
console.log(`CHANGED:\n  ${changes.join("\n  ")}`);
process.exit(10);
