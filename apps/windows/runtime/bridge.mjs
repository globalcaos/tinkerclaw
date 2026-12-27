import { randomBytes, createHash, sign } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { text } from "node:stream/consumers";
import WebSocket, { WebSocketServer } from "ws";
export const host = "127.0.0.1";
export const secret = () => randomBytes(32).toString("base64url");
export async function listen(server) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}
export function verifiedAgent(child, port) {
  const agent = new http.Agent({ keepAlive: true });
  const checks = new Map();
  child.on("message", (m) => checks.get(m?.verified)?.());
  agent.createConnection = (_, done) => {
    const socket = net.connect(port, host);
    const id = secret();
    let retry;
    function finish(error) {
      if (!checks.delete(id)) return;
      clearInterval(retry);
      clearTimeout(timeout);
      socket.off("error", finish);
      if (error) socket.destroy();
      done(error, socket);
    }
    const timeout = setTimeout(() => finish(new Error("Unconfirmed gateway")), 2000);
    checks.set(id, () => finish(null));
    socket.once("error", finish);
    socket.once("connect", () => {
      function check() {
        if (child.connected) child.send({ check: id, port: socket.localPort }, () => {});
      }
      retry = setInterval(check, 40);
      check();
    });
  };
  return agent;
}
// Sign the unmodified webchat client's challenge as this desktop. No
// device-auth exception. Never forward a gateway device token to the page.
export function identity(privateKey, publicKey) {
  const raw = publicKey.export({ format: "jwk" }).x;
  const id = createHash("sha256").update(Buffer.from(raw, "base64url")).digest("hex");
  return (token, nonce) => {
    const signedAt = Date.now();
    const payload = [
      "v3",
      id,
      "webchat-ui",
      "webchat",
      "operator",
      "operator.admin",
      signedAt,
      token,
      nonce,
      "web",
      "",
    ].join("|");
    return {
      id,
      publicKey: raw,
      signedAt,
      nonce,
      signature: sign(null, Buffer.from(payload), privateKey).toString("base64url"),
    };
  };
}
const bootstrap = `<!doctype html><meta charset=utf-8><title>TinkerClaw</title><body>Opening Tinker…<script>
const ticket=location.hash.slice(1);history.replaceState(null,'','/tinker/');
fetch('/exchange',{method:'POST',headers:{'X-Launch':ticket}}).then(async r=>{if(!r.ok)throw Error();sessionStorage.setItem('tc.launch',await r.text());location.replace('/tinker/')}).catch(()=>document.body.textContent='Open TinkerClaw again to get a new link.');</script>`;
export async function bridge({ port, token, agent, device }) {
  const tickets = new Map(),
    session = secret(),
    cookie = secret();
  const server = http.createServer();
  const front = await listen(server);
  const origin = `http://${host}:${front}`;
  const sockets = new WebSocketServer({ noServer: true });
  const authorized = (req) => req.headers.cookie?.split(/; */).includes(`tc${front}=${cookie}`);
  const valid = (req) =>
    req.headers.host === `${host}:${front}` &&
    (!("origin" in req.headers) || req.headers.origin === origin) &&
    !["cross-site", "same-site"].includes(req.headers["sec-fetch-site"]);
  const options = { host, port, agent, headers: { authorization: `Bearer ${token}` } };
  async function page() {
    const req = http.get({ ...options, path: "/tinker/" });
    req.setTimeout(5000, () => req.destroy(new Error("timeout")));
    const [res] = await once(req, "response");
    const html = await text(res);
    if (
      res.statusCode !== 200 ||
      !html.includes(`window.__TINKER_CONFIG={"token":"${token}"`) ||
      !html.includes('<script type="module"')
    )
      throw Error("Missing built Tinker");
    // Cookies are shared across loopback ports. Only the launch tab holds
    // the second credential, scoped to this origin, including its port.
    return {
      html: html
        .replace(
          `window.__TINKER_CONFIG={"token":"${token}"`,
          `window.__TINKER_CONFIG={"token":sessionStorage.getItem('tc.launch')`,
        )
        .replaceAll(token, ""),
      // The policy names the nonce of this very copy of the page.
      csp: res.headers["content-security-policy"],
      reportOnly: res.headers["content-security-policy-report-only"],
    };
  }
  server.on("request", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const deny = () => res.writeHead(403).end();
    if (!valid(req)) return deny();
    if (req.url === "/launch" && req.method === "GET")
      return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(bootstrap);
    if (req.url === "/exchange" && req.method === "POST" && req.headers.origin === origin) {
      const ticket = req.headers["x-launch"];
      const expiry = tickets.get(ticket);
      tickets.delete(ticket);
      if (!(expiry > Date.now())) return deny();
      return res
        .writeHead(200, {
          "Content-Type": "text/plain",
          "Set-Cookie": `tc${front}=${cookie}; HttpOnly; SameSite=Strict; Path=/`,
        })
        .end(session);
    }
    if (
      req.method === "GET" &&
      (req.url === "/tinker/login" || (req.url === "/tinker/" && !authorized(req)))
    ) {
      return res
        .writeHead(403, { "Content-Type": "text/plain; charset=utf-8" })
        .end("This tab is not connected. Open TinkerClaw on this PC and choose Open Tinker for a new tab.");
    }
    if (
      !authorized(req) ||
      !req.url.startsWith("/tinker/") ||
      req.url.includes("\\") ||
      /%2e|%2f|%5c|\.\./i.test(req.url.split("?")[0])
    )
      return deny();
    if (req.url === "/tinker/" && req.method === "GET") {
      try {
        const { html, csp, reportOnly } = await page();
        if (reportOnly) res.setHeader("Content-Security-Policy-Report-Only", reportOnly);
        // A browser that reads frame-ancestors in a policy ignores X-Frame-Options, so DENY is said here too.
        res.setHeader("Content-Security-Policy", [...(csp ? [csp] : []), "frame-ancestors 'none'"]);
        return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
      } catch {
        return res.destroy();
      }
    }
    const api = req.url.startsWith("/tinker/api/");
    if (
      api
        ? req.headers.authorization !== `Bearer ${session}`
        : req.method !== "GET" ||
          !/^\/tinker\/[\w./-]+\.(?:js|css|png|svg|ico|woff2?|webp|jpg|webmanifest|wasm)(?:\?|$)/i.test(
            req.url,
          )
    )
      return deny();
    const headers = { ...options.headers };
    for (const key of ["content-type", "x-tinker-seat", "accept"])
      if (req.headers[key]) headers[key] = req.headers[key];
    const upstream = http.request(
      { ...options, path: req.url, method: req.method, headers },
      (reply) => {
        const mime = reply.headers["content-type"] ?? "application/octet-stream";
        if (mime.includes("text/html")) {
          reply.resume();
          return deny();
        }
        const csp = reply.headers["content-security-policy"];
        if (!api && csp) res.setHeader("Content-Security-Policy", csp);
        res.writeHead(reply.statusCode, {
          "Content-Type": mime,
          "X-Content-Type-Options": "nosniff",
        });
        reply.on("error", () => res.destroy());
        reply.pipe(res);
      },
    );
    upstream.on("error", () => res.destroy());
    res.once("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/" || !valid(req) || req.headers.origin !== origin || !authorized(req))
      return socket.destroy();
    sockets.handleUpgrade(req, socket, head, (client) => {
      const upstream = new WebSocket(`ws://${host}:${port}`, {
        agent,
        origin,
        handshakeTimeout: 8000,
      });
      const close = () => {
        if (client.readyState < 2) client.terminate();
        if (upstream.readyState < 2) upstream.terminate();
      };
      for (const ws of [client, upstream]) {
        ws.on("error", close);
        ws.on("close", close);
      }
      let nonce,
        requestId,
        connected = false;
      upstream.on("message", (data) => {
        try {
          if (connected) return client.send(data.toString());
          const frame = JSON.parse(data);
          if (frame.event === "connect.challenge") nonce = frame.payload.nonce;
          else if (
            frame.type === "res" &&
            requestId &&
            frame.id === requestId &&
            frame.ok &&
            frame.payload?.type === "hello-ok"
          ) {
            delete frame.payload.auth;
            connected = true;
          } else return close();
          client.send(JSON.stringify(frame));
        } catch {
          close();
        }
      });
      client.on("message", (data) => {
        try {
          if (connected) return upstream.send(data.toString());
          const frame = JSON.parse(data);
          if (
            !nonce ||
            requestId ||
            frame.type !== "req" ||
            frame.method !== "connect" ||
            frame.params.auth?.token !== session ||
            !frame.id
          )
            return close();
          requestId = frame.id;
          upstream.send(
            JSON.stringify({
              type: "req",
              id: requestId,
              method: "connect",
              params: {
                minProtocol: 3,
                maxProtocol: 3,
                client: { id: "webchat-ui", mode: "webchat", platform: "web", version: "0.3" },
                role: "operator",
                scopes: ["operator.admin"],
                caps: ["tool-events"],
                auth: { token },
                device: device(token, nonce),
              },
            }),
          );
        } catch {
          close();
        }
      });
    });
  });
  return {
    port: front,
    origin,
    page,
    launch() {
      for (const [key, expiry] of tickets) if (expiry <= Date.now()) tickets.delete(key);
      const key = secret();
      tickets.set(key, Date.now() + 30000);
      return `${origin}/launch#${key}`;
    },
    close() {
      for (const ws of sockets.clients) ws.terminate();
      server.close();
      server.closeAllConnections();
      agent.destroy();
    },
  };
}
