import { isLoopbackHost } from "../gateway/net.js";

// The token of each local extension relay, by port. Kept apart from extension-relay.ts so the
// CDP client can send it without loading the relay server (that module is imported lazily).

export const RELAY_AUTH_HEADER = "x-openclaw-relay-token";

const relayTokenByPort = new Map<number, string>();

export function rememberRelayToken(port: number, token: string): void {
  relayTokenByPort.set(port, token);
}

export function forgetRelayToken(port: number): void {
  relayTokenByPort.delete(port);
}

/** The relay token header for a URL of a relay on this machine; nothing for any other URL. */
export function getChromeExtensionRelayAuthHeaders(url: string): Record<string, string> {
  try {
    const parsed = new URL(url);
    const token = isLoopbackHost(parsed.hostname)
      ? relayTokenByPort.get(Number(parsed.port))
      : undefined;
    return token ? { [RELAY_AUTH_HEADER]: token } : {};
  } catch {
    return {};
  }
}
