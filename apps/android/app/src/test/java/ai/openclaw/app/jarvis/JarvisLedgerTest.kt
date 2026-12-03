package ai.openclaw.app.jarvis

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

// 2026-11-29 (battery): the energy ledger's records, its 400-line cap and its upload bookkeeping.
class JarvisLedgerTest {
  private fun parse(line: String): JsonObject = Json.parseToJsonElement(line).jsonObject

  private fun JsonObject.num(key: String): Long? = this[key]?.jsonPrimitive?.long

  private fun JsonObject.str(key: String): String? = this[key]?.jsonPrimitive?.content

  private val start =
    JarvisLedger.Sample(
      wallMs = 1_793_000_000_000,
      elapsedMs = 50_000,
      uptimeMs = 20_000,
      pct = 81,
      chargeUah = 3_100_000,
      currentUa = -250_000,
      charging = false,
      net = "wifi",
      screenOn = false,
      rxBytes = 1_000,
      txBytes = 400,
    )

  // 2026-11-29: six pushes were accepted by Firebase and never reached the app; the record now says what Firebase
  // says about the push that did arrive (sent time, priority sent and delivered).
  @Test
  fun wakeRecordCarriesWhatFirebaseSaysAboutThePush() {
    val w =
      JarvisLedger.Wake(
        "push",
        cold = false,
        start = start,
        pushReason = "node.invoke",
        pushSentAtMs = start.wallMs - 4_200,
        pushPriority = 2,
        pushOriginalPriority = 1,
      )
    val r = parse(JarvisLedger.wakeRecord(w, start, "gave-up", 1))
    assertEquals(start.wallMs - 4_200, r.num("pushSentAt"))
    assertEquals(4_200L, r.num("pushDelayMs"))
    assertEquals(2L, r.num("pushPrio"))
    assertEquals(1L, r.num("pushOrigPrio"))

    val plain = parse(JarvisLedger.wakeRecord(JarvisLedger.Wake("foreground", cold = false, start = start), start, "idle-drop", 1))
    for (key in listOf("pushSentAt", "pushDelayMs", "pushPrio", "pushOrigPrio")) assertNull(key, plain[key])
  }

  @Test
  fun wakeRecordCarriesTheEpisode() {
    val w = JarvisLedger.Wake("push", cold = true, start = start, pushReason = "node.invoke", bucket = 10, batteryOptIgnored = true)
    w.attempts = 2
    w.connectedElapsedMs = 51_200
    w.connectedUptimeMs = 21_200
    w.addInvoke("location.get", 340)
    w.addInvoke("device.status\nsecret text", 12)
    val end = start.copy(wallMs = start.wallMs + 47_000, elapsedMs = 97_000, uptimeMs = 30_000, pct = 80, rxBytes = 9_000, txBytes = 2_400)
    val r = parse(JarvisLedger.wakeRecord(w, end, "idle-drop", 4321))

    assertEquals("wake", r.str("kind"))
    assertEquals("push", r.str("reason"))
    assertEquals("node.invoke", r.str("pushReason"))
    assertEquals("true", r.str("cold"))
    assertEquals("idle-drop", r.str("ended"))
    assertEquals(4321L, r.num("app"))
    assertEquals(1_200L, r.num("connectMs"))
    assertEquals(45_800L, r.num("linkMs"))
    assertEquals(8_800L, r.num("linkAwakeMs"))
    assertEquals(47_000L, r.num("ms"))
    assertEquals(10_000L, r.num("awakeMs"))
    assertEquals(2L, r.num("attempts"))
    assertEquals(8_000L, r.num("rxBytes"))
    assertEquals(2_000L, r.num("txBytes"))
    assertEquals(10L, r.num("bucket"))
    assertEquals("true", r.str("batteryOptIgnored"))
    assertEquals(81L, r["start"]!!.jsonObject.num("pct"))
    assertEquals(80L, r["end"]!!.jsonObject.num("pct"))
    assertEquals("wifi", r["end"]!!.jsonObject.str("net"))
    val invokes = r["invokes"]!!.jsonArray.map { it.jsonObject }
    assertEquals(listOf("location.get", "device.statussecrettext"), invokes.map { it.str("command") })
    assertEquals(listOf(340L, 12L), invokes.map { it.num("ms") })
  }

