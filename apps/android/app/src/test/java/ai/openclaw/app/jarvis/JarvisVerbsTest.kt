package ai.openclaw.app.jarvis

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import kotlin.math.abs

// FORK 2026-10-23 (plan "phone app self-update"): verb argument checks, script results, voice-fx.json.
class JarvisVerbsTest {
  @Test
  fun buzzPatterns() {
    assertArrayEquals(longArrayOf(0, 180), buzzTimings(null))
    assertArrayEquals(longArrayOf(0, 250), buzzTimings(JsonPrimitive(250)))
    assertArrayEquals(longArrayOf(0, 100, 50, 100), buzzTimings(Json.parseToJsonElement("[100, 50, 100]")))
    assertArrayEquals(longArrayOf(0, 2000), buzzTimings(JsonPrimitive(99_999)))
    assertTrue(runCatching { buzzTimings(JsonPrimitive("x")) }.isFailure)
    assertTrue(runCatching { buzzTimings(JsonArray(List(21) { JsonPrimitive(10) })) }.isFailure)
    assertTrue(runCatching { buzzTimings(JsonArray(List(6) { JsonPrimitive(2000) })) }.isFailure)
  }

  @Test
  fun openTargets() {
    assertEquals(JarvisOpenTarget.Screen(JarvisScreen.Trip), parseOpenTarget("trip"))
    assertEquals(JarvisOpenTarget.Url("/tinker/#chat"), parseOpenTarget("/tinker/#chat"))
    assertEquals(JarvisOpenTarget.Url("https://example.com/x"), parseOpenTarget("https://example.com/x"))
    for (bad in listOf("", "//evil.com/x", "javascript:alert(1)", "file:///sdcard/x", "nowhere")) {
      assertTrue(bad, runCatching { parseOpenTarget(bad) }.isFailure)
    }
    assertEquals("http://100.64.0.10:18794/tinker/", resolveOnDoor("/tinker/", "http://100.64.0.10:18794/"))
    assertEquals(null, resolveOnDoor("/tinker/", null))
    assertEquals("https://a.b/c", resolveOnDoor("https://a.b/c", null))
  }

  @Test
  fun scriptResultsKeepOnlyLayerOneVerbs() {
    val r =
      JarvisScript.parseResult(
        """{"handled":true,"calls":[{"verb":"buzz","args":{"pattern":[180]}},{"verb":"exec","args":{}},{"verb":"say","args":{"text":"hi"}},"junk"]}""",
      )
    assertTrue(r.handled)
    assertEquals(listOf("buzz", "say"), r.calls.map { it.verb })
    assertEquals(2, r.dropped)
    assertFalse(JarvisScript.parseResult("""{"handled":false}""").handled)
    assertTrue(runCatching { JarvisScript.parseResult("[]") }.isFailure)
  }

  @Test
  fun programRunsTheEventLast() {
    val p = JarvisScript.program("var a=1;", "jarvis.on('x', f);", "answer", JsonObject(mapOf("text" to JsonPrimitive("hi \"there\""))))
    assertTrue(p.trimEnd().endsWith("""__jarvisRun("answer", {"text":"hi \"there\""});"""))
  }

  // The factory pack's voice-fx.json is the one file the page and the app share (step 4).
  private val factoryFx = File("src/thirdParty/assets/pack/voice-fx.json")

  @Test
  fun theFactoryVoiceFxParsesWithEveryField() {
    val fx = VoiceFx.parse(factoryFx.readText())
    assertEquals(1, fx.format)
    assertEquals(4, fx.fork.partials.size)
    assertEquals(3, fx.chain.comb.size)
    // A pack that drops a field is refused, so the app never guesses a number.
    val missing = factoryFx.readText().replace("\"barMix\": 1.5,", "")
    assertTrue(runCatching { VoiceFx.parse(missing) }.isFailure)
  }

