package ai.openclaw.app.jarvis

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

// 2026-11-29 (round 5): the location trail's decisions, as plain JVM tests.
class JarvisTrailTest {
  private val min = 60_000L
  private val period = 900_000L
  private val now = 1_795_980_000_000L

  private fun cfg(v: JsonPrimitive?) = JsonObject(if (v == null) emptyMap() else mapOf("trail.periodMs" to v))

  @Test
  fun periodComesFromConfig() {
    // 2026-11-30: the request to Android is 10 minutes. The first night's inexact 15-minute alarm ran 15 to
    // 26 minutes apart, and the owner asked for the request to be 10.
    assertEquals(600_000L, JarvisTrail.periodMs(cfg(null)))
    assertEquals(900_000L, JarvisTrail.periodMs(cfg(JsonPrimitive(900_000))))
    assertEquals(0L, JarvisTrail.periodMs(cfg(JsonPrimitive(0))))
    assertEquals(600_000L, JarvisTrail.periodMs(cfg(JsonPrimitive(600_000))))
    assertEquals(300_000L, JarvisTrail.periodMs(cfg(JsonPrimitive(1_000))))
    assertEquals(300_000L, JarvisTrail.periodMs(cfg(JsonPrimitive(-5))))
    assertEquals(3_600_000L, JarvisTrail.periodMs(cfg(JsonPrimitive(86_400_000))))
    assertEquals(1_200_000L, JarvisTrail.periodMs(cfg(JsonPrimitive(1_200_000.0))))
    // A string is not a number: the default.
    assertEquals(600_000L, JarvisTrail.periodMs(cfg(JsonPrimitive("0"))))
  }

  @Test
  fun thePeriodIsATunableWithOneDefault() {
    // The key sits in the app's defaults (and so in the factory config.json, JarvisVerbsTest), which lets a
    // content pack change the trail's rhythm with no install. One number: the constant.
    assertEquals(JsonPrimitive(JarvisTrail.DEFAULT_PERIOD_MS), JarvisConfig.defaults["trail.periodMs"])
    assertEquals(600_000L, JarvisTrail.periodMs(JarvisConfig.defaults))
  }

  @Test
  fun throttleTicksOnlyAfterHalfAPeriod() {
    assertTrue(JarvisTrail.shouldTick(now, 0L, period))
    assertFalse(JarvisTrail.shouldTick(now, now, period))
    assertFalse(JarvisTrail.shouldTick(now, now - period / 2 + 1, period))
    assertTrue(JarvisTrail.shouldTick(now, now - period / 2, period))
    assertTrue(JarvisTrail.shouldTick(now, now - period, period))
    // The wall clock went back: tick rather than wait for it to catch up.
    assertTrue(JarvisTrail.shouldTick(now, now + 60_000L, period))
  }

  @Test
  fun processStartThenItsAlarmGivesOneTick() {
    // The start kick ticks; the alarm that started the process lands seconds later and only re-arms.
    assertTrue(JarvisTrail.shouldTick(now, now - period, period))
    assertFalse(JarvisTrail.shouldTick(now + 5_000L, now, period))
  }

  @Test
  fun alarmIsLastTickPlusPeriodWithinBounds() {
    // Right after a tick: one period.
    assertEquals(period, JarvisTrail.alarmDelayMs(now, now, period))
    // A throttled kick 5 minutes after the tick keeps the old target.
    assertEquals(period - 300_000L, JarvisTrail.alarmDelayMs(now + 300_000L, now, period))
    // Overdue: one minute, not now.
    assertEquals(min, JarvisTrail.alarmDelayMs(now + period + 10_000L, now, period))
    assertEquals(min, JarvisTrail.alarmDelayMs(now + period - 1_000L, now, period))
    // The clock went back: never more than one period.
    assertEquals(period, JarvisTrail.alarmDelayMs(now - 600_000L, now, period))
  }

  @Test
  fun openingTheAppOftenDoesNotStretchTheGap() {
    // Kicks every 100 s after a tick (all throttled) each aim at the same moment: tick + period.
    for (k in 1..4) {
      val at = now + k * 100_000L
      assertFalse(JarvisTrail.shouldTick(at, now, period))
      assertEquals(now + period, at + JarvisTrail.alarmDelayMs(at, now, period))
    }
  }

  @Test
  fun queueKeepsTheNewest5000Lines() {
    val file = File(Files.createTempDirectory("trail").toFile(), "trail.jsonl")
    file.writeText((1..JarvisTrail.MAX_LINES).joinToString("\n", postfix = "\n") { "{\"n\":$it}" })
    JarvisTrail.enqueue(file, "{\"n\":5001}")
    val lines = JarvisLedger.readLines(file)
    assertEquals(5_000, lines.size)
    assertEquals("{\"n\":2}", lines.first())
    assertEquals("{\"n\":5001}", lines.last())
  }

