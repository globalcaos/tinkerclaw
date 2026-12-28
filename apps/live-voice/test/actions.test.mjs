import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { Confirmations, execute, isHush, isNo, isYes, readBack } from "../lib/actions.mjs";

test("yes is a short yes in English or Spanish, with no no, wait or cancel in it", () => {
  for (const y of [
    "yes",
    "Yes.",
    "yeah",
    "yes please",
    "confirm",
    "go ahead",
    "do it",
    "sí",
    "Sí, adelante.",
    "vale",
    "adelante",
    "de acuerdo",
    "ok",
  ]) {
    assert.equal(isYes(y), true, y);
  }
  for (const n of [
    "no",
    "yes but wait",
    "yes, no, cancel",
    "sí, espera",
    "vale no",
    "I said yes to the other thing yesterday maybe",
    "",
    "maybe",
    "not yet",
    // review 2026-12-28 finding 1: everyday follow-ups that only START with a yes word
    "Okay, what else?",
    "Yeah but change the text",
    "Sure, and the oak one?",
    "Sí, pero cambia el texto",
    "Claro, ¿y el otro?",
    "Correct me if I am wrong",
    "Okay so what is Scene doing",
    "Yes to confirm",
    "Si puedes, míralo",
  ]) {
    assert.equal(isYes(n), false, n);
  }
  for (const y of ["Yes, sir.", "Sí, señor.", "yes yes", "okay go ahead", "vale, por favor"]) {
    assert.equal(isYes(y), true, y);
  }
});

test("no and hush", () => {
  for (const n of ["no", "No thanks", "cancel", "cancela", "never mind", "olvídalo"])
    assert.equal(isNo(n), true, n);
  assert.equal(isNo("yes"), false);
  for (const h of ["stop", "Stop!", "quiet", "para", "basta", "cállate"])
    assert.equal(isHush(h), true, h);
  assert.equal(isHush("stop the forest worker"), false, "a stop with a target goes to the brain");
});

test("a confirmation runs once, only from its own session, only before it expires", () => {
  let clock = 1000;
  const c = new Confirmations({ now: () => clock });
  const a = c.create({
    sid: "s1",
    chat: "agent:main:tinker:r",
    ticket: "agent:main:tinker:t",
    title: "T",
    kind: "send",
    text: "go",
  });
  assert.equal(c.pendingFor("s1").id, a.id);
  assert.equal(c.pendingFor("s2"), null);
  assert.deepEqual(c.take(a.id, "s2"), { ok: false, reason: "wrong-session" });
  const ok = c.take(a.id, "s1");
  assert.equal(ok.ok, true);
  assert.equal(ok.item.text, "go");
  assert.deepEqual(c.take(a.id, "s1"), { ok: false, reason: "used" });
  assert.deepEqual(c.take("nope", "s1"), { ok: false, reason: "unknown" });
  const b = c.create({ sid: "s1", chat: "r", ticket: "t", title: "T", kind: "stop" });
  clock += 60_000;
  assert.equal(c.pendingFor("s1"), null);
  assert.deepEqual(c.take(b.id, "s1"), { ok: false, reason: "expired" });
});

test("a new pending action replaces the old one, and cancel works once", () => {
  const c = new Confirmations();
  const a = c.create({ sid: "s1", chat: "r", ticket: "t", title: "T", kind: "stop" });
  const b = c.create({ sid: "s1", chat: "r", ticket: "t", title: "T", kind: "send", text: "x" });
  assert.deepEqual(c.take(a.id, "s1"), { ok: false, reason: "unknown" });
  assert.equal(c.cancel(b.id, "s2"), false);
  assert.equal(c.cancel(b.id, "s1"), true);
  assert.equal(c.cancel(b.id, "s1"), false);
  assert.throws(() => c.create({ sid: "s1", kind: "delete" }), /not a confirmable action/);
});

test("the read-back names the worker and asks for a yes", () => {
  assert.equal(
    readBack({ kind: "send", title: "Forest trees", text: "use oak" }),
    "Send to Forest trees: use oak. Say yes to confirm.",
  );
  assert.equal(
    readBack({ kind: "stop", title: "Forest trees" }, "es"),
    "¿Parar Forest trees? Diga sí para confirmar.",
  );
});

test("execute refuses a ticket that is not in the chat's brief, and runs send and stop through the CLI", async () => {
  const calls = [];
  let sentFile = null;
  const run = async (args, root) => {
    calls.push({ args, root });
    if (args[0] === "send") {
      sentFile = args[2];
      assert.match(fs.readFileSync(args[2], "utf8"), /^use oak\n/);
    }
    return { code: 0, stdout: "ok", stderr: "" };
  };
  const tickets = [{ key: "agent:main:tinker:t1" }];
  const base = { chat: "agent:main:tinker:root", text: "use oak" };
  assert.deepEqual(
    await execute({ ...base, kind: "send", ticket: "agent:main:tinker:other" }, { run, tickets }),
    {
      ok: false,
      error: "ticket not in this mega-chat",
    },
  );
  assert.equal(calls.length, 0);
  assert.deepEqual(
    await execute({ ...base, kind: "send", ticket: "agent:main:tinker:t1" }, { run, tickets }),
    { ok: true },
  );
  assert.deepEqual(
    calls[0].args.filter((_, i) => i !== 2),
    ["send", "agent:main:tinker:t1", "--ask", "use oak"],
  );
  assert.equal(calls[0].root, "agent:main:tinker:root");
  assert.equal(fs.existsSync(sentFile), false, "the brief file is removed after the send");
  assert.deepEqual(
    await execute({ ...base, kind: "stop", ticket: "agent:main:tinker:t1" }, { run, tickets }),
    { ok: true },
  );
  assert.deepEqual(calls[1].args, ["stop", "agent:main:tinker:t1"]);
  const failing = async () => ({ code: 2, stdout: "", stderr: "not your ticket" });
  assert.match(
    (
      await execute(
        { ...base, kind: "stop", ticket: "agent:main:tinker:t1" },
        { run: failing, tickets },
      )
    ).error,
    /stop exit 2: not your ticket/,
  );
});
