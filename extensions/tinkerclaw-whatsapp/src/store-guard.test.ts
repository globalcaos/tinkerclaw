import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  backupStoreBeforeDelete,
  pairingDeleteRefusal,
  PAIRING_STILL_VALID,
  selftestResultPath,
} from "./store-guard.js";

let home: string;
let authDir: string;
const prev = process.env.OPENCLAW_STATE_DIR;

function makeStore(withDevice: boolean) {
  fsSync.mkdirSync(authDir, { recursive: true });
  const db = new Database(path.join(authDir, "whatsmeow.db"));
  db.exec("CREATE TABLE whatsmeow_device (jid TEXT, lid TEXT)");
  if (withDevice) {
    db.prepare("INSERT INTO whatsmeow_device VALUES (?, ?)").run(
      "34600000000:52@s.whatsapp.net",
      null,
    );
  }
  db.close();
}
function writeSelftest(result: "pass" | "fail", at: number) {
  fsSync.mkdirSync(path.dirname(selftestResultPath()), { recursive: true });
  fsSync.writeFileSync(
    selftestResultPath(),
    JSON.stringify({ result, reason: "err-client-outdated", at }),
  );
}

beforeEach(() => {
  home = fsSync.mkdtempSync(path.join(os.tmpdir(), "wa-guard-"));
  process.env.OPENCLAW_STATE_DIR = home;
  authDir = path.join(home, "credentials", "whatsapp", "default");
});
afterEach(() => {
  if (prev === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = prev;
});

describe("WhatsApp pairing delete guard", () => {
  it("allows a pairing when the store holds no device", () => {
    makeStore(false);
    expect(pairingDeleteRefusal({ authDir, connected: false })).toBeNull();
  });

  it("refuses while the store holds a device and no self-test ran", () => {
    makeStore(true);
    expect(pairingDeleteRefusal({ authDir, connected: false })).toBe(PAIRING_STILL_VALID);
  });

  it("refuses while connected, even after a passing self-test", () => {
    makeStore(true);
    writeSelftest("pass", Date.now());
    expect(pairingDeleteRefusal({ authDir, connected: true })).toMatch(/connected/);
  });

  it("refuses when the self-test says the client is the fault", () => {
    makeStore(true);
    writeSelftest("fail", Date.now());
    expect(pairingDeleteRefusal({ authDir, connected: false })).toMatch(/Rebuild whatsmeow-node/);
  });

  it("refuses on a stale passing self-test, allows a fresh one", () => {
    makeStore(true);
    writeSelftest("pass", Date.now() - 2 * 60 * 60_000);
    expect(pairingDeleteRefusal({ authDir, connected: false })).toBe(PAIRING_STILL_VALID);
    writeSelftest("pass", Date.now());
    expect(pairingDeleteRefusal({ authDir, connected: false })).toBeNull();
  });

  it("backs the store up with its device row before a delete", async () => {
    makeStore(true);
    const copy = await backupStoreBeforeDelete(authDir);
    expect(copy).toMatch(/backups\/whatsapp-store-before-relink-.+\/whatsmeow\.db$/);
    const db = new Database(copy!, { readonly: true });
    expect(db.prepare("SELECT jid FROM whatsmeow_device").get()).toEqual({
      jid: "34600000000:52@s.whatsapp.net",
    });
    db.close();
  });
});
