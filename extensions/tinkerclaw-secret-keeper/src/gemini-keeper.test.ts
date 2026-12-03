// Secret Keeper turn 11: the gateway's own Gemini client (extensions/google) through a real scratch keeperd to a fake
// HTTPS Gemini. Streamed text (transport-stream, SSE) and one media path (audio transcription). The fake vendor must
// see only the keeper's key; the client sends a placeholder. Scratch keys, FAKE values.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs helper without types
import { keeperAttach, keeperConfirm } from "../../../scripts/lib/keeper-client.mjs";
import { checkTools } from "../../../src/secret-keeper/test-tools.js";
import { transcribeGeminiAudio } from "../../google/media-understanding-provider.js";
import { createGoogleGenerativeAiTransportStreamFn } from "../../google/transport-stream.js";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const TOOLS = checkTools(["age", "age-keygen"], { openssl: true });
const AGE = TOOLS.found.age ?? "age";
const KEYGEN = TOOLS.found["age-keygen"] ?? "age-keygen";
// a Google API key shape (d2-google-api-key: AIza + 35), FAKE marker inside
const FAKE_KEY = ["AIza", "FAKEgeminiFAKEgeminiFAKEgemini12345"].join("");
const TOKEN = "FAKEgeminiclienttoken0123456789";

describe.skipIf(TOOLS.skip)("Gemini through the keeper (turn 11)", () => {
  let dir = "";
  let keeperd: ChildProcess | null = null;
  let upstream: https.Server | null = null;
  let proxyPort = 0;
  let streamDone = 0;
  const seen: Array<Record<string, unknown>> = [];

  beforeAll(async () => {
    if (TOOLS.missing.length) throw new Error(TOOLS.message);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-gemini-"));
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
        let bytes = 0;
        req.on("data", (d: Buffer) => (bytes += d.length));
        req.on("end", async () => {
          seen.push({ ...req.headers, path: req.url, bytes });
          if (req.url?.includes(":streamGenerateContent")) {
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            for (const word of ["one ", "two ", "three"]) {
              res.write(
                `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: word }] }, index: 0 }] })}\n\n`,
              );
              await new Promise((r) => setTimeout(r, 600));
            }
            res.end(
              `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "" }] }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 3, totalTokenCount: 4 } })}\n\n`,
            );
            streamDone = Date.now();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ candidates: [{ content: { parts: [{ text: "heard you" }] } }] }),
          );
        });
      },
    );
    await new Promise<void>((r) => upstream!.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as { port: number }).port;
    fs.writeFileSync(
      path.join(dir, "catalogue.json"),
      JSON.stringify({
        services: {
          gemini: {
            host: `localhost:${upPort}`,
            header: "x-goog-api-key",
            template: "{key}",
            methods: ["GET", "POST"],
            paths: ["/v1beta/models", "/v1beta/models/*"],
            // turn 12: the shipped Gemini routes (a plain * no longer matches name:verb)
            routes: [
              ["GET", "/v1beta/models", ["pageSize", "pageToken"]],
              ["POST", "/v1beta/models/*:streamGenerateContent", ["alt"]],
              ["POST", "/v1beta/models/*:generateContent", []],
            ],
            tier: "A",
            rate_per_min: 100,
            d2_rules: ["d2-google-api-key"],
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
        liveness_file: path.join(dir, "live.json"),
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
    expect(await keeperAttach("aaaabbbb", "gemini", sock)).toBe(true);
  }, 60000);

  afterAll(() => {
    keeperd?.kill("SIGKILL");
    upstream?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const base = () => `http://127.0.0.1:${proxyPort}/gemini/v1beta`;

  it("streamed text arrives piece by piece, and only the keeper's key reaches the vendor", async () => {
    const model = {
      id: "gemini-test",
      name: "fake",
      api: "google-generative-ai",
      provider: "google",
      baseUrl: base(),
      headers: { "X-Keeper-Client": TOKEN },
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8000,
      maxTokens: 100,
    };
    const t0 = Date.now();
    const deltas: Array<{ text: string; at: number }> = [];
    const stream = createGoogleGenerativeAiTransportStreamFn()(
      model as never,
      { messages: [{ role: "user", content: "hi", timestamp: t0 }] } as never,
      { apiKey: "keeper-proxy" } as never,
    );
    for await (const ev of stream as AsyncIterable<{
      type: string;
      delta?: string;
      error?: unknown;
    }>) {
      if (ev.type === "text_delta" && ev.delta) deltas.push({ text: ev.delta, at: Date.now() });
      if (ev.type === "error") throw new Error(JSON.stringify(ev.error));
    }
    expect(deltas.map((d) => d.text).join("")).toBe("one two three");
    expect(deltas[0].at).toBeLessThan(streamDone - 900);
    const h = seen[seen.length - 1];
    expect(h.path).toBe("/v1beta/models/gemini-test:streamGenerateContent?alt=sse");
    expect(h["x-goog-api-key"]).toBe(FAKE_KEY);
    expect(h["x-keeper-client"]).toBeUndefined();
  }, 60000);

  it("audio transcription (a media path) goes through the keeper with the header, never ?key=", async () => {
    const before = seen.length;
    const out = await transcribeGeminiAudio({
      buffer: Buffer.alloc(50_000, 3),
      fileName: "note.ogg",
      mime: "audio/ogg",
      apiKey: "keeper-proxy",
      baseUrl: base(),
      headers: { "X-Keeper-Client": TOKEN },
      request: { allowPrivateNetwork: true },
      model: "gemini-test",
      timeoutMs: 30000,
    } as never);
    expect(out.text).toBe("heard you");
    expect(seen.length).toBe(before + 1);
    const h = seen[seen.length - 1];
    expect(h.path).toBe("/v1beta/models/gemini-test:generateContent");
    expect(String(h.path)).not.toContain("key=");
    expect(h["x-goog-api-key"]).toBe(FAKE_KEY);
    expect(h.bytes as number).toBeGreaterThan(50_000);
  }, 60000);

  it("the media guard refuses every other base URL, so nothing is sent", async () => {
    const before = seen.length;
    for (const bad of [
      `http://127.0.0.1:${proxyPort}/openai/v1beta`,
      `http://localhost:${proxyPort}/gemini/v1beta`,
      `http://127.0.0.2:${proxyPort}/gemini/v1beta`,
      `http://127.0.0.1/gemini/v1beta`,
      `http://user:pw@127.0.0.1:${proxyPort}/gemini/v1beta`,
      `http://10.0.0.5:${proxyPort}/gemini/v1beta`,
      `http://evil.example/gemini/v1beta`,
    ]) {
      await expect(
        transcribeGeminiAudio({
          buffer: Buffer.alloc(10, 1),
          fileName: "n.ogg",
          mime: "audio/ogg",
          apiKey: "keeper-proxy",
          baseUrl: bad,
          headers: { "X-Keeper-Client": TOKEN },
          request: { allowPrivateNetwork: true },
          model: "gemini-test",
          timeoutMs: 5000,
        } as never),
        bad,
      ).rejects.toThrow(/generativelanguage\.googleapis\.com/);
    }
    expect(seen.length).toBe(before);
  }, 60000);
});
