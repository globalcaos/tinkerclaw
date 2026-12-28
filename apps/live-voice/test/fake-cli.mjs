// A stand-in for openclaw-ticket.mjs: the two book helpers when imported, and a CLI that prints the fixtures
// and appends {args, root} to $FAKE_CLI_LOG when run. Nothing here talks to a gateway.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function readBook(desk) {
  try {
    const book = JSON.parse(desk?.choices?.["areas:book"]);
    return book?.on === true && Array.isArray(book.areas) ? book : null;
  } catch {
    return null;
  }
}

export function rootsOf(book) {
  const out = new Map();
  for (const a of book?.areas ?? [])
    if (a.id !== "main" && book.roots?.[a.id]) out.set(a.id, book.roots[a.id]);
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (process.env.FAKE_CLI_LOG) {
    fs.appendFileSync(
      process.env.FAKE_CLI_LOG,
      `${JSON.stringify({ args, root: process.env.TC_SESSION_KEY })}\n`,
    );
  }
  const fx = (name) => process.stdout.write(fs.readFileSync(path.join(HERE, "fixtures", name)));
  const key = args.join(" ");
  if (key === "list --json") fx("list.json");
  else if (key === "card list --json") fx("cards.json");
  else if (key === "need list --json") fx("needs.json");
  else if (args[0] === "read")
    process.stdout.write("--- answer 1 of 1\nBuilt the page. Waits for the Desk1 voice.\n");
  else if (args[0] === "send" || args[0] === "stop") process.stdout.write("ok\n");
  else {
    process.stderr.write("unknown\n");
    process.exit(2);
  }
}
