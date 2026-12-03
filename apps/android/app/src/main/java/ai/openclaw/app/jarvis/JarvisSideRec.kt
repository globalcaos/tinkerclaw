package ai.openclaw.app.jarvis

import ai.openclaw.app.MainActivity
import ai.openclaw.app.NodeApp
import ai.openclaw.app.R
import android.Manifest
import android.app.Activity
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.media.MediaRecorder
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.os.IBinder
import android.os.PowerManager
import android.os.VibrationEffect
import android.os.VibratorManager
import android.util.Log
import android.view.Window
import android.view.WindowManager
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import org.json.JSONObject
import java.io.File
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.concurrent.TimeUnit
import kotlin.math.log10

// FORK 2026-11-23 (the architect: side-key voice recorder). With the phone locked he holds the side key
// (Good Lock RegiStar → open app "Jarvis Rec") and the phone starts recording; the same gesture, or
// Stop in the notification, ends it. The finished file goes to the Pi through the door
// (PUT /door/backup/file, folder JarvisRec), where a watcher has the laptop transcribe it.
// v2 2026-11-24 (his first live test): a recorder screen opens with every start (JarvisSideRecUi.kt:
// main screen open, cover screen folded, plus a cover-screen widget); Pause really pauses the file;
// start buzzes five short pulses, stop one long 3 s buzz; a toggle under 3 s after the last one is
// ignored (two files 2 s apart came from one hold). The buzzes are never one of JarvisBuzz's
// answer-ready patterns nor JarvisRing's ring, so he can tell by feel which of them happened.
object JarvisSideRec {
  private const val TAG = "JarvisSideRec"

  /** Folder on the Pi, under the device's backup folder. The Pi watcher reads this name. */
  const val PI_FOLDER = "JarvisRec"
  private const val DIR = "side-rec"
  private const val SENT = "sent"
  private const val KEEP_SENT_MS = 14L * 24 * 60 * 60 * 1000
  private const val RETRY_MS = 5 * 60 * 1000L
  private const val REFUSED = "refused"
  private const val REFUSALS_PREFS = "jarvis.siderec.refusals"
  private const val MAX_REFUSALS = 5

  const val ACTION_START = "ai.openclaw.app.jarvis.SIDE_REC_START"
  const val ACTION_STOP = "ai.openclaw.app.jarvis.SIDE_REC_STOP"
  const val ACTION_PAUSE = "ai.openclaw.app.jarvis.SIDE_REC_PAUSE"
  const val ACTION_RESUME = "ai.openclaw.app.jarvis.SIDE_REC_RESUME"
  const val CHANNEL_ID = "jarvis.siderec"
  const val NOTIFICATION_ID = 0x53524543

  /** Wall-clock start of the recording in progress; 0 when none. */
  @Volatile var since: Long = 0L

  @Volatile var current: File? = null

  /** The recorder in use, for the live level on the recorder screen; null when none. */
  @Volatile var recorder: MediaRecorder? = null

  /** Time recorded so far, paused stretches left out. */
  val clock = Clock()

  val recording: Boolean get() = since > 0L

  val paused: Boolean get() = clock.paused

  /** Recorded time, pauses left out, as the screen, notification and cover widget show it. */
  fun elapsedMs(): Long = clock.elapsed(SystemClock.elapsedRealtime())

  // ---- clock: counts only while recording, not while paused ----

  class Clock {
    private var runningSince = -1L
    private var banked = 0L

    @get:Synchronized var paused = false
      private set

    @Synchronized fun start(nowMs: Long) {
      banked = 0L
      runningSince = nowMs
      paused = false
    }

    @Synchronized fun pause(nowMs: Long) {
      if (runningSince < 0) return
      banked += nowMs - runningSince
      runningSince = -1L
      paused = true
    }

    @Synchronized fun resume(nowMs: Long) {
      if (!paused) return
      runningSince = nowMs
      paused = false
    }

    @Synchronized fun stop(nowMs: Long): Long {
      val total = elapsed(nowMs)
      banked = 0L
      runningSince = -1L
      paused = false
      return total
    }

    @Synchronized fun elapsed(nowMs: Long): Long = banked + if (runningSince >= 0) nowMs - runningSince else 0L
  }

  // ---- debounce: one hold can fire the gesture twice ----

  const val DEBOUNCE_MS = 3_000L

