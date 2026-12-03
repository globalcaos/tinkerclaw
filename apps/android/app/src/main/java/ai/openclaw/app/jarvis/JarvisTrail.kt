package ai.openclaw.app.jarvis

import ai.openclaw.app.BuildConfig
import ai.openclaw.app.NodeApp
import android.Manifest
import android.app.Activity
import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationManager
import android.location.LocationRequest
import android.os.CancellationSignal
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.edit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.File
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume

/**
 * 2026-11-29 (round 5): the location trail. The owner needs the phone's location at least every 15 minutes, in
 * the pocket with the screen off. The Pi used to ask over the node link, but off screen the phone has no
 * link, and waking it by push 96 times a day would cost a 45 s link each time and risk Firebase lowering
 * the push priority the wake path depends on. So the phone takes the fix by itself on an alarm of its own,
 * queues one line in filesDir/trail.jsonl and posts the queue to the door (POST /api/trail, wire format v1).
 *
 * A tick never starts the node link, the runtime or the foreground service. It holds a partial wake lock
 * for at most 30 s: about 12 s for a balanced fix, 8 s for GPS, the rest for one small post.
 */
object JarvisTrail {
  private const val TAG = "JarvisTrail"
  private const val PREFS = "jarvis.trail"
  private const val LAST_TICK = "lastTickAt"
  private const val LAST_GATE_MISS = "lastGateMissAt"
  private const val NEXT_ALARM = "nextAlarmAt"
  private const val ASKED_FOR = "askedBackgroundFor"
  private const val ASK_CODE = 0x4A55
  private const val CONFIG_KEY = "trail.periodMs"
  private const val ALARM_CODE = 0x4A54
  // 2026-11-30: 10 minutes (it was 15). The owner needs a fix at least every 15 minutes; on the first night
  // the inexact 15-minute alarm ran 15 to 26 minutes apart, and he asked for the request to be 10.
  const val DEFAULT_PERIOD_MS = 600_000L
  const val MIN_PERIOD_MS = 300_000L
  const val MAX_PERIOD_MS = 3_600_000L
  const val MIN_ALARM_MS = 60_000L
  private const val FILE = "trail.jsonl"

  // About 52 days of ticks without a door; the oldest lines go first.
  const val MAX_LINES = 5_000

  // A last-known fix this young is free: no provider is asked.
  const val FREE_FIX_MS = 2 * 60_000L

  // The oldest last-known fix still worth a line (it carries its own fixAt, so the row says how old).
  const val LAST_FIX_MAX_MS = 24 * 3_600_000L

  // A phone without the permission (or with location off) writes one miss an hour, not 96 a day.
  const val GATE_MISS_EVERY_MS = 3_600_000L

  // Two fixes this close in age count as the same moment, and the more accurate one wins.
  const val SAME_MOMENT_MS = 60_000L
  private const val BALANCED_MS = 12_000L
  private const val GPS_MS = 8_000L
  private const val WAKE_LOCK_MS = 30_000L

  // The whole tick, post included, ends inside the wake lock; the post gets what the fix left, at least 5 s.
  private const val TICK_BUDGET_MS = 28_000L
  private const val MIN_POST_MS = 5_000L

  // One POST /api/trail carries at most this much (the door takes 256 kB); the rest goes next tick.
  const val MAX_UPLOAD_CHARS = 256_000

  // A process start waits this long before its kick, so the alarm or boot broadcast that started the
  // process ticks first and the line says why it ran; the start kick then only re-arms.
  private const val START_DELAY_MS = 5_000L

  private val worker by lazy { Executors.newSingleThreadScheduledExecutor() }

  // The location callbacks run where they arrive: the worker is blocked waiting for them.
  private val direct = Executor { it.run() }

  // 2026-11-29 (round 5 review): the post runs here, beside the trail thread, so a call that does not stop
  // when its coroutine is cancelled cannot hold the tick and its wake lock past the budget.
  private val posts = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  /** One position. [ageMs]: its age when it was read. [src]: the provider, with ":last" for a last-known fix. */
  data class Fix(
    val lat: Double,
    val lon: Double,
    val acc: Double?,
    val fixAtMs: Long,
    val ageMs: Long,
    val src: String,
  )

  // ── pure parts (unit-tested) ──────────────────────────────────────────────────────────────────

