// The advice printed after "WhatsApp (whatsmeow) failed to start: …".
//
// A Relink DELETES the working pairing (whatsmeow.db). On a store that is
// still linked, an outdated client does not say "err-client-outdated": it
// shows only as "connection failed … (no diagnostic event received)". So a
// generic start failure must point at the self-test, never at the Relink
// button (2026-12-13: the hint was read as "needs a new pairing", and a later
// Relink wiped a pairing that came back by itself after a binary rebuild).
export function whatsmeowStartFailureHint(errText: string): string {
  if (errText.includes("err-client-outdated")) {
    return "Relinking will NOT help: WhatsApp is rejecting this client build as outdated. Rebuild whatsmeow-node (scripts/build-whatsmeow-node.sh).";
  }
  if (
    /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|network|websocket/i.test(
      errText,
    )
  ) {
    return "Network fault: this machine could not reach WhatsApp. Do not Relink: the pairing is fine. Check the internet connection; the channel reconnects by itself.";
  }
  return "Do not Relink yet: a Relink deletes the current pairing. First run `node scripts/whatsmeow-selftest.mjs`; a FAIL (err-client-outdated) means rebuild whatsmeow-node, and the old pairing reconnects by itself.";
}