  @Test
  fun theVoiceChainKeepsLengthAndStaysFinite() {
    val fx = VoiceFx.parse(factoryFx.readText())
    val sr = 24000
    var ph = 0.0
    val x =
      FloatArray(sr) { i ->
        ph += 2 * Math.PI * (110 + 60.0 * i / sr) / sr
        (0.4 * (kotlin.math.sin(ph) + 0.5 * kotlin.math.sin(2 * ph))).toFloat()
      }
    val y = JarvisVoiceFx.process(x, sr, fx)
    assertEquals(x.size, y.size)
    assertTrue(y.all { it.isFinite() })
    assertTrue(y.maxOf { abs(it) } > 0.01f)
  }

  // 2026-11-25: the general verbs (verbs version 2).
  private fun o(raw: String) = Json.parseToJsonElement(raw) as JsonObject

  @Test
  fun buzzTakesAnyWaveformWithAmplitudes() {
    val owner = longArrayOf(0, 450, 120, 150)
    // no pattern = the owner's buzz, unchanged
    assertArrayEquals(owner, buzzWave(o("{}")) { owner }.first)
    assertNull(buzzWave(o("{}")) { owner }.second)
    // the old pattern form still clamps as before
    assertArrayEquals(longArrayOf(0, 2000), buzzWave(o("""{"pattern": 99999}""")) { owner }.first)
    // raw timings keep their leading delay and allow 0 ms steps and up to 10 s each
    val w = buzzWave(o("""{"timings": [100, 300, 0, 5000], "amplitudes": [0, 255, 0, 80]}""")) { owner }
    assertArrayEquals(longArrayOf(100, 300, 0, 5000), w.first)
    assertArrayEquals(intArrayOf(0, 255, 0, 80), w.second)
    // amplitudes for a pattern: one per step, the leading delay gets 0
    assertArrayEquals(intArrayOf(0, 40, 0, 200), buzzWave(o("""{"pattern": [100, 50, 100], "amplitudes": [40, 0, 200]}""")) { owner }.second)
    for (bad in listOf(
      """{"timings": []}""",
      """{"timings": [0, 10001]}""",
      """{"timings": [0, 0, 0]}""",
      """{"timings": [10000, 10000, 10000, 10000]}""",
      """{"timings": "x"}""",
      """{"timings": [0, 100], "amplitudes": [0, 256]}""",
      """{"timings": [0, 100], "amplitudes": [255]}""",
    )) {
      assertTrue(bad, runCatching { buzzWave(o(bad)) { owner } }.isFailure)
    }
    assertEquals(64, buzzWave(JsonObject(mapOf("timings" to JsonArray(List(64) { JsonPrimitive(100) })))) { owner }.first.size)
  }

  @Test
  fun notifyOldCallsReadAsBefore() {
    val n = parseNotify(o("""{"title": "Zen", "body": "x", "tap": "/zen/?card=1", "priority": "timeSensitive"}"""))
    assertEquals("Zen", n.title)
    assertEquals("high", n.importance)
    assertEquals(JarvisOpenTarget.Url("/zen/?card=1"), n.tap)
    assertTrue(n.sound)
    assertFalse(n.ongoing)
    assertNull(n.tag)
    assertEquals("Jarvis", parseNotify(o("""{"title": " "}""")).title)
    // an unknown old priority meant the normal channel, and still does
    assertEquals("default", parseNotify(o("""{"priority": "passive"}""")).importance)
  }

