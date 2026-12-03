package ai.openclaw.app.jarvis

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.time.ZoneId
import java.time.ZonedDateTime

// FORK 2026-11-23 (side-key voice recorder): the buzz shapes, the file queue and the door address.
// v2 2026-11-24: pulse/long-buzz timings, the 3 s debounce, pause accounting, the fold check.
class JarvisSideRecTest {
  private val root: File = Files.createTempDirectory("side-rec").toFile()

  @After fun cleanup() {
    root.deleteRecursively()
  }

  private fun onOff(t: LongArray): List<Long> = t.toList().drop(1)

  @Test fun startIsFiveShortPulsesHalfASecondApart() {
    val t = JarvisSideRec.startBuzz()
    assertEquals(0L, t[0])
    assertEquals(listOf(120L, 500L, 120L, 500L, 120L, 500L, 120L, 500L, 120L), onOff(t))
    assertEquals(5 * 120L + 4 * 500L, t.sum())
  }

  @Test fun stopIsOneThreeSecondBuzz() {
    assertEquals(listOf(0L, 3000L), JarvisSideRec.stopBuzz().toList())
  }

  @Test fun startAndStopDifferFromEachOtherEveryAnswerBuzzAndTheRing() {
    val start = onOff(JarvisSideRec.startBuzz())
    val stop = onOff(JarvisSideRec.stopBuzz())
    assertFalse(start == stop)
    for (p in JarvisBuzz.patterns) {
      assertFalse("start equals answer buzz ${p.morse}", p.steps == start)
      assertFalse("stop equals answer buzz ${p.morse}", p.steps == stop)
      // No answer buzz has a 120 ms or a 3 s mark (marks are the even steps; 120 ms is its gap).
      assertTrue(p.steps.filterIndexed { i, _ -> i % 2 == 0 }.none { it == 120L || it == 3000L })
    }
    // JarvisRing repeats 800 ms on / 400 ms off.
    assertFalse(start.contains(800L) || stop.contains(800L))
  }

  @Test fun debounceIgnoresAToggleUnderThreeSecondsAfterTheLast() {
    val d = JarvisSideRec.Debounce()
    assertTrue(d.accept(10_000L))
    assertFalse(d.accept(12_000L)) // the double file seen 2 s apart
    assertFalse(d.accept(12_999L))
    assertTrue(d.accept(13_000L))
    // An ignored toggle does not restart the window: 3 s counts from the last accepted one.
    assertFalse(d.accept(15_000L))
    assertTrue(d.accept(16_000L))
  }

  @Test fun debounceAcceptsTheVeryFirstToggleAtAnyClock() {
    assertTrue(JarvisSideRec.Debounce().accept(0L))
    assertTrue(JarvisSideRec.Debounce().accept(500L))
  }

  @Test fun clockLeavesPausedTimeOut() {
    val c = JarvisSideRec.Clock()
    c.start(1_000L)
    assertEquals(4_000L, c.elapsed(5_000L))
    c.pause(5_000L)
    assertTrue(c.paused)
    assertEquals(4_000L, c.elapsed(60_000L)) // frozen while paused
    c.resume(60_000L)
    assertFalse(c.paused)
    assertEquals(6_000L, c.elapsed(62_000L))
    c.pause(63_000L)
    c.resume(70_000L)
    assertEquals(8_000L, c.stop(71_000L))
    assertEquals(0L, c.elapsed(80_000L))
  }

  @Test fun clockIgnoresDoublePauseAndResumeWithoutPause() {
    val c = JarvisSideRec.Clock()
    c.start(0L)
    c.resume(1_000L) // not paused: no effect
    assertEquals(2_000L, c.elapsed(2_000L))
    c.pause(2_000L)
    c.pause(5_000L) // already paused: no effect
    c.resume(9_000L)
    assertEquals(3_000L, c.elapsed(10_000L))
  }

  @Test fun coverDisplayOnlyWhenFolded() {
    fun s(
      id: Int,
      on: Boolean,
      dp: Int,
    ) = JarvisSideRec.Screen(id, on, id == 0, dp)
    // Open: main display on and wide.
    assertNull(JarvisSideRec.coverDisplay(listOf(s(0, true, 411), s(1, false, 270))))
    // Folded: main off, cover on.
    assertEquals(1, JarvisSideRec.coverDisplay(listOf(s(0, false, 411), s(1, true, 270))))
    // Folded on a phone that maps the cover onto the default display.
    assertEquals(0, JarvisSideRec.coverDisplay(listOf(s(0, true, 270))))
    // Screen off everywhere (locked, dark): nothing to aim at.
    assertNull(JarvisSideRec.coverDisplay(listOf(s(0, false, 411), s(1, false, 270))))
    // Unknown size reads as open.
    assertNull(JarvisSideRec.coverDisplay(listOf(s(0, true, 0))))
  }

