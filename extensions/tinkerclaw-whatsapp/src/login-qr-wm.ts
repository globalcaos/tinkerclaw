/**
 * QR login flow using whatsmeow-node.
 * Drop-in alternative to login-qr.ts (Baileys).
 */

import { randomUUID } from "node:crypto";
import { danger, info, success } from "openclaw/plugin-sdk/runtime-env";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { resolveWhatsAppAccount } from "./accounts.js";
import { getActiveWebListener } from "./active-listener.js";
import { renderQrPngBase64 } from "./qr-image.js";
import { createWmClient, disconnectWmClient, type WhatsmeowClient } from "./session-wm.js";
import { backupStoreBeforeDelete, pairingDeleteRefusal } from "./store-guard.js";

interface ActiveWmLogin {
  accountId: string;
  id: string;
  client: WhatsmeowClient;
  startedAt: number;
  qr?: string;
  qrDataUrl?: string;
  connected: boolean;
  error?: string;
  connectionPromise: Promise<void>;
}

const ACTIVE_LOGIN_TTL_MS = 3 * 60_000;
// Longer than the 120 s waitForConnection below, so the Node client does not cut it at 30 s.
const LOGIN_COMMAND_TIMEOUT_MS = 150_000;
const activeLogins = new Map<string, ActiveWmLogin>();

function isLoginFresh(login: ActiveWmLogin): boolean {
  return Date.now() - login.startedAt < ACTIVE_LOGIN_TTL_MS;
}

async function resetActiveLogin(accountId: string): Promise<void> {
  const login = activeLogins.get(accountId);
  if (login) {
    await disconnectWmClient(login.client);
    activeLogins.delete(accountId);
  }
}

/**
 * Start a QR-based WhatsApp login using whatsmeow-node.
 * Returns a data-URL PNG of the QR code for the caller to display.
 */
