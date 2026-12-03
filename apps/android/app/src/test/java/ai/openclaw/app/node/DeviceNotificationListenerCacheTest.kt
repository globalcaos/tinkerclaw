package ai.openclaw.app.node

import ai.openclaw.app.NotificationPackageFilterMode
import ai.openclaw.app.SecurePrefs
import android.content.Context
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.ConscryptMode
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.SQLiteMode

@RunWith(RobolectricTestRunner::class)
// The native parts of Robolectric do not exist for Linux ARM, where this app is built and tested.
@ConscryptMode(ConscryptMode.Mode.OFF)
@GraphicsMode(GraphicsMode.Mode.LEGACY)
@SQLiteMode(SQLiteMode.Mode.LEGACY)
class DeviceNotificationListenerCacheTest {
  @Test
  fun nextRecentPackages_skipsTheWriteWhenThePackageIsAlreadyFirst() {
    assertNull(nextRecentPackages("com.example.one,com.example.two", "com.example.one", 64))
    assertNull(nextRecentPackages("com.example.one", "com.example.one", 64))
  }

  @Test
  fun nextRecentPackages_movesThePackageToTheFrontAndCapsTheList() {
    assertEquals("com.example.one", nextRecentPackages(null, "com.example.one", 64))
    assertEquals(
      "com.example.two,com.example.one",
      nextRecentPackages("com.example.one,com.example.two", "com.example.two", 64),
    )
    assertEquals(
      "com.example.three,com.example.one",
      nextRecentPackages("com.example.one,com.example.two", "com.example.three", 2),
    )
    // A list that is not in canonical form is still rewritten, as before.
    assertEquals(
      "com.example.one,com.example.two",
      nextRecentPackages("com.example.one, com.example.two", "com.example.one", 64),
    )
  }

  @Test
  fun policyCache_reusesThePolicyUntilASettingChanges() {
    val context = RuntimeEnvironment.getApplication()
    val plainPrefs = context.getSharedPreferences("openclaw.node", Context.MODE_PRIVATE)
    plainPrefs.edit().clear().commit()
    val settings = SecurePrefs(context)
    var loads = 0
    val cache =
      NotificationForwardingPolicyCache(plainPrefs) {
        loads += 1
        settings.getNotificationForwardingPolicy(appPackageName = "ai.example.app")
      }

    val first = cache.current()
    assertSame(first, cache.current())
    assertEquals(1, loads)

    settings.setNotificationForwardingEnabled(true)
    assertEquals(true, cache.current().enabled)

    settings.setNotificationForwardingMode(NotificationPackageFilterMode.Allowlist)
    assertEquals(NotificationPackageFilterMode.Allowlist, cache.current().mode)

    settings.setNotificationForwardingPackages(listOf("com.example.one"))
    assertEquals(setOf("com.example.one"), cache.current().packages)

    settings.setNotificationForwardingMaxEventsPerMinute(3)
    assertEquals(3, cache.current().maxEventsPerMinute)

    settings.setNotificationForwardingSessionKey("agent:main:notes")
    assertEquals("agent:main:notes", cache.current().sessionKey)

    settings.setNotificationForwardingQuietHours(enabled = true, start = "21:00", end = "06:00")
    assertEquals("21:00", cache.current().quietStart)
    assertEquals(true, cache.current().quietHoursEnabled)
  }
}