  /**
   * trail.periodMs: 0 switches the trail off; any other number is kept inside 5..60 minutes; absent (a
   * pack published before the key existed), [DEFAULT_PERIOD_MS]. The same number is in
   * JarvisConfig.defaults and in the factory config.json, so a content pack can change it with no install.
   */
  internal fun periodMs(values: JsonObject): Long {
    val p = values[CONFIG_KEY] as? JsonPrimitive
    val v = p?.takeIf { !it.isString }?.let { it.longOrNull ?: it.doubleOrNull?.toLong() } ?: DEFAULT_PERIOD_MS
    return if (v == 0L) 0L else v.coerceIn(MIN_PERIOD_MS, MAX_PERIOD_MS)
  }

  /** A kick takes a fix only when the last tick is half a period back or more (or the clock went back). */
  internal fun shouldTick(
    nowMs: Long,
    lastTickMs: Long,
    periodMs: Long,
  ): Boolean = lastTickMs <= 0L || nowMs < lastTickMs || nowMs - lastTickMs >= periodMs / 2

  /**
   * From now to the next alarm: last tick + period, never under a minute, never over a period. A kick
   * that does not tick keeps the old target, so opening the app often does not stretch the gap.
   */
  internal fun alarmDelayMs(
    nowMs: Long,
    lastTickMs: Long,
    periodMs: Long,
  ): Long = (lastTickMs + periodMs - nowMs).coerceIn(MIN_ALARM_MS, periodMs)

  /**
   * Null when a fix may be taken, else the miss's err. Off screen Android hands out a fix only with
   * "Allow all the time"; with every provider off nothing answers.
   */
  internal fun gate(
    fine: Boolean,
    coarse: Boolean,
    background: Boolean,
    onScreen: Boolean,
    locationOn: Boolean,
  ): String? =
    when {
      !fine && !coarse -> "no-permission"
      !onScreen && !background -> "no-background-permission"
      !locationOn -> "location-off"
      else -> null
    }

  /** A gate miss is written when the last one is an hour back or more (or the clock went back). */
  internal fun writeGateMiss(
    nowMs: Long,
    lastMs: Long,
  ): Boolean = lastMs <= 0L || nowMs < lastMs || nowMs - lastMs >= GATE_MISS_EVERY_MS

  /** The youngest fix under [maxAgeMs]; one within a minute of it that is more accurate wins. */
  internal fun pick(
    fixes: List<Fix>,
    maxAgeMs: Long,
  ): Fix? {
    val young = fixes.filter { it.ageMs < maxAgeMs }.sortedBy { it.ageMs }
    val newest = young.firstOrNull() ?: return null
    return young.filter { it.ageMs - newest.ageMs <= SAME_MOMENT_MS }.minBy { it.acc ?: Double.MAX_VALUE }
  }

  internal fun errName(err: Throwable): String = "error:${err.javaClass.simpleName.ifEmpty { err.javaClass.name }}"

  /** A fix in the trail wire format v1. */
  internal fun fixLine(
    t: Long,
    fix: Fix,
    why: String,
    app: Int,
    ms: Long,
    bat: JsonObject?,
  ): String =
    buildJsonObject {
      put("t", t)
      put("ok", true)
      put("lat", fix.lat)
      put("lon", fix.lon)
      fix.acc?.let { put("acc", Math.round(it * 10) / 10.0) }
      put("fixAt", fix.fixAtMs)
      put("src", fix.src)
      put("why", why)
      put("app", app)
      put("ms", ms)
      bat?.let { put("bat", it) }
    }.toString()

  /** A miss in the trail wire format v1. */
  internal fun missLine(
    t: Long,
    err: String,
    why: String,
    app: Int,
    ms: Long,
    bat: JsonObject?,
  ): String =
    buildJsonObject {
      put("t", t)
      put("ok", false)
      put("err", err)
      put("why", why)
      put("app", app)
      put("ms", ms)
      bat?.let { put("bat", it) }
    }.toString()

  /** What a tick did, for its diary line: "fix:<src>", "miss:<err>", or "quiet" (a gate miss already written this hour). */
  internal fun didOf(line: String?): String {
    if (line == null) return "quiet"
    val o = runCatching { kotlinx.serialization.json.Json.parseToJsonElement(line) as? JsonObject }.getOrNull() ?: return "unread"
    val str = { k: String -> (o[k] as? JsonPrimitive)?.content.orEmpty() }
    return if (str("ok") == "true") "fix:${str("src")}" else "miss:${str("err")}"
  }

