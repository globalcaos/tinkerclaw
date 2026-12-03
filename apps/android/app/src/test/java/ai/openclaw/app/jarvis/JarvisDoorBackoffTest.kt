package ai.openclaw.app.jarvis

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

// 2026-11-29 (battery C9): retry waits for a door that does not answer, and Retry-After.
class JarvisDoorBackoffTest {
  private val min = 60_000L

  @Test fun theWaitStartsAtTheLoopsIntervalAndDoublesToFifteenMinutes() {
    assertEquals(10_000L, doorBackoffMs(10_000L, 0))
    assertEquals(10_000L, doorBackoffMs(10_000L, 1))
    assertEquals(20_000L, doorBackoffMs(10_000L, 2))
    assertEquals(40_000L, doorBackoffMs(10_000L, 3))
    assertEquals(15 * min, doorBackoffMs(10_000L, 8))
    assertEquals(15 * min, doorBackoffMs(10_000L, 10_000))
    // The recording ticker: 5, 10, 15, 15 minutes.
    assertEquals(listOf(5 * min, 5 * min, 10 * min, 15 * min, 15 * min), (0..4).map { doorBackoffMs(5 * min, it) })
    // A loop already at 15 minutes or more keeps its own interval.
    assertEquals(15 * min, doorBackoffMs(15 * min, 5))
  }

  @Test fun retryAfterCountsOnlyFor401And429InSeconds() {
    assertEquals(30_000L, JarvisDoor.retryAfterMs(429, "30"))
    assertEquals(5_000L, JarvisDoor.retryAfterMs(401, " 5 "))
    assertEquals(15 * min, JarvisDoor.retryAfterMs(429, "999999999999"))
    assertNull(JarvisDoor.retryAfterMs(503, "30"))
    assertNull(JarvisDoor.retryAfterMs(429, null))
    assertNull(JarvisDoor.retryAfterMs(429, "Wed, 21 Oct 2026 07:28:00 GMT"))
    assertNull(JarvisDoor.retryAfterMs(429, "-1"))
  }
}