export async function startWebLoginWithQr(
  opts: {
    verbose?: boolean;
    timeoutMs?: number;
    force?: boolean;
    accountId?: string;
    runtime?: RuntimeEnv;
  } = {},
): Promise<{ qrDataUrl?: string; message: string }> {
  const runtime =
    opts.runtime ?? ({ log: (...args: unknown[]) => console.log(...args) } as RuntimeEnv);
  const { loadConfig: _loadConfig } = await import("openclaw/plugin-sdk/config-runtime");
  const cfg = _loadConfig();
  const account = resolveWhatsAppAccount({ cfg, accountId: opts.accountId });
  const authDirResolved = (await import("openclaw/plugin-sdk/text-runtime")).resolveUserPath(
    account.authDir,
  );

  // FORK 2026-12-13: never start a pairing over a store that still holds a device
  // (store-guard.ts). The refusal comes back as the message the Channels tab shows.
  const refusal = pairingDeleteRefusal({
    authDir: authDirResolved,
    connected: Boolean(getActiveWebListener(account.accountId)),
  });
  if (refusal) {
    runtime.log(info(`WhatsApp relink refused: ${refusal}`));
    return { message: refusal };
  }

  // Re-use a fresh login if one exists — NEVER kill an active login just because
  // force=true was sent by the UI's refresh poll
  const existing = activeLogins.get(account.accountId);
  if (existing && isLoginFresh(existing) && !existing.error) {
    if (existing.qr && !existing.qrDataUrl) {
      const b64 = await renderQrPngBase64(existing.qr);
      existing.qrDataUrl = `data:image/png;base64,${b64}`;
    }
    if (existing.qrDataUrl) {
      return {
        qrDataUrl: existing.qrDataUrl,
        qrCode: existing.qr,
        message: "QR already active. Scan it in WhatsApp → Linked Devices.",
      };
    }
    // If the login errored (e.g. ERR_QR from stale store), clean up and start fresh
    if (existing.error) {
      await resetActiveLogin(account.accountId);
      const storePath = `${account.authDir}/whatsmeow.db`;
      try {
        const resolvedStore = (await import("openclaw/plugin-sdk/text-runtime")).resolveUserPath(
          storePath,
        );
        const { unlinkSync, existsSync } = await import("node:fs");
        if (existsSync(resolvedStore)) {
          const copy = await backupStoreBeforeDelete(authDirResolved);
          runtime.log(info(`WhatsApp store backed up to ${copy}`));
          unlinkSync(resolvedStore);
          runtime.log(info("Cleared stale whatsmeow store after failed pairing."));
        }
      } catch {
        /* ignore */
      }
      // Fall through to create a fresh login below
    } else {
      // Active login exists but QR hasn't arrived yet — wait for it (up to 15s)
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 500));
        const updated = activeLogins.get(account.accountId);
        if (updated?.qr) {
          if (!updated.qrDataUrl) {
            const b64 = await renderQrPngBase64(updated.qr);
            updated.qrDataUrl = `data:image/png;base64,${b64}`;
          }
          return {
            qrDataUrl: updated.qrDataUrl,
            qrCode: updated.qr,
            message: "QR ready. Scan it in WhatsApp → Linked Devices.",
          };
        }
        if (updated?.error) {
          break;
        }
      }
      return {
        message: "QR generation timed out. Click Relink to try again.",
      };
    } // end else (active login without error)
  } // end if (existing && isLoginFresh && !existing.error)

  await resetActiveLogin(account.accountId);

  // Promise that resolves when first QR arrives
  let resolveQr: ((code: string) => void) | null = null;
  let rejectQr: ((err: Error) => void) | null = null;
  const qrPromise = new Promise<string>((res, rej) => {
    resolveQr = res;
    rejectQr = rej;
  });

  const qrTimer = setTimeout(
    () => {
      rejectQr?.(new Error("Timed out waiting for WhatsApp QR"));
      rejectQr = null;
    },
    Math.max(opts.timeoutMs ?? 60_000, 10000),
  );
  // Prevent unhandled rejection from crashing the gateway
  qrPromise.catch(() => {});

  // When force-relinking, delete stale whatsmeow store to avoid
  // "GetQRChannel can only be called when there's no user ID" error
  if (opts.force) {
    const storePath = `${account.authDir}/whatsmeow.db`;
    const resolvedStore = (await import("openclaw/plugin-sdk/text-runtime")).resolveUserPath(
      storePath,
    );
    try {
      const { unlinkSync, existsSync } = await import("node:fs");
      if (existsSync(resolvedStore)) {
        const copy = await backupStoreBeforeDelete(authDirResolved);
        runtime.log(info(`WhatsApp store backed up to ${copy}`));
        unlinkSync(resolvedStore);
        runtime.log(info("Cleared stale whatsmeow store for fresh pairing."));
      }
    } catch {
      /* ignore */
    }
  }

  // FORK: Import live-capture directly to ensure it's bound during bootstrap
  let bindCapture: ((c: WhatsmeowClient) => void) | null = null;
  try {
    const captureMod = await import("../../tinkerclaw-whatsapp/src/history/live-capture.js");
    bindCapture = captureMod.bindWmHistoryCapture;
  } catch {
    // Will fall back to session-wm.ts binding
  }

  let client: WhatsmeowClient;
  try {
    client = await createWmClient({
      verbose: opts.verbose,
      commandTimeoutMs: LOGIN_COMMAND_TIMEOUT_MS,
      onQr: (code) => {
        const current = activeLogins.get(account.accountId);
        if (current) {
          current.qr = code;
          current.qrDataUrl = undefined;
        }
        if (resolveQr) {
          clearTimeout(qrTimer);
          runtime.log(info("WhatsApp QR received (whatsmeow)."));
          resolveQr(code);
          resolveQr = null;
        } else {
          runtime.log(info("WhatsApp QR refreshed (whatsmeow)."));
          void renderQrPngBase64(code).then((b64) => {
            const c = activeLogins.get(account.accountId);
            if (c && c.qr === code) {
              c.qrDataUrl = `data:image/png;base64,${b64}`;
            }
          });
        }
      },
    });
  } catch (err) {
    clearTimeout(qrTimer);
    return { message: `Failed to start WhatsApp login (whatsmeow): ${String(err)}` };
  }

  // Ensure history capture is bound BEFORE connecting (bootstrap fires on first connect)
  if (bindCapture) {
    try {
      bindCapture(client);
      runtime.log(info("History capture bound to login client."));
    } catch {
      /* session-wm.ts may have already bound it */
    }
  }

  // Debug: log all messages received during bootstrap
  client.on("message", ({ info: msgInfo }) => {
    console.log(
      `[wm-login-bootstrap] message from ${msgInfo.chat} type=${msgInfo.isFromMe ? "fromMe" : "incoming"}`,
    );
  });

  client.on("history_sync", ({ type }) => {
    console.log(`[wm-login-bootstrap] history_sync type=${type}`);
  });

  // Request QR channel then connect (triggers QR emission)
  try {
    await client.getQRChannel();
  } catch (err) {
    clearTimeout(qrTimer);
    await disconnectWmClient(client);
    return { message: `Failed to start WhatsApp login (whatsmeow): ${String(err)}` };
  }

  const login: ActiveWmLogin = {
    accountId: account.accountId,
    id: randomUUID(),
    client,
    startedAt: Date.now(),
    connected: false,
    connectionPromise: Promise.resolve(),
  };
  activeLogins.set(account.accountId, login);
  // False once a newer login took over: this one must then leave the store and the entry alone.
  const isCurrent = () => activeLogins.get(account.accountId)?.id === login.id;

  // Start connection (async — emits QR events, then waits for pairing + 515 restart)
  // After QR scan, WhatsApp sends a 515 disconnect meaning "reconnect with your new creds".
  // We handle this by: detecting the disconnect, waiting for SQLite flush, then creating
  // a FRESH client (the store now has registered credentials) and connecting without QR.
  login.connectionPromise = (async () => {
    try {
      await client.connect();

      // Wait for initial connection (QR scan + pairing)
      const initialConnected = await client.waitForConnection(120_000);
      if (initialConnected) {
        // Connected without 515 — great, we're done
        const cur = activeLogins.get(account.accountId);
        if (cur?.id === login.id) {
          cur.connected = true;
        }
        return;
      }

      // Not connected — likely 515 restart after pairing.
      // The credentials are now saved in whatsmeow.db.
      // Disconnect the old client and create a fresh one.
      runtime.log(info("WhatsApp 515 restart detected — reconnecting with saved credentials..."));

      await disconnectWmClient(client);

      // Wait for SQLite WAL flush
      await new Promise((r) => setTimeout(r, 3000));
      if (!isCurrent()) {
        return;
      }

      // Create a fresh client — it will load the saved credentials from the store
      const freshClient = await createWmClient({
        verbose: opts.verbose,
        commandTimeoutMs: LOGIN_COMMAND_TIMEOUT_MS,
      });

      // Update the login entry with the new client
      if (!isCurrent()) {
        await disconnectWmClient(freshClient);
        return;
      }
      login.client = freshClient;

      // Connect — no QR needed this time, we have stored creds
      await freshClient.connect();
      const reconnected = await freshClient.waitForConnection(30_000);

      if (reconnected) {
        const cur2 = activeLogins.get(account.accountId);
        if (cur2?.id === login.id) {
          cur2.connected = true;
        }
        runtime.log(success("WhatsApp reconnected after 515 restart."));
      } else {
        const cur2 = activeLogins.get(account.accountId);
        if (cur2?.id === login.id) {
          cur2.error = "Connection timed out after 515 restart";
        }
      }
    } catch (err) {
      const cur = activeLogins.get(account.accountId);
      if (cur?.id === login.id) {
        cur.error = String(err);
      }
    }
  })();

  let qrCode: string;
  try {
    qrCode = await qrPromise;
  } catch (err) {
    clearTimeout(qrTimer);
    if (isCurrent()) {
      await resetActiveLogin(account.accountId);
    }
    return { message: `Failed to get QR (whatsmeow): ${String(err)}` };
  }

  const base64 = await renderQrPngBase64(qrCode);
  login.qrDataUrl = `data:image/png;base64,${base64}`;
  return {
    qrDataUrl: login.qrDataUrl,
    qrCode: qrCode,
    message: "Scan this QR in WhatsApp → Linked Devices.",
  };
}

