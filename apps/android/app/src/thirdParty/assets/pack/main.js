// Jarvis content pack, main script (plan 2026-10-23 "phone app self-update", layer 2).
// Runs inside the app's sandboxed JavaScript engine: no network, no files, no page. The only way out
// is the `jarvis` object, and it only queues the layer-1 verbs (buzz, vibrate, say, play, notify, open,
// keepAwake, badge, setConfig); the app runs them after the handler returns. A throw in "start" rolls
// this pack back. Each handler gets ctx.config (config.json here, then local overrides) and ctx.verbs
// (the shell's verbs version; 2 = notify with every option, raw vibrate, setConfig).
// Change this file or config.json and publish (scripts/phone-door/pack-publish.sh): no APK, no prompt.

jarvis.on("start", function () {});

// The answer to a prompt sent from the phone just before its screen locked. The page is frozen
// then, so the Pi hands the line here (jarvis-call --buzz): buzz first, then speak it.
// A line in another language comes with its wav (2026-10-27): the phone's own voice is English only.
// 2026-11-12: the Pi sends this at the END of the turn. The buzz is the owner's own pattern, kept on the
// phone (app settings, JarvisBuzz.kt): no pattern is named here unless the Pi sends one. A muted voice
// sends no line: the buzz alone.
jarvis.on("answer", function (ev) {
  if (ev.pattern && ev.pattern.length) jarvis.buzz(ev.pattern);
  else jarvis.buzz();
  if (ev.wav) jarvis.play(ev.wav);
  // 2026-12-07: the plain voice at its own pitch, no effects (the effects made it slow and hard to bear).
  else if (ev.text) jarvis.say(ev.text, { fx: false });
});

// A Firebase wake from the gateway. Nothing to do yet; the app already checks for a new pack.
jarvis.on("wake", function () {});