  @Test
  fun queueAppendsBelowTheCap() {
    val file = File(Files.createTempDirectory("trail").toFile(), "trail.jsonl")
    JarvisTrail.enqueue(file, "{\"n\":1}")
    JarvisTrail.enqueue(file, "{\"n\":2}")
    assertEquals(listOf("{\"n\":1}", "{\"n\":2}"), JarvisLedger.readLines(file))
  }

  @Test
  fun gateOnScreen() {
    fun g(
      fine: Boolean,
      coarse: Boolean,
      bg: Boolean,
      on: Boolean,
    ) = JarvisTrail.gate(fine, coarse, bg, onScreen = true, locationOn = on)
    assertEquals("no-permission", g(fine = false, coarse = false, bg = false, on = true))
    assertEquals("no-permission", g(fine = false, coarse = false, bg = true, on = true))
    assertNull(g(fine = true, coarse = false, bg = false, on = true))
    assertNull(g(fine = false, coarse = true, bg = false, on = true))
    assertEquals("location-off", g(fine = true, coarse = true, bg = false, on = false))
  }

  @Test
  fun gateOffScreen() {
    fun g(
      fine: Boolean,
      coarse: Boolean,
      bg: Boolean,
      on: Boolean,
    ) = JarvisTrail.gate(fine, coarse, bg, onScreen = false, locationOn = on)
    assertEquals("no-permission", g(fine = false, coarse = false, bg = true, on = true))
    assertEquals("no-background-permission", g(fine = true, coarse = true, bg = false, on = true))
    assertEquals("no-background-permission", g(fine = false, coarse = true, bg = false, on = false))
    assertEquals("location-off", g(fine = true, coarse = false, bg = true, on = false))
    assertNull(g(fine = true, coarse = false, bg = true, on = true))
    assertNull(g(fine = false, coarse = true, bg = true, on = true))
  }

  @Test
  fun gateMissAtMostOnceAnHour() {
    assertTrue(JarvisTrail.writeGateMiss(now, 0L))
    assertFalse(JarvisTrail.writeGateMiss(now, now))
    assertFalse(JarvisTrail.writeGateMiss(now + 45 * 60_000L, now))
    assertTrue(JarvisTrail.writeGateMiss(now + 60 * 60_000L, now))
    assertTrue(JarvisTrail.writeGateMiss(now - 1_000L, now))
    // A tick every 15 minutes without the permission: 1 line in 4 ticks.
    var last = 0L
    var written = 0
    for (k in 0 until 96) {
      val at = now + k * period
      if (JarvisTrail.writeGateMiss(at, last)) {
        written++
        last = at
      }
    }
    assertEquals(24, written)
  }

  private fun fix(
    ageMs: Long,
    acc: Double?,
    src: String,
  ) = JarvisTrail.Fix(lat = 10.5, lon = 20.25, acc = acc, fixAtMs = now - ageMs, ageMs = ageMs, src = src)

  @Test
  fun pickTakesTheYoungestUnderTheLimit() {
    val a = fix(30_000L, 40.0, "fused:last")
    val b = fix(200_000L, 5.0, "gps:last")
    assertEquals(a, JarvisTrail.pick(listOf(b, a), JarvisTrail.FREE_FIX_MS))
    // Nothing under 2 minutes: nothing free.
    assertNull(JarvisTrail.pick(listOf(b), JarvisTrail.FREE_FIX_MS))
    assertNull(JarvisTrail.pick(emptyList(), JarvisTrail.LAST_FIX_MAX_MS))
    // Under a day the older one counts too.
    assertEquals(b, JarvisTrail.pick(listOf(b), JarvisTrail.LAST_FIX_MAX_MS))
    assertNull(JarvisTrail.pick(listOf(fix(JarvisTrail.LAST_FIX_MAX_MS, 5.0, "gps:last")), JarvisTrail.LAST_FIX_MAX_MS))
  }

  @Test
  fun pickPrefersTheMoreAccurateOfTheSameMoment() {
    val coarse = fix(10_000L, 60.0, "network:last")
    val sharp = fix(50_000L, 8.0, "gps:last")
    val noAcc = fix(5_000L, null, "fused:last")
    assertEquals(sharp, JarvisTrail.pick(listOf(coarse, sharp, noAcc), JarvisTrail.LAST_FIX_MAX_MS))
    // More than a minute apart: the younger wins although it is less accurate.
    val old = fix(10_000L + JarvisTrail.SAME_MOMENT_MS + 1, 3.0, "gps:last")
    assertEquals(coarse, JarvisTrail.pick(listOf(old, coarse), JarvisTrail.LAST_FIX_MAX_MS))
    // Same accuracy: the younger.
    val twin = fix(20_000L, 60.0, "fused:last")
    assertEquals(coarse, JarvisTrail.pick(listOf(twin, coarse), JarvisTrail.LAST_FIX_MAX_MS))
  }