  @Test
  fun wakeThatNeverConnectedHasNoLinkTimes() {
    val w = JarvisLedger.Wake("push", cold = false, start = start.copy(rxBytes = null))
    // A counter that went back (reset) gives no byte count rather than a negative one.
    val end = start.copy(elapsedMs = 80_000, uptimeMs = 50_000, rxBytes = 5, txBytes = 100)
    val r = parse(JarvisLedger.wakeRecord(w, end, "gave-up", 1))
    assertNull(r["connectMs"])
    assertNull(r["linkMs"])
    assertNull(r["linkAwakeMs"])
    assertNull(r["rxBytes"])
    assertNull(r["txBytes"])
    assertNull(r["pushReason"])
    assertEquals(30_000L, r.num("ms"))
    assertEquals("gave-up", r.str("ended"))
  }

  @Test
  fun invokesAreCappedButCounted() {
    val w = JarvisLedger.Wake("push", cold = false, start = start)
    repeat(JarvisLedger.MAX_INVOKES + 5) { w.addInvoke("camera.snap", it.toLong()) }
    val r = parse(JarvisLedger.wakeRecord(w, start, "idle-drop", 1))
    assertEquals(JarvisLedger.MAX_INVOKES, r["invokes"]!!.jsonArray.size)
    assertEquals(JarvisLedger.MAX_INVOKES + 5L, r.num("invokeCount"))
  }

  // 2026-11-29: with the link down and the screen off the phone still drew 125 to 134 mA in two of three stretches,
  // and nothing in the record said whether the phone slept or whether this app was working. Each reading now carries
  // both clocks (their difference is deep sleep) and this process's CPU time, with the process's start so two
  // readings of different processes are never compared.
  @Test
  fun readingsCarryTheClocksAndThisProcessCpu() {
    val s = start.copy(cpuMs = 7_000, procStartMs = 1_500)
    val end = s.copy(wallMs = s.wallMs + 60_000, elapsedMs = 110_000, uptimeMs = 22_000, cpuMs = 7_300)
    val r = parse(JarvisLedger.wakeRecord(JarvisLedger.Wake("push", cold = false, start = s), end, "idle-drop", 1))
    val a = r["start"]!!.jsonObject
    val b = r["end"]!!.jsonObject
    assertEquals(50_000L, a.num("el"))
    assertEquals(20_000L, a.num("up"))
    assertEquals(7_000L, a.num("cpu"))
    assertEquals(1_500L, a.num("ps"))
    assertEquals(110_000L, b.num("el"))
    assertEquals(22_000L, b.num("up"))
    assertEquals(7_300L, b.num("cpu"))
    // A reading without the counters (an old sample, or Android gave none) leaves them out.
    val plain = parse(JarvisLedger.fgRecord(start, start, 1))["start"]!!.jsonObject
    assertNull(plain["cpu"])
    assertNull(plain["ps"])
    assertEquals(50_000L, plain.num("el"))
  }

  // 2026-11-29: the app serves its pages through a relay on 127.0.0.1, and Android counts that hop too, so a session
  // showed 42 MB sent that never left the phone. The record carries the relay's own count, to take out.
  @Test
  fun wakeRecordCarriesTheRelayBytes() {
    val w = JarvisLedger.Wake("foreground", cold = false, start = start.copy(relayBytes = 10_000))
    val end = start.copy(elapsedMs = 80_000, rxBytes = 89_000, txBytes = 42_500, relayBytes = 51_000)
    val r = parse(JarvisLedger.wakeRecord(w, end, "idle-drop", 1))
    assertEquals(41_000L, r.num("relayBytes"))
    assertEquals(88_000L, r.num("rxBytes"))
    assertNull(parse(JarvisLedger.wakeRecord(JarvisLedger.Wake("push", cold = false, start = start), end, "idle-drop", 1))["relayBytes"])
  }

  // 2026-11-29: the idle window after a push (45 s) cannot be sized without knowing how the Pi's commands space out
  // inside a wake. Each invoke now says when it arrived, in ms from the wake's start.
  @Test
  fun invokesSayWhenTheyArrived() {
    val w = JarvisLedger.Wake("push", cold = false, start = start)
    w.addInvoke("jarvis.say", 340, endElapsedMs = 53_000)
    w.addInvoke("jarvis.badge", 12, endElapsedMs = 99_012)
    w.addInvoke("jarvis.notify", 20)
    val invokes = parse(JarvisLedger.wakeRecord(w, start, "idle-drop", 1))["invokes"]!!.jsonArray.map { it.jsonObject }
    assertEquals(listOf<Long?>(2_660L, 49_000L, null), invokes.map { it.num("at") })
    assertEquals(listOf(340L, 12L, 20L), invokes.map { it.num("ms") })
  }