/**
 * Wait for an active whatsmeow login to complete.
 */
export async function waitForWebLoginWm(
  opts: { timeoutMs?: number; runtime?: RuntimeEnv; accountId?: string } = {},
): Promise<{ connected: boolean; message: string }> {
  const runtime =
    opts.runtime ?? ({ log: (...args: unknown[]) => console.log(...args) } as RuntimeEnv);
  const { loadConfig: _loadConfig } = await import("openclaw/plugin-sdk/config-runtime");
  const cfg = _loadConfig();
  const account = resolveWhatsAppAccount({ cfg, accountId: opts.accountId });
  const login = activeLogins.get(account.accountId);

  if (!login) {
    return { connected: false, message: "No active WhatsApp login in progress." };
  }
  if (!isLoginFresh(login)) {
    await resetActiveLogin(account.accountId);
    return { connected: false, message: "The login QR expired. Ask me to generate a new one." };
  }

  const timeoutMs = Math.max(opts.timeoutMs ?? 120_000, 1000);
  const timeout = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), timeoutMs));
  await Promise.race([login.connectionPromise, timeout]);

  if (login.error) {
    const msg = `WhatsApp login failed (whatsmeow): ${login.error}`;
    runtime.log(danger(msg));
    await resetActiveLogin(account.accountId);
    return { connected: false, message: msg };
  }

  if (login.connected) {
    runtime.log(success("✅ Linked! WhatsApp is ready (whatsmeow)."));
    // Don't reset — keep client alive for messaging
    return { connected: true, message: "✅ Linked! WhatsApp is ready." };
  }

  return {
    connected: false,
    message: "Still waiting for the QR scan. Let me know when you've scanned it.",
  };
}