  @Test fun levelIsZeroToOneOnALogScale() {
    assertEquals(0f, JarvisSideRec.levelFraction(0), 0f)
    assertEquals(1f, JarvisSideRec.levelFraction(32_767), 0.0001f)
    assertEquals(0f, JarvisSideRec.levelFraction(1), 0f) // -90 dB: below the floor
    assertEquals(0.88f, JarvisSideRec.levelFraction(16_384), 0.01f) // -6 dB
  }

  @Test fun elapsedFormat() {
    assertEquals("0:00", JarvisSideRec.formatElapsed(0L))
    assertEquals("0:07", JarvisSideRec.formatElapsed(7_999L))
    assertEquals("12:34", JarvisSideRec.formatElapsed((12 * 60 + 34) * 1000L))
    assertEquals("1:02:03", JarvisSideRec.formatElapsed((3600 + 2 * 60 + 3) * 1000L))
  }

  @Test fun fileNameSortsByTime() {
    val at = ZonedDateTime.of(2026, 11, 23, 23, 4, 5, 0, ZoneId.of("Europe/Madrid"))
    assertEquals("rec-2026-11-23_23-04-05.m4a", JarvisSideRec.fileName(at))
  }

  @Test fun pendingSkipsTheOneRecordingEmptyAndForeignFiles() {
    fun f(
      name: String,
      body: String = "x",
    ) = File(root, name).apply { writeText(body) }
    val b = f("rec-2026-11-23_10-00-00.m4a")
    val a = f("rec-2026-11-22_10-00-00.m4a")
    val live = f("rec-2026-11-23_11-00-00.m4a")
    f("rec-2026-11-23_09-00-00.m4a", "")
    f("notes.txt")
    File(root, "sent").mkdirs()
    assertEquals(listOf(a, b), JarvisSideRec.pending(root, live))
    assertEquals(listOf(a, b, live), JarvisSideRec.pending(root, null))
  }

  @Test fun pruneDropsSentCopiesAfterTwoWeeks() {
    val now = 1_800_000_000_000L
    val old = File(root, "rec-old.m4a").apply { writeText("x") }
    val fresh = File(root, "rec-new.m4a").apply { writeText("x") }
    old.setLastModified(now - 15L * 24 * 60 * 60 * 1000)
    fresh.setLastModified(now - 13L * 24 * 60 * 60 * 1000)
    assertEquals(1, JarvisSideRec.prune(root, now))
    assertFalse(old.exists())
    assertTrue(fresh.exists())
  }

  @Test fun uploadGoesToTheDoorBackupUnderJarvisRec() {
    val url = JarvisSideRec.uploadUrl("http://100.64.0.10:18794", "rec-2026-11-23_23-04-05.m4a", 42L)
    assertEquals("/door/backup/file", url.encodedPath)
    assertEquals("JarvisRec/rec-2026-11-23_23-04-05.m4a", url.queryParameter("path"))
    assertEquals("42", url.queryParameter("mtime"))
  }

  // v3 2026-11-24: the cover screen (~270-350 dp) gets the compact layout; a short window drops the level line.
  @Test fun layoutFitsTheCoverScreen() {
    assertEquals(JarvisSideRec.Layout.FULL, JarvisSideRec.layoutFor(411, 800))
    assertEquals(JarvisSideRec.Layout.COMPACT, JarvisSideRec.layoutFor(350, 380))
    assertEquals(JarvisSideRec.Layout.COMPACT, JarvisSideRec.layoutFor(411, 400)) // open phone, landscape-short
    assertEquals(JarvisSideRec.Layout.TINY, JarvisSideRec.layoutFor(270, 260))
    assertEquals(JarvisSideRec.Layout.TINY, JarvisSideRec.layoutFor(350, 290))
  }

  @Test
  fun holdRecordsOnlyWhenLockedButAlwaysStops() {
    assertEquals(JarvisSideRec.Hold.TOGGLE, JarvisSideRec.holdAction(locked = true, recordingNow = false))
    assertEquals(JarvisSideRec.Hold.ASSIST, JarvisSideRec.holdAction(locked = false, recordingNow = false))
    assertEquals(JarvisSideRec.Hold.TOGGLE, JarvisSideRec.holdAction(locked = false, recordingNow = true))
    assertEquals(JarvisSideRec.Hold.TOGGLE, JarvisSideRec.holdAction(locked = true, recordingNow = true))
  }
}
