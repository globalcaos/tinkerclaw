package ai.openclaw.app.jarvis

import ai.openclaw.app.BuildConfig
import ai.openclaw.app.NodeApp
import android.content.Context
import android.net.Uri
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.Request
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

/**
 * FORK 2026-10-23 (plan "phone app self-update", layer 2). The content pack on the phone: fetched
 * from <door>/door/app/pack.json at a service start or a Firebase wake, at most every 6 h since
 * 2026-11-29 (battery C3), and at once on node command jarvis.pack.update; checked and switched by
 * PackStore, run by JarvisScript. Each outcome
 * that is not "up to date" is reported to <door>/door/app/pack-installed, which the door audits.
 * The verifying key is baked in at build time (BuildConfig.JARVIS_PACK_KEY, from
 * ~/.config/jarvis-pack/public.b64); a build without it never takes a pack and uses the factory one.
 */
object JarvisPack {
  private const val TAG = "JarvisPack"
  private const val PREFS = "jarvis-pack"
  private const val LAST_CHECK_AT = "lastCheckAt"
  private const val LAST_CHECK_APP = "lastCheckApp"
  private const val WAKE_PROBE = "wakeProbe"
  private val lock = Mutex()

  // 2026-11-29 (battery C3): each wake restarts the service, not the process; "start" runs once per process.
  private val started = AtomicBoolean(false)

  // A wake that also starts the service runs two checks at once; one download is enough.
  private val checkLock = Mutex()
  val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  @Volatile private var cachedFx: Pair<String, VoiceFx>? = null

  @Volatile private var lastOutcome: String? = null

  @Volatile private var lastCheckAtMs = 0L

  private fun publicKey(): ByteArray? =
    BuildConfig.JARVIS_PACK_KEY
      .takeIf { it.isNotBlank() }
      ?.let { runCatching { java.util.Base64.getDecoder().decode(it) }.getOrNull() }
      ?.takeIf { it.size == 32 }

  private fun store(context: Context) = PackStore(File(context.applicationContext.filesDir, "pack"), publicKey() ?: ByteArray(0))

  /** The active pack's folder; null = the factory pack in the APK. */
  fun currentDir(context: Context): File? = store(context.applicationContext).currentDir()

  /** voice-fx.json of the active pack, else the APK's own copy; null only when neither parses. */
  fun voiceFx(context: Context): VoiceFx? {
    val app = context.applicationContext
    val dir = store(app).currentDir()
    val key = dir?.name ?: "factory"
    cachedFx?.takeIf { it.first == key }?.let { return it.second }
    val fromPack =
      dir?.let { d ->
        runCatching { VoiceFx.parse(File(d, "voice-fx.json").readText()) }
          .onFailure { Log.w(TAG, "pack ${d.name} voice-fx.json unreadable, using the APK's: ${it.message}") }
          .getOrNull()
      }
    val fx =
      fromPack ?: runCatching {
        VoiceFx.parse(app.assets.open("${JarvisScript.FACTORY_ASSET_DIR}/voice-fx.json").use { it.readBytes().decodeToString() })
      }.onFailure { Log.e(TAG, "the APK's voice-fx.json is unreadable", it) }.getOrNull()
    if (fx != null) cachedFx = (if (fromPack != null) key else "factory") to fx
    return fx
  }

  /** The start hook PackStore runs: the pack's "start" handler, unless this phone has no JS engine. */
  private suspend fun runStart(
    context: Context,
    dir: File?,
  ) {
    if (JarvisScript.engine() == "none") return
    JarvisScript.run(context, dir, "start", JsonObject(emptyMap()))
  }

  /**
   * At a service start: the active pack's start script (rolled back if it throws), the first time in
   * this process only, then a check if one is due. An engine that cannot run the script leaves the
   * pack in place; the next process start tries again.
   */
  fun onAppStart(context: Context) {
    val app = context.applicationContext
    scope.launch {
      if (started.compareAndSet(false, true)) {
        runCatching {
          val (active, error) = lock.withLock { store(app).startCurrent { runStart(app, it) } }
          cachedFx = null
          if (error != null) {
            Log.w(TAG, "pack start failed, now on ${active ?: "factory"}: $error")
            report(app, active ?: 0L, "rolled-back", error)
          }
        }.onFailure { Log.w(TAG, "start: ${it.message}") }
      }
      check(app, "start", onlyIfDue = true)
    }
  }