  /** Accepts a toggle only [minGapMs] or more after the last accepted one. */
  class Debounce(
    private val minGapMs: Long = DEBOUNCE_MS,
  ) {
    private var last = Long.MIN_VALUE

    @Synchronized fun accept(nowMs: Long): Boolean {
      if (last != Long.MIN_VALUE && nowMs - last < minGapMs) return false
      last = nowMs
      return true
    }
  }

  private val gesture = Debounce()

  // ---- buzz ----

  const val START_PULSE_MS = 120L
  const val START_GAP_MS = 500L
  const val START_PULSES = 5
  const val STOP_MS = 3_000L

  /** [0, on, off, on ...] in ms: five short pulses, half a second apart. */
  fun startBuzz(): LongArray =
    (listOf(0L) + (0 until START_PULSES).flatMap { i -> (if (i > 0) listOf(START_GAP_MS) else emptyList()) + START_PULSE_MS })
      .toLongArray()

  /** [0, on] in ms: one long buzz of three seconds. */
  fun stopBuzz(): LongArray = longArrayOf(0L, STOP_MS)

  private fun buzz(
    context: Context,
    timings: LongArray,
  ) {
    runCatching {
      val vibrator = context.getSystemService(VibratorManager::class.java)?.defaultVibrator ?: return
      vibrator.vibrate(VibrationEffect.createWaveform(timings, -1))
    }.onFailure { Log.w(TAG, "buzz: ${it.message}") }
  }

  fun buzzStart(context: Context) = buzz(context, startBuzz())

  fun buzzStop(context: Context) = buzz(context, stopBuzz())

  // ---- live level for the recorder screen ----

  /** Loudness since the last call, 0..1 on a -50..0 dB scale. */
  fun level(): Float = levelFraction(runCatching { recorder?.maxAmplitude ?: 0 }.getOrDefault(0))

  fun levelFraction(maxAmplitude: Int): Float {
    if (maxAmplitude <= 0) return 0f
    val db = 20.0 * log10(maxAmplitude.coerceAtMost(32_767) / 32_767.0)
    return ((db + 50.0) / 50.0).coerceIn(0.0, 1.0).toFloat()
  }

  /** "0:07", "12:34", "1:02:03". */
  fun formatElapsed(ms: Long): String {
    val s = (ms.coerceAtLeast(0L) / 1000)
    val h = s / 3600
    val m = (s / 60) % 60
    val sec = s % 60
    return if (h > 0) "%d:%02d:%02d".format(h, m, sec) else "%d:%02d".format(m, sec)
  }

  // ---- files ----

  private val NAME_FORMAT: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd_HH-mm-ss")

  fun fileName(at: ZonedDateTime): String = "rec-${NAME_FORMAT.format(at)}.m4a"

  fun dir(context: Context): File = File(context.applicationContext.filesDir, DIR).apply { mkdirs() }

  /** Finished recordings waiting for the Pi, oldest first; the one being recorded is not finished. */
  fun pending(
    dir: File,
    recording: File?,
  ): List<File> =
    (dir.listFiles() ?: emptyArray())
      .filter { it.isFile && it.name.startsWith("rec-") && it.name.endsWith(".m4a") && it.length() > 0 && it != recording }
      .sortedBy { it.name }

  /** Sent copies stay on the phone two weeks, then go. */
  fun prune(
    sentDir: File,
    nowMs: Long,
  ): Int =
    (sentDir.listFiles() ?: emptyArray()).count { it.isFile && nowMs - it.lastModified() > KEEP_SENT_MS && it.delete() }

  fun uploadUrl(
    origin: String,
    name: String,
    mtimeMs: Long,
  ): HttpUrl =
    "$origin/door/backup/file"
      .toHttpUrl()
      .newBuilder()
      .addQueryParameter("path", "$PI_FOLDER/$name")
      .addQueryParameter("mtime", mtimeMs.toString())
      .build()

  // ---- toggle ----

  enum class Toggle { STARTED, STOPPED, IGNORED }

  enum class Hold { TOGGLE, ASSIST }

  /**
   * What a side-key hold does (2026-11-25: the recorder answers the hold only on a locked phone).
   * Locked: start or stop the recorder. Unlocked: hand over to the assistant (Jarvis's own speech
   * input, which also feeds an open PDF comment box). A recording already running stops either way.
   */
  fun holdAction(
    locked: Boolean,
    recordingNow: Boolean,
  ): Hold = if (locked || recordingNow) Hold.TOGGLE else Hold.ASSIST


