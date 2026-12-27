import { subscribe } from "node:diagnostics_channel";
import { isMainThread } from "node:worker_threads";
// Windows process.kill terminates immediately. Ask the CLI to drain instead.
if (isMainThread && process.send && process.env.TC_OWNED === "1") {
  delete process.env.TC_OWNED;
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 30000).unref();
    if (!process.emit("SIGTERM")) process.exit(0);
  }
  process.on("disconnect", stop);
  const peers = new Map();
  subscribe("net.server.socket", ({ socket }) => {
    if (
      socket.localPort !== Number(process.env.OPENCLAW_GATEWAY_PORT) ||
      socket.localAddress !== "127.0.0.1"
    )
      return;
    const port = socket.remotePort;
    peers.set(port, socket);
    socket.once("close", () => {
      if (peers.get(port) === socket) peers.delete(port);
    });
  });
  process.on("message", (m) => {
    if (m === "stop") stop();
    else if (m?.check && peers.has(m.port) && process.connected)
      process.send({ verified: m.check });
  });
}