  @Test
  fun notifyTakesEveryOption() {
    val n =
      parseNotify(
        o(
          """{"title": "T", "body": "B", "importance": "silent", "ongoing": true, "tag": "trip",
            "actions": [{"label": "Open trip", "tap": "trip"}, {"label": "Mail", "tap": "/zen/"}],
            "vibrate": [0, 200, 100, 200], "amplitudes": [0, 255, 0, 120]}""",
        ),
      )
    assertEquals("silent", n.importance)
    assertFalse("silent means no sound", n.sound)
    assertTrue(n.ongoing)
    assertEquals("trip", n.tag)
    assertEquals(listOf("Open trip" to JarvisOpenTarget.Screen(JarvisScreen.Trip), "Mail" to JarvisOpenTarget.Url("/zen/")), n.actions)
    assertArrayEquals(longArrayOf(0, 200, 100, 200), n.vibrate)
    assertArrayEquals(intArrayOf(0, 255, 0, 120), n.amplitudes)
    assertEquals("high", parseNotify(o("""{"channel": "high"}""")).importance)
    assertFalse(parseNotify(o("""{"sound": false}""")).sound)
    assertEquals(7, parseNotify(o("""{"id": 7}""")).id)
    // the configured default applies when the call names none
    assertEquals("high", parseNotify(o("{}"), "timeSensitive").importance)
    val c = parseNotify(o("""{"tag": "trip", "cancel": true}"""))
    assertTrue(c.cancel)
    for (bad in listOf(
      """{"importance": "loud"}""",
      """{"cancel": true}""",
      """{"actions": [{"label": "a", "tap": "trip"}, {"label": "b", "tap": "trip"}, {"label": "c", "tap": "trip"}, {"label": "d", "tap": "trip"}]}""",
      """{"actions": [{"label": "", "tap": "trip"}]}""",
      """{"actions": [{"label": "x", "tap": "javascript:alert(1)"}]}""",
      """{"vibrate": [0, 0]}""",
    )) {
      assertTrue(bad, runCatching { parseNotify(o(bad)) }.isFailure)
    }
  }

  @Test
  fun configLayersAndChanges() {
    val merged = JarvisConfig.merge(JarvisConfig.defaults, o("""{"buzz.long": 600, "pack.own": "x"}"""), o("""{"buzz.long": 700, "pack.own": null}"""))
    assertEquals(700L, JarvisConfig.long(merged, "buzz.long", 450, 20, 2000))
    assertNull(merged["pack.own"])
    assertEquals(150L, JarvisConfig.long(merged, "buzz.short", 150, 10, 2000))
    // clamped, and a string where a number belongs falls back to the default
    assertEquals(10_000L, JarvisConfig.long(o("""{"k": 1}"""), "k", 45_000, 10_000, 3_600_000))
    assertEquals(45_000L, JarvisConfig.long(o("""{"k": "soon"}"""), "k", 45_000, 10_000, 3_600_000))
    val next = JarvisConfig.applyChange(o("""{"a": 1, "b": 2}"""), o("""{"c": [1, 2], "a": null}"""), listOf("b"))
    assertEquals(o("""{"c": [1, 2]}"""), next)
    assertTrue(runCatching { JarvisConfig.applyChange(o("{}"), o("""{"../x": 1}"""), emptyList()) }.isFailure)
    val big = JsonObject(mapOf("k" to JsonPrimitive("x".repeat(JarvisConfig.MAX_OVERRIDE_CHARS))))
    assertTrue(runCatching { JarvisConfig.applyChange(o("{}"), big, emptyList()) }.isFailure)
    assertEquals(o("{}"), JarvisConfig.parse("not json"))
  }

  @Test
  fun theFactoryConfigHoldsTheDefaults() {
    // The APK's config.json and the code's defaults must agree, so a pack edit starts from the real values.
    assertEquals(JarvisConfig.defaults, JarvisConfig.parse(File("src/thirdParty/assets/pack/config.json").readText()))
  }

  @Test
  fun theOwnerBuzzKeepsItsLengths() {
    assertEquals(listOf(450L, 120L, 150L, 120L, 150L), JarvisBuzz.steps("— · ·"))
    assertEquals(listOf(600L, 50L, 100L), JarvisBuzz.steps("— ·", long = 600, short = 100, gap = 50))
  }

  @Test
  fun scriptsMayCallTheConfigVerb() {
    val r = JarvisScript.parseResult("""{"handled":true,"calls":[{"verb":"config","args":{"set":{"a":1}}},{"verb":"notify","args":{"tag":"t","cancel":true}}]}""")
    assertEquals(listOf("config", "notify"), r.calls.map { it.verb })
    assertEquals(2, JarvisVerbs.VERSION)
  }
}
