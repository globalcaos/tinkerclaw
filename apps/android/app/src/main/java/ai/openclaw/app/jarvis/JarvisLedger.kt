package ai.openclaw.app.jarvis

import ai.openclaw.app.BuildConfig
import ai.openclaw.app.NodeApp
import android.app.usage.UsageStatsManager
import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.TrafficStats
import android.os.BatteryManager
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import java.io.File
import java.util.concurrent.Executors

/**
 * 2026-11-29 (battery): the energy ledger. The battery audit could only estimate what a wake costs;
 * this measures it, so the next round works from readings. One JSON line per finished episode in
 * filesDir/ledger.jsonl, at most MAX_LINES (the oldest go first):
 *  - `wake`: from a push (or the app coming on screen, or a connect nothing announced) until the
 *    link drops. Battery, network and screen at both ends, time to connect and attempts, each
 *    invoke's command NAME and duration, link-up time in wall and in awake ms (their ratio shows
 *    whether timers stall), the app's bytes, the standby bucket, and how it ended.
 *  - `fg`: one on-screen session with the battery at both ends.
 * Every reading also carries both clocks (`el` counts sleep, `up` does not) and this process's CPU time (`cpu`,
 * with `ps`, the process's start), so the report can measure the stretch between two records as well: how long the
 * phone slept there, and how much of the work was this app's.
 * No coordinates, no notification or message text. It costs no battery of its own: no wake lock,
 * no alarm, no loop. The lines go to the door (POST /api/ledger) once per node connect, a connect
 * that happens anyway, through the door the node socket just reached; on failure they wait for the
 * next connect. All state lives on one background thread, so the hooks never block their caller.
 */
object JarvisLedger {
  const val MAX_LINES = 400
  const val MAX_INVOKES = 30
  const val MAX_LINE_CHARS = 16_000
  const val MAX_UPLOAD_CHARS = 200_000
  private const val COLD_START_MS = 15_000L
  private const val FILE = "ledger.jsonl"

  /** One reading of the phone. Null where Android gave no value. */
  data class Sample(
    val wallMs: Long,
    val elapsedMs: Long,
    val uptimeMs: Long,
    val pct: Int? = null,
    val chargeUah: Long? = null,
    val currentUa: Long? = null,
    val charging: Boolean? = null,
    val net: String = "none",
    val screenOn: Boolean? = null,
    val rxBytes: Long? = null,
    val txBytes: Long? = null,
    // 2026-11-29: this process's own counters. cpuMs = CPU time it has used; procStartMs = when it started (on the
    // elapsed clock), so readings of two different processes are never compared; relayBytes = what JarvisLocalDoor
    // has moved, which Android counts a second time in rxBytes and in txBytes.
    val cpuMs: Long? = null,
    val procStartMs: Long? = null,
    val relayBytes: Long? = null,
  )

  class Wake(
    val reason: String,
    val cold: Boolean,
    val start: Sample,
    val pushReason: String? = null,
    val bucket: Int? = null,
    val batteryOptIgnored: Boolean? = null,
    // 2026-11-29: what Firebase says about the push that started this wake: when it was sent (its clock), and the
    // priority it was sent with and delivered with (1 high, 2 normal). Six pushes were accepted by Firebase and
    // never reached the app on 29 Nov 13:17 to 13:21; nothing on the phone said late, downgraded or lost.
    val pushSentAtMs: Long? = null,
    val pushPriority: Int? = null,
    val pushOriginalPriority: Int? = null,
  ) {
    var connectedElapsedMs: Long? = null
    var connectedUptimeMs: Long? = null
    var attempts = 0
    val invokes = ArrayList<Triple<String, Long, Long?>>()
    var invokeCount = 0

    /** [endElapsedMs]: when the command finished, on the elapsed clock; the record keeps when it ARRIVED. */
    fun addInvoke(
      command: String?,
      ms: Long,
      endElapsedMs: Long? = null,
    ) {
      invokeCount++
      val at = endElapsedMs?.let { (it - ms - start.elapsedMs).coerceAtLeast(0L) }
      if (invokes.size < MAX_INVOKES) invokes.add(Triple(cleanName(command), ms, at))
    }
  }

  // ── pure parts (unit-tested) ──────────────────────────────────────────────────────────────────

