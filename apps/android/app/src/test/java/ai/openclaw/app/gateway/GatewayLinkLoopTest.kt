package ai.openclaw.app.gateway

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Collections
import java.util.Random
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.ThreadLocalRandom
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.CoroutineContext

// 2026-11-29 (battery S1): the session lifecycle under real threads, and under every order of a few calls with the
// coroutine steps they cause. A "dial" is alive from the moment its socket is made until it is aborted.
class GatewayLinkLoopTest {
  private class FakeConn(
    val id: Int,
    val target: String,
  ) {
    val ended = CompletableDeferred<Unit>()
    val aborted = AtomicBoolean(false)

    @Volatile var opened = false

    @Volatile var open = false
  }

  private class Rig(
    val dispatcher: CoroutineDispatcher,
    private val yieldInDial: Boolean = false,
    private val handshakeMs: () -> Long = { 0L },
    private val fails: (FakeConn) -> Boolean = { false },
    private val beforeCreate: () -> Unit = {},
    private val beforeOpen: (FakeConn) -> Unit = {},
    pauseAfter: (Throwable) -> Boolean = { false },
  ) {
    val root = SupervisorJob()
    val alive = AtomicInteger(0)
    val maxAlive = AtomicInteger(0)
    val dials = AtomicInteger(0)
    val backoffs = AtomicInteger(0)
    val violations = ConcurrentLinkedQueue<String>()
    val statuses: MutableList<String> = Collections.synchronizedList(mutableListOf())
    val signedIn = ConcurrentLinkedQueue<FakeConn>()
    val conns = ConcurrentLinkedQueue<FakeConn>()
    private val seq = AtomicInteger(0)

    val link: GatewayLinkLoop<String, FakeConn> =
      GatewayLinkLoop(
        scope = CoroutineScope(root + dispatcher),
        dispatcher = dispatcher,
        create = { target ->
          beforeCreate()
          FakeConn(seq.incrementAndGet(), target).also { conns.add(it) }
        },
        run = { conn -> dial(conn) },
        abort = { conn -> abort(conn) },
        ended = {},
        status = { statuses.add(it) },
        offline = { statuses.add("Offline") },
        pauseAfter = pauseAfter,
        backoffMs = {
          backoffs.incrementAndGet()
          2L
        },
      )

    fun aliveTarget(): String? = conns.firstOrNull { it.open }?.target

    private suspend fun dial(conn: FakeConn) {
      beforeOpen(conn)
      if (yieldInDial) yield()
      link.openIfCurrent(conn) {
        if (conn.aborted.get()) {
          violations.add("conn ${conn.id} got a socket after its abort")
          null
        } else {
          conn.opened = true
          conn.open = true
          dials.incrementAndGet()
          val n = alive.incrementAndGet()
          maxAlive.accumulateAndGet(n) { a, b -> maxOf(a, b) }
          Unit
        }
      } ?: throw IllegalStateException("connection closed")
      val hs = handshakeMs()
      if (hs > 0 && withTimeoutOrNull(hs) { conn.ended.await() } != null) throw IllegalStateException("connection closed")
      if (yieldInDial) yield()
      if (fails(conn)) throw IllegalStateException("boom")
      val ok =
        link.reportIfCurrent(conn) {
          if (conn.aborted.get()) violations.add("conn ${conn.id} signed in after its abort")
          signedIn.add(conn)
        }
      if (!ok) throw IllegalStateException("connection closed")
      conn.ended.await()
    }

    private fun abort(conn: FakeConn) {
      if (!conn.aborted.compareAndSet(false, true)) return
      if (conn.open) {
        conn.open = false
        alive.decrementAndGet()
      }
      conn.ended.complete(Unit)
    }

    fun coroutinesLeft(): Int = root.children.count { it.isActive }

    fun close() = root.cancel()
  }

  private fun waitUntil(
    what: String,
    timeoutMs: Long = 1_000L,
    cond: () -> Boolean,
  ) {
    val end = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
    while (!cond()) {
      if (System.nanoTime() > end) throw AssertionError("not within $timeoutMs ms: $what")
      Thread.sleep(1)
    }
  }

  private fun <T> withPool(
    threads: Int,
    block: (CoroutineDispatcher) -> T,
  ): T {
    val pool = Executors.newFixedThreadPool(threads)
    try {
      return block(pool.asCoroutineDispatcher())
    } finally {
      pool.shutdownNow()
    }
  }

  // ---- real threads ----

