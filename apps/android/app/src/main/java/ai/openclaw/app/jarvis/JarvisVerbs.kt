package ai.openclaw.app.jarvis

import ai.openclaw.app.MainActivity
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaPlayer
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.VibrationEffect
import android.os.VibratorManager
import android.util.Log
import android.view.WindowManager
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull

/**
 * FORK 2026-10-23 (plan "phone app self-update", layer 1; the architect 17:45 "Build it"). The fixed set of
 * phone actions that the page (JarvisNative.buzz/say/play/notify/open/keepAwake), the Pi (node
 * commands jarvis.<verb>) and content-pack scripts (JarvisScript) all share, so a new phone feature is
 * a page, Pi or pack change instead of a new APK. Each verb takes a JSON object and answers one.
 * Bad input throws IllegalArgumentException; the callers turn it into their own error shape.
 */
object JarvisVerbs {
  /**
   * 2026-11-25: what the verbs accept, reported by jarvis.pack.status as "verbs". 1 = the 2026-10-23 set;
   * 2 = notify takes every option (importance, ongoing, tag/id, actions, vibrate, sound, cancel), buzz takes
   * raw timings + amplitudes, and the config verb. Raise it when a verb learns something a caller may need.
   */
  const val VERSION = 2
  val names = setOf("buzz", "say", "play", "notify", "open", "keepAwake", "badge", "config")
  private const val TAG = "JarvisVerbs"

