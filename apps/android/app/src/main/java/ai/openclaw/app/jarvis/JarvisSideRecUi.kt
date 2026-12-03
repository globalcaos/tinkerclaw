package ai.openclaw.app.jarvis

import ai.openclaw.app.R
import android.app.Activity
import android.app.ActivityOptions
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.hardware.display.DisplayManager
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.Display
import android.view.View
import android.widget.RemoteViews
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

// FORK 2026-11-24 (side-key recorder v2; need: see at a glance that the recorder is on). The
// recorder screen opens with every side-key start and from the notification: red Recording state,
// elapsed time (pauses left out), a scrolling level line, Pause/Resume and Stop. It shows over the
// lock screen. Folded, it is launched on the Flip's cover display; if Samsung refuses that, the cover
// widget below (Settings > Cover screen > Widgets > "Jarvis Rec") shows the time, Pause and Stop.
// v3 2026-11-24: the screen stays lit while a recording runs (FLAG_KEEP_SCREEN_ON, only while this
// window is visible, no wake lock) and its layout fits a ~350 dp or shorter cover window.
class JarvisSideRecScreen : ComponentActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    setShowWhenLocked(true)
    setTurnScreenOn(true)
    Log.i(TAG, "recorder screen on display ${display?.displayId}")
    setContent { RecorderScreen(onStop = { stop() }, onDone = { finish() }) }
  }

  override fun onDestroy() {
    JarvisSideRec.holdScreen(window, recording = false)
    super.onDestroy()
  }

  private fun stop() {
    startService(JarvisSideRec.command(this, JarvisSideRec.ACTION_STOP))
    finish()
  }

  private fun send(action: String) = startService(JarvisSideRec.command(this, action))

  @Composable
  private fun RecorderScreen(
    onStop: () -> Unit,
    onDone: () -> Unit,
  ) {
    var elapsed by remember { mutableStateOf(0L) }
    var paused by remember { mutableStateOf(false) }
    var recording by remember { mutableStateOf(JarvisSideRec.recording) }
    val levels = remember { mutableStateListOf<Float>() }
    // v3: the display stays lit for the whole recording (main or cover), and may time out once it ends.
    LaunchedEffect(recording) { JarvisSideRec.holdScreen(window, recording) }
    LaunchedEffect(Unit) {
      val opened = SystemClock.elapsedRealtime()
      var seen = false
      while (true) {
        recording = JarvisSideRec.recording
        seen = seen || recording
        // The service starts a moment after the gesture; give it 3 s, then close once nothing records.
        if (!recording && (seen || SystemClock.elapsedRealtime() - opened > 3_000L)) {
          onDone()
          return@LaunchedEffect
        }
        paused = JarvisSideRec.paused
        elapsed = JarvisSideRec.elapsedMs()
        if (recording && !paused) {
          levels.add(JarvisSideRec.level())
          while (levels.size > LEVEL_POINTS) levels.removeAt(0)
        }
        delay(100L)
      }
    }
    val red = Color(0xFFE53935)
    val cream = Color(0xFFF6EFE2)
    BoxWithConstraints(Modifier.fillMaxSize().background(Color(0xFF1A1410))) {
      // Cover screen (~270-350 dp, folded) or main screen: the same layout, scaled; TINY drops the level line.
      val layout = JarvisSideRec.layoutFor(maxWidth.value.toInt(), maxHeight.value.toInt())
      val small = layout != JarvisSideRec.Layout.FULL
      Column(
        Modifier.fillMaxSize().padding(if (small) 12.dp else 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.SpaceEvenly,
      ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
          Box(Modifier.size(if (small) 14.dp else 20.dp).background(if (paused) Color(0xFF9E9E9E) else red, CircleShape))
          Spacer(Modifier.width(10.dp))
          Text(
            if (!recording) "Starting…" else if (paused) "Paused" else "Recording",
            color = if (paused) cream else red,
            fontSize = if (small) 20.sp else 28.sp,
            fontWeight = FontWeight.Bold,
          )
        }
        Text(JarvisSideRec.formatElapsed(elapsed), color = cream, fontSize = if (layout == JarvisSideRec.Layout.TINY) 36.sp else if (small) 44.sp else 72.sp, fontWeight = FontWeight.Light)
        if (layout != JarvisSideRec.Layout.TINY) {
          Waveform(levels, if (paused) Color(0xFF9E9E9E) else red, Modifier.fillMaxWidth().height(if (small) 48.dp else 120.dp))
        }
        Row(horizontalArrangement = Arrangement.spacedBy(if (small) 8.dp else 16.dp)) {
          Button(
            onClick = { send(if (paused) JarvisSideRec.ACTION_RESUME else JarvisSideRec.ACTION_PAUSE) },
            enabled = recording,
            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF5A4636), contentColor = cream),
          ) { Text(if (paused) "Resume" else "Pause", fontSize = if (small) 16.sp else 22.sp) }
          Button(
            onClick = onStop,
            colors = ButtonDefaults.buttonColors(containerColor = red, contentColor = Color.White),
          ) { Text("Stop", fontSize = if (small) 16.sp else 22.sp) }
        }
      }
    }
  }

  @Composable
  private fun Waveform(
    levels: List<Float>,
    color: Color,
    modifier: Modifier,
  ) {
    Canvas(modifier) {
      val step = size.width / LEVEL_POINTS
      val mid = size.height / 2
      // Newest on the right; older points scroll left.
      val offset = LEVEL_POINTS - levels.size
      levels.forEachIndexed { i, v ->
        val x = (offset + i) * step + step / 2
        val h = (v.coerceIn(0.03f, 1f) * size.height) / 2
        drawLine(color, Offset(x, mid - h), Offset(x, mid + h), strokeWidth = step * 0.6f, cap = StrokeCap.Round)
      }
    }
  }

  companion object {
    private const val TAG = "JarvisSideRec"
    private const val LEVEL_POINTS = 60

    /** Opens the recorder: on the cover display when the phone is folded, else where [from] is. */
    fun open(from: Activity) {
      val intent = Intent(from, JarvisSideRecScreen::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      val cover = runCatching { JarvisSideRec.coverDisplay(screens(from)) }.getOrNull()
      if (cover != null && cover != from.display?.displayId) {
        val ok =
          runCatching { from.startActivity(intent, ActivityOptions.makeBasic().setLaunchDisplayId(cover).toBundle()) }
            .onFailure { Log.w(TAG, "cover display $cover refused the recorder screen: ${it.message}") }
            .isSuccess
        Log.i(TAG, "recorder screen sent to cover display $cover: $ok")
        if (ok) return
      }
      runCatching { from.startActivity(intent) }.onFailure { Log.w(TAG, "recorder screen: ${it.message}") }
    }

    private fun screens(context: Context): List<JarvisSideRec.Screen> =
      context.getSystemService(DisplayManager::class.java).displays.map { d ->
        JarvisSideRec.Screen(
          id = d.displayId,
          on = d.state == Display.STATE_ON,
          isDefault = d.displayId == Display.DEFAULT_DISPLAY,
          smallestDp = runCatching { context.createDisplayContext(d).resources.configuration.smallestScreenWidthDp }.getOrDefault(0),
        )
      }
  }
}

