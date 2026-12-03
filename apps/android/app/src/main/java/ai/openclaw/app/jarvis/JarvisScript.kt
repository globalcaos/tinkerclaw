package ai.openclaw.app.jarvis

import android.app.KeyguardManager
import android.content.Context
import android.os.PowerManager
import android.util.Log
import androidx.javascriptengine.IsolateStartupParameters
import androidx.javascriptengine.IsolateTerminatedException
import androidx.javascriptengine.JavaScriptConsoleCallback
import androidx.javascriptengine.JavaScriptSandbox
import androidx.javascriptengine.MemoryLimitExceededException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import java.io.File
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * FORK 2026-10-23 (plan "phone app self-update", layer 2). Runs content-pack scripts in androidx
 * javascriptengine: a V8 isolate in the WebView's own sandbox process, with no network, files, page
 * or Android API. The script sees only the APK's prelude (assets/jarvis-script/prelude.js), whose
 * `jarvis` object queues layer-1 verbs; after the handler returns, this side keeps the calls whose
 * verb is in JarvisVerbs.names and runs them. So logic can change with a pack while the native reach
 * stays what this APK allows. No QuickJS fallback is bundled: the flip phone's WebView has the sandbox
 * (jarvis.pack.status reports "engine"); on a phone without it, packs still bring data (voice-fx.json)
 * and their scripts report "no JS engine".
 */
object JarvisScript {
  private const val TAG = "JarvisScript"
  private const val TIMEOUT_MS = 5_000L
  private const val HEAP_BYTES = 16L * 1024 * 1024
  private const val PRELUDE_ASSET = "jarvis-script/prelude.js"
  const val FACTORY_ASSET_DIR = "pack"

  @Volatile private var sandbox: JavaScriptSandbox? = null
  private val lock = Mutex()

  /** One verb call a script asked for. */
  data class Call(
    val verb: String,
    val args: JsonObject,
  )

  data class Result(
    val handled: Boolean,
    val calls: List<Call>,
    val dropped: Int,
  )

  fun engine(): String = if (runCatching { JavaScriptSandbox.isSupported() }.getOrDefault(false)) "javascriptengine" else "none"

  /** The program one evaluation runs: prelude, the pack's main script, then the event's handler. */
  internal fun program(
    prelude: String,
    main: String,
    event: String,
    ctx: JsonObject,
  ): String = "$prelude\n;\n$main\n;\n__jarvisRun(${JsonPrimitive(event)}, $ctx);\n"

  /**
   * 2026-11-29 (battery C3): a program that runs no handler. It loads the pack like `program` does, then
   * returns the handler for `event` as source text (null when there is none) and how many calls the
   * pack queued at the top level, outside any handler.
   */
  internal fun probeProgram(
    prelude: String,
    main: String,
    event: String,
  ): String =
    "$prelude\n;\n$main\n;\n(function (e) {\n" +
      "  var h = Object.prototype.hasOwnProperty.call(__jarvisHandlers, e) ? __jarvisHandlers[e] : null;\n" +
      "  return JSON.stringify({ handler: h ? String(h) : null, calls: __jarvisCalls.length });\n" +
      "})(${JsonPrimitive(event)});\n"

  // `function () {}`, `function name(a, b) {}`, `() => {}`, `ev => {}`: plain parameters, nothing in the body.
  private val emptyFunction = Regex("""^function\s*(?:[A-Za-z_][A-Za-z0-9_]*)?\s*\([A-Za-z0-9_\s,]*\)\s*\{\s*\}$""")
  private val emptyArrow = Regex("""^(?:\([A-Za-z0-9_\s,]*\)|[A-Za-z_][A-Za-z0-9_]*)\s*=>\s*\{\s*\}$""")

  /** True when a handler with this source can do nothing: no handler at all, or an empty function. */
  internal fun isEmptyHandlerSource(src: String?): Boolean {
    if (src == null) return true
    val s = src.trim()
    return emptyFunction.matches(s) || emptyArrow.matches(s)
  }