  @Test
  fun relayCountsWhatItMoves() {
    val before = JarvisLocalDoor.pumpedBytes()
    val out = java.io.ByteArrayOutputStream()
    JarvisLocalDoor.pipe(java.io.ByteArrayInputStream(ByteArray(40_000) { it.toByte() }), out)
    assertEquals(40_000, out.size())
    assertEquals(40_000L, JarvisLocalDoor.pumpedBytes() - before)
  }

  @Test
  fun fgRecordHasBothEnds() {
    val end = start.copy(wallMs = start.wallMs + 600_000, elapsedMs = 650_000, pct = 77, screenOn = true)
    val r = parse(JarvisLedger.fgRecord(start, end, 9))
    assertEquals("fg", r.str("kind"))
    assertEquals(start.wallMs, r.num("startAt"))
    assertEquals(end.wallMs, r.num("endAt"))
    assertEquals(600_000L, r.num("ms"))
    assertEquals(81L, r["start"]!!.jsonObject.num("pct"))
    assertEquals(77L, r["end"]!!.jsonObject.num("pct"))
  }

  @Test
  fun fileIsCappedOldestFirst() {
    val dir = Files.createTempDirectory("ledger").toFile()
    try {
      val f = File(dir, "ledger.jsonl")
      for (i in 1..JarvisLedger.MAX_LINES + 5) JarvisLedger.appendCapped(f, """{"n":$i}""")
      val lines = JarvisLedger.readLines(f)
      assertEquals(JarvisLedger.MAX_LINES, lines.size)
      assertEquals("""{"n":6}""", lines.first())
      assertEquals("""{"n":${JarvisLedger.MAX_LINES + 5}}""", lines.last())
      // A line with a newline or over the size limit is never written.
      JarvisLedger.appendCapped(f, "a\nb")
      JarvisLedger.appendCapped(f, "x".repeat(JarvisLedger.MAX_LINE_CHARS + 1))
      assertEquals(lines, JarvisLedger.readLines(f))
      assertFalse(File(dir, "ledger.jsonl.tmp").exists())
    } finally {
      dir.deleteRecursively()
    }
  }

  @Test
  fun uploadDropsOnlyWhatWasSent() {
    val dir = Files.createTempDirectory("ledger").toFile()
    try {
      val f = File(dir, "ledger.jsonl")
      listOf("a", "b", "c").forEach { JarvisLedger.appendCapped(f, it) }
      val batch = JarvisLedger.uploadBatch(JarvisLedger.readLines(f))
      assertEquals(listOf("a", "b", "c"), batch)
      JarvisLedger.appendCapped(f, "d") // written while the POST was on its way
      JarvisLedger.removeSent(f, batch)
      assertEquals(listOf("d"), JarvisLedger.readLines(f))
    } finally {
      dir.deleteRecursively()
    }
  }

  @Test
  fun uploadBatchFitsTheLimit() {
    val lines = List(10) { "x".repeat(99) } // 100 chars each with the newline
    assertEquals(3, JarvisLedger.uploadBatch(lines, maxChars = 350).size)
    assertEquals(10, JarvisLedger.uploadBatch(lines).size)
    assertTrue(JarvisLedger.uploadBatch(emptyList()).isEmpty())
  }

  @Test
  fun doorOriginIsTheDoorTheSocketUses() {
    val doors = listOf("http://100.64.0.10:18794", "http://pi.tailnet.ts.net:18794")
    assertEquals("http://pi.tailnet.ts.net:18794", JarvisLedger.doorOrigin(doors, "PI.tailnet.ts.net", 18794))
    assertEquals("http://100.64.0.10:18794", JarvisLedger.doorOrigin(doors, "100.64.0.10", 18794))
    assertNull(JarvisLedger.doorOrigin(doors, "100.64.0.10", 18789))
    assertNull(JarvisLedger.doorOrigin(doors, null, null))
  }

  @Test
  fun cleanNameKeepsNamesOnly() {
    assertEquals("location.get", JarvisLedger.cleanName("location.get"))
    assertEquals("smssend", JarvisLedger.cleanName("sms send"))
    assertEquals("", JarvisLedger.cleanName(null))
    assertEquals(64, JarvisLedger.cleanName("a".repeat(100)).length)
  }
}