  @Test
  fun connectThenFresh_oneDialAtATime_andTheRedialIsNotAFailure() =
    withPool(4) { d ->
      val rig = Rig(d, handshakeMs = { 2L })
      rig.link.connect("gw", fresh = false)
      rig.link.connect("gw", fresh = true)
      waitUntil("one dial up") { rig.alive.get() == 1 && rig.signedIn.isNotEmpty() }
      val dialsBefore = rig.dials.get()
      rig.link.connect("gw", fresh = true)
      waitUntil("the fresh redial") { rig.dials.get() == dialsBefore + 1 && rig.alive.get() == 1 }
      assertEquals(1, rig.maxAlive.get())
      assertEquals(1, rig.link.loopsRunning)
      assertEquals(0, rig.backoffs.get())
      assertTrue(rig.statuses.none { it.startsWith("Gateway error") })
      assertTrue(rig.violations.toString(), rig.violations.isEmpty())
      rig.close()
    }

  @Test
  fun callbackTexts_connectingErrorReconnectingOffline() =
    withPool(2) { d ->
      val first = AtomicBoolean(true)
      val rig = Rig(d, fails = { first.getAndSet(false) })
      rig.link.connect("gw", fresh = false)
      waitUntil("connected after one failure") { rig.signedIn.size == 1 }
      rig.link.disconnect()
      waitUntil("offline") { rig.statuses.lastOrNull() == "Offline" }
      assertEquals(listOf("Connecting…", "Gateway error: boom", "Reconnecting…", "Offline"), rig.statuses.toList())
      rig.close()
    }

  @Test
  fun disconnectTwice_isTheSameAsOnce_andAnIdleDisconnectDoesNothing() =
    withPool(2) { d ->
      val rig = Rig(d)
      rig.link.disconnect()
      Thread.sleep(50)
      assertTrue(rig.statuses.isEmpty())
      assertEquals(0, rig.coroutinesLeft())

      rig.link.connect("gw", fresh = false)
      waitUntil("connected") { rig.alive.get() == 1 }
      rig.link.disconnect()
      rig.link.disconnect()
      waitUntil("everything ended") { rig.link.loopsRunning == 0 && rig.coroutinesLeft() == 0 }
      Thread.sleep(50)
      assertEquals(1, rig.statuses.count { it == "Offline" })
      assertEquals(0, rig.alive.get())
      assertTrue(rig.conns.all { it.aborted.get() })
      rig.close()
    }

  @Test
  fun noPolling_afterDisconnectTheLoopIsComplete() =
    withPool(2) { d ->
      val rig = Rig(d)
      rig.link.connect("gw", fresh = false)
      waitUntil("connected") { rig.alive.get() == 1 }
      rig.link.disconnect()
      waitUntil("loop complete") { rig.link.loopsRunning == 0 && rig.coroutinesLeft() == 0 }
      val statuses = rig.statuses.size
      val created = rig.conns.size
      Thread.sleep(400)
      assertEquals(0, rig.coroutinesLeft())
      assertEquals(statuses, rig.statuses.size)
      assertEquals(created, rig.conns.size)
      rig.close()
    }

  @Test
  fun authPause_sleepsUntilAConnect() =
    withPool(2) { d ->
      val rig = Rig(d, fails = { it.target == "bad" }, pauseAfter = { true })
      rig.link.connect("bad", fresh = false)
      waitUntil("the failure") { rig.statuses.any { it.startsWith("Gateway error") } }
      Thread.sleep(300)
      assertEquals(1, rig.conns.size)
      assertEquals(1, rig.link.loopsRunning)
      rig.link.connect("good", fresh = false)
      waitUntil("dialled the new target") { rig.aliveTarget() == "good" && rig.signedIn.isNotEmpty() }
      rig.close()
    }

  @Test
  fun loopFrozenInCreate_disconnectAndConnect_theOldLoopNeverDials() =
    withPool(4) { d ->
      val frozen = CountDownLatch(1)
      val thaw = CountDownLatch(1)
      val creates = AtomicInteger(0)
      val rig =
        Rig(d, beforeCreate = {
          if (creates.incrementAndGet() == 1) {
            frozen.countDown()
            thaw.await(5, TimeUnit.SECONDS)
          }
        })
      rig.link.connect("a", fresh = false)
      assertTrue(frozen.await(1, TimeUnit.SECONDS))
      rig.link.disconnect()
      rig.link.connect("b", fresh = false)
      waitUntil("the new loop dialled") { rig.aliveTarget() == "b" }
      thaw.countDown()
      waitUntil("the old loop ended") { rig.link.loopsRunning == 1 && rig.conns.size == 2 }
      Thread.sleep(50)
      val old = rig.conns.first { it.target == "a" }
      assertFalse(old.opened)
      assertEquals(1, rig.maxAlive.get())
      assertEquals(1, rig.alive.get())
      assertEquals(1, rig.link.loopsRunning)
      rig.close()
    }

