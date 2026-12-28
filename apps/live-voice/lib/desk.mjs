// Desk1's live-voice-desk service (lane D): speech to text and text to speech over the tailnet.
// Config: ~/.openclaw/data/live-voice.json {"desk":{"url":"http://100.64.0.40:8774","token":"…"}}, mode 600.
// Audio and text pass through memory only; nothing is written here and nothing of the content is logged.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function configFile(env = process.env) {
  return env.LIVE_VOICE_CONFIG || path.join(os.homedir(), ".openclaw", "data", "live-voice.json");
}

export function readDeskConfig(file = configFile()) {
  try {
    const desk = JSON.parse(fs.readFileSync(file, "utf8"))?.desk;
    if (desk && typeof desk.url === "string" && typeof desk.token === "string" && desk.token) {
      return { url: desk.url.replace(/\/+$/, ""), token: desk.token };
    }
  } catch {}
  return null;
}

async function call(cfg, pathAndQuery, init, timeoutMs) {
  if (!cfg) throw new Error(`Desk1 voice is not configured (${configFile()})`);
  const res = await fetch(`${cfg.url}${pathAndQuery}`, {
    ...init,
    headers: { ...init.headers, authorization: `Bearer ${cfg.token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Desk1 ${pathAndQuery.split("?")[0]} answered ${res.status}`);
  return res;
}

/** A Desk1 client; the config is read again on every call, so lane D can write it while we run. */
export function makeDesk({ file = configFile(), fetchTimeoutMs = 15_000 } = {}) {
  return {
    configured: () => !!readDeskConfig(file),
    /** {text, lang, ms} for one utterance. */
    async asr(audio, { lang = "en", prompt = "", contentType = "application/octet-stream" } = {}) {
      const q = new URLSearchParams({
        lang: lang === "es" ? "es" : "en",
        prompt: prompt.slice(0, 400),
      });
      const res = await call(
        readDeskConfig(file),
        `/asr?${q}`,
        { method: "POST", headers: { "content-type": contentType }, body: audio },
        fetchTimeoutMs,
      );
      const j = await res.json();
      return {
        text: String(j?.text ?? "").trim(),
        lang: j?.lang === "es" ? "es" : "en",
        ms: j?.ms ?? null,
      };
    },
    /** WAV bytes for one sentence. */
    async tts(text, lang = "en") {
      const res = await call(
        readDeskConfig(file),
        "/tts",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text: String(text).slice(0, 600),
            lang: lang === "es" ? "es" : "en",
          }),
        },
        fetchTimeoutMs,
      );
      return Buffer.from(await res.arrayBuffer());
    },
  };
}