  /** Command names and push reasons only: letters, digits, dot, dash, underscore. */
  fun cleanName(raw: String?): String =
    raw.orEmpty().filter { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it in "._-" }.take(64)

  private fun sampleJson(s: Sample): JsonObject =
    buildJsonObject {
      s.pct?.let { put("pct", it) }
      s.chargeUah?.let { put("chargeUah", it) }
      s.currentUa?.let { put("currentUa", it) }
      s.charging?.let { put("charging", it) }
      put("net", s.net)
      s.screenOn?.let { put("screenOn", it) }
      put("el", s.elapsedMs)
      put("up", s.uptimeMs)
      s.cpuMs?.let { put("cpu", it) }
      s.procStartMs?.let { put("ps", it) }
    }

  /** b - a for two readings of a counter; null when one is missing or the counter went back. */
  private fun delta(
    a: Long?,
    b: Long?,
  ): Long? = if (a != null && b != null && b >= a) b - a else null

  fun wakeRecord(
    w: Wake,
    end: Sample,
    ended: String,
    app: Int,
  ): String =
    buildJsonObject {
      put("kind", "wake")
      put("app", app)
      put("reason", w.reason)
      w.pushReason?.let { put("pushReason", it) }
      w.pushSentAtMs?.let {
        put("pushSentAt", it)
        put("pushDelayMs", w.start.wallMs - it)
      }
      w.pushPriority?.let { put("pushPrio", it) }
      w.pushOriginalPriority?.let { put("pushOrigPrio", it) }
      put("cold", w.cold)
      put("startAt", w.start.wallMs)
      put("endAt", end.wallMs)
      put("ended", ended)
      put("start", sampleJson(w.start))
      put("end", sampleJson(end))
      put("ms", end.elapsedMs - w.start.elapsedMs)
      put("awakeMs", end.uptimeMs - w.start.uptimeMs)
      w.connectedElapsedMs?.let {
        put("connectMs", it - w.start.elapsedMs)
        put("linkMs", end.elapsedMs - it)
      }
      w.connectedUptimeMs?.let { put("linkAwakeMs", end.uptimeMs - it) }
      put("attempts", w.attempts)
      putJsonArray("invokes") {
        for ((command, ms, at) in w.invokes) {
          addJsonObject {
            put("command", command)
            put("ms", ms)
            at?.let { put("at", it) }
          }
        }
      }
      put("invokeCount", w.invokeCount)
      delta(w.start.rxBytes, end.rxBytes)?.let { put("rxBytes", it) }
      delta(w.start.txBytes, end.txBytes)?.let { put("txBytes", it) }
      delta(w.start.relayBytes, end.relayBytes)?.let { put("relayBytes", it) }
      w.bucket?.let { put("bucket", it) }
      w.batteryOptIgnored?.let { put("batteryOptIgnored", it) }
    }.toString()

  fun fgRecord(
    start: Sample,
    end: Sample,
    app: Int,
  ): String =
    buildJsonObject {
      put("kind", "fg")
      put("app", app)
      put("startAt", start.wallMs)
      put("endAt", end.wallMs)
      put("ms", end.elapsedMs - start.elapsedMs)
      put("start", sampleJson(start))
      put("end", sampleJson(end))
    }.toString()

  fun readLines(file: File): List<String> = if (file.isFile) file.readLines().filter { it.isNotBlank() } else emptyList()

  private fun writeLines(
    file: File,
    lines: List<String>,
  ) {
    val tmp = File(file.parentFile, "${file.name}.tmp")
    tmp.writeText(if (lines.isEmpty()) "" else lines.joinToString("\n", postfix = "\n"))
    tmp.renameTo(file)
  }

  /** Appends one line and keeps only the newest [max]. */
  fun appendCapped(
    file: File,
    line: String,
    max: Int = MAX_LINES,
  ) {
    if (line.length > MAX_LINE_CHARS || line.contains('\n')) return
    val lines = readLines(file)
    if (lines.size < max) file.appendText("$line\n") else writeLines(file, (lines + line).takeLast(max))
  }

  /** Drops the lines the door took; lines written while the upload ran stay. */
  fun removeSent(
    file: File,
    sent: List<String>,
  ) {
    val gone = sent.toHashSet()
    writeLines(file, readLines(file).filterNot { it in gone })
  }

