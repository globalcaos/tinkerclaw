package ai.openclaw.app.jarvis

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// 2026-11-29 (battery A7): the acknowledged FCM token decides when the link may drop and when to send it again.
class JarvisPushTest {
  private val gw = "manual|door.example|18789"
  private val now = 1_800_000_000_000L
  private val hour = 60 * 60 * 1000L

  @Test
  fun dropAllowed_onlyWhenThisGatewayAcknowledgedTheCurrentToken() {
    assertTrue(pushTokenAcked(ackedToken = "t1", ackedGateway = gw, currentToken = "t1", gatewayId = gw))
    assertFalse(pushTokenAcked(ackedToken = "t1", ackedGateway = gw, currentToken = "t2", gatewayId = gw))
    assertFalse(pushTokenAcked(ackedToken = "t1", ackedGateway = "manual|other|1", currentToken = "t1", gatewayId = gw))
  }

  @Test
  fun dropBlocked_whenNothingIsKnown() {
    assertFalse(pushTokenAcked(ackedToken = null, ackedGateway = null, currentToken = "t1", gatewayId = gw))
    assertFalse(pushTokenAcked(ackedToken = "t1", ackedGateway = gw, currentToken = null, gatewayId = gw))
    assertFalse(pushTokenAcked(ackedToken = "t1", ackedGateway = gw, currentToken = "t1", gatewayId = null))
    assertFalse(pushTokenAcked(ackedToken = null, ackedGateway = null, currentToken = null, gatewayId = null))
  }

  @Test
  fun register_skippedForATokenThisGatewayAcknowledgedToday() {
    assertFalse(pushRegisterDue("t1", gw, ackedAtMs = now - 23 * hour, token = "t1", gatewayId = gw, nowMs = now))
    assertFalse(pushRegisterDue("t1", gw, ackedAtMs = now, token = "t1", gatewayId = gw, nowMs = now))
  }

  @Test
  fun register_sentForANewTokenOrGateway() {
    assertTrue(pushRegisterDue(null, null, ackedAtMs = 0L, token = "t1", gatewayId = gw, nowMs = now))
    assertTrue(pushRegisterDue("t1", gw, ackedAtMs = now, token = "t2", gatewayId = gw, nowMs = now))
    assertTrue(pushRegisterDue("t1", "manual|other|1", ackedAtMs = now, token = "t1", gatewayId = gw, nowMs = now))
  }

  @Test
  fun register_sentAgainADayAfterTheAcknowledgement() {
    assertTrue(pushRegisterDue("t1", gw, ackedAtMs = now - 24 * hour, token = "t1", gatewayId = gw, nowMs = now))
    assertTrue(pushRegisterDue("t1", gw, ackedAtMs = now - 30 * 24 * hour, token = "t1", gatewayId = gw, nowMs = now))
  }

  @Test
  fun register_sentWhenTheClockWentBackwards() {
    assertTrue(pushRegisterDue("t1", gw, ackedAtMs = now + hour, token = "t1", gatewayId = gw, nowMs = now))
  }
}