  /**
   * 2026-11-29 (round 5, first night): the diary line of one tick or flush, for the energy ledger. No row
   * reached the Pi for half an hour and nothing said whether the alarm had not fired or the post had
   * failed. [lateMs]: how long after its target the alarm ran. [queued]: lines waiting before the post.
   * [post]: ok | no-door | no-answer | timeout | none. It never carries a position.
   */
  internal fun diaryLine(
    t: Long,
    why: String,
    did: String,
    queued: Int,
    post: String,
    lateMs: Long?,
    idle: Boolean,
    onScreen: Boolean,
    app: Int,
  ): JsonObject =
    buildJsonObject {
      put("kind", "trail")
      put("at", t)
      put("why", why)
      put("did", did)
      put("queued", queued)
      put("post", post)
      lateMs?.let { put("lateMs", it) }
      put("idle", idle)
      put("onScreen", onScreen)
      put("app", app)
    }

  /**
   * A kick that does not tick (one ran less than half a period ago) still posts the queue when the app is
   * on screen and lines are waiting: the door is reachable then, and before this they waited for the next
   * tick, so opening the app did not bring the pocket's rows to the Pi.
   */
  internal fun flushNow(
    ticking: Boolean,
    paired: Boolean,
    onScreen: Boolean,
    queued: Int,
  ): Boolean = !ticking && paired && onScreen && queued > 0

  /** One line at the end of the queue; when it is full the oldest line goes. */
  internal fun enqueue(
    file: File,
    line: String,
    max: Int = MAX_LINES,
  ) = JarvisLedger.appendCapped(file, line, max)

  /** Ask for "Allow all the time" when location is granted, that is not, and this version has not asked. */
  internal fun shouldAsk(
    locationGranted: Boolean,
    backgroundGranted: Boolean,
    askedVersion: Int,
    version: Int,
  ): Boolean = locationGranted && !backgroundGranted && askedVersion != version

  /**
   * 2026-11-29 (round 5 review): [block]'s result, or null when it has not finished within [ms]. The block
   * runs in [scope] and is cancelled at the deadline, and the caller does not wait for it to stop.
   * withTimeoutOrNull alone waits for it: OkHttp reads a response body blocking, with a 30 s read timeout.
   */
  internal fun <T> boundedWait(
    scope: CoroutineScope,
    ms: Long,
    block: suspend () -> T,
  ): T? {
    val job = scope.async { block() }
    return runBlocking { withTimeoutOrNull(ms) { job.await() } }.also { if (it == null) job.cancel() }
  }

  /** What a kick does: [delayMs] to the next alarm (null: the trail is off, cancel it), and whether it ticks. */
  internal data class Plan(
    val delayMs: Long?,
    val tick: Boolean,
  )

  /**
   * [paired] null: the device token could not be read (2026-11-29, round 5 review: the keystore can fail).
   * That is not "unpaired": the alarm is set one period ahead so the chain survives, and nothing ticks.
   */
  internal fun plan(
    periodMs: Long,
    paired: Boolean?,
    nowMs: Long,
    lastTickMs: Long,
  ): Plan =
    when {
      periodMs == 0L || paired == false -> Plan(null, tick = false)
      paired == null -> Plan(periodMs, tick = false)
      shouldTick(nowMs, lastTickMs, periodMs) -> Plan(alarmDelayMs(nowMs, nowMs, periodMs), tick = true)
      else -> Plan(alarmDelayMs(nowMs, lastTickMs, periodMs), tick = false)
    }

  /** The oldest queued lines that fit in one post. */
  internal fun batch(lines: List<String>): List<String> = JarvisLedger.uploadBatch(lines, MAX_UPLOAD_CHARS)

  internal fun body(batch: List<String>): String = batch.joinToString("\n", postfix = "\n")

  // ── the clock ─────────────────────────────────────────────────────────────────────────────────

  /**
   * The one entry point: re-arms the alarm, then takes a fix unless the last tick is too recent.
   * Returns at once; the work runs on the trail's own thread. [done] runs when it is over, always.
   */
  fun kick(
    context: Context,
    why: String,
    done: (() -> Unit)? = null,
  ) {
    if (!BuildConfig.JARVIS_APP) {
      done?.invoke()
      return
    }
    val app = context.applicationContext
    val job =
      Runnable {
        try {
          run(app, why)
        } catch (err: Throwable) {
          Log.w(TAG, "kick $why: ${err.javaClass.simpleName}")
        } finally {
          done?.invoke()
        }
      }
    try {
      if (why == "start") worker.schedule(job, START_DELAY_MS, TimeUnit.MILLISECONDS) else worker.execute(job)
    } catch (_: Throwable) {
      done?.invoke()
    }
  }

