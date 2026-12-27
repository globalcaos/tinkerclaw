/**
 * Forensic mode — global toggle, off at gateway start.
 * When enabled, every model call is ALSO archived as one full-payload JSON file in
 * ~/.openclaw/forensic-dumps (dump-writer.ts captureForensicDump). The model is still called, and the
 * panels' per-chat store fills either way. Switch it on by hand: `forensic.setMode {enabled:true}`.
 * FORK 2026-12-24 (bug id `forensic-mode-on-every-connect`): the Tinker page no longer turns it on at
 * connect; a 40 MB-per-call chat made the archive grow 2.4 GB/h on the Pi.
 */

let enabled = false;

export function isForensicMode(): boolean {
  return enabled;
}

export function setForensicMode(value: boolean): void {
  enabled = value;
}