  /** The oldest lines that fit in one POST. */
  fun uploadBatch(
    lines: List<String>,
    maxChars: Int = MAX_UPLOAD_CHARS,
  ): List<String> {
    var size = 0
    return lines.takeWhile { line ->
      size += line.length + 1
      size <= maxChars
    }
  }

  /** The door origin the node socket is connected through, or null when it is not a door. */
  fun doorOrigin(
    candidates: List<String>,
    host: String?,
    port: Int?,
  ): String? {
    val target = (host ?: return null).trim(' ', '[', ']').lowercase() to port
    return candidates.firstOrNull { jarvisDoorHostPort(it) == target }?.let(::normalizeJarvisDoorOrigin)
  }

  // ── hooks (NodeRuntime, JarvisPush, MainActivity) ─────────────────────────────────────────────

  private val io by lazy { Executors.newSingleThreadExecutor() }
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  // Touched only on the io thread.
  private var wake: Wake? = null
  private var fgStart: Sample? = null
  private var linkUp = false
  private var uploading = false

  private fun file(context: Context) = File(context.filesDir, FILE)

  /** Runs [block] on the io thread with a reading taken there; the clocks are read here, at the event. */
  private fun onIo(
    context: Context,
    block: (Context, () -> Sample) -> Unit,
  ) {
    if (!BuildConfig.JARVIS_APP) return
    val app = context.applicationContext
    val wall = System.currentTimeMillis()
    val elapsed = SystemClock.elapsedRealtime()
    val uptime = SystemClock.uptimeMillis()
    io.execute { runCatching { block(app) { read(app, wall, elapsed, uptime) } } }
  }

  private fun <T> safe(f: () -> T): T? = runCatching(f).getOrNull()