  /** The side-key gesture: start, or stop the one running; ignored under 3 s after the last. */
  fun toggle(context: Context): Toggle {
    if (!gesture.accept(SystemClock.elapsedRealtime())) {
      Log.i(TAG, "toggle ignored: under ${DEBOUNCE_MS / 1000} s after the last one")
      return Toggle.IGNORED
    }
    val app = context.applicationContext
    return if (recording) {
      app.startService(command(app, ACTION_STOP))
      Toggle.STOPPED
    } else {
      ContextCompat.startForegroundService(app, command(app, ACTION_START))
      Toggle.STARTED
    }
  }

  fun command(
    context: Context,
    action: String,
  ): Intent = Intent(context.applicationContext, JarvisSideRecService::class.java).setAction(action)

  /** For the notification and the cover widget: a button that sends [action] to the service. */
  fun commandPending(
    context: Context,
    action: String,
  ): PendingIntent =
    PendingIntent.getService(
      context.applicationContext,
      action.hashCode(),
      command(context, action),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

  // ---- where the recorder screen goes: main display open, cover display folded ----

  /** One display as the fold check sees it; [smallestDp] = smallest width in dp. */
  class Screen(
    val id: Int,
    val on: Boolean,
    val isDefault: Boolean,
    val smallestDp: Int,
  )

  /** A Flip's cover screen is far narrower than any phone's main screen (flip phone: ~270 dp vs 411 dp). */
  const val COVER_MAX_DP = 360

  /**
   * The display to show the recorder on when the phone is folded, or null when it is open.
   * Folded = the main display is off and another display is on (the cover), or the default display
   * itself is cover-sized (a phone that maps the cover onto the default display).
   */
  fun coverDisplay(screens: List<Screen>): Int? {
    val main = screens.firstOrNull { it.isDefault } ?: return null
    if (main.on) return if (main.smallestDp in 1 until COVER_MAX_DP) main.id else null
    return screens.firstOrNull { !it.isDefault && it.on }?.id
  }

  // ---- v3 2026-11-24: the recorder screen stays lit while a recording runs ----

  /**
   * Keeps [window]'s display awake while [recording] (running or paused), and lets it time out
   * again once the recording ends. The flag only acts while that window is visible, so a screen
   * sent to the back with Home keeps nothing on; no wake lock is taken.
   */
  fun holdScreen(
    window: Window,
    recording: Boolean,
  ) {
    if (recording) {
      window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    } else {
      window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }
  }

  /** How much the recorder screen shows: TINY drops the level line (cover screen, short window). */
  enum class Layout { FULL, COMPACT, TINY }

  fun layoutFor(
    widthDp: Int,
    heightDp: Int,
  ): Layout =
    when {
      widthDp < 300 || heightDp < 300 -> Layout.TINY
      widthDp < COVER_MAX_DP || heightDp < 420 -> Layout.COMPACT
      else -> Layout.FULL
    }

  // ---- upload: now after each stop, then every 5 minutes while anything is left ----
  // 2026-11-29 (battery C9, C10): 5 min doubling to 15 while the door cannot be reached. A recording
  // the door refuses waits 5, 10, 15, 15 min between tries; after 5 refusals it moves to
  // side-rec/refused, stays on the phone, and is not sent again.

  /** The door answered and did not take the recording (not a link that failed). */
  class DoorRefused(
    message: String,
  ) : Exception(message)

  /** After `refusals` refusals of one recording: how long until its next try, or null for no more tries. */
  fun refusedRetryInMs(refusals: Int): Long? = if (refusals >= MAX_REFUSALS) null else doorBackoffMs(RETRY_MS, refusals)

  /** A refusal record is "<refusals> <next try at, epoch ms>"; null = never refused. */
  fun refusalCount(record: String?): Int = record?.substringBefore(' ')?.toIntOrNull() ?: 0

  /** Whether a recording may go up now. A next try further away than any backoff means the clock moved back. */
  fun refusalDue(
    record: String?,
    nowMs: Long,
  ): Boolean {
    val at = record?.substringAfter(' ', "")?.toLongOrNull() ?: return true
    return nowMs >= at || at - nowMs > DOOR_BACKOFF_MAX_MS
  }

  private fun noteRefusal(
    refusals: android.content.SharedPreferences,
    dir: File,
    f: File,
    nowMs: Long,
  ) {
    val n = refusalCount(refusals.getString(f.name, null)) + 1
    val wait = refusedRetryInMs(n)
    if (wait != null) {
      refusals.edit().putString(f.name, "$n ${nowMs + wait}").apply()
      return
    }
    val kept = File(File(dir, REFUSED).apply { mkdirs() }, f.name)
    if (f.renameTo(kept)) {
      refusals.edit().remove(f.name).apply()
      Log.w(TAG, "the door refused ${f.name} $n times: kept on the phone in $REFUSED/, not sent again")
    } else {
      refusals.edit().putString(f.name, "$n ${nowMs + DOOR_BACKOFF_MAX_MS}").apply()
    }
  }

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val lock = Mutex()
  private var ticker: Job? = null

  private val client: OkHttpClient by lazy {
    JarvisDoor.http
      .newBuilder()
      .writeTimeout(120, TimeUnit.SECONDS)
      .readTimeout(120, TimeUnit.SECONDS)
      .build()
  }

  /** Called when the node service starts. */
  @Synchronized
  fun start(context: Context) {
    val app = context.applicationContext
    if (ticker?.isActive == true) return
    ticker =
      scope.launch {
        // 2026-11-29 (battery C9): every 5 min, doubling to 15 min while the door cannot be reached.
        var misses = 0
        while (isActive) {
          misses = if (drain(app)) 0 else misses + 1
          delay(doorBackoffMs(RETRY_MS, misses))
        }
      }
  }

  fun drainSoon(context: Context) {
    val app = context.applicationContext
    scope.launch { drain(app) }
  }

  /** One pass over the waiting recordings. False when the door could not be reached or an upload failed. */
  private suspend fun drain(app: Context): Boolean {
    if (!lock.tryLock()) return true
    try {
      val dir = dir(app)
      val sent = File(dir, SENT).apply { mkdirs() }
      val now = System.currentTimeMillis()
      prune(sent, now)
      val refusals = app.getSharedPreferences(REFUSALS_PREFS, Context.MODE_PRIVATE)
      val todo = pending(dir, current).filter { refusalDue(refusals.getString(it.name, null), now) }
      if (todo.isEmpty()) return true
      val prefs = (app as NodeApp).prefs
      val token = prefs.loadJarvisDeviceToken()
      if (token == null) {
        Log.w(TAG, "not paired with a door")
        return false
      }
      val origin =
        JarvisDoor.origin.value?.takeIf { JarvisDoor.probe(it) }
          ?: JarvisDoor.resolve(prefs.jarvisDoorCandidates.value)
      if (origin == null) {
        Log.i(TAG, "door not reachable; ${todo.size} recording(s) wait")
        return false
      }
      val wake =
        (app.getSystemService(Context.POWER_SERVICE) as PowerManager)
          .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "jarvis:side-rec-upload")
      wake.acquire(30 * 60 * 1000L)
      var allSent = true
      try {
        for (f in todo) {
          runCatching { upload(origin, token, f) }
            .onSuccess {
              f.renameTo(File(sent, f.name))
              refusals.edit().remove(f.name).apply()
            }.onFailure {
              Log.w(TAG, "upload ${f.name}: ${it.message}")
              // A refusal backs off this file only; a failed link backs off the whole ticker.
              if (it is DoorRefused) {
                noteRefusal(refusals, dir, f, System.currentTimeMillis())
              } else {
                allSent = false
              }
            }
        }
      } finally {
        if (wake.isHeld) wake.release()
      }
      return allSent
    } finally {
      lock.unlock()
    }
  }

