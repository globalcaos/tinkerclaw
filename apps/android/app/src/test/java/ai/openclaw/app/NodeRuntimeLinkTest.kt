package ai.openclaw.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// 2026-11-29 (battery lane K1): the link decisions NodeRuntime takes off screen, as pure functions.
class NodeRuntimeLinkTest {
  @Test
  fun pushWakeLock_outlivesTheIdleWindowByThirtySeconds() {
    assertEquals(75_000L, pushWakeLockTimeoutMs(45_000L))
    assertEquals(40_000L, pushWakeLockTimeoutMs(10_000L))
  }

  @Test
  fun pushWakeLock_isNeverHeldOverThreeMinutes() {
    assertEquals(180_000L, pushWakeLockTimeoutMs(150_000L))
    assertEquals(180_000L, pushWakeLockTimeoutMs(3_600_000L))
    assertEquals(180_000L, pushWakeLockTimeoutMs(Long.MAX_VALUE - 1))
  }

  @Test
  fun pushWakeLock_alwaysHasAPositiveTimeout() {
    assertEquals(30_000L, pushWakeLockTimeoutMs(0L))
    assertEquals(30_000L, pushWakeLockTimeoutMs(-60_000L))
  }

  private val now = 5_000_000L

  @Test
  fun pushWake_keepsAConnectedLinkWithAnInvokeRunning() {
    assertTrue(pushWakeKeepsLink(nodeConnected = true, invokesInFlight = 1, lastFrameAtElapsedMs = 0L, nowElapsedMs = now))
  }

  @Test
  fun pushWake_keepsAConnectedLinkThatHadAFrameInTheLastTenSeconds() {
    assertTrue(pushWakeKeepsLink(true, 0, lastFrameAtElapsedMs = now - 9_999L, nowElapsedMs = now))
    assertTrue(pushWakeKeepsLink(true, 0, lastFrameAtElapsedMs = now, nowElapsedMs = now))
  }

  @Test
  fun pushWake_reconnectsAQuietLink() {
    assertFalse(pushWakeKeepsLink(true, 0, lastFrameAtElapsedMs = now - 10_000L, nowElapsedMs = now))
    assertFalse(pushWakeKeepsLink(true, 0, lastFrameAtElapsedMs = 0L, nowElapsedMs = now))
    // A frame time ahead of now is not evidence of a live link.
    assertFalse(pushWakeKeepsLink(true, 0, lastFrameAtElapsedMs = now + 1L, nowElapsedMs = now))
  }

  @Test
  fun pushWake_alwaysConnectsWhenTheLinkIsDown() {
    assertFalse(pushWakeKeepsLink(false, 2, lastFrameAtElapsedMs = now - 1L, nowElapsedMs = now))
  }

  // Battery S3: the operator session only while the app is on screen.

  @Test
  fun operatorSession_upOnScreen_downOffScreen_unlessAVoiceSessionKeptIt() {
    assertTrue(operatorSessionWanted(onScreen = true, keptForVoice = false))
    assertTrue(operatorSessionWanted(onScreen = true, keptForVoice = true))
    assertFalse(operatorSessionWanted(onScreen = false, keptForVoice = false))
    assertTrue(operatorSessionWanted(onScreen = false, keptForVoice = true))
  }

  @Test
  fun voiceKeepsOperatorSession_forTalkModeTheMicOrASpokenReply() {
    assertFalse(voiceKeepsOperatorSession(VoiceCaptureMode.Off, micBusy = false, replySpeaking = false))
    assertTrue(voiceKeepsOperatorSession(VoiceCaptureMode.TalkMode, micBusy = false, replySpeaking = false))
    assertTrue(voiceKeepsOperatorSession(VoiceCaptureMode.ManualMic, micBusy = false, replySpeaking = false))
    // The mic is already off, but its last words are still draining, queued, or waiting for the reply.
    assertTrue(voiceKeepsOperatorSession(VoiceCaptureMode.Off, micBusy = true, replySpeaking = false))
    assertTrue(voiceKeepsOperatorSession(VoiceCaptureMode.Off, micBusy = false, replySpeaking = true))
  }