  private fun read(
    c: Context,
    wall: Long,
    elapsed: Long,
    uptime: Long,
  ): Sample {
    val bm = safe { c.getSystemService(BatteryManager::class.java) }
    val cm = safe { c.getSystemService(ConnectivityManager::class.java) }
    val caps = safe { cm?.let { m -> m.activeNetwork?.let(m::getNetworkCapabilities) } }
    val net =
      when {
        caps == null -> "none"
        caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
        caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cell"
        caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
        else -> "other"
      }
    return Sample(
      wallMs = wall,
      elapsedMs = elapsed,
      uptimeMs = uptime,
      pct = safe { bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) }?.takeIf { it in 0..100 },
      chargeUah = safe { bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CHARGE_COUNTER) }?.takeIf { it > 0 }?.toLong(),
      currentUa = safe { bm?.getLongProperty(BatteryManager.BATTERY_PROPERTY_CURRENT_NOW) }?.takeIf { it != Long.MIN_VALUE },
      charging = safe { bm?.isCharging },
      net = net,
      screenOn = safe { c.getSystemService(PowerManager::class.java)?.isInteractive },
      rxBytes = safe { TrafficStats.getUidRxBytes(Process.myUid()) }?.takeIf { it >= 0 },
      txBytes = safe { TrafficStats.getUidTxBytes(Process.myUid()) }?.takeIf { it >= 0 },
      cpuMs = safe { Process.getElapsedCpuTime() },
      procStartMs = safe { Process.getStartElapsedRealtime() },
      relayBytes = JarvisLocalDoor.pumpedBytes(),
    )
  }

  /**
   * 2026-11-29 (round 5): one battery reading, as the ledger writes it, for each line of the location
   * trail. A trail tick runs every 15 minutes, asleep or not, so this measures what the trail costs.
   */
  /**
   * 2026-11-29 (round 5, first night): one line of another kind in the ledger file, sent with it at the
   * next connect. The location trail writes its diary here ("kind":"trail"): the ledger is the one record
   * that reaches the Pi whenever the phone connects, so a tick whose own post failed still shows up.
   */
  internal fun note(
    context: Context,
    line: JsonObject,
  ) = onIo(context) { c, _ -> appendCapped(file(c), line.toString()) }

  internal fun batterySample(context: Context): JsonObject =
    sampleJson(read(context.applicationContext, System.currentTimeMillis(), SystemClock.elapsedRealtime(), SystemClock.uptimeMillis()))

  private fun open(
    c: Context,
    reason: String,
    s: Sample,
    pushReason: String?,
    pushSentAtMs: Long? = null,
    pushPriority: Int? = null,
    pushOriginalPriority: Int? = null,
  ): Wake {
    val w =
      Wake(
        reason = reason,
        cold = s.elapsedMs - Process.getStartElapsedRealtime() < COLD_START_MS,
        start = s,
        pushReason = pushReason?.let(::cleanName),
        pushSentAtMs = pushSentAtMs,
        pushPriority = pushPriority,
        pushOriginalPriority = pushOriginalPriority,
        bucket = safe { c.getSystemService(UsageStatsManager::class.java)?.appStandbyBucket },
        batteryOptIgnored = safe { c.getSystemService(PowerManager::class.java)?.isIgnoringBatteryOptimizations(c.packageName) },
      )
    if (linkUp) {
      w.connectedElapsedMs = s.elapsedMs
      w.connectedUptimeMs = s.uptimeMs
    }
    wake = w
    return w
  }

  private fun close(
    c: Context,
    s: Sample,
    ended: String,
  ) {
    val w = wake ?: return
    wake = null
    appendCapped(file(c), wakeRecord(w, s, ended, BuildConfig.VERSION_CODE))
  }

  /** JarvisPush.onWake. On screen the fg session covers it; a wake still open ends as "rewake". */
  fun pushWake(
    context: Context,
    pushReason: String?,
    sentAtMs: Long? = null,
    priority: Int? = null,
    originalPriority: Int? = null,
  ) = onIo(context) { c, sample ->
    if (fgStart == null) {
      val s = sample()
      close(c, s, "rewake")
      open(c, "push", s, pushReason, sentAtMs, priority, originalPriority)
    }
  }

  /** MainActivity.onStart / onStop. Coming on screen ends a push wake ("on-screen"). */
  fun foreground(
    context: Context,
    on: Boolean,
  ) = onIo(context) { c, sample ->
    val s = sample()
    if (on) {
      if (fgStart == null) fgStart = s
      if (wake?.reason != "foreground") {
        close(c, s, "on-screen")
        open(c, "foreground", s, null)
      }
    } else {
      fgStart?.let { appendCapped(file(c), fgRecord(it, s, BuildConfig.VERSION_CODE)) }
      fgStart = null
    }
  }

  /** The node session announced a connect attempt ([connecting]) or lost the link. */
  fun linkDown(connecting: Boolean) {
    if (!BuildConfig.JARVIS_APP) return
    io.execute {
      linkUp = false
      if (connecting) wake?.let { it.attempts++ }
    }
  }

  /** The node session connected through [host]:[port]: note it, then send the waiting lines once. */
  fun connected(
    context: Context,
    host: String?,
    port: Int?,
  ) = onIo(context) { c, sample ->
    val s = sample()
    val w = wake ?: open(c, "other", s, null)
    if (w.connectedElapsedMs == null) {
      w.connectedElapsedMs = s.elapsedMs
      w.connectedUptimeMs = s.uptimeMs
    }
    linkUp = true
    upload(c, host, port)
  }

  fun invoke(
    command: String?,
    ms: Long,
  ) {
    if (!BuildConfig.JARVIS_APP) return
    val end = SystemClock.elapsedRealtime()
    io.execute { wake?.addInvoke(command, ms, end) }
  }

  /** The link was dropped on purpose: "idle-drop" or "gave-up". */
  fun end(
    context: Context,
    ended: String,
  ) = onIo(context) { c, sample ->
    linkUp = false
    close(c, sample(), ended)
  }

  private fun upload(
    c: Context,
    host: String?,
    port: Int?,
  ) {
    if (uploading) return
    val lines = readLines(file(c))
    if (lines.isEmpty()) return
    val prefs = (c as? NodeApp)?.prefs ?: return
    val token = prefs.loadJarvisDeviceToken() ?: return
    val origin = doorOrigin(prefs.jarvisDoorCandidates.value, host, port) ?: return
    val batch = uploadBatch(lines)
    if (batch.isEmpty()) return
    uploading = true
    scope.launch {
      val ok = JarvisDoor.postText(origin, "/api/ledger", token, batch.joinToString("\n", postfix = "\n")) != null
      io.execute {
        uploading = false
        if (ok) runCatching { removeSent(file(c), batch) }
      }
    }
  }
}
