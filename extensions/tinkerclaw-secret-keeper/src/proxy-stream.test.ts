// Secret Keeper turn 08: the gateway's own model client (pi-ai, `openai-completions`) streams through the keeper's
// http verb exactly as a switched provider is configured: baseUrl = the proxy, headers.X-Keeper-Client = the client
// token, apiKey = a placeholder. A real keeperd (Python) sits between pi-ai and a fake HTTPS upstream that speaks
// OpenAI chat SSE. Scratch keys, FAKE values; skipped when age or openssl is missing.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { streamSimple } from "@mariozechner/pi-ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs helper without types
import { keeperAttach, keeperConfirm } from "../../../scripts/lib/keeper-client.mjs";
import { transcribeOpenAiCompatibleAudio } from "../../../src/media-understanding/openai-compatible-audio.js";
import { checkTools } from "../../../src/secret-keeper/test-tools.js";

const HERE = path.dirname(new URL(import.meta.url).pathname);
// Missing age/age-keygen/openssl FAILS (turn 09); KEEPER_ALLOW_SKIP=1 turns that into a visible skip.
const TOOLS = checkTools(["age", "age-keygen"], { openssl: true });
const AGE = TOOLS.found.age ?? "age";
const KEYGEN = TOOLS.found["age-keygen"] ?? "age-keygen";
const FAKE_KEY = "sk-proj-FAKESTREAMFAKESTREAMFAKESTREAMFAKESTREAMFAKE00";
const TOKEN = "FAKEstreamclienttoken0123456789";

