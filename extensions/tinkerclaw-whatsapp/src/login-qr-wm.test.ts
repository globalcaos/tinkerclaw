import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({
  createWmClient: vi.fn(),
  disconnectWmClient: vi.fn(async () => {}),
}));
vi.mock("./session-wm.js", () => session);
vi.mock("./qr-image.js", () => ({ renderQrPngBase64: async (qr: string) => `img-${qr}` }));
vi.mock("./store-guard.js", () => ({
  pairingDeleteRefusal: () => null,
  backupStoreBeforeDelete: async () => null,
}));
vi.mock("./history/live-capture.js", () => ({ bindWmHistoryCapture: () => {} }));

const home = mkdtempSync(path.join(tmpdir(), "wa-login-qr-wm-"));
vi.stubEnv("HOME", home);
vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, ".openclaw"));

const { startWebLoginWithQr, waitForWebLoginWm } = await import("./login-qr-wm.js");

const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() } as never;

type FakeClient = EventEmitter & {
  getQRChannel: () => Promise<void>;
  connect: () => Promise<void>;
  waitForConnection: () => Promise<boolean>;
};

/** Stands in for the Go client: connecting shows `qr`, then the wait for the scan stays open. */
function nextClient(qr: string | null, overrides: Partial<FakeClient> = {}): FakeClient {
  let onQr: (code: string) => void = () => {};
  const client = Object.assign(new EventEmitter(), {
    getQRChannel: vi.fn(async () => {}),
    connect: vi.fn(async () => {
      if (qr) {
        onQr(qr);
      }
    }),
    waitForConnection: vi.fn(() => new Promise<boolean>(() => {})),
    ...overrides,
  }) as FakeClient;
  session.createWmClient.mockImplementationOnce(async (opts: { onQr?: typeof onQr }) => {
    onQr = opts.onQr ?? onQr;
    return client;
  });
  return client;
}

describe("whatsmeow QR login", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    session.createWmClient.mockReset();
    session.disconnectWmClient.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("reports a refused QR channel and ends the client it started", async () => {
    const client = nextClient(null, {
      getQRChannel: vi.fn(async () => {
        throw new Error("store already has a device");
      }),
    });

    await expect(startWebLoginWithQr({ accountId: "refused", runtime })).resolves.toEqual({
      message: "Failed to start WhatsApp login (whatsmeow): Error: store already has a device",
    });
    expect(session.disconnectWmClient).toHaveBeenCalledWith(client);
  });

  it("leaves a newer login alone when an older one times out waiting for its QR", async () => {
    const accountId = "qr-timeout";
    nextClient(null, {
      connect: vi.fn(async () => {
        throw new Error("connection refused");
      }),
    });
    const older = startWebLoginWithQr({ accountId, runtime, timeoutMs: 10_000 });
    await vi.waitFor(() => expect(session.createWmClient).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(100);

    const newerClient = nextClient("qr-newer");
    const newer = await startWebLoginWithQr({ accountId, runtime });
    expect(newer.qrDataUrl).toBe("data:image/png;base64,img-qr-newer");

    await vi.advanceTimersByTimeAsync(10_000);
    expect((await older).message).toContain("Failed to get QR");
    expect(session.disconnectWmClient).not.toHaveBeenCalledWith(newerClient);
  });

  it("does not reconnect a timed-out login once a newer one took over", async () => {
    const accountId = "replaced";
    let endWait: (connected: boolean) => void = () => {};
    nextClient("qr-older", {
      waitForConnection: vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            endWait = resolve;
          }),
      ),
    });
    await startWebLoginWithQr({ accountId, runtime });

    vi.setSystemTime(Date.now() + 4 * 60_000); // the older login expired
    nextClient("qr-newer");
    await startWebLoginWithQr({ accountId, runtime });
    endWait(false);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(session.createWmClient).toHaveBeenCalledTimes(2);
  });

  it("closes the first client before it reconnects with the new credentials", async () => {
    const accountId = "restart-515";
    const first = nextClient("qr-first", { waitForConnection: vi.fn(async () => false) });
    const started = await startWebLoginWithQr({ accountId, runtime });
    expect(started.qrDataUrl).toBe("data:image/png;base64,img-qr-first");

    const fresh = nextClient(null, { waitForConnection: vi.fn(async () => true) });
    await vi.advanceTimersByTimeAsync(3_000);

    expect(session.disconnectWmClient).toHaveBeenCalledWith(first);
    expect(fresh.connect).toHaveBeenCalledOnce();
    await expect(waitForWebLoginWm({ accountId, runtime })).resolves.toMatchObject({
      connected: true,
    });
  });
});
