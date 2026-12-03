package ai.openclaw.app.jarvis

import android.content.Context
import android.util.Log
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.doubleOrNull
import java.io.File

/**
 * FORK 2026-11-25 (owner: a new APK only for new native reach). Key-values the app reads instead of
 * numbers baked into the code, so a content pack can tune them without an install. Three layers, the
 * later one wins: [defaults] (the values the app used before they were tunable), the active pack's
 * config.json (the factory pack's copy in the APK when no pack is active), then local overrides set
 * with the `config` verb (node command jarvis.config, pack scripts through jarvis.setConfig). A pack
 * may also keep its own keys here. Scripts see the merged values as ctx.config.
 */
object JarvisConfig {
  private const val TAG = "JarvisConfig"
  private const val PREFS = "jarvis.config"
  private const val KEY = "overrides"
  const val FILE = "config.json"
  const val MAX_OVERRIDE_CHARS = 16_000

  /** Every tunable the native code reads, at the value it had before it was tunable. */
  val defaults: JsonObject =
    JsonObject(
      mapOf(
        // JarvisBuzz: the marks of the owner's buzz pattern, in ms.
        "buzz.long" to JsonPrimitive(450),
        "buzz.short" to JsonPrimitive(150),
        "buzz.gap" to JsonPrimitive(120),
        // NodeRuntime: off screen and idle this long, the app drops its node link (after a push wake: the second).
        "link.idleDropMs" to JsonPrimitive(180_000),
        "link.pushIdleDropMs" to JsonPrimitive(45_000),
        // JarvisTts / JarvisReader: silence before each read-aloud sentence; 0 = none.
        "reader.leadSilenceMs" to JsonPrimitive(0),
        // notify without an importance of its own.
        "notify.importance" to JsonPrimitive("default"),
        // JarvisBadge: how many chat titles the unread notification lists.
        "badge.maxTitles" to JsonPrimitive(6),
        // JarvisTrail: what the location trail asks the system for between two fixes; 0 = off. 2026-11-30:
        // 10 minutes. The inexact 15-minute alarm of the first night ran 15 to 26 minutes apart.
        "trail.periodMs" to JsonPrimitive(JarvisTrail.DEFAULT_PERIOD_MS),
      ),
    )

  private val keyRegex = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")

  @Volatile private var packCache: Pair<String, JsonObject>? = null

  /** Later layers win; a JsonNull value in a layer removes the key. */
  internal fun merge(vararg layers: JsonObject?): JsonObject {
    val out = LinkedHashMap<String, JsonElement>()
    for (layer in layers) {
      layer?.forEach { (k, v) -> if (v is JsonNull) out.remove(k) else out[k] = v }
    }
    return JsonObject(out)
  }

  /** The overrides after one `config` call: set (null = remove) then unset. Throws on a bad key or a too big result. */
  internal fun applyChange(
    current: JsonObject,
    set: JsonObject?,
    unset: List<String>,
  ): JsonObject {
    val out = LinkedHashMap(current)
    set?.forEach { (k, v) ->
      require(k.matches(keyRegex)) { "config: bad key ${k.take(70)}" }
      if (v is JsonNull) out.remove(k) else out[k] = v
    }
    unset.forEach { out.remove(it) }
    val result = JsonObject(out)
    require(result.toString().length <= MAX_OVERRIDE_CHARS) { "config: more than $MAX_OVERRIDE_CHARS characters of overrides" }
    return result
  }

  /** A number from `values`, else `default`, kept inside min..max. */
  internal fun long(
    values: JsonObject,
    key: String,
    default: Long,
    min: Long,
    max: Long,
  ): Long {
    val p = values[key] as? JsonPrimitive
    val v = p?.takeIf { !it.isString }?.let { it.longOrNull ?: it.doubleOrNull?.toLong() } ?: default
    return v.coerceIn(min, max)
  }

  internal fun parse(raw: String?): JsonObject = raw?.let { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() } ?: JsonObject(emptyMap())

  private fun prefs(context: Context) = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  fun overrides(context: Context): JsonObject = parse(prefs(context).getString(KEY, null))

  /** config.json of the active pack, else the APK's factory copy, else nothing. */
  fun packValues(context: Context): JsonObject {
    val app = context.applicationContext
    val dir = JarvisPack.currentDir(app)
    val key = dir?.name ?: "factory"
    packCache?.takeIf { it.first == key }?.let { return it.second }
    val raw =
      runCatching {
        if (dir != null) {
          File(dir, FILE).takeIf { it.isFile }?.readText()
        } else {
          app.assets.open("${JarvisScript.FACTORY_ASSET_DIR}/$FILE").use { it.readBytes().decodeToString() }
        }
      }.onFailure { Log.i(TAG, "no $FILE in pack $key") }.getOrNull()
    val values = parse(raw)
    packCache = key to values
    return values
  }

  fun values(context: Context): JsonObject = merge(defaults, packValues(context), overrides(context))

  fun long(
    context: Context,
    key: String,
    min: Long,
    max: Long,
  ): Long {
    val default = (defaults[key] as? JsonPrimitive)?.longOrNull ?: min
    return runCatching { long(values(context), key, default, min, max) }.getOrDefault(default.coerceIn(min, max))
  }

  fun string(
    context: Context,
    key: String,
  ): String? = runCatching { (values(context)[key] as? JsonPrimitive)?.takeIf { it.isString }?.content }.getOrNull()

  /** The `config` verb: {set?: {key: value|null}, unset?: [key]}; answers the merged values and the overrides. */
  fun run(
    context: Context,
    args: JsonObject,
  ): JsonObject {
    val set = args["set"]?.let { it as? JsonObject ?: throw IllegalArgumentException("config: set must be an object") }
    val unset = (args["unset"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.content }.orEmpty()
    if (set != null || unset.isNotEmpty()) {
      val next = applyChange(overrides(context), set, unset)
      prefs(context).edit().putString(KEY, next.toString()).apply()
    }
    return JsonObject(
      mapOf(
        "values" to values(context),
        "overrides" to overrides(context),
        "verbs" to JsonPrimitive(JarvisVerbs.VERSION),
      ),
    )
  }
}
