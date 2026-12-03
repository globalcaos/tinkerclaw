package ai.openclaw.app.jarvis

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// 2026-11-29 (round 5): a notification tap opens its card, whatever state the app was in.
class JarvisOpenTapTest {
  private val t0 = 1_795_980_000_000L
  private val door = "http://door.example:18794"
  private val doors = listOf(door, "http://127.0.0.1:18795")

  @Test
  fun aDoorPathIsADoorPageWithOrWithoutAKnownDoor() {
    // Cold start: no door known yet. The path is kept, not dropped.
    assertEquals(OpenRoute.DoorPage("/zen/?card=c1"), openRoute(null, "/zen/?card=c1", emptyList()))
    assertEquals(OpenRoute.DoorPage("/zen/?card=c1"), openRoute(null, "  /zen/?card=c1 ", emptyList()))
  }

  @Test
  fun aFullUrlOnAKnownDoorIsADoorPageNeverTheBrowser() {
    assertEquals(OpenRoute.DoorPage("/zen/?card=c1#top"), openRoute(null, "$door/zen/?card=c1#top", doors))
    assertEquals(OpenRoute.DoorPage("/"), openRoute(null, door, doors))
    assertEquals(OpenRoute.DoorPage("/tinker/"), openRoute(null, "HTTP://DOOR.example:18794/tinker/", doors))
    // On the relay on the phone, too.
    assertEquals(OpenRoute.DoorPage("/zen/"), openRoute(null, "http://127.0.0.1:18795/zen/", doors))
    // Not on the door: the browser, as before. Another port is another origin.
    assertEquals(OpenRoute.Browser("https://example.com/x"), openRoute(null, "https://example.com/x", doors))
    assertEquals(OpenRoute.Browser("http://door.example:8080/zen/"), openRoute(null, "http://door.example:8080/zen/", doors))
    // Door not known (no list, nothing resolved): a full URL cannot be told from another site's.
    assertEquals(OpenRoute.Browser("$door/zen/"), openRoute(null, "$door/zen/", emptyList()))
  }

  @Test
  fun screensAndOtherRoutes() {
    assertEquals(OpenRoute.Screen(JarvisScreen.Trip), openRoute("trip", "/zen/", doors))
    assertEquals(OpenRoute.Screen(JarvisScreen.Tinker), openRoute("tinker", null, doors))
    assertEquals(OpenRoute.None, openRoute(null, null, doors))
    assertEquals(OpenRoute.None, openRoute("nope", "  ", doors))
    // "//host/x" is another host, not a door path.
    assertEquals(OpenRoute.Browser("//example.com/x"), openRoute(null, "//example.com/x", doors))
  }

  @Test
  fun thePendingPageWaitsAndANewerTapReplacesIt() {
    val pending = PendingDoorPage()
    assertTrue(pending.isEmpty())
    assertNull(pending.take(t0))
    pending.offer("/zen/?card=old", t0)
    pending.offer("/zen/?card=new", t0 + 1_000)
    assertFalse(pending.isEmpty())
    assertEquals(2, pending.offers.value)
    assertEquals(PendingDoorPage.Taken.Page("/zen/?card=new"), pending.take(t0 + 2_000))
    // Taken once: a later open of the app is not redirected again.
    assertNull(pending.take(t0 + 3_000))
    assertTrue(pending.isEmpty())
  }

  @Test
  fun aPageThatWaitedMoreThanTenMinutesIsDropped() {
    val pending = PendingDoorPage()
    pending.offer("/zen/?card=c1", t0)
    assertEquals(PendingDoorPage.Taken.Page("/zen/?card=c1"), pending.take(t0 + 10 * 60_000L))
    pending.offer("/zen/?card=c1", t0)
    assertEquals(PendingDoorPage.Taken.Stale(13), pending.take(t0 + 10 * 60_000L + 1))
    assertNull(pending.take(t0 + 10 * 60_000L + 2))
    // A newer tap starts its own ten minutes.
    pending.offer("/zen/?card=c1", t0)
    pending.offer("/zen/?card=c2", t0 + 9 * 60_000L)
    assertEquals(PendingDoorPage.Taken.Page("/zen/?card=c2"), pending.take(t0 + 15 * 60_000L))
    // A clock that reads earlier than the offer is not trusted.
    pending.offer("/zen/?card=c1", t0)
    assertEquals(PendingDoorPage.Taken.Stale(13), pending.take(t0 - 1))
  }

  @Test
  fun theTinkerPageLoadsAPendingPageOnlyWhenItHasADoor() {
    assertEquals(DoorPageStep.Load, doorPageStep(pending = true, online = true, reader = false))
    // Cold start (door resolving) or offline: wait, the door effect loads it when the door answers.
    assertEquals(DoorPageStep.Wait, doorPageStep(pending = true, online = false, reader = false))
    assertEquals(DoorPageStep.Wait, doorPageStep(pending = false, online = true, reader = false))
  }

  @Test
  fun aTapLeavesTheOfflineReader() {
    assertEquals(DoorPageStep.LeaveReader, doorPageStep(pending = true, online = true, reader = true))
    assertEquals(DoorPageStep.LeaveReader, doorPageStep(pending = true, online = false, reader = true))
    // No tap: the reader stays.
    assertEquals(DoorPageStep.Wait, doorPageStep(pending = false, online = true, reader = true))
  }

  // 2026-11-29 (round 5 B1): Back from a card opened by a cold tap shows the chat; nothing else changes.
  @Test
  fun backFromACardWithNoHistoryShowsTheChat() {
    val relay = "http://127.0.0.1:18795"
    fun back(
      reader: Boolean = false,
      canGoBack: Boolean = false,
      url: String?,
    ) = backStep(reader, canGoBack, url, relay, "/tinker/")
    // The card alone in the history (cold tap): the chat.
    assertEquals(BackStep.ShowChat, back(url = "$relay/zen/?card=c1"))
    // The card over the chat (warm tap): back in the history, as before.
    assertEquals(BackStep.GoBack, back(canGoBack = true, url = "$relay/zen/?card=c1"))
    // The chat itself: leave the app, as before.
    assertEquals(BackStep.Leave, back(url = "$relay/tinker/"))
    assertEquals(BackStep.Leave, back(url = "$relay/tinker/?tab=2#x"))
    // The offline reader: leave it, as before, history or not.
    assertEquals(BackStep.LeaveReader, back(reader = true, url = "$relay/pdf/viewer/web/offline.html"))
    assertEquals(BackStep.LeaveReader, back(reader = true, canGoBack = true, url = "$relay/zen/?card=c1"))
    // A page on another origin, a blank page, no page: leave.
    assertEquals(BackStep.Leave, back(url = "https://example.com/zen/?card=c1"))
    assertEquals(BackStep.Leave, back(url = "http://127.0.0.1:18794/zen/?card=c1"))
    assertEquals(BackStep.Leave, back(url = "about:blank"))
    assertEquals(BackStep.Leave, back(url = null))
    assertEquals(BackStep.Leave, backStep(false, false, "$relay/zen/?card=c1", null, "/tinker/"))
    // The door's own pages (the login page after a revoked pairing): leave, or Back would never leave.
    assertEquals(BackStep.Leave, back(url = "$relay/door/login"))
  }
}
