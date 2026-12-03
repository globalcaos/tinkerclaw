package ai.openclaw.app.node

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// 2026-11-29 (round 5): location.get off screen needs "Allow all the time"; a plain JVM test of the rule.
class LocationGetAllowedTest {
  @Test
  fun onScreenAlwaysAllowed() {
    assertTrue(locationGetAllowed(onScreen = true, backgroundGranted = false))
    assertTrue(locationGetAllowed(onScreen = true, backgroundGranted = true))
  }

  @Test
  fun offScreenNeedsBackgroundPermission() {
    assertTrue(locationGetAllowed(onScreen = false, backgroundGranted = true))
    assertFalse(locationGetAllowed(onScreen = false, backgroundGranted = false))
  }
}