describe.skipIf(TOOLS.skip)("a switched provider streams through the keeper (turn 08)", () => {
  let dir = "";
  let keeperd: ChildProcess | null = null;
  let upstream: https.Server | null = null;
  let proxyPort = 0;
  const seen: Record<string, string | string[] | undefined>[] = [];
  let upstreamDone = 0;
  let audioBytes = 0;

  beforeAll(async () => {
    if (TOOLS.missing.length) throw new Error(TOOLS.message);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-stream-"));
    const run = (cmd: string, args: string[]) => {
      const r = spawnSync(cmd, args, { encoding: "utf8" });
      if (r.status !== 0) throw new Error(`${cmd} failed`);
      return r.stdout.trim();
    };
    run("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      path.join(dir, "k.pem"),
      "-out",
      path.join(dir, "c.pem"),
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost",
    ]);
    run(KEYGEN, ["-o", path.join(dir, "keeper.key")]);
    run(KEYGEN, ["-o", path.join(dir, "recovery.key")]);
    const pubs = [
      run(KEYGEN, ["-y", path.join(dir, "keeper.key")]),
      run(KEYGEN, ["-y", path.join(dir, "recovery.key")]),
    ];
    fs.writeFileSync(path.join(dir, "recipients.txt"), pubs.join("\n") + "\n");

    upstream = https.createServer(
      {
        key: fs.readFileSync(path.join(dir, "k.pem")),
        cert: fs.readFileSync(path.join(dir, "c.pem")),
      },
      (req, res) => {
        seen.push({ ...req.headers, path: req.url });
        if (req.url?.endsWith("/audio/transcriptions")) {
          // turn 09: DeepInfra speech; count the multipart upload and answer like Whisper
          let bytes = 0;
          req.on("data", (d: Buffer) => (bytes += d.length));
          req.on("end", () => {
            audioBytes = bytes;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ text: "hello from the keeper" }));
          });
          return;
        }
        req.resume();
        req.on("end", async () => {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          for (const word of ["one ", "two ", "three"]) {
            const chunk = {
              id: "c1",
              object: "chat.completion.chunk",
              created: 1,
              model: "fake",
              choices: [{ index: 0, delta: { content: word }, finish_reason: null }],
            };
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
            await new Promise((r) => setTimeout(r, 600));
          }
          res.write(
            `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          upstreamDone = Date.now();
        });
      },
    );
    await new Promise<void>((r) => upstream!.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as { port: number }).port;

    fs.writeFileSync(
      path.join(dir, "catalogue.json"),
      JSON.stringify({
        services: {
          fakeapi: {
            host: `localhost:${upPort}`,
            header: "Authorization",
            template: "Bearer {key}",
            methods: ["POST"],
            paths: ["/v1/chat/completions", "/v1/audio/transcriptions"],
            tier: "A",
            rate_per_min: 100,
            d2_rules: ["d2-openai"],
          },
        },
      }),
    );
    fs.writeFileSync(path.join(dir, "client-tokens"), `jarvis ${TOKEN}\n`);
    fs.mkdirSync(path.join(dir, "state"));
    const sock = path.join(dir, "k.sock");
    fs.writeFileSync(
      path.join(dir, "keeperd.json"),
      JSON.stringify({
        state_dir: path.join(dir, "state"),
        key: path.join(dir, "keeper.key"),
        recipients: path.join(dir, "recipients.txt"),
        socket: sock,
        socket_group: null,
        proxy_port: 0,
        catalogue: path.join(dir, "catalogue.json"),
        client_tokens: path.join(dir, "client-tokens"),
        // turn 16: this scratch keeper plays root's import, so its own uid may bind from the socket
        bind_uids: [0, process.getuid?.() ?? 0],
        allowed_uids: [process.getuid!()],
        age_bin: AGE,
        rules: path.join(HERE, "..", "rules", "detectors.json"),
        cafile: path.join(dir, "c.pem"),
      }),
    );
    keeperd = spawn(
      "python3",
      [
        "-I",
        path.join(HERE, "..", "keeper", "keeperd.py"),
        "--config",
        path.join(dir, "keeperd.json"),
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    proxyPort = await new Promise<number>((resolve, reject) => {
      let err = "";
      keeperd!.stderr!.on("data", (d) => {
        err += d;
        const m = /proxy 127\.0\.0\.1:(\d+)/.exec(err);
        if (m) resolve(Number(m[1]));
      });
      setTimeout(() => reject(new Error("keeperd did not start")), 20000);
    });
    const spool = path.join(dir, "aaaabbbb.age");
    spawnSync(AGE, [...pubs.flatMap((p) => ["-r", p]), "-o", spool], { input: FAKE_KEY });
    expect(await keeperConfirm("aaaabbbb", spool, {}, sock)).toBe(true);
    expect(await keeperAttach("aaaabbbb", "fakeapi", sock)).toBe(true);
  }, 60000);

  afterAll(() => {
    keeperd?.kill("SIGKILL");
    upstream?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("text arrives event by event, and only the keeper's key reaches the vendor", async () => {
    const model = {
      id: "fake-model",
      name: "fake",
      api: "openai-completions",
      provider: "fakeapi",
      baseUrl: `http://127.0.0.1:${proxyPort}/fakeapi/v1`,
      headers: { "X-Keeper-Client": TOKEN },
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8000,
      maxTokens: 100,
    } as const;
    const t0 = Date.now();
    const deltas: { text: string; at: number }[] = [];
    const s = streamSimple(
      model as never,
      { messages: [{ role: "user", content: "hi", timestamp: t0 }] } as never,
      { apiKey: "keeper-proxy" },
    );
    for await (const ev of s as AsyncIterable<{ type: string; delta?: string }>) {
      if (ev.type === "text_delta" && ev.delta) deltas.push({ text: ev.delta, at: Date.now() });
    }
    expect(deltas.map((d) => d.text).join("")).toBe("one two three");
    expect(deltas[0].at).toBeLessThan(upstreamDone - 900); // the first word arrived while the upstream was still writing
    expect(seen).toHaveLength(1);
    expect(seen[0].authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(seen[0]["x-keeper-client"]).toBeUndefined();
    expect(String(seen[0].authorization)).not.toContain("keeper-proxy");
  }, 60000);

  // Turn 09: the gateway's audio transcription (the DeepInfra media provider calls this) goes through a guarded fetch
  // that refuses loopback unless the provider config says request.allowPrivateNetwork (only LLM streams are
  // auto-allowed). switch-consumer.py sets it for providers with media use; this test is the proof both ways.
  const audio = () => ({
    buffer: Buffer.alloc(300_000, 7),
    fileName: "note.ogg",
    mime: "audio/ogg",
    apiKey: "keeper-proxy",
    baseUrl: `http://127.0.0.1:${proxyPort}/fakeapi/v1`,
    headers: { "X-Keeper-Client": TOKEN },
    provider: "deepinfra",
    defaultBaseUrl: "https://api.deepinfra.com/v1/openai",
    defaultModel: "openai/whisper-large-v3-turbo",
    timeoutMs: 30000,
  });

  it("audio to a loopback keeper is refused without request.allowPrivateNetwork", async () => {
    const before = seen.length;
    await expect(transcribeOpenAiCompatibleAudio(audio() as never)).rejects.toThrow();
    expect(seen.length).toBe(before);
  }, 60000);

  it("audio streams through the keeper with request.allowPrivateNetwork, and only the keeper's key reaches the vendor", async () => {
    const before = seen.length;
    const out = await transcribeOpenAiCompatibleAudio({
      ...audio(),
      request: { allowPrivateNetwork: true },
    } as never);
    expect(out.text).toBe("hello from the keeper");
    expect(seen.length).toBe(before + 1);
    const h = seen[seen.length - 1];
    expect(h.path).toBe("/v1/audio/transcriptions");
    expect(h.authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(h["x-keeper-client"]).toBeUndefined();
    expect(audioBytes).toBeGreaterThan(300_000);
  }, 60000);
});
