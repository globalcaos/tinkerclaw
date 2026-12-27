package ai.openclaw.app.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class SavedPageTest {
  @Test
  fun coldOfflineStartOpensChatWithoutTakingPendingTap() {
    for (pending in listOf(false, true)) {
      assertEquals(DoorLoad.OpenChat, doorLoad(online = false, reader = false, pending, samePage = false))
    }
  }

  @Test
  fun missesLeavePageIntactAndRecoveryReusesTheDocument() {
    assertEquals(DoorLoad.Wait, doorLoad(false, false, false, true))
    assertEquals(DoorLoad.Reconnect, doorLoad(true, false, false, true))
    assertEquals(DoorLoad.OpenChat, doorLoad(true, false, false, false))
  }

  @Test
  fun readerIsNeverDisplacedByAProbeAndOnlineTapsWinOverChat() {
    for (loaded in listOf(false, true)) {
      assertEquals(DoorLoad.Wait, doorLoad(true, true, false, loaded))
      assertEquals(DoorLoad.Wait, doorLoad(false, true, false, loaded))
      assertEquals(DoorLoad.OpenTap, doorLoad(true, false, true, loaded))
    }
  }

  @Test
  fun probesDoubleThenStayAtOnePerMinute() {
    assertEquals(listOf(15000L, 30000L, 60000L, 60000L), listOf(1, 2, 3, 500).map(::offlineRetryMs))
  }
}