  fun run(
    context: Context,
    verb: String,
    args: JsonObject,
  ): JsonObject {
    val app = context.applicationContext
    return when (verb) {
      // 2026-11-12: no pattern named = the owner's own choice (JarvisBuzz.kt, picked in the app's settings).
      // 2026-11-25: {timings, amplitudes} = any waveform (buzzWave); {pattern} as before.
      "buzz" -> buzz(app, buzzWave(args) { JarvisBuzz.timings(app) })
      "say" -> {
        val text = args.string("text")?.trim().orEmpty()
        require(text.isNotEmpty()) { "say: text is required" }
        val voice = args["voice"] as? JsonObject
        JarvisSay.say(
          app,
          text.take(500),
          buzz = args.bool("buzz") ?: false,
          speed = voice?.get("speed")?.let { (it as? JsonPrimitive)?.doubleOrNull },
          voiceName = voice?.string("name"),
          fx = voice?.bool("fx") ?: true,
        )
        obj("queued" to JsonPrimitive(true))
      }
      "play" -> JarvisPlay.play(app, args.string("url").orEmpty())
      // 2026-11-25: every option a notification has, so a new kind of alert is a pack or Pi change (parseNotify).
      "notify" -> {
        val spec = parseNotify(args, JarvisConfig.string(app, "notify.importance") ?: "default")
        val result = JarvisNotifications.show(app, spec)
        val posted = (result["posted"] as? JsonPrimitive)?.booleanOrNull == true
        if (posted && spec.vibrate != null) runCatching { buzz(app, spec.vibrate to spec.amplitudes) }
        result
      }
      "config" -> JarvisConfig.run(app, args)
      "open" -> JarvisOpen.open(app, parseOpenTarget(args.string("target") ?: args.string("screen") ?: args.string("url")))
      "keepAwake" -> JarvisAwake.keep(app, (args["minutes"] as? JsonPrimitive)?.doubleOrNull ?: 0.0)
      // 2026-10-28: the app icon's number = Tinker chats with an unread result (JarvisBadge.kt).
      "badge" -> {
        val count = (args["count"] as? JsonPrimitive)?.longOrNull
        requireNotNull(count) { "badge: count is required" }
        val titles = (args["titles"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.content?.take(80) }.orEmpty()
        JarvisBadge.set(app, count.toInt().coerceIn(0, 999), titles)
      }
      else -> throw IllegalArgumentException("unknown verb ${verb.take(40)}")
    }
  }

  private fun buzz(
    context: Context,
    wave: Pair<LongArray, IntArray?>,
  ): JsonObject {
    val (timings, amplitudes) = wave
    val vibrator = context.getSystemService(VibratorManager::class.java)?.defaultVibrator
    requireNotNull(vibrator) { "buzz: no vibrator" }
    // timings = [delay, on, off, on, ...]: the same shape VibrationEffect.createWaveform takes.
    val strength = amplitudes != null && vibrator.hasAmplitudeControl()
    val effect =
      when {
        strength -> VibrationEffect.createWaveform(timings, amplitudes, -1)
        timings.size == 2 && timings[0] == 0L -> VibrationEffect.createOneShot(timings[1], VibrationEffect.DEFAULT_AMPLITUDE)
        else -> VibrationEffect.createWaveform(timings, -1)
      }
    vibrator.vibrate(effect)
    return obj("buzzed" to JsonPrimitive(true), "ms" to JsonPrimitive(timings.sum()), "amplitudes" to JsonPrimitive(strength))
  }

  private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

  private fun JsonObject.bool(key: String): Boolean? = (this[key] as? JsonPrimitive)?.booleanOrNull

  internal fun obj(vararg pairs: Pair<String, JsonElement>): JsonObject = JsonObject(mapOf(*pairs))

  internal fun log(message: String) = Log.i(TAG, message)
}

/**
 * buzz {pattern}: a number (one buzz of that many ms) or [on, off, on, ...] in ms. Returns the
 * waveform timings with the leading 0 delay. At most 20 steps and 10 s in all, each step 1-2000 ms.
 */
internal fun buzzTimings(pattern: JsonElement?): LongArray {
  val steps =
    when (pattern) {
      null, JsonNull -> listOf(180L)
      is JsonPrimitive -> listOf(pattern.longOrNull ?: pattern.doubleOrNull?.toLong() ?: throw IllegalArgumentException("buzz: pattern is not a number"))
      is JsonArray ->
        pattern.map {
          (it as? JsonPrimitive)?.let { p -> p.longOrNull ?: p.doubleOrNull?.toLong() }
            ?: throw IllegalArgumentException("buzz: pattern holds a non-number")
        }
      else -> throw IllegalArgumentException("buzz: pattern must be a number or a list")
    }
  require(steps.isNotEmpty() && steps.size <= 20) { "buzz: 1 to 20 steps" }
  val clamped = steps.map { it.coerceIn(1L, 2_000L) }
  require(clamped.sum() <= 10_000L) { "buzz: longer than 10 s" }
  return (listOf(0L) + clamped).toLongArray()
}

/**
 * buzz args to a waveform: {timings: [delay, on, off, ...]} is any pattern (1-64 steps, each 0-10000 ms,
 * 30 s in all, at least one on step above 0); otherwise {pattern} as buzzTimings reads it, and no pattern
 * at all = `fallback` (the owner's own buzz). {amplitudes}: one per step, 0-255 or -1 (the phone's default);
 * with {pattern}, one per pattern step is enough (the leading delay gets 0). Ignored by a phone without
 * amplitude control.
 */
internal fun buzzWave(
  args: JsonObject,
  fallback: () -> LongArray,
): Pair<LongArray, IntArray?> {
  val raw = args["timings"]?.takeIf { it !is JsonNull }
  val timings =
    if (raw != null) {
      val steps = numbers(raw, "buzz: timings")
      require(steps.size in 1..64) { "buzz: timings has 1 to 64 steps" }
      require(steps.all { it in 0L..10_000L }) { "buzz: each timing is 0 to 10000 ms" }
      require(steps.sum() <= 30_000L) { "buzz: longer than 30 s" }
      require(steps.filterIndexed { i, v -> i % 2 == 1 && v > 0 }.isNotEmpty()) { "buzz: no step vibrates" }
      steps.toLongArray()
    } else {
      args["pattern"].let { if (it == null || it is JsonNull) fallback() else buzzTimings(it) }
    }
  val amps =
    args["amplitudes"]?.takeIf { it !is JsonNull }?.let { a ->
      val list = numbers(a, "buzz: amplitudes").map { it.toInt() }
      require(list.all { it == -1 || it in 0..255 }) { "buzz: each amplitude is 0 to 255, or -1" }
      val full = if (raw == null && list.size == timings.size - 1) listOf(0) + list else list
      require(full.size == timings.size) { "buzz: ${timings.size} amplitudes needed, got ${list.size}" }
      full.toIntArray()
    }
  return timings to amps
}

private fun numbers(
  e: JsonElement,
  what: String,
): List<Long> =
  (e as? JsonArray ?: throw IllegalArgumentException("$what must be a list")).map {
    (it as? JsonPrimitive)?.takeIf { p -> !p.isString }?.let { p -> p.longOrNull ?: p.doubleOrNull?.toLong() }
      ?: throw IllegalArgumentException("$what holds a non-number")
  }

/** A notification, as the notify verb describes it. */
data class NotifySpec(
  val title: String,
  val body: String,
  val tap: JarvisOpenTarget? = null,
  /** "default", "high" (pops up), "silent" (no sound, no pop-up) */
  val importance: String = "default",
  val ongoing: Boolean = false,
  val tag: String? = null,
  val id: Int? = null,
  val actions: List<Pair<String, JarvisOpenTarget>> = emptyList(),
  val vibrate: LongArray? = null,
  val amplitudes: IntArray? = null,
  val sound: Boolean = true,
  val cancel: Boolean = false,
)

/**
 * notify args: {title, body, tap, importance|channel|priority ("default" | "high" | "timeSensitive" |
 * "silent"), ongoing, tag | id (same tag/id replaces), actions: [{label, tap}] (at most 3), vibrate:
 * [delay, on, off ...] (+ amplitudes), sound: false, cancel: true (with tag/id: remove it)}.
 * Old calls ({title, body, tap, priority}) read the same as before.
 */
internal fun parseNotify(
  args: JsonObject,
  defaultImportance: String = "default",
): NotifySpec {
  fun str(key: String) = (args[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
  fun bool(key: String) = (args[key] as? JsonPrimitive)?.booleanOrNull
  val tag = str("tag")?.trim()?.takeIf { it.isNotEmpty() }?.take(64)
  val id = (args["id"] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull?.toInt()
  if (bool("cancel") == true) {
    require(tag != null || id != null) { "notify: cancel needs a tag or an id" }
    return NotifySpec(title = "", body = "", tag = tag, id = id, cancel = true)
  }
  // The old {priority} key only knew "timeSensitive"; any other value of it meant the normal channel, and still does.
  val named = str("importance") ?: str("channel")
  val importance =
    when (val raw = (named ?: str("priority"))?.trim()?.lowercase() ?: defaultImportance.lowercase()) {
      "", "default", "normal" -> "default"
      "high", "timesensitive", "urgent" -> "high"
      "silent", "low", "min" -> "silent"
      else -> if (named == null) "default" else throw IllegalArgumentException("notify: importance ${raw.take(30)} is not default, high, timeSensitive or silent")
    }
  val actions =
    (args["actions"] as? JsonArray).orEmpty().map { a ->
      val o = a as? JsonObject ?: throw IllegalArgumentException("notify: each action is {label, tap}")
      val label = (o["label"] as? JsonPrimitive)?.content?.trim().orEmpty()
      require(label.isNotEmpty()) { "notify: an action has no label" }
      label.take(40) to parseOpenTarget((o["tap"] as? JsonPrimitive)?.content)
    }
  require(actions.size <= 3) { "notify: at most 3 actions" }
  val wave = args["vibrate"]?.takeIf { it !is JsonNull }?.let { v -> buzzWave(JsonObject(mapOf("timings" to v, "amplitudes" to (args["amplitudes"] ?: JsonNull)))) { longArrayOf() } }
  return NotifySpec(
    title = str("title")?.ifBlank { null }?.take(200) ?: "Jarvis",
    body = str("body").orEmpty().take(4000),
    tap = str("tap")?.takeIf { it.isNotBlank() }?.let(::parseOpenTarget),
    importance = importance,
    ongoing = bool("ongoing") ?: false,
    tag = tag,
    id = id,
    actions = actions,
    vibrate = wave?.first,
    amplitudes = wave?.second,
    sound = (bool("sound") ?: true) && importance != "silent",
  )
}

/** Where open {target} and a notification tap go: a native screen, or a URL. */
sealed interface JarvisOpenTarget {
  data class Screen(
    val screen: JarvisScreen,
  ) : JarvisOpenTarget

  data class Url(
    val url: String,
  ) : JarvisOpenTarget
}

/** "tinker", "trip", ... (JarvisScreen) or an http(s) URL; a path ("/tinker/...") is on the door. */
internal fun parseOpenTarget(raw: String?): JarvisOpenTarget {
  val value = raw?.trim().orEmpty()
  require(value.isNotEmpty()) { "open: target is required" }
  JarvisScreen.fromBridgeName(value)?.let { return JarvisOpenTarget.Screen(it) }
  if (value.startsWith("/") && !value.startsWith("//")) return JarvisOpenTarget.Url(value)
  val scheme = value.substringBefore(':', "").lowercase()
  require(scheme == "http" || scheme == "https") { "open: not a screen or an http(s) URL" }
  return JarvisOpenTarget.Url(value)
}

/** A door path ("/tinker/x") becomes a full URL on the door in use; anything else is left alone. */
internal fun resolveOnDoor(
  url: String,
  door: String?,
): String? =
  when {
    url.startsWith("/") && !url.startsWith("//") -> door?.trimEnd('/')?.let { it + url }
    else -> url
  }

/** What MainActivity does with an open intent (a notification tap, or the open verb on screen). */
internal sealed interface OpenRoute {
  data class Screen(
    val screen: JarvisScreen,
  ) : OpenRoute

  /** A page on the door ("/zen/?card=x"): shown in the Tinker web view, on the origin that page uses. */
  data class DoorPage(
    val path: String,
  ) : OpenRoute

  /** Not on the door: the phone's browser, or the app that owns the link. */
  data class Browser(
    val url: String,
  ) : OpenRoute

  data object None : OpenRoute
}

/**
 * 2026-11-29: a door path no longer needs the door to be known here. On a cold start the tap arrives
 * before the door is resolved and the address was dropped; the Tinker page puts its own origin in front.
 * A full URL on one of [doors] (the door in use, the stored door list, the relay) is a door page too:
 * the phone's browser has no device cookie and only showed the door's refusal page.
 */
internal fun openRoute(
  screenName: String?,
  url: String?,
  doors: List<String>,
): OpenRoute {
  JarvisScreen.fromBridgeName(screenName)?.let { return OpenRoute.Screen(it) }
  val raw = url?.trim().orEmpty()
  if (raw.isEmpty()) return OpenRoute.None
  if (raw.startsWith("/") && !raw.startsWith("//")) return OpenRoute.DoorPage(raw)
  if (doors.any { isSameJarvisOrigin(raw, it) }) doorPathOf(raw)?.let { return OpenRoute.DoorPage(it) }
  return OpenRoute.Browser(raw)
}

/** "http://h:1/zen/?card=x#y" -> "/zen/?card=x#y"; the origin alone -> "/". */
private fun doorPathOf(url: String): String? {
  val uri = runCatching { java.net.URI(url) }.getOrNull() ?: return null
  val path = uri.rawPath?.takeIf { it.startsWith("/") } ?: "/"
  return path + (uri.rawQuery?.let { "?$it" } ?: "") + (uri.rawFragment?.let { "#$it" } ?: "")
}

/**
 * 2026-11-29: the door page a tap asked for, kept until the Tinker web view can show it. On a cold start
 * the tap arrives in MainActivity.onCreate, before the door is resolved and before the web view exists.
 * One page at a time: a newer tap replaces an older one. [offers] counts the taps, so the Tinker page
 * hears of one that arrives while it is already up. A page that waited more than [maxAgeMs] (the door was
 * offline) is dropped, so an old tap cannot redirect a later, unrelated open of the app. The clock is the
 * caller's: SystemClock.elapsedRealtime, which a change of the phone's time does not move.
 */
internal class PendingDoorPage(
  private val maxAgeMs: Long = 10 * 60_000L,
) {
  sealed interface Taken {
    data class Page(
      val path: String,
    ) : Taken

    data class Stale(
      val length: Int,
    ) : Taken
  }

  private var path: String? = null
  private var offeredAtMs = 0L
  private val count = MutableStateFlow(0)
  val offers: StateFlow<Int> = count

  @Synchronized
  fun offer(
    path: String,
    nowMs: Long,
  ) {
    this.path = path
    offeredAtMs = nowMs
    count.value += 1
  }

  @Synchronized
  fun isEmpty(): Boolean = path == null

  /** The page to load now, a stale one that was dropped, or null; it leaves the holder either way. */
  @Synchronized
  fun take(nowMs: Long): Taken? {
    val p = path ?: return null
    path = null
    val age = nowMs - offeredAtMs
    return if (age in 0..maxAgeMs) Taken.Page(p) else Taken.Stale(p.length)
  }
}

/** What the Tinker page does with a pending door page. */
internal enum class DoorPageStep { Load, LeaveReader, Wait }

internal fun doorPageStep(
  pending: Boolean,
  online: Boolean,
  reader: Boolean,
): DoorPageStep =
  when {
    !pending -> DoorPageStep.Wait
    // The offline PDF reader is up: the tap wins. Leaving the reader resolves the door again, and the
    // door effect then loads the page (or shows the offline card, and the page waits).
    reader -> DoorPageStep.LeaveReader
    online -> DoorPageStep.Load
    // Offline or still resolving: the door effect loads it when the door answers.
    else -> DoorPageStep.Wait
  }

/** What Back does on the Tinker view once the page itself (window.__jarvisBack) did not take it. */
internal enum class BackStep { LeaveReader, GoBack, ShowChat, Leave }

/**
 * 2026-11-29 (round 5 B1): after a tap on a cold-started app the card is the only page in the history.
 * Back left the app with the card still loaded, reopening it showed the card again, and the Zen page has
 * no link to the chat. A page on the Tinker origin other than the chat, with nothing to go back to, goes
 * to the chat instead; Back on the chat then leaves the app as before. Not from the door's own pages
 * (/door/login after a revoked pairing): the chat would only be sent back there, and Back would never leave.
 */
internal fun backStep(
  reader: Boolean,
  canGoBack: Boolean,
  url: String?,
  origin: String?,
  tinkerPath: String,
): BackStep {
  if (reader) return BackStep.LeaveReader
  if (canGoBack) return BackStep.GoBack
  if (url == null || !isSameJarvisOrigin(url, origin)) return BackStep.Leave
  val path = runCatching { java.net.URI(url.trim()).rawPath }.getOrNull()?.ifEmpty { "/" } ?: return BackStep.Leave
  if (path.startsWith(tinkerPath) || path.startsWith("/door/")) return BackStep.Leave
  return BackStep.ShowChat
}

/** open: brings the app up on that screen or URL; with the app in the background Android only allows that from a tap. */
object JarvisOpen {
  const val ACTION_OPEN = "ai.openclaw.app.action.JARVIS_OPEN"
  const val EXTRA_SCREEN = "jarvis.open.screen"
  const val EXTRA_URL = "jarvis.open.url"

  /** 2026-11-29: one line per decision on a tapped page (loaded, pending, dropped), by length only. */
  const val LOG_TAG = "JarvisOpen"

  /** The door page a tap asked for, until TinkerScreen shows it. */
  internal val pending = PendingDoorPage()

  fun intent(
    context: Context,
    target: JarvisOpenTarget,
  ): Intent {
    val i =
      Intent(context, MainActivity::class.java)
        .setAction(ACTION_OPEN)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    when (target) {
      is JarvisOpenTarget.Screen -> i.putExtra(EXTRA_SCREEN, target.screen.bridgeName)
      is JarvisOpenTarget.Url -> i.putExtra(EXTRA_URL, target.url)
    }
    return i
  }

  fun open(
    context: Context,
    target: JarvisOpenTarget,
  ): JsonObject {
    val label =
      when (target) {
        is JarvisOpenTarget.Screen -> target.screen.bridgeName
        is JarvisOpenTarget.Url -> target.url
      }
    // Android 14 drops an activity start from the background without a word; a tap is allowed.
    if (JarvisLook.foreground) {
      val started = runCatching { context.startActivity(intent(context, target)) }.isSuccess
      if (started) return JarvisVerbs.obj("opened" to JsonPrimitive(true))
    }
    JarvisNotifications.post(context, "Jarvis", "Tap to open ${label.take(80)}", tap = target)
    return JarvisVerbs.obj("opened" to JsonPrimitive(false), "notified" to JsonPrimitive(true))
  }
}

/** play {url}: one sound at a time on the assistant stream; a door URL carries the device token. */
object JarvisPlay {
  private val main = Handler(Looper.getMainLooper())
  private var player: MediaPlayer? = null

  fun play(
    context: Context,
    raw: String,
  ): JsonObject {
    val url = resolveOnDoor(raw.trim(), JarvisDoor.origin.value) ?: throw IllegalArgumentException("play: no door for a path")
    val uri = Uri.parse(url)
    require(uri.scheme == "http" || uri.scheme == "https") { "play: http(s) URL or door path only" }
    val door = JarvisDoor.origin.value
    val headers = mutableMapOf<String, String>()
    if (door != null && isSameJarvisOrigin(url, door)) {
      (context.applicationContext as? ai.openclaw.app.NodeApp)?.prefs?.loadJarvisDeviceToken()?.let { headers[JARVIS_DEVICE_HEADER] = it }
    }
    main.post {
      stop()
      val attrs =
        AudioAttributes
          .Builder()
          .setUsage(AudioAttributes.USAGE_ASSISTANT)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build()
      val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK).setAudioAttributes(attrs).build()
      runCatching {
        player =
          MediaPlayer().apply {
            setAudioAttributes(attrs)
            setDataSource(context, uri, headers)
            setOnPreparedListener {
              audio.requestAudioFocus(focus)
              it.start()
            }
            setOnCompletionListener {
              audio.abandonAudioFocusRequest(focus)
              stop()
            }
            setOnErrorListener { _, what, extra ->
              Log.w("JarvisPlay", "playback error $what/$extra")
              audio.abandonAudioFocusRequest(focus)
              stop()
              true
            }
            prepareAsync()
          }
      }.onFailure { Log.w("JarvisPlay", "play failed: ${it.message}") }
    }
    return JarvisVerbs.obj("playing" to JsonPrimitive(true))
  }

  private fun stop() {
    runCatching { player?.release() }
    player = null
  }
}

/** keepAwake {minutes}: holds the CPU awake (and the screen on while the app is up); 0 lets go. */
object JarvisAwake {
  private val main = Handler(Looper.getMainLooper())
  private var lock: PowerManager.WakeLock? = null
  private var screenSet = false
  private val release = Runnable { clear() }

  fun keep(
    context: Context,
    minutes: Double,
  ): JsonObject {
    val ms = (minutes.coerceIn(0.0, 60.0) * 60_000).toLong()
    main.removeCallbacks(release)
    clear()
    if (ms <= 0L) return JarvisVerbs.obj("awake" to JsonPrimitive(false))
    val pm = context.getSystemService(PowerManager::class.java)
    lock =
      pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "jarvis:keepAwake").apply {
        setReferenceCounted(false)
        acquire(ms)
      }
    val screen = JarvisLook.foreground
    if (screen) {
      screenSet = true
      main.post { JarvisLook.activity()?.window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
    }
    main.postDelayed(release, ms)
    return JarvisVerbs.obj("awake" to JsonPrimitive(true), "minutes" to JsonPrimitive(ms / 60_000.0), "screen" to JsonPrimitive(screen))
  }

  private fun clear() {
    runCatching { lock?.takeIf { it.isHeld }?.release() }
    lock = null
    // Only a flag this verb set; the app's own "prevent sleep" setting keeps its own.
    if (screenSet) {
      screenSet = false
      main.post { JarvisLook.activity()?.window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
    }
  }
}
