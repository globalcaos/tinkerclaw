package ai.openclaw.app.ui

import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.Assert.assertEquals
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class OfflineRetryTest {
  private class Owner : LifecycleOwner {
    val registry = LifecycleRegistry.createUnsafe(this)
    override val lifecycle: Lifecycle get() = registry
  }

  @Test
  fun retriesOnlyWhileStarted() =
    runTest {
      Dispatchers.setMain(StandardTestDispatcher(testScheduler))
      try {
        val owner = Owner()
        owner.registry.currentState = Lifecycle.State.STARTED
        var retries = 0
        val job = launch { retryWhileStarted(owner.lifecycle, 15_000L) { retries += 1 } }

        advanceTimeBy(14_999L)
        assertEquals(0, retries)

        // Stopped before the wait ran out: nothing happens, however long it stays so.
        owner.registry.currentState = Lifecycle.State.CREATED
        advanceTimeBy(600_000L)
        assertEquals(0, retries)

        // Started again: the wait begins anew.
        owner.registry.currentState = Lifecycle.State.STARTED
        advanceTimeBy(14_999L)
        assertEquals(0, retries)
        advanceTimeBy(2L)
        runCurrent()
        assertEquals(1, retries)

        job.cancel()
      } finally {
        Dispatchers.resetMain()
      }
    }
}
