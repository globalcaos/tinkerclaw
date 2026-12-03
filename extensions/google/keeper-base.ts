// Secret Keeper (turn 11): the ONE extra origin the Google guards accept besides generativelanguage.googleapis.com.
//
// FOR: Gemini through the keeper's proxy. The keeper listens on loopback and adds the key itself, so the configured
//      `models.providers.google.baseUrl` becomes `http://127.0.0.1:<port>/gemini/v1beta`. Only that exact shape passes:
//      http (the proxy is plain HTTP on loopback), host 127.0.0.1 (not "localhost", not another 127.x, not any other
//      private address), a port, the first path segment `gemini` (the keeper's service name), no user info, no query,
//      no fragment. Any other base URL is refused exactly as before.
// WHAT IT GIVES AWAY: someone who can edit openclaw.json can point Gemini at a local process on 127.0.0.1 that is not
//      the keeper. That person already controls the config, so they could already replace the key or the provider;
//      the extra reach is one loopback port that must also answer under /gemini, and the key it would receive is the
//      keeper's placeholder, not the real key (the keeper holds that).
// CHANGE: the keeper's service name or address. A keeper on its own board would be reached through a local forwarder
//      on 127.0.0.1, so this shape stays.

const KEEPER_SERVICE_SEGMENT = "gemini";

function parse(raw: string | undefined): URL | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    return new URL(raw.trim());
  } catch {
    return undefined;
  }
}

/** True only for `http://127.0.0.1:<port>/gemini[/...]` with nothing else in the URL. */
export function isKeeperGeminiBaseUrl(raw: string | undefined): boolean {
  const url = parse(raw);
  if (!url) {
    return false;
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port) {
    return false;
  }
  if (url.username || url.password || url.search || url.hash) {
    return false;
  }
  const first = url.pathname.split("/")[1];
  return first === KEEPER_SERVICE_SEGMENT;
}

/** The keeper's origin (`http://127.0.0.1:<port>`) when the configured base URL is the keeper's; else undefined. */
export function keeperGeminiOrigin(raw: string | undefined): string | undefined {
  return isKeeperGeminiBaseUrl(raw) ? parse(raw)!.origin : undefined;
}

/** `http://127.0.0.1:<port>/gemini` (no API version) when the configured base URL is the keeper's; else undefined. */
export function keeperGeminiRoot(raw: string | undefined): string | undefined {
  const origin = keeperGeminiOrigin(raw);
  return origin ? `${origin}/${KEEPER_SERVICE_SEGMENT}` : undefined;
}