  /** What probeProgram returned: true only for a known-empty handler and no top-level calls. */
  internal fun probeSaysEmpty(raw: String): Boolean {
    val obj = runCatching { Json.parseToJsonElement(raw) as? JsonObject }.getOrNull() ?: return false
    val calls = (obj["calls"] as? JsonPrimitive)?.intOrNull ?: return false
    val handler = obj["handler"] ?: return false
    if (calls != 0) return false
    if (handler is JsonNull) return true
    val src = (handler as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return false
    return isEmptyHandlerSource(src)
  }

  /** sha256 of what a run evaluates for the pack at `dir` (prelude + main script), to cache facts about it. */
  fun sourceKey(
    context: Context,
    dir: File?,
  ): String {
    val app = context.applicationContext
    val main = read(app, dir, PackManifestReader.read(app, dir).main)
    return packSha256Hex((prelude(app) + "\n;\n" + main).toByteArray())
  }

  /** Whether `event` would do nothing in the pack at `dir`. One evaluation; nothing it asks for runs. */
  suspend fun handlerIsEmpty(
    context: Context,
    dir: File?,
    event: String,
  ): Boolean {
    val app = context.applicationContext
    val main = read(app, dir, PackManifestReader.read(app, dir).main)
    return probeSaysEmpty(evaluate(app, probeProgram(prelude(app), main, event)))
  }

  private fun prelude(app: Context): String = app.assets.open(PRELUDE_ASSET).use { it.readBytes().decodeToString() }

  /** What the program returned, reduced to known verbs with an object of arguments (at most 20). */
  internal fun parseResult(raw: String): Result {
    val obj = Json.parseToJsonElement(raw) as? JsonObject ?: throw IllegalStateException("script returned no object")
    val handled = (obj["handled"] as? JsonPrimitive)?.booleanOrNull ?: false
    val all = (obj["calls"] as? JsonArray).orEmpty()
    val calls =
      all.mapNotNull { e ->
        val c = e as? JsonObject ?: return@mapNotNull null
        val verb = (c["verb"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return@mapNotNull null
        val args = c["args"] as? JsonObject ?: JsonObject(emptyMap())
        if (verb in JarvisVerbs.names) Call(verb, args) else null
      }.take(20)
    return Result(handled, calls, all.size - calls.size)
  }

  /** Battery-free facts a handler may branch on. */
  fun phoneContext(context: Context): JsonObject {
    val pm = context.getSystemService(PowerManager::class.java)
    val kg = context.getSystemService(KeyguardManager::class.java)
    return JsonObject(
      mapOf(
        "interactive" to JsonPrimitive(pm?.isInteractive ?: false),
        "locked" to JsonPrimitive(kg?.isKeyguardLocked ?: false),
        "foreground" to JsonPrimitive(JarvisLook.foreground),
      ),
    )
  }

  private fun read(
    context: Context,
    dir: File?,
    name: String,
  ): String = if (dir != null) File(dir, name).readText() else context.assets.open("$FACTORY_ASSET_DIR/$name").use { it.readBytes().decodeToString() }

  /**
   * Runs `event` in the pack at `dir` (null = the factory pack in the APK). Throws when the script
   * throws, times out or there is no engine; with `execute`, then runs the verbs it asked for.
   */
  suspend fun run(
    context: Context,
    dir: File?,
    event: String,
    data: JsonObject,
    execute: Boolean = true,
  ): JsonObject {
    val app = context.applicationContext
    val manifest = PackManifestReader.read(app, dir)
    // 2026-11-25: handlers also read the merged config (JarvisConfig) and the shell's verbs version.
    val config = runCatching { JarvisConfig.values(app) }.getOrDefault(JsonObject(emptyMap()))
    val ctx =
      JsonObject(
        data +
          mapOf(
            "event" to JsonPrimitive(event),
            "phone" to phoneContext(app),
            "config" to config,
            "verbs" to JsonPrimitive(JarvisVerbs.VERSION),
          ),
      )
    val code = program(app.assets.open(PRELUDE_ASSET).use { it.readBytes().decodeToString() }, read(app, dir, manifest.main), event, ctx)
    val result = parseResult(evaluate(app, code))
    if (result.dropped > 0) Log.w(TAG, "$event: dropped ${result.dropped} call(s) that are not layer-1 verbs")
    val done =
      result.calls.map { call ->
        val outcome =
          if (!execute) {
            JsonPrimitive("not run")
          } else {
            runCatching { JarvisVerbs.run(app, call.verb, call.args) }.fold(
              onSuccess = { it },
              onFailure = { JsonObject(mapOf("error" to JsonPrimitive(it.message ?: it.javaClass.simpleName))) },
            )
          }
        JsonObject(mapOf("verb" to JsonPrimitive(call.verb), "result" to outcome))
      }
    val fields =
      mutableMapOf<String, JsonElement>(
        "event" to JsonPrimitive(event),
        "pack" to JsonPrimitive(manifest.version),
        "handled" to JsonPrimitive(result.handled),
        "calls" to JsonArray(done),
      )
    return JsonObject(fields)
  }

  /**
   * 2026-11-29 (battery C8): true when `err` from an evaluation says the engine could not finish, not
   * that the script failed: the evaluation timed out, or the isolate or its sandbox process died. A
   * script error (EvaluationFailedException) and a pack over its heap (MemoryLimitExceededException)
   * still count against the pack.
   */
  internal fun isEngineFailure(err: Throwable): Boolean =
    when (val e = if (err is ExecutionException) err.cause ?: err else err) {
      is TimeoutException -> true
      is MemoryLimitExceededException -> false
      is IsolateTerminatedException -> true
      else -> false
    }

  private suspend fun evaluate(
    context: Context,
    code: String,
  ): String =
    lock.withLock {
      withContext(Dispatchers.IO) {
        if (!JavaScriptSandbox.isSupported()) throw IllegalStateException("no JS engine on this phone")
        // 2026-11-29 (battery C8): a sandbox that does not bind or create an isolate is PackEngineUnavailable,
        // so the pack is not rolled back for it.
        val sb =
          sandbox ?: try {
            JavaScriptSandbox.createConnectedInstanceAsync(context).get(10, TimeUnit.SECONDS).also { sandbox = it }
          } catch (err: Exception) {
            throw PackEngineUnavailable("JS sandbox did not bind: ${err.message ?: err.javaClass.simpleName}", err)
          }
        val params = IsolateStartupParameters()
        if (sb.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_ISOLATE_MAX_HEAP_SIZE)) params.setMaxHeapSizeBytes(HEAP_BYTES)
        val isolate =
          try {
            sb.createIsolate(params)
          } catch (err: Throwable) {
            // The sandbox process died (WebView update, memory): reconnect on the next run.
            runCatching { sb.close() }
            sandbox = null
            throw PackEngineUnavailable("JS sandbox gone: ${err.message ?: err.javaClass.simpleName}", err)
          }
        try {
          if (sb.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_CONSOLE_MESSAGING)) {
            isolate.setConsoleCallback(
              { it.run() },
              JavaScriptConsoleCallback { m -> Log.i(TAG, "console: ${m.message.take(300)}") },
            )
          }
          try {
            isolate.evaluateJavaScriptAsync(code).get(TIMEOUT_MS, TimeUnit.MILLISECONDS)
          } catch (err: Exception) {
            if (!isEngineFailure(err)) throw err
            throw PackEngineUnavailable("JS engine did not finish: ${err.cause?.javaClass?.simpleName ?: err.javaClass.simpleName}", err)
          }
        } finally {
          isolate.close()
        }
      }
    }
}

/** manifest.json of the pack at `dir`, or of the factory pack in the APK. */
internal object PackManifestReader {
  private val json = Json { ignoreUnknownKeys = true }

  fun read(
    context: Context,
    dir: File?,
  ): PackManifest {
    val raw =
      if (dir != null) {
        File(dir, "manifest.json").readText()
      } else {
        context.assets.open("${JarvisScript.FACTORY_ASSET_DIR}/manifest.json").use { it.readBytes().decodeToString() }
      }
    return json.decodeFromString(PackManifest.serializer(), raw)
  }
}
