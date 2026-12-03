package ai.openclaw.app.jarvis

import android.content.Context

// FORK 2026-11-12: the buzz that says an answer is ready is the owner's choice, kept on the phone and
// picked in the app's settings (ui/SettingsSheet.kt), where rarely changed things live. A buzz that names
// no pattern (the Pi's turn-end wake, the page's own buzz) uses this one; a caller can still send its own.
// Shown as Morse: a dash is a long buzz, a dot a short one. The first is the default.
object JarvisBuzz {
  class Pattern(
    val morse: String,
    val label: String,
    /** on, off, on ... in milliseconds */
    val steps: List<Long>,
  )

  private const val PREFS = "jarvis.buzz"
  private const val KEY = "morse"
  private const val LONG = 450L
  private const val SHORT = 150L
  private const val GAP = 120L

  val patterns: List<Pattern> =
    listOf("— · ·", "·", "· ·", "· · ·", "— —", "· — ·").map { morse ->
      val marks = morse.split(" ")
      Pattern(
        morse = morse,
        label = marks.joinToString(", ") { if (it == "—") "long" else "short" },
        steps = steps(morse),
      )
    }

  /** Index of the chosen pattern; 0 (one long, two short) until the owner picks another. */
  fun chosen(context: Context): Int {
    val morse = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null)
    return patterns.indexOfFirst { it.morse == morse }.coerceAtLeast(0)
  }

  fun choose(
    context: Context,
    index: Int,
  ) {
    val p = patterns.getOrNull(index) ?: return
    context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, p.morse).apply()
  }

  /**
   * [0, on, off, on ...]: the shape the vibrator takes. 2026-11-25: the mark lengths come from the pack's
   * config (buzz.long, buzz.short, buzz.gap; JarvisConfig), with LONG/SHORT/GAP as the defaults.
   */
  fun timings(context: Context): LongArray {
    val long = JarvisConfig.long(context, "buzz.long", 20, 2_000)
    val short = JarvisConfig.long(context, "buzz.short", 10, 2_000)
    val gap = JarvisConfig.long(context, "buzz.gap", 10, 2_000)
    return (listOf(0L) + steps(patterns[chosen(context)].morse, long, short, gap)).toLongArray()
  }

  internal fun steps(
    morse: String,
    long: Long = LONG,
    short: Long = SHORT,
    gap: Long = GAP,
  ): List<Long> = morse.split(" ").flatMapIndexed { i, m -> (if (i > 0) listOf(gap) else emptyList()) + (if (m == "—") long else short) }
}