  @Test
  fun abortedBeforeItsSocketExisted_neverOpensOrSignsIn() =
    withPool(4) { d ->
      val frozen = CountDownLatch(1)
      val thaw = CountDownLatch(1)
      val rig =
        Rig(d, beforeOpen = { conn ->
          if (conn.id == 1) {
            frozen.countDown()
            thaw.await(5, TimeUnit.SECONDS)
          }
        })
      rig.link.connect("a", fresh = false)
      assertTrue(frozen.await(1, TimeUnit.SECONDS))
      rig.link.disconnect()
      rig.link.connect("b", fresh = false)
      waitUntil("the new loop signed in") { rig.signedIn.any { it.target == "b" } }
      thaw.countDown()
      waitUntil("the old loop ended") { rig.link.loopsRunning == 1 }
      Thread.sleep(50)
      val first = rig.conns.first { it.id == 1 }
      assertTrue(first.aborted.get())
      assertFalse(first.opened)
      assertFalse(rig.signedIn.contains(first))
      assertEquals(1, rig.maxAlive.get())
      assertTrue(rig.violations.toString(), rig.violations.isEmpty())
      rig.close()
    }

  @Test
  fun connectThatLandsWhileTheLoopDecidesToPause_isNotLost() =
    withPool(4) { d ->
      val deciding = CountDownLatch(1)
      val thaw = CountDownLatch(1)
      val rig =
        Rig(d, fails = { it.target == "bad" }, pauseAfter = {
          deciding.countDown()
          thaw.await(5, TimeUnit.SECONDS)
          true
        })
      rig.link.connect("bad", fresh = false)
      assertTrue(deciding.await(1, TimeUnit.SECONDS))
      rig.link.connect("good", fresh = false)
      thaw.countDown()
      waitUntil("dialled the new target") { rig.aliveTarget() == "good" && rig.signedIn.isNotEmpty() }
      assertEquals(1, rig.link.loopsRunning)
      rig.close()
    }

  /**
   * 2,000 random sequences of connect / fresh connect / disconnect / reconnect, each from 4 threads at once, with a
   * random handshake and a failing dial now and then. No moment ever has two dials alive; after a final disconnect
   * nothing is left within 1 s, after a final connect exactly one loop and one dial.
   */
  @Test(timeout = 180_000L)
  fun stress_randomSequencesFromFourThreads() {
    val callers = Executors.newFixedThreadPool(4)
    try {
      withPool(4) { d ->
        val rig =
          Rig(
            d,
            handshakeMs = { ThreadLocalRandom.current().nextLong(0L, 2L) },
            fails = { ThreadLocalRandom.current().nextInt(20) == 0 },
          )
        val stop = AtomicBoolean(false)
        val sampledMax = AtomicInteger(0)
        val sampler =
          Thread {
            while (!stop.get()) {
              sampledMax.accumulateAndGet(rig.alive.get()) { a, b -> maxOf(a, b) }
              Thread.onSpinWait()
            }
          }.apply { start() }
        val rnd = Random(20261129L)
        try {
          repeat(2_000) { n ->
            val scripts = List(4) { List(1 + rnd.nextInt(4)) { rnd.nextInt(4) } }
            val go = CountDownLatch(1)
            val runs =
              scripts.map { script ->
                callers.submit {
                  go.await()
                  for (op in script) {
                    when (op) {
                      0 -> rig.link.connect("gw", fresh = false)
                      1 -> rig.link.connect("gw", fresh = true)
                      2 -> rig.link.disconnect()
                      else -> rig.link.reconnect()
                    }
                  }
                }
              }
            go.countDown()
            runs.forEach { it.get(5, TimeUnit.SECONDS) }
            if (n % 2 == 0) {
              rig.link.disconnect()
              waitUntil("sequence $n: nothing left after the last disconnect") {
                rig.alive.get() == 0 && rig.link.loopsRunning == 0 && rig.coroutinesLeft() == 0
              }
            } else {
              rig.link.connect("gw", fresh = false)
              waitUntil("sequence $n: one loop and one dial after the last connect") {
                rig.alive.get() == 1 && rig.link.loopsRunning == 1
              }
            }
            assertTrue("sequence $n: two dials alive at once", rig.maxAlive.get() <= 1)
          }
        } finally {
          stop.set(true)
          sampler.join()
        }
        assertTrue(sampledMax.get() <= 1)
        assertTrue(rig.violations.toString(), rig.violations.isEmpty())
        rig.close()
      }
    } finally {
      callers.shutdownNow()
    }
  }

  // ---- every interleaving ----

  /** Runs coroutines only when told, in the order the test picks. */
  private class StepDispatcher : CoroutineDispatcher() {
    private val queue = ArrayList<Runnable>()

    override fun dispatch(
      context: CoroutineContext,
      block: Runnable,
    ) {
      synchronized(queue) { queue.add(block) }
    }

