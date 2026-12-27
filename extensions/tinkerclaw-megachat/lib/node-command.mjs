// FORK 2026-12-22: the one place that writes "node <file>" for a chat to run. A checkout in a folder with a space broke
// every ticket command the contracts, the guard and the reminder print.

/** `node <file>` as a shell reads it back: a path with anything but plain characters goes in single quotes. */
export function nodeCommand(file) {
  return /^[\w@%+=:,./-]+$/.test(file) ? `node ${file}` : `node '${file.replaceAll("'", "'\\''")}'`;
}
