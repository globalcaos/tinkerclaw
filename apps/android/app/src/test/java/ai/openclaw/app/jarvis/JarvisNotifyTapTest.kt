package ai.openclaw.app.jarvis

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

// 2026-11-29 (round 5 T5): two notifications on the shade together never share a tap intent.
class JarvisNotifyTapTest {
  // The request code JarvisNotifications.show gives slot 0 (the tap) and slots 1..3 (the actions).
  private fun requestCode(
    tag: String?,
    id: Int,
    slot: Int,
  ): Int = ((tag?.hashCode() ?: id) and 0x0FFFFFFF) + slot

  // Android hands back one shared PendingIntent when the request code AND Intent.filterEquals match.
  private fun key(
    tag: String?,
    id: Int,
    slot: Int,
  ) = requestCode(tag, id, slot) to notifyTapIdentity(tag, id, slot)

  @Test
  fun anActionOfOneIdIsNotTheTapOfTheNextId() {
    // ids 1 and 2 from the Pi, the first with an action button: the request codes collide.
    assertEquals(requestCode(null, 1, 1), requestCode(null, 2, 0))
    assertNotEquals(key(null, 1, 1), key(null, 2, 0))
  }

  @Test
  fun twoPostsWithinThreeMillisecondsKeepTheirOwnTaps() {
    val t = 1_795_980_000
    for (late in 1..3) {
      for (slot in 0..3) {
        assertNotEquals(key(null, t, slot), key(null, t + late, 0))
      }
    }
  }

  @Test
  fun tagsWithTheSameHashAndTimeIdsThatWrapStayApart() {
    assertEquals("Aa".hashCode(), "BB".hashCode())
    assertNotEquals(key("Aa", 0x4A4E, 0), key("BB", 0x4A4E, 0))
    // A time-based id and one 2^28 ms (about three days) later share a base.
    assertEquals(requestCode(null, 5, 0), requestCode(null, 5 + 0x10000000, 0))
    assertNotEquals(key(null, 5, 0), key(null, 5 + 0x10000000, 0))
    // A tag whose hash is an untagged notification's id.
    val tag = "card"
    assertNotEquals(key(tag, 0x4A4E, 0), key(null, tag.hashCode() and 0x0FFFFFFF, 0))
  }

  @Test
  fun everySlotOfManyNotificationsIsDistinct() {
    val shade = listOf<Pair<String?, Int>>(null to 1, null to 2, null to 3, "a" to 0x4A4E, "b" to 0x4A4E, "Aa" to 0x4A4E, "BB" to 0x4A4E)
    val keys = shade.flatMap { (tag, id) -> (0..3).map { notifyTapIdentity(tag, id, it) } }
    assertEquals(keys.size, keys.toSet().size)
  }

  @Test
  fun theSameNotificationPostedAgainReusesItsIntents() {
    // A notify with the same tag (or id) replaces the old one on the shade, so it takes over its intents.
    assertEquals(notifyTapIdentity("x", 0x4A4E, 0), notifyTapIdentity("x", 0x4A4E, 0))
    assertEquals(notifyTapIdentity(null, 7, 2), notifyTapIdentity(null, 7, 2))
  }
}