/**
 * The recorder on the Flip's cover screen as a widget (Samsung sub_screen, like JarvisCoverWidget):
 * time, state, Pause/Resume and Stop. The service redraws it every second while recording.
 */
class JarvisSideRecCoverWidget : AppWidgetProvider() {
  override fun onUpdate(
    context: Context,
    appWidgetManager: AppWidgetManager,
    appWidgetIds: IntArray,
  ) = refresh(context)

  companion object {
    fun refresh(context: Context) {
      val manager = AppWidgetManager.getInstance(context) ?: return
      val me = ComponentName(context, JarvisSideRecCoverWidget::class.java)
      if (manager.getAppWidgetIds(me).isEmpty()) return
      val v = RemoteViews(context.packageName, R.layout.cover_side_rec)
      val on = JarvisSideRec.recording
      val paused = JarvisSideRec.paused
      v.setTextViewText(R.id.side_rec_state, if (!on) "Not recording" else if (paused) "Paused" else "● Recording")
      v.setTextColor(R.id.side_rec_state, if (on && !paused) 0xFFE53935.toInt() else 0xFFB8A58C.toInt())
      v.setTextViewText(R.id.side_rec_time, if (on) JarvisSideRec.formatElapsed(JarvisSideRec.elapsedMs()) else "Hold the side key to record")
      v.setViewVisibility(R.id.side_rec_buttons, if (on) View.VISIBLE else View.GONE)
      v.setImageViewResource(R.id.side_rec_pause, if (paused) R.drawable.ic_reader_play else R.drawable.ic_reader_pause)
      v.setOnClickPendingIntent(
        R.id.side_rec_pause,
        JarvisSideRec.commandPending(context, if (paused) JarvisSideRec.ACTION_RESUME else JarvisSideRec.ACTION_PAUSE),
      )
      v.setOnClickPendingIntent(R.id.side_rec_stop, JarvisSideRec.commandPending(context, JarvisSideRec.ACTION_STOP))
      runCatching { manager.updateAppWidget(me, v) }
    }
  }
}