  /** After a Firebase wake: look for a new pack if due, then give the pack's "wake" handler its turn. */
  fun onWake(
    context: Context,
    reason: String?,
  ) {
    val app = context.applicationContext
    scope.launch {
      check(app, "wake", onlyIfDue = true)
      // 2026-11-29 (battery C3): no sandbox run for a wake handler that does nothing (the factory one).
      if (wakeHandlerEmpty(app)) return@launch
      runCatching { runEvent(app, "wake", JsonObject(mapOf("reason" to JsonPrimitive(reason.orEmpty())))) }
        .onFailure { Log.w(TAG, "wake handler: ${it.message}") }
    }
  }

  /**
   * Whether the active pack's "wake" handler is missing or empty. Probed once in the sandbox per
   * script text (prelude + main script) and kept in prefs, so it survives process deaths and a new
   * pack or app build probes again. Any doubt answers false: the handler runs as before.
   */
  private suspend fun wakeHandlerEmpty(app: Context): Boolean =
    runCatching {
      val dir = store(app).currentDir()
      val key = JarvisScript.sourceKey(app, dir)
      val sp = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      val cached = sp.getString(WAKE_PROBE, null)?.split(' ')
      if (cached?.size == 2 && cached[0] == key) return@runCatching cached[1] == "empty"
      val empty = JarvisScript.handlerIsEmpty(app, dir, "wake")
      sp.edit().putString(WAKE_PROBE, "$key ${if (empty) "empty" else "active"}").apply()
      empty
    }.onFailure { Log.w(TAG, "wake probe: ${it.message}") }.getOrDefault(false)

  private fun markChecked(app: Context) {
    app
      .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      .edit()
      .putLong(LAST_CHECK_AT, System.currentTimeMillis())
      .putLong(LAST_CHECK_APP, BuildConfig.VERSION_CODE.toLong())
      .apply()
  }

  private fun checkDue(app: Context): Boolean {
    val sp = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    return packCheckDue(System.currentTimeMillis(), sp.getLong(LAST_CHECK_AT, 0L), sp.getLong(LAST_CHECK_APP, 0L), BuildConfig.VERSION_CODE.toLong())
  }

  /**
   * Fetches pack.json and installs a newer pack. Returns what happened, in a few words. With
   * `onlyIfDue` (a service start or a wake) it does nothing until PACK_CHECK_INTERVAL_MS has passed
   * since a check the door answered; jarvis.pack.update calls it without, so a publish lands at once.
   */
  suspend fun check(
    context: Context,
    why: String,
    onlyIfDue: Boolean = false,
  ): String {
    val app = context.applicationContext
    val outcome =
      try {
        checkLock.withLock {
          if (onlyIfDue && !checkDue(app)) return "not due"
          checkOnce(app)
        }
      } catch (err: Throwable) {
        Log.w(TAG, "check ($why) failed: ${err.message}")
        "failed: ${err.message ?: err.javaClass.simpleName}"
      }
    lastCheckAtMs = System.currentTimeMillis()
    lastOutcome = "$why: $outcome"
    Log.i(TAG, "check ($why): $outcome")
    return outcome
  }

  private suspend fun checkOnce(app: Context): String {
    if (publicKey() == null) return "packs off: no key in this build"
    val prefs = (app as NodeApp).prefs
    val token = prefs.loadJarvisDeviceToken() ?: return "not paired"
    var origin = JarvisDoor.origin.value ?: JarvisDoor.resolve(prefs.jarvisDoorCandidates.value) ?: return "no door answers"
    var raw = JarvisDoor.fetchText(origin, "/door/app/pack.json", token)
    if (raw == null) {
      origin = JarvisDoor.resolve(prefs.jarvisDoorCandidates.value) ?: return "no door answers"
      raw = JarvisDoor.fetchText(origin, "/door/app/pack.json", token)
    }
    // From here on the door answered: the outcome counts as a check, unless an exception (a failed
    // download) leaves it for the next wake.
    if (raw == null) return answered(app, "no pack published")
    val pointer = parsePackPointer(raw) ?: return answered(app, "pack.json unreadable")
    val store = store(app)
    val before = store.state()
    if (pointer.version <= (before.current ?: 0L)) return answered(app, "up to date (${before.current})")
    if (pointer.version in before.bad) return answered(app, "pack ${pointer.version} failed before; waiting for a newer one")
    val zip = download(origin, token, pointer)
    val result = lock.withLock { store.install(pointer, zip, BuildConfig.VERSION_CODE.toLong()) { runStart(app, it) } }
    markChecked(app)
    cachedFx = null
    val (status, detail) =
      when (result) {
        is PackOutcome.Activated -> "active" to "previous ${result.previous ?: "factory"}"
        is PackOutcome.RolledBack -> "rolled-back" to result.error
        is PackOutcome.Rejected -> "rejected" to result.reason
        is PackOutcome.Skipped -> "skipped" to result.reason
      }
    report(app, pointer.version, status, detail, origin, token)
    return "$status ${pointer.version} ($detail)"
  }

