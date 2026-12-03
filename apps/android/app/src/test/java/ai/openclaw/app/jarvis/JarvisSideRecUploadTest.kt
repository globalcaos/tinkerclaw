package ai.openclaw.app.jarvis

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// 2026-11-29 (battery C10): a recording the door refuses backs off and stops after 5 tries.
class JarvisSideRecUploadTest {
  private val min = 60_000L

  @Test fun aRefusedRecordingWaitsLongerEachTimeAndStopsAfterFiveTries() {
    assertEquals(listOf(5 * min, 10 * min, 15 * min, 15 * min), (1..4).map { JarvisSideRec.refusedRetryInMs(it) })
    assertNull(JarvisSideRec.refusedRetryInMs(5))
    assertNull(JarvisSideRec.refusedRetryInMs(6))
  }

  @Test fun theRefusalRecordSaysWhenTheNextTryMayGo() {
    val now = 1_000_000_000_000L
    assertTrue("never refused", JarvisSideRec.refusalDue(null, now))
    assertEquals(0, JarvisSideRec.refusalCount(null))
    val record = "2 ${now + 10 * min}"
    assertEquals(2, JarvisSideRec.refusalCount(record))
    assertFalse(JarvisSideRec.refusalDue(record, now))
    assertFalse(JarvisSideRec.refusalDue(record, now + 10 * min - 1))
    assertTrue(JarvisSideRec.refusalDue(record, now + 10 * min))
    // A next try further away than any backoff: the clock moved back, so it goes now.
    assertTrue(JarvisSideRec.refusalDue("1 ${now + 2 * 60 * min}", now))
    assertTrue("unreadable record", JarvisSideRec.refusalDue("junk", now))
  }
}
