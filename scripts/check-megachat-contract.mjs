#!/usr/bin/env node
// Run after a build. On 2026-12-15 the source tests passed but the bundled resolver
// returned an empty path. Both role prompts vanished. Do not import the source here.
// Default: synthetic root + worker. --desk: count actual roles without logging chat data.
import { fileURLToPath } from "node:url";
import {
  butlerContractFor,
  butlerViewOf,
  defaultTicketToolPath,
  readAreaView,
  readDesk,
  ticketContractFor,
} from "../dist/extensions/tinkerclaw-megachat/butler-contract.js";

const sample = {
  on: true,
  areas: [{ id: "sample" }],
  roots: { sample: "agent:main:tinker:root" },
  chats: { "agent:main:tinker:worker": "sample" },
};
const local = process.argv.includes("--desk");
const input = local ? readDesk() : { state: { choices: { "areas:book": JSON.stringify(sample) } } };
const view = input && readAreaView(input.state, input.requests);
if (!view?.roots.size) {
  console.error("No roots to check: desk missing, disabled or empty.");
  process.exit(2);
}

// The builder can launch the master-sheet refresher next to the desk. Use the real
// roster in memory, but put the desk under a regular file so no refresher can run.
const desk = { ...input, path: `${fileURLToPath(import.meta.url)}/desk.json` };
const tool = defaultTicketToolPath();
const workers = new Map();
let rootsOk = 0;
let readFirstOk = 0;
let ticketsOk = 0;
for (const [area, root] of view.roots) {
  const roster = butlerViewOf(desk.state, desk.requests, root);
  for (const ticket of roster?.tickets ?? []) {
    workers.set(ticket.key, area);
  }
  const contract = butlerContractFor(root, desk);
  if (contract?.areaId === area && contract.block.startsWith("<butler_contract ")) {
    rootsOk++;
    // A nonempty bundle once told every root to dispatch before the required Read.
    // Check the opening instructions, not examples, ticket titles or the master sheet.
    const [opening] = contract.block.split("\nWorked example.", 1);
    const read = opening.indexOf("use the native Read tool");
    const handoff = opening.indexOf("Immediately hand off in one Bash/exec call");
    if (read >= 0 && read < handoff) {
      readFirstOk++;
    }
  }
}
for (const [key, area] of workers) {
  const contract = ticketContractFor(key, desk);
  if (contract?.areaId === area && contract.block.startsWith("<ticket_contract ")) {
    ticketsOk++;
  }
}
console.log(
  `Bundle (${local ? "desk" : "sample"}): ticket CLI ${tool ? "found" : "MISSING"}; root prompts ${rootsOk}/${view.roots.size}; Read before handoff ${readFirstOk}/${view.roots.size}; ticket prompts ${ticketsOk}/${workers.size}.`,
);
if (
  !tool ||
  rootsOk !== view.roots.size ||
  readFirstOk !== view.roots.size ||
  ticketsOk !== workers.size ||
  (!local && workers.size !== 1)
) {
  process.exitCode = 1;
}