  private fun answered(
    app: Context,
    outcome: String,
  ): String {
    markChecked(app)
    return outcome
  }

  private suspend fun download(
    origin: String,
    token: String,
    pointer: PackPointer,
  ): ByteArray =
    withContext(Dispatchers.IO) {
      require(pointer.size <= PackStore.MAX_ZIP_BYTES) { "pack too large (${pointer.size} bytes)" }
      val request =
        Request
          .Builder()
          .url("$origin/door/app/${pointer.file}")
          .header(JARVIS_DEVICE_HEADER, token)
          .get()
          .build()
      JarvisDoor.http.newCall(request).await().use { response ->
        if (!response.isSuccessful) throw IllegalStateException("download failed (HTTP ${response.code})")
        val bytes = response.body.bytes()
        require(bytes.size <= PackStore.MAX_ZIP_BYTES) { "pack too large" }
        bytes
      }
    }

  private suspend fun report(
    app: Context,
    version: Long,
    status: String,
    detail: String,
    knownOrigin: String? = null,
    knownToken: String? = null,
  ) {
    val prefs = (app as NodeApp).prefs
    val token = knownToken ?: prefs.loadJarvisDeviceToken() ?: return
    val origin = knownOrigin ?: JarvisDoor.origin.value ?: JarvisDoor.resolve(prefs.jarvisDoorCandidates.value) ?: return
    val q =
      "version=$version&status=${Uri.encode(status)}&engine=${Uri.encode(JarvisScript.engine())}" +
        "&app=${BuildConfig.VERSION_CODE}&detail=${Uri.encode(detail.take(200))}"
    JarvisDoor.fetchText(origin, "/door/app/pack-installed?$q", token)
  }

  /** Runs `event` in the active pack (factory if none) and the verbs it asks for. */
  suspend fun runEvent(
    context: Context,
    event: String,
    data: JsonObject,
  ): JsonObject {
    val app = context.applicationContext
    return JarvisScript.run(app, store(app).currentDir(), event, data)
  }

  fun status(context: Context): JsonObject {
    val app = context.applicationContext
    val s = store(app).state()
    val n = { v: Long? -> v?.let { JsonPrimitive(it) } ?: JsonNull }
    return JsonObject(
      mapOf(
        "current" to n(s.current),
        "previous" to n(s.previous),
        "bad" to JsonArray(s.bad.map { JsonPrimitive(it) }),
        "engine" to JsonPrimitive(JarvisScript.engine()),
        "key" to JsonPrimitive(publicKey() != null),
        // which copy the closed-app voice reads: a pack version, "factory" (the APK's) or "none"
        "voiceFx" to JsonPrimitive(if (voiceFx(app) != null) cachedFx?.first ?: "factory" else "none"),
        "lastCheck" to JsonPrimitive(lastOutcome ?: "never"),
        "lastCheckAtMs" to JsonPrimitive(lastCheckAtMs),
        "app" to JsonPrimitive(BuildConfig.VERSION_CODE),
        // 2026-11-25: what this shell can do, so the Pi knows when a pack or a call needs a newer APK.
        "verbs" to JsonPrimitive(JarvisVerbs.VERSION),
        "verbNames" to JsonArray(JarvisVerbs.names.sorted().map { JsonPrimitive(it) }),
      ),
    )
  }
}
