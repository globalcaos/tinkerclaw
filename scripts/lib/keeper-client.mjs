// Client of the Secret Keeper daemon (turn 07). No call returns a secret value.
// FOR: status, confirm (hand an adoption from the spool to the keeper), attach (bind a handle to a service), and the
//      proxy base URL of a service: send the request there with the X-Keeper-Client header and the keeper adds the key.
// CHANGE: moving the keeper to another machine changes KEEPER_SOCKET / KEEPER_PROXY only.
import fs from "node:fs";
import net from "node:net";

export const KEEPER_SOCKET = process.env.KEEPER_SOCKET || "/run/keeper/keeper.sock";
export const KEEPER_PROXY = process.env.KEEPER_PROXY || "http://127.0.0.1:18921";

export function keeperAvailable(sock = KEEPER_SOCKET) {
  return fs.existsSync(sock);
}

export function keeperCall(req, sock = KEEPER_SOCKET, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(sock);
    let buf = "";
    const t = setTimeout(() => {
      c.destroy();
      reject(new Error("keeper: timeout"));
    }, timeoutMs);
    c.on("connect", () => c.write(JSON.stringify(req) + "\n"));
    c.on("data", (d) => {
      buf += d;
      if (buf.endsWith("\n")) {
        clearTimeout(t);
        c.end();
        const out = JSON.parse(buf);
        if (out.ok) resolve(out);
        else reject(new Error(`keeper: ${out.status} ${out.error}`));
      }
    });
    c.on("error", (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

export const keeperStatus = (sock) => keeperCall({ op: "status" }, sock);

export async function keeperConfirm(handle, spoolFile, meta = {}, sock) {
  const ciphertext = fs.readFileSync(spoolFile).toString("base64");
  return (await keeperCall({ op: "confirm", handle, ciphertext, meta }, sock)).ok;
}

export async function keeperAttach(handle, service, sock) {
  return (await keeperCall({ op: "attach", handle, service }, sock)).ok;
}

export function keeperProxyBase(service, proxy = KEEPER_PROXY) {
  return `${proxy.replace(/\/$/, "")}/${service}`;
}

/**
 * The route for a service switched to the keeper (turn 08): { base, headers } when `service` is listed in
 * KEEPER_SERVICES and KEEPER_PROXY and KEEPER_CLIENT_TOKEN are set, else null (the caller keeps its direct path).
 * base is <proxy>/<service>; append the vendor path (for example "/v2/acts/...").
 */
export function keeperRoute(service, env = process.env, program = null) {
  // turn 16: with `program`, its own token KEEPER_TOKEN_<PROGRAM> is used when set, else the shared one
  const own = program
    ? (env[`KEEPER_TOKEN_${program.toUpperCase().replace(/-/g, "_")}`] || "").trim()
    : "";
  const services = (env.KEEPER_SERVICES || "").split(",").map((s) => s.trim());
  const proxy = (env.KEEPER_PROXY || "").trim();
  const token = own || (env.KEEPER_CLIENT_TOKEN || "").trim();
  if (!services.includes(service) || !proxy || !token) return null;
  return { base: `${proxy.replace(/\/$/, "")}/${service}`, headers: { "X-Keeper-Client": token } };
}
