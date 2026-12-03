package ai.openclaw.app.jarvis

import androidx.javascriptengine.EvaluationFailedException
import androidx.javascriptengine.IsolateTerminatedException
import androidx.javascriptengine.MemoryLimitExceededException
import androidx.javascriptengine.SandboxDeadException
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeoutException

// 2026-11-29 (battery C8): which evaluation failures are the engine's, not the pack's.
// 2026-11-29 (battery C3): the wake-handler probe, and when a start or a wake checks pack.json.
class JarvisScriptTest {
  @Test fun timeoutsAndADeadSandboxAreEngineFailures() {
    assertTrue(JarvisScript.isEngineFailure(TimeoutException()))
    assertTrue(JarvisScript.isEngineFailure(ExecutionException(SandboxDeadException())))
    assertTrue(JarvisScript.isEngineFailure(ExecutionException(IsolateTerminatedException())))
  }

  @Test fun scriptErrorsAndAHeapOverrunStillCountAgainstThePack() {
    assertFalse(JarvisScript.isEngineFailure(ExecutionException(EvaluationFailedException("Uncaught Error: boom"))))
    assertFalse(JarvisScript.isEngineFailure(ExecutionException(MemoryLimitExceededException())))
    assertFalse(JarvisScript.isEngineFailure(IllegalStateException("script returned no object")))
  }

  // The probe answers below are what V8 returns for the factory pack (prelude.js + main.js), run in Node.
  @Test fun theFactoryWakeHandlerIsEmptyAndTheAnswerHandlerIsNot() {
    assertTrue(JarvisScript.probeSaysEmpty("""{"handler":"function () {}","calls":0}"""))
    assertFalse(
      JarvisScript.probeSaysEmpty(
        """{"handler":"function (ev) {\n  if (ev.pattern && ev.pattern.length) jarvis.buzz(ev.pattern);\n  else jarvis.buzz();\n}","calls":0}""",
      ),
    )
    assertTrue(JarvisScript.probeSaysEmpty("""{"handler":null,"calls":0}"""))
  }

  @Test fun anyDoubtRunsTheHandler() {
    // Calls queued at the top level ride along with every event, so the wake must still run.
    assertFalse(JarvisScript.probeSaysEmpty("""{"handler":"function () {}","calls":1}"""))
    assertFalse(JarvisScript.probeSaysEmpty("""{"handler":"function () {}"}"""))
    assertFalse(JarvisScript.probeSaysEmpty("""{"calls":0}"""))
    assertFalse(JarvisScript.probeSaysEmpty("not json"))
    assertFalse(JarvisScript.probeSaysEmpty("""{"handler":7,"calls":0}"""))
  }

  @Test fun onlyFunctionsWithNothingInThemAreEmpty() {
    for (src in listOf("function () {}", "function(){}", "function wake(ev, ctx) { }", "() => {}", "(ev) => {}", "ev => {}", " function () {\n} ")) {
      assertTrue(src, JarvisScript.isEmptyHandlerSource(src))
    }
    for (
      src in listOf(
        "function () { jarvis.buzz(); }",
        "function () { /* later */ }",
        "function (a = jarvis.buzz()) {}",
        "async function () {}",
        "() => jarvis.buzz()",
        "() => ({})",
        "function () { [native code] }",
      )
    ) {
      assertFalse(src, JarvisScript.isEmptyHandlerSource(src))
    }
  }

  @Test fun theProbeLoadsThePackButRunsNoHandler() {
    val p = JarvisScript.probeProgram("var a=1;", "jarvis.on('wake', f);", "wake")
    assertTrue(p.startsWith("var a=1;\n;\njarvis.on('wake', f);\n;\n"))
    assertTrue(p.contains("__jarvisHandlers[e]"))
    assertTrue(p.trimEnd().endsWith("})(\"wake\");"))
    assertFalse(p.contains("__jarvisRun"))
    // The normal program is unchanged.
    assertTrue(JarvisScript.program("p", "m", "wake", JsonObject(mapOf("x" to JsonPrimitive(1)))).contains("__jarvisRun(\"wake\""))
  }

  @Test fun aStartOrAWakeChecksPackJsonAtMostEverySixHours() {
    val h = 60 * 60 * 1000L
    val t = 1_000_000_000_000L
    assertTrue("never checked", packCheckDue(t, 0L, 0L, 100L))
    assertFalse(packCheckDue(t + 1, t, 100L, 100L))
    assertFalse(packCheckDue(t + 6 * h - 1, t, 100L, 100L))
    assertTrue(packCheckDue(t + 6 * h, t, 100L, 100L))
    assertTrue("new app build", packCheckDue(t + 1, t, 99L, 100L))
    assertTrue("clock went back", packCheckDue(t - 1, t, 100L, 100L))
    assertEquals(6 * h, PACK_CHECK_INTERVAL_MS)
  }
}