  private suspend fun upload(
    origin: String,
    token: String,
    f: File,
  ) {
    val length = f.length()
    val request =
      Request
        .Builder()
        .url(uploadUrl(origin, f.name, f.lastModified()))
        .header(JARVIS_DEVICE_HEADER, token)
        .put(f.asRequestBody("audio/mp4".toMediaType()))
        .build()
    client.newCall(request).await().use { r ->
      // 401 and 429 are about this phone's token, not about the recording: no refusal counted.
      if (r.code == 401 || r.code == 429) error("HTTP ${r.code}")
      if (!r.isSuccessful) throw DoorRefused("HTTP ${r.code}")
      val size = runCatching { JSONObject(r.body.string()).optLong("size", -1) }.getOrDefault(-1)
      if (size != length) throw DoorRefused("the door kept $size of $length bytes")
    }
    Log.i(TAG, "uploaded ${f.name} ($length bytes)")
  }

  // ---- notification ----

  fun notification(context: Context): Notification {
    val c = context.applicationContext
    ensureChannel(c)
    val open =
      PendingIntent.getActivity(
        c,
        NOTIFICATION_ID + 2,
        Intent(c, JarvisSideRecScreen::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    val elapsed = elapsedMs()
    val b =
      Notification
        .Builder(c, CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_side_rec)
        .setContentIntent(open)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setVisibility(Notification.VISIBILITY_PUBLIC)
        .setCategory(Notification.CATEGORY_SERVICE)
    if (paused) {
      b
        .setContentTitle("Jarvis recording paused")
        .setContentText("Paused at ${formatElapsed(elapsed)}. Tap to open the recorder.")
        .setShowWhen(false)
        .addAction(Notification.Action.Builder(Icon.createWithResource(c, R.drawable.ic_reader_play), "Resume", commandPending(c, ACTION_RESUME)).build())
    } else {
      b
        .setContentTitle("Jarvis is recording")
        .setContentText("Hold the side key again, or tap Stop. Tap to open the recorder.")
        .setWhen(System.currentTimeMillis() - elapsed)
        .setShowWhen(true)
        .setUsesChronometer(true)
        .addAction(Notification.Action.Builder(Icon.createWithResource(c, R.drawable.ic_reader_pause), "Pause", commandPending(c, ACTION_PAUSE)).build())
    }
    return b
      .addAction(Notification.Action.Builder(Icon.createWithResource(c, R.drawable.ic_side_rec_stop), "Stop", commandPending(c, ACTION_STOP)).build())
      .build()
  }

  fun notifyNeedsMic(context: Context) {
    val c = context.applicationContext
    ensureChannel(c)
    val open =
      PendingIntent.getActivity(
        c,
        NOTIFICATION_ID + 1,
        Intent(c, MainActivity::class.java).setAction(Intent.ACTION_MAIN),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    val n =
      Notification
        .Builder(c, CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_side_rec)
        .setContentTitle("Jarvis could not record")
        .setContentText("Open Jarvis and allow the microphone, then hold the side key again.")
        .setContentIntent(open)
        .setAutoCancel(true)
        .build()
    runCatching { c.getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID + 1, n) }
  }

  private fun ensureChannel(c: Context) {
    val manager = c.getSystemService(NotificationManager::class.java)
    if (manager.getNotificationChannel(CHANNEL_ID) == null) {
      manager.createNotificationChannel(
        NotificationChannel(CHANNEL_ID, "Side-key recording", NotificationManager.IMPORTANCE_LOW).apply {
          setShowBadge(false)
          enableVibration(false)
        },
      )
    }
  }
}

/** Records m4a/AAC into the app's own storage while it runs; type microphone. */
class JarvisSideRecService : Service() {
  private var wake: PowerManager.WakeLock? = null
  private val main = Handler(Looper.getMainLooper())

  // Redraws the cover widget once a second while recording (the notification has its own chronometer).
  private val tick =
    object : Runnable {
      override fun run() {
        if (!JarvisSideRec.recording) return
        JarvisSideRecCoverWidget.refresh(this@JarvisSideRecService)
        main.postDelayed(this, 1_000L)
      }
    }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(
    intent: Intent?,
    flags: Int,
    startId: Int,
  ): Int {
    when (intent?.action) {
      JarvisSideRec.ACTION_STOP -> {
        finishRecording()
        return START_NOT_STICKY
      }
      JarvisSideRec.ACTION_PAUSE -> {
        pause()
        // A tap on an old widget or notification with nothing recording: do not linger.
        if (!JarvisSideRec.recording) stopSelf()
        return START_NOT_STICKY
      }
      JarvisSideRec.ACTION_RESUME -> {
        resume()
        // A tap on an old widget or notification with nothing recording: do not linger.
        if (!JarvisSideRec.recording) stopSelf()
        return START_NOT_STICKY
      }
    }
    if (JarvisSideRec.recorder != null) return START_NOT_STICKY
    JarvisSideRec.clock.stop(0L)
    val ok =
      runCatching {
        ServiceCompat.startForeground(
          this,
          JarvisSideRec.NOTIFICATION_ID,
          JarvisSideRec.notification(this),
          ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
        )
      }.onFailure { Log.w("JarvisSideRec", "foreground start failed: ${it.message}") }.isSuccess
    if (!ok || !begin(System.currentTimeMillis())) {
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf()
    }
    return START_NOT_STICKY
  }

  private fun begin(startedAt: Long): Boolean {
    if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      JarvisSideRec.notifyNeedsMic(this)
      return false
    }
    val out = File(JarvisSideRec.dir(this), JarvisSideRec.fileName(Instant.ofEpochMilli(startedAt).atZone(ZoneId.systemDefault())))
    val rec = MediaRecorder(this)
    try {
      rec.setAudioSource(MediaRecorder.AudioSource.MIC)
      rec.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
      rec.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
      rec.setAudioChannels(1)
      rec.setAudioSamplingRate(44_100)
      rec.setAudioEncodingBitRate(64_000)
      rec.setOutputFile(out.absolutePath)
      rec.prepare()
      rec.start()
    } catch (t: Throwable) {
      Log.w("JarvisSideRec", "recorder start failed", t)
      rec.release()
      out.delete()
      return false
    }
    JarvisSideRec.recorder = rec
    JarvisSideRec.current = out
    JarvisSideRec.clock.start(SystemClock.elapsedRealtime())
    JarvisSideRec.since = startedAt
    wake =
      (getSystemService(Context.POWER_SERVICE) as PowerManager)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "jarvis:side-rec")
        .apply { acquire(6 * 60 * 60 * 1000L) }
    JarvisSideRec.buzzStart(this)
    renotify()
    main.post(tick)
    return true
  }