  private val bat = buildJsonObject { put("pct", 81) }

  @Test
  fun fixLineMatchesTheWireFormat() {
    val f = JarvisTrail.Fix(lat = 10.5, lon = 20.25, acc = 18.0, fixAtMs = 1_795_979_998_000L, ageMs = 2_000L, src = "fused")
    assertEquals(
      """{"t":1795980000000,"ok":true,"lat":10.5,"lon":20.25,"acc":18.0,"fixAt":1795979998000,"src":"fused","why":"alarm","app":478999,"ms":2100,"bat":{"pct":81}}""",
      JarvisTrail.fixLine(now, f, "alarm", 478_999, 2_100L, bat),
    )
    // A last-known fix keeps its own fixAt; the accuracy is cut to a tenth of a metre; no bat, no key.
    val last = f.copy(acc = 12.3456, src = "gps:last", fixAtMs = 1_795_970_000_000L)
    assertEquals(
      """{"t":1795980000000,"ok":true,"lat":10.5,"lon":20.25,"acc":12.3,"fixAt":1795970000000,"src":"gps:last","why":"start","app":478999,"ms":40,"bat":{"pct":81}}""",
      JarvisTrail.fixLine(now, last, "start", 478_999, 40L, bat),
    )
    assertEquals(
      """{"t":1795980000000,"ok":true,"lat":10.5,"lon":20.25,"fixAt":1795979998000,"src":"network","why":"open","app":478999,"ms":5}""",
      JarvisTrail.fixLine(now, f.copy(acc = null, src = "network"), "open", 478_999, 5L, null),
    )
  }

  @Test
  fun missLinesMatchTheWireFormat() {
    for (err in listOf("no-permission", "no-background-permission", "location-off", "timeout", "error:SecurityException")) {
      assertEquals(
        """{"t":1795980000000,"ok":false,"err":"$err","why":"alarm","app":478999,"ms":20010,"bat":{"pct":81}}""",
        JarvisTrail.missLine(now, err, "alarm", 478_999, 20_010L, bat),
      )
    }
    assertEquals(
      """{"t":1795980000000,"ok":false,"err":"timeout","why":"boot","app":478999,"ms":1}""",
      JarvisTrail.missLine(now, "timeout", "boot", 478_999, 1L, null),
    )
  }

  @Test
  fun errorNameIsTheClassName() {
    assertEquals("error:SecurityException", JarvisTrail.errName(SecurityException("no")))
    assertEquals("error:IllegalStateException", JarvisTrail.errName(IllegalStateException()))
  }

  @Test
  fun uploadTakesTheOldestLinesUnder256kB() {
    val lines = (1..2_000).map { n -> "{\"n\":$n,\"pad\":\"${"x".repeat(290)}\"}" }
    val sent = JarvisTrail.batch(lines)
    val body = JarvisTrail.body(sent)
    assertTrue(sent.size in 1 until lines.size)
    assertEquals(lines.take(sent.size), sent)
    assertTrue(body.toByteArray().size <= 256_000)
    assertTrue(body.endsWith("}\n"))
    assertEquals(sent.size, body.count { it == '\n' })
  }

  @Test
  fun aSentBatchLeavesLinesQueuedDuringThePost() {
    val file = File(Files.createTempDirectory("trail").toFile(), "trail.jsonl")
    JarvisTrail.enqueue(file, "{\"n\":1}")
    JarvisTrail.enqueue(file, "{\"n\":2}")
    val sent = JarvisTrail.batch(JarvisLedger.readLines(file))
    JarvisTrail.enqueue(file, "{\"n\":3}")
    JarvisLedger.removeSent(file, sent)
    assertEquals(listOf("{\"n\":3}"), JarvisLedger.readLines(file))
  }

  @Test
  fun asksForAllTheTimeOncePerVersion() {
    val v = 478_999
    assertTrue(JarvisTrail.shouldAsk(locationGranted = true, backgroundGranted = false, askedVersion = 0, version = v))
    assertTrue(JarvisTrail.shouldAsk(locationGranted = true, backgroundGranted = false, askedVersion = v - 1, version = v))
    // Asked for this version already: never again, so coming back from the settings page does not loop.
    assertFalse(JarvisTrail.shouldAsk(locationGranted = true, backgroundGranted = false, askedVersion = v, version = v))
    // Granted already, or no location at all (that request comes first, from the app's own setup).
    assertFalse(JarvisTrail.shouldAsk(locationGranted = true, backgroundGranted = true, askedVersion = 0, version = v))
    assertFalse(JarvisTrail.shouldAsk(locationGranted = false, backgroundGranted = false, askedVersion = 0, version = v))
  }

