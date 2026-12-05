/**
 * The public key this extension accepts updates from: a raw ed25519 key in base64 (44 characters),
 * printed by `node scripts/browser-extension-sign.mjs keygen`.
 *
 * Empty: updates are not signed. They are taken only from the relay host set in the options, with its
 * token and matching hashes (README, "What protects an update"). This copy holds a key. Once a
 * version with a key is installed, that extension refuses every update its private key has not signed.
 */
export const UPDATE_PUBLIC_KEY = "JtX7gzHjSaHXLoKjO5hk2xLpC4hcIgP2sMrSrwiQJfw=";