  private fun pause() {
    val rec = JarvisSideRec.recorder ?: return
    if (JarvisSideRec.paused) return
    runCatching { rec.pause() }
      .onSuccess { JarvisSideRec.clock.pause(SystemClock.elapsedRealtime()) }
      .onFailure { Log.w("JarvisSideRec", "pause failed: ${it.message}") }
    renotify()
  }

  private fun resume() {
    val rec = JarvisSideRec.recorder ?: return
    if (!JarvisSideRec.paused) return
    runCatching { rec.resume() }
      .onSuccess { JarvisSideRec.clock.resume(SystemClock.elapsedRealtime()) }
      .onFailure { Log.w("JarvisSideRec", "resume failed: ${it.message}") }
    renotify()
  }

  private fun renotify() {
    runCatching {
      getSystemService(NotificationManager::class.java).notify(JarvisSideRec.NOTIFICATION_ID, JarvisSideRec.notification(this))
    }
    JarvisSideRecCoverWidget.refresh(this)
  }

  private fun finishRecording() {
    main.removeCallbacks(tick)
    val rec = JarvisSideRec.recorder
    JarvisSideRec.recorder = null
    if (rec != null) {
      val ok = runCatching { rec.stop() }.isSuccess
      rec.release()
      val out = JarvisSideRec.current
      if (!ok) out?.delete()
      JarvisSideRec.buzzStop(this)
    }
    JarvisSideRec.current = null
    JarvisSideRec.since = 0L
    JarvisSideRec.clock.stop(SystemClock.elapsedRealtime())
    wake?.let { if (it.isHeld) it.release() }
    wake = null
    stopForeground(STOP_FOREGROUND_REMOVE)
    stopSelf()
    JarvisSideRecCoverWidget.refresh(this)
    JarvisSideRec.drainSoon(this)
  }

  override fun onDestroy() {
    if (JarvisSideRec.recorder != null) finishRecording()
    super.onDestroy()
  }
}

/**
 * "Jarvis Rec" on the launcher: opening it starts a recording, or stops the one running. A start
 * also opens the recorder screen (JarvisSideRecScreen), on the cover display when the phone is folded.
 * Shows over the lock screen so RegiStar's side-key hold works locked.
 */
class JarvisSideRecActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val locked = getSystemService(KeyguardManager::class.java)?.isKeyguardLocked == true
    if (JarvisSideRec.holdAction(locked, JarvisSideRec.recording) == JarvisSideRec.Hold.ASSIST) {
      Log.i("JarvisSideRec", "hold with the phone unlocked: assistant, not the recorder")
      runCatching {
        startActivity(
          Intent(this, MainActivity::class.java)
            .setAction(Intent.ACTION_ASSIST)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        )
      }.onFailure { Log.w("JarvisSideRec", "assistant launch failed", it) }
      return
    }
    if (JarvisSideRec.toggle(this) == JarvisSideRec.Toggle.STARTED) JarvisSideRecScreen.open(this)
  }

  override fun onResume() {
    super.onResume()
    finish()
  }
}