  // 2026-11-29 (round 5 review): an unreadable token kept the chain from being re-armed (the kick threw first).
  @Test
  fun planArmsBeforeAnythingElseAndAnUnreadableTokenKeepsTheChain() {
    // Off: the trail switched off, or not paired. Nothing armed, nothing runs.
    assertEquals(JarvisTrail.Plan(null, tick = false), JarvisTrail.plan(0L, paired = true, nowMs = now, lastTickMs = 0L))
    assertEquals(JarvisTrail.Plan(null, tick = false), JarvisTrail.plan(period, paired = false, nowMs = now, lastTickMs = 0L))
    // The token could not be read: one period ahead, no tick.
    assertEquals(JarvisTrail.Plan(period, tick = false), JarvisTrail.plan(period, paired = null, nowMs = now, lastTickMs = 0L))
    // Due: a tick, and the next alarm one period ahead.
    assertEquals(JarvisTrail.Plan(period, tick = true), JarvisTrail.plan(period, paired = true, nowMs = now, lastTickMs = now - period))
    // Throttled: the old target is kept.
    assertEquals(
      JarvisTrail.Plan(period - 120_000L, tick = false),
      JarvisTrail.plan(period, paired = true, nowMs = now + 120_000L, lastTickMs = now),
    )
  }

  // 2026-11-29 (round 5 review): the post must end inside the tick's budget even when the call under it
  // does not stop on cancel (OkHttp reads a response body blocking, up to its 30 s read timeout).
  @Test
  fun aPostThatDoesNotStopIsLeftAtTheDeadline() {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    // The old shape: withTimeoutOrNull waits for a blocking body to finish.
    val oldStart = System.nanoTime()
    runBlocking { withTimeoutOrNull(100L) { withContext(Dispatchers.IO) { Thread.sleep(1_000L) } } }
    assertTrue((System.nanoTime() - oldStart) / 1_000_000L >= 900L)
    // boundedWait returns at the deadline.
    val start = System.nanoTime()
    assertNull(
      JarvisTrail.boundedWait(scope, 100L) {
        Thread.sleep(3_000L)
        true
      },
    )
    val tookMs = (System.nanoTime() - start) / 1_000_000L
    assertTrue("took $tookMs ms", tookMs < 1_000L)
    // A post that answers in time gives its answer.
    assertEquals(true, JarvisTrail.boundedWait(scope, 2_000L) { true })
    assertEquals(false, JarvisTrail.boundedWait(scope, 2_000L) { false })
  }

  // 2026-11-29 (round 5, first night): the Pi saw no row for 34 minutes and could not tell an alarm that
  // never fired from a post that failed. Each tick now leaves one diary line in the energy ledger.
  @Test
  fun aTickLeavesADiaryLineWithoutCoordinates() {
    val f = JarvisTrail.fixLine(1_000L, fix(ageMs = 0, acc = 18.0, src = "fused"), "alarm", 479999, 2100, null)
    assertEquals("fix:fused", JarvisTrail.didOf(f))
    assertEquals("miss:timeout", JarvisTrail.didOf(JarvisTrail.missLine(1_000L, "timeout", "alarm", 479999, 20010, null)))
    assertEquals("quiet", JarvisTrail.didOf(null))
    assertEquals("unread", JarvisTrail.didOf("{broken"))
    val d = JarvisTrail.diaryLine(1_000L, "alarm", JarvisTrail.didOf(f), queued = 3, post = "no-door", lateMs = 42_000L, idle = true, onScreen = false, app = 479999)
    assertEquals(
      """{"kind":"trail","at":1000,"why":"alarm","did":"fix:fused","queued":3,"post":"no-door","lateMs":42000,"idle":true,"onScreen":false,"app":479999}""",
      d.toString(),
    )
    assertFalse(d.toString().contains("10.5") || d.toString().contains("20.25") || d.containsKey("lat") || d.containsKey("lon"))
    // No alarm time known (the first kick after an install): the key is left out.
    assertFalse(JarvisTrail.diaryLine(1L, "open", "flush", 1, "ok", null, false, true, 1).containsKey("lateMs"))
  }

  @Test
  fun openingTheAppSendsTheWaitingRows() {
    // A kick that does not tick still posts the queue when the app is on screen and rows are waiting.
    assertTrue(JarvisTrail.flushNow(ticking = false, paired = true, onScreen = true, queued = 2))
    assertFalse(JarvisTrail.flushNow(ticking = true, paired = true, onScreen = true, queued = 2)) // the tick posts
    assertFalse(JarvisTrail.flushNow(ticking = false, paired = true, onScreen = false, queued = 2)) // the next tick posts
    assertFalse(JarvisTrail.flushNow(ticking = false, paired = true, onScreen = true, queued = 0))
    assertFalse(JarvisTrail.flushNow(ticking = false, paired = false, onScreen = true, queued = 2))
  }
}
