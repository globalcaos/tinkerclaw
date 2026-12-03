package ai.openclaw.app.voice

import ai.openclaw.app.gateway.DeviceAuthEntry
import ai.openclaw.app.gateway.DeviceAuthTokenStore
import ai.openclaw.app.gateway.DeviceIdentityStore
import ai.openclaw.app.gateway.GatewaySession
import android.media.AudioManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.ConscryptMode
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.SQLiteMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
// The native parts of Robolectric do not exist for Linux ARM, where this app is built and tested.
@ConscryptMode(ConscryptMode.Mode.OFF)
@GraphicsMode(GraphicsMode.Mode.LEGACY)
@SQLiteMode(SQLiteMode.Mode.LEGACY)
class TalkModeAudioFocusTest {
  private val app = RuntimeEnvironment.getApplication()
  private val audio = shadowOf(app.getSystemService(AudioManager::class.java))

  @Test
  fun spokenReplyGivesAudioFocusBack() {
    val manager = createManager()

    // No gateway link, so synthesis fails. The focus must come back on that path too.
    runBlocking { manager.speakAssistantReply("hello") }

    val requested = audio.lastAudioFocusRequest.audioFocusRequest
    assertNotNull(requested)
    assertSame(requested, audio.lastAbandonedAudioFocusRequest)
    assertNull(field(manager, "audioFocusRequest").get(manager))
  }

  @Test
  fun supersededReplyLeavesTheNewerFocusAlone() {
    val manager = createManager()
    val request = manager.javaClass.getDeclaredMethod("requestAudioFocusForTts").apply { isAccessible = true }
    var newer: Any? = null
    // While the first reply is being synthesized, a newer one takes the focus.
    field(manager, "talkSpeakClient").set(
      manager,
      TalkSpeakClient(
        requestDetailed = { _, _, _ ->
          newer = request.invoke(manager)
          throw IllegalStateException("cut off")
        },
      ),
    )

    runBlocking { manager.speakAssistantReply("hello") }

    assertNotNull(newer)
    assertNull(audio.lastAbandonedAudioFocusRequest)
    assertSame(newer, field(manager, "audioFocusRequest").get(manager))
  }

  private fun field(
    target: Any,
    name: String,
  ) = target.javaClass.getDeclaredField(name).apply { isAccessible = true }

  private fun createManager(): TalkModeManager {
    val session =
      GatewaySession(
        scope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
        identityStore = DeviceIdentityStore(app),
        deviceAuthStore = NoDeviceAuthStore(),
        onConnected = { _, _, _ -> },
        onDisconnected = {},
        onEvent = { _, _ -> },
      )
    return TalkModeManager(
      context = app,
      scope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
      session = session,
      supportsChatSubscribe = false,
      isConnected = { true },
    )
  }
}

private class NoDeviceAuthStore : DeviceAuthTokenStore {
  override fun loadEntry(
    deviceId: String,
    role: String,
  ): DeviceAuthEntry? = null

  override fun saveToken(
    deviceId: String,
    role: String,
    token: String,
    scopes: List<String>,
  ) = Unit

  override fun clearToken(
    deviceId: String,
    role: String,
  ) = Unit
}