  /**
   * MainActivity.onStart: once per installed version, asks for "Allow all the time". On Android 11 and
   * later this opens the system's location page for the app, where the owner picks it. The version is
   * kept before asking, so coming back from that page does not ask again. PermissionRequester does not
   * fit: it may show its own dialog first and gives up after 20 s, while the owner is still on that page.
   */
  fun askBackgroundOnce(activity: Activity) {
    if (!BuildConfig.JARVIS_APP) return
    runCatching {
      val p = prefs(activity)
      val ask =
        shouldAsk(
          locationGranted =
            granted(activity, Manifest.permission.ACCESS_FINE_LOCATION) ||
              granted(activity, Manifest.permission.ACCESS_COARSE_LOCATION),
          backgroundGranted = granted(activity, Manifest.permission.ACCESS_BACKGROUND_LOCATION),
          askedVersion = p.getInt(ASKED_FOR, 0),
          version = BuildConfig.VERSION_CODE,
        )
      if (!ask) return
      p.edit { putInt(ASKED_FOR, BuildConfig.VERSION_CODE) }
      ActivityCompat.requestPermissions(activity, arrayOf(Manifest.permission.ACCESS_BACKGROUND_LOCATION), ASK_CODE)
    }.onFailure { Log.w(TAG, "ask: ${it.javaClass.simpleName}") }
  }

  /** For the receivers: keeps the broadcast alive until the kick is over, and always ends it. */
  internal fun kickFromBroadcast(
    receiver: BroadcastReceiver,
    context: Context,
    why: String,
  ) {
    val pending = receiver.goAsync()
    val once = AtomicBoolean(false)
    val finish = { if (once.compareAndSet(false, true)) runCatching { pending.finish() } }
    try {
      kick(context, why, finish)
    } catch (_: Throwable) {
      finish()
    }
  }

  private fun run(
    app: Context,
    why: String,
  ) {
    val period = runCatching { periodMs(JarvisConfig.values(app)) }.getOrDefault(DEFAULT_PERIOD_MS)
    val token = runCatching { (app as? NodeApp)?.prefs?.loadJarvisDeviceToken() }
    val p = prefs(app)
    val now = System.currentTimeMillis()
    val plan = plan(period, token.map { it != null }.getOrNull(), now, p.getLong(LAST_TICK, 0L))
    val delay = plan.delayMs
    if (delay == null) {
      cancelAlarm(app)
      return
    }
    // How late this alarm ran against the target the last kick set (the wall clock; for the diary only).
    val late = p.getLong(NEXT_ALARM, 0L).takeIf { why == "alarm" && it > 0L }?.let { now - it }
    armAlarm(app, delay)
    p.edit { putLong(NEXT_ALARM, now + delay) }
    val key = token.getOrNull()
    if (!plan.tick || key == null) {
      val queued = runCatching { JarvisLedger.readLines(file(app)).size }.getOrDefault(0)
      if (key != null && flushNow(plan.tick, paired = true, onScreen = JarvisLook.foreground, queued = queued)) {
        val posted = upload(app, key, MIN_POST_MS)
        diary(app, now, why, "flush", queued, posted, null)
      }
      return
    }
    p.edit(commit = true) { putLong(LAST_TICK, now) }
    tick(app, why, now, key, late)
  }

  private fun diary(
    app: Context,
    t: Long,
    why: String,
    did: String,
    queued: Int,
    post: String,
    lateMs: Long?,
  ) {
    runCatching {
      val idle = app.getSystemService(PowerManager::class.java)?.isDeviceIdleMode == true
      JarvisLedger.note(app, diaryLine(t, why, did, queued, post, lateMs, idle, JarvisLook.foreground, BuildConfig.VERSION_CODE))
    }
  }

