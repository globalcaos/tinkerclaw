package ai.openclaw.app.jarvis

import android.app.Activity
import android.view.WindowManager
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.ConscryptMode

// FORK v3 2026-11-24 (side-key recorder): the recorder screen keeps its display lit while a
// recording runs and lets it time out again once the recording ends.
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
// Conscrypt has no arm64-Linux library; without this the test cannot start on the Pi build box.
@ConscryptMode(ConscryptMode.Mode.OFF)
class JarvisSideRecScreenOnTest {
  private fun keepOn(a: Activity) = a.window.attributes.flags and WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON

  @Test fun screenStaysOnWhileRecordingAndTimesOutAfter() {
    val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
    assertEquals(0, keepOn(activity))
    JarvisSideRec.holdScreen(activity.window, recording = true)
    assertEquals(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON, keepOn(activity))
    JarvisSideRec.holdScreen(activity.window, recording = false)
    assertEquals(0, keepOn(activity))
  }
}