  @Test
  fun linkStatus_operatorOffOnPurpose_showsTheNodeLink_neverOperatorOffline() {
    assertEquals("Connected", linkStatusText(false, true, "Offline", "Connected", operatorOffOnPurpose = true))
    // A "Connecting…" left by refreshGatewayConnection() before the operator session was skipped does not show.
    assertEquals("Connected", linkStatusText(false, true, "Connecting…", "Connected", operatorOffOnPurpose = true))
    assertEquals("Reconnecting…", linkStatusText(false, false, "Offline", "Reconnecting…", operatorOffOnPurpose = true))
    assertEquals("Offline", linkStatusText(false, false, "Offline", "Offline", operatorOffOnPurpose = true))
    for (operator in listOf("Offline", "Connecting…", "Gateway error: x")) {
      for (node in listOf("Connected", "Connecting…", "Gateway error: y", "Offline")) {
        for (nodeUp in listOf(true, false)) {
          val text = linkStatusText(false, nodeUp, operator, node, operatorOffOnPurpose = true)
          assertFalse(text, text.contains("operator"))
        }
      }
    }
  }

  @Test
  fun linkStatus_onScreen_readsAsBefore() {
    assertEquals("Connected", linkStatusText(true, true, "Connected", "Connected", operatorOffOnPurpose = false))
    assertEquals("Connected (node offline)", linkStatusText(true, false, "Connected", "Offline", operatorOffOnPurpose = false))
    assertEquals("Connected (operator offline)", linkStatusText(false, true, "Offline", "Connected", operatorOffOnPurpose = false))
    assertEquals(
      "Connected (operator: Connecting…)",
      linkStatusText(false, true, "Connecting…", "Connected", operatorOffOnPurpose = false),
    )
    assertEquals("Gateway error: x", linkStatusText(false, false, "Gateway error: x", "Offline", operatorOffOnPurpose = false))
    assertEquals("Reconnecting…", linkStatusText(false, false, "Offline", "Reconnecting…", operatorOffOnPurpose = false))
  }

  // Battery S4: off screen without a push wake, a command from the Pi extends the link by the short window only.

  private val idleWindow = 180_000L
  private val pushWindow = 45_000L

  @Test
  fun idleDrop_theLongWindowCountsFromLeavingTheScreen() {
    assertEquals(180_000L, idleDropDueAtMs(leftScreenAtMs = 0L, lastCommandAtMs = 0L, idleDropMs = idleWindow, pushIdleDropMs = pushWindow))
    // A command just before leaving the screen adds nothing.
    assertEquals(1_180_000L, idleDropDueAtMs(1_000_000L, 990_000L, idleWindow, pushWindow))
  }

  @Test
  fun idleDrop_aCommandExtendsByTheShortWindowOnly() {
    assertEquals(180_000L, idleDropDueAtMs(0L, 100_000L, idleWindow, pushWindow))
    assertEquals(215_000L, idleDropDueAtMs(0L, 170_000L, idleWindow, pushWindow))
    assertEquals(645_000L, idleDropDueAtMs(0L, 600_000L, idleWindow, pushWindow))
  }

  @Test
  fun idleDrop_aCommandEveryThreeMinutesNoLongerKeepsTheLinkUpForHours() {
    fun dropAt(due: (lastCommandAtMs: Long) -> Long): Long {
      var lastCommand = 0L
      var t = 0L
      while (t < 6 * 3_600_000L) {
        t += 1_000L
        if (t % 180_000L == 0L) lastCommand = t
        if (t >= due(lastCommand)) return t
      }
      return -1L
    }
    assertEquals(225_000L, dropAt { last -> idleDropDueAtMs(0L, last, idleWindow, pushWindow) })
    // Before: the long window after the last command, so the link never dropped in 6 hours.
    assertEquals(-1L, dropAt { last -> maxOf(0L, last) + idleWindow })
  }
}