  /** One fix, one line, one post. The wake lock ends it after 30 s whatever happens. */
  private fun tick(
    app: Context,
    why: String,
    t: Long,
    token: String,
    lateMs: Long?,
  ) {
    val started = SystemClock.elapsedRealtime()
    val wake = app.getSystemService(PowerManager::class.java)?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "jarvis:trail")
    wake?.acquire(WAKE_LOCK_MS)
    try {
      val line = runBlocking { takeLine(app, why, t, started) }
      if (line != null) enqueue(file(app), line)
      val queued = runCatching { JarvisLedger.readLines(file(app)).size }.getOrDefault(0)
      val left = (TICK_BUDGET_MS - (SystemClock.elapsedRealtime() - started)).coerceAtLeast(MIN_POST_MS)
      val posted = upload(app, token, left)
      diary(app, t, why, didOf(line), queued, posted, lateMs)
    } finally {
      if (wake?.isHeld == true) runCatching { wake.release() }
    }
  }

  /** The line for this tick, or null when a gate miss was already written within the hour. */
  private suspend fun takeLine(
    app: Context,
    why: String,
    t: Long,
    started: Long,
  ): String? {
    val bat = runCatching { JarvisLedger.batterySample(app) }.getOrNull()
    val code = BuildConfig.VERSION_CODE
    val ms = { SystemClock.elapsedRealtime() - started }
    return try {
      val lm = app.getSystemService(LocationManager::class.java) ?: error("no LocationManager")
      val fine = granted(app, Manifest.permission.ACCESS_FINE_LOCATION)
      val err =
        gate(
          fine = fine,
          coarse = granted(app, Manifest.permission.ACCESS_COARSE_LOCATION),
          background = granted(app, Manifest.permission.ACCESS_BACKGROUND_LOCATION),
          onScreen = JarvisLook.foreground,
          locationOn = lm.isLocationEnabled,
        )
      if (err != null) {
        val p = prefs(app)
        if (!writeGateMiss(t, p.getLong(LAST_GATE_MISS, 0L))) return null
        p.edit { putLong(LAST_GATE_MISS, t) }
        missLine(t, err, why, code, ms(), bat)
      } else {
        val fix = findFix(app, lm, fine)
        if (fix != null) fixLine(t, fix, why, code, ms(), bat) else missLine(t, "timeout", why, code, ms(), bat)
      }
    } catch (err: Throwable) {
      missLine(t, errName(err), why, code, ms(), bat)
    }
  }

  /**
   * Posts the oldest queued lines to the door, over the tailnet only (never the public address). Any 200
   * removes them; no door or no answer leaves them for the next tick. No retry here. The post gets [ms] and
   * is left behind after that; the queue file is changed only here, on the trail thread. Returns how it
   * ended, for the diary: ok | no-door | no-answer | timeout | none (nothing to send).
   */
  private fun upload(
    app: Context,
    token: String,
    ms: Long,
  ): String {
    val f = file(app)
    val sent = batch(JarvisLedger.readLines(f))
    if (sent.isEmpty()) return "none"
    val candidates = (app as NodeApp).prefs.jarvisDoorCandidates.value
    val outcome = boundedWait(posts, ms) { post(candidates, token, body(sent)) } ?: "timeout"
    if (outcome == "ok") JarvisLedger.removeSent(f, sent)
    return outcome
  }

  private suspend fun post(
    candidates: List<String>,
    token: String,
    body: String,
  ): String {
    val origin =
      JarvisDoor.origin.value?.takeIf { JarvisDoor.probe(it) }
        ?: JarvisDoor.resolve(candidates)
        ?: return "no-door"
    return if (JarvisDoor.postText(origin, "/api/trail", token, body) != null) "ok" else "no-answer"
  }

  private fun granted(
    app: Context,
    permission: String,
  ) = ContextCompat.checkSelfPermission(app, permission) == PackageManager.PERMISSION_GRANTED

  /**
   * Cheap first, bounded time: a last-known fix under 2 minutes is free. In deep Doze the phone has not
   * moved and the providers do not answer, so the last-known fix is all there is. Else a balanced fix
   * (fused, else network) for 12 s, then GPS for 8 s, then the youngest last-known fix under a day.
   */
  private suspend fun findFix(
    app: Context,
    lm: LocationManager,
    fine: Boolean,
  ): Fix? {
    pick(lastKnown(lm, fine), FREE_FIX_MS)?.let { return it }
    val idle = app.getSystemService(PowerManager::class.java)?.isDeviceIdleMode == true
    if (!idle) {
      val balanced = if (lm.hasProvider(LocationManager.FUSED_PROVIDER)) LocationManager.FUSED_PROVIDER else LocationManager.NETWORK_PROVIDER
      current(lm, balanced, LocationRequest.QUALITY_BALANCED_POWER_ACCURACY, BALANCED_MS)?.let { return it }
      if (fine && lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
        current(lm, LocationManager.GPS_PROVIDER, LocationRequest.QUALITY_HIGH_ACCURACY, GPS_MS)?.let { return it }
      }
    }
    return pick(lastKnown(lm, fine), LAST_FIX_MAX_MS)
  }

  private fun lastKnown(
    lm: LocationManager,
    fine: Boolean,
  ): List<Fix> {
    val providers =
      buildList {
        if (lm.hasProvider(LocationManager.FUSED_PROVIDER)) add(LocationManager.FUSED_PROVIDER)
        add(LocationManager.NETWORK_PROVIDER)
        if (fine) add(LocationManager.GPS_PROVIDER)
      }
    return providers.mapNotNull { p -> runCatching { lm.getLastKnownLocation(p) }.getOrNull()?.let { toFix(it, "$p:last") } }
  }

  /** One fresh fix from [provider], or null when none came within [ms]. */
  private suspend fun current(
    lm: LocationManager,
    provider: String,
    quality: Int,
    ms: Long,
  ): Fix? =
    withTimeoutOrNull(ms + 1_000L) {
      suspendCancellableCoroutine { cont ->
        val signal = CancellationSignal()
        cont.invokeOnCancellation { signal.cancel() }
        val request =
          LocationRequest
            .Builder(ms)
            .setQuality(quality)
            .setDurationMillis(ms)
            .build()
        lm.getCurrentLocation(provider, request, signal, direct) { loc: Location? ->
          cont.resume(loc?.let { toFix(it, provider) })
        }
      }
    }

  private fun toFix(
    l: Location,
    src: String,
  ) = Fix(
    lat = l.latitude,
    lon = l.longitude,
    acc = if (l.hasAccuracy()) l.accuracy.toDouble() else null,
    fixAtMs = l.time,
    ageMs = ((SystemClock.elapsedRealtimeNanos() - l.elapsedRealtimeNanos) / 1_000_000L).coerceAtLeast(0L),
    src = src,
  )

  private fun file(context: Context) = File(context.filesDir, FILE)

  private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  private fun alarmIntent(app: Context): PendingIntent =
    PendingIntent.getBroadcast(
      app,
      ALARM_CODE,
      Intent(app, JarvisTrailAlarm::class.java),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

  /**
   * Allowed in Doze, on the clock that counts sleep. 2026-11-30: exact when the system allows it. The first
   * night with the inexact alarm gave gaps of 15 to 26 minutes (median 22) against a 15-minute target:
   * Android defers an inexact alarm on a sleeping phone. USE_EXACT_ALARM (manifest) is granted at install
   * on Android 13 and later; where exact alarms are not allowed the inexact one is used, as before.
   */
  private fun armAlarm(
    app: Context,
    delayMs: Long,
  ) {
    val am = app.getSystemService(AlarmManager::class.java) ?: return
    val at = SystemClock.elapsedRealtime() + delayMs
    val exact = runCatching { am.canScheduleExactAlarms() }.getOrDefault(false)
    val done =
      exact &&
        runCatching { am.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, alarmIntent(app)) }.isSuccess
    if (!done) am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, alarmIntent(app))
  }

  private fun cancelAlarm(app: Context) {
    runCatching { app.getSystemService(AlarmManager::class.java)?.cancel(alarmIntent(app)) }
  }
}

/** The trail's alarm. */
class JarvisTrailAlarm : BroadcastReceiver() {
  override fun onReceive(
    context: Context,
    intent: Intent,
  ) {
    JarvisTrail.kickFromBroadcast(this, context, "alarm")
  }
}

/** A reboot and an app update both cancel the app's alarms: this starts the trail's chain again. */
class JarvisTrailRestart : BroadcastReceiver() {
  override fun onReceive(
    context: Context,
    intent: Intent,
  ) {
    val why =
      when (intent.action) {
        Intent.ACTION_BOOT_COMPLETED -> "boot"
        Intent.ACTION_MY_PACKAGE_REPLACED -> "update"
        else -> return
      }
    JarvisTrail.kickFromBroadcast(this, context, why)
  }
}