    val size: Int
      get() = synchronized(queue) { queue.size }

    fun run(i: Int) = synchronized(queue) { queue.removeAt(i) }.run()

    fun drain() {
      while (size > 0) run(0)
    }
  }

  private enum class Call { Connect, Fresh, Disconnect, Reconnect }

  /**
   * Plays [calls] against a fresh session in every order relative to the coroutine steps they set off (a socket
   * made, a sign-in, a loop's exit, the "Offline" report), and checks every end state. Returns the number of orders.
   */
  private fun everyOrder(
    connectedFirst: Boolean,
    calls: List<Call>,
    check: (Rig, String) -> Unit,
  ): Int {
    var orders = 0

    fun explore(path: List<Int>) {
      val d = StepDispatcher()
      val rig = Rig(d, yieldInDial = true)
      if (connectedFirst) {
        rig.link.connect("gw", fresh = false)
        d.drain()
      }
      val before = rig.statuses.size
      var next = 0
      for (step in path) {
        if (step < 0) {
          when (calls[next++]) {
            Call.Connect -> rig.link.connect("gw", fresh = false)
            Call.Fresh -> rig.link.connect("gw", fresh = true)
            Call.Disconnect -> rig.link.disconnect()
            Call.Reconnect -> rig.link.reconnect()
          }
        } else {
          d.run(step)
        }
      }
      val choices = (if (next < calls.size) listOf(-1) else emptyList()) + (0 until d.size)
      if (choices.isEmpty()) {
        orders++
        val label = "$calls via $path, statuses ${rig.statuses.drop(before)}"
        assertTrue(label, rig.maxAlive.get() <= 1)
        assertTrue("$label: ${rig.violations}", rig.violations.isEmpty())
        check(rig, label)
      }
      rig.close()
      for (c in choices) explore(path + c)
    }
    explore(emptyList())
    return orders
  }

  private fun assertUp(
    rig: Rig,
    label: String,
  ) {
    assertEquals(label, 1, rig.link.loopsRunning)
    assertEquals(label, 1, rig.alive.get())
    assertTrue(label, rig.signedIn.any { it.open })
    // No late "Offline" after the last "Connecting…".
    assertEquals(label, "Connecting…", rig.statuses.lastOrNull())
  }

  private fun assertDown(
    rig: Rig,
    label: String,
  ) {
    assertEquals(label, 0, rig.link.loopsRunning)
    assertEquals(label, 0, rig.alive.get())
    assertEquals(label, "Offline", rig.statuses.lastOrNull())
    assertTrue(label, rig.statuses.count { it == "Offline" } <= 2)
  }

  @Test
  fun everyOrder_disconnectDisconnectConnect() {
    val ddc = everyOrder(true, listOf(Call.Disconnect, Call.Disconnect, Call.Connect), ::assertUp)
    val dcd = everyOrder(true, listOf(Call.Disconnect, Call.Connect, Call.Disconnect), ::assertDown)
    val cdd = everyOrder(true, listOf(Call.Connect, Call.Disconnect, Call.Disconnect), ::assertDown)
    println("everyOrder: d,d,c $ddc orders; d,c,d $dcd; c,d,d $cdd")
    assertTrue("$ddc $dcd $cdd", ddc > 1 && dcd > 1 && cdd > 1)
  }

  @Test
  fun everyOrder_connectThenFresh() {
    val cf = everyOrder(false, listOf(Call.Connect, Call.Fresh), ::assertUp)
    val fdc = everyOrder(true, listOf(Call.Fresh, Call.Disconnect, Call.Connect), ::assertUp)
    println("everyOrder: c,fresh $cf orders; fresh,d,c $fdc")
    assertTrue("$cf $fdc", cf > 1 && fdc > 1)
    everyOrder(true, listOf(Call.Reconnect, Call.Fresh, Call.Reconnect)) { rig, label ->
      assertUp(rig, label)
      assertTrue(label, rig.statuses.none { it.startsWith("Gateway error") })
      assertEquals(label, 0, rig.backoffs.get())
    }
  }

  @Test
  fun everyOrder_aDialAbortedBeforeItOpensNeverSignsIn() {
    val cd = everyOrder(false, listOf(Call.Connect, Call.Disconnect)) { rig, label ->
      assertDown(rig, label)
      assertTrue(label, rig.signedIn.all { it.opened })
    }
    val cr = everyOrder(false, listOf(Call.Connect, Call.Reconnect)) { rig, label ->
      assertUp(rig, label)
      assertTrue(label, rig.conns.filter { it.aborted.get() && !it.opened }.none { it in rig.signedIn })
    }
    println("everyOrder: c,d $cd orders; c,reconnect $cr")
    assertTrue("$cd $cr", cd > 1 && cr > 1)
  }
}
