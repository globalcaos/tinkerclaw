package ai.openclaw.app.gateway

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicInteger

/**
 * 2026-11-29 (battery S1): the lifecycle of one gateway session: its retry loop, what it wants to reach and its
 * current connection. connect(), disconnect() and reconnect() used to change these from any thread with no lock, and
 * disconnect() finished in a detached coroutine; the phone ran three retry loops for two sessions, and sockets that
 * nothing owned stayed signed in to the gateway. Here every decision about ownership is taken under one lock, so for
 * any interleaving of the calls, a thread frozen between two statements included:
 * - one loop at most owns the session (the generation it was started with); a loop that lost it can only exit;
 * - one connection at most is current, and a socket is made only for the current one (openIfCurrent). A connection
 *   stops being current only once it is aborted, so the old socket is cancelled before the next one is dialled;
 * - when disconnect() returns, the connection is aborted and the loop cancelled; a second call does nothing;
 * - connect() after disconnect() always starts one new loop; with nothing to reach, no loop is left and nothing polls.
 * No Android imports, so a plain JVM test drives it (GatewayLinkLoopTest). GatewaySession supplies the steps.
 */
internal class GatewayLinkLoop<T : Any, C : Any>(
  private val scope: CoroutineScope,
  private val dispatcher: CoroutineDispatcher,
  /** Makes a connection for a target. No socket yet: [run] makes it through [openIfCurrent]. */
  private val create: (T) -> C,
  /** Dials the connection and returns when it has ended; throws when it failed. */
  private val run: suspend (C) -> Unit,
  /** Ends a connection now: socket cancelled, waiters failed. Runs under the lock, so it must not call back in here. */
  private val abort: (C) -> Unit,
  /** The current connection is gone: forget what it published. Runs under the lock: field writes only. */
  private val ended: () -> Unit,
  /** "Connecting…", "Reconnecting…", "Gateway error: …", as the session's onDisconnected had them. */
  private val status: (String) -> Unit,
  /** A disconnect() is complete and no connect() came after it ("Offline"). */
  private val offline: () -> Unit,
  /** A failure that only a new connect() can mend (an auth error): the loop waits for one instead of retrying. */
  private val pauseAfter: (Throwable) -> Boolean,
  private val backoffMs: (attempt: Int) -> Long,
) {
  private val lock = Any()

  // Reports leave one at a time, each after a check that its sender still owns the session, so a late report from
  // an old loop or connection never overwrites a newer one. Order: reportLock, then lock. Nothing that holds lock
  // takes reportLock.
  private val reportLock = Any()

  private var desired: T? = null
  private var generation = 0L
  private var job: Job? = null

  @Volatile private var current: C? = null

  /** The connection a fresh connect or reconnect() aborted: its end is not a failure, so no backoff. */
  private var abortedOnRequest: C? = null
  private var pauseGate: CompletableDeferred<Unit>? = null
  private val running = AtomicInteger(0)

  /** Loop coroutines still running, for tests. */
  internal val loopsRunning: Int
    get() = running.get()

  fun current(): C? = current

  /** Reach [target]. [fresh]: if a loop is already up, drop its connection and dial again at once. */
  fun connect(
    target: T,
    fresh: Boolean,
  ) {
    synchronized(lock) {
      desired = target
      liftPause()
      if (job?.isActive != true) {
        generation += 1
        val gen = generation
        job = scope.launch(dispatcher) { runLoop(gen) }
      } else if (fresh) {
        abortCurrentOnRequest()
      }
    }
  }

  /** Drop the current connection; the loop dials again at once. */
  fun reconnect() {
    synchronized(lock) {
      liftPause()
      abortCurrentOnRequest()
    }
  }

  fun disconnect() {
    val gen: Long
    val loop: Job?
    synchronized(lock) {
      if (desired == null && job == null && current == null) return
      desired = null
      generation += 1
      gen = generation
      loop = job
      job = null
      liftPause()
      abortedOnRequest = null
      current?.let(abort)
      current = null
      ended()
    }
    loop?.cancel()
    // Only the report waits: everything that decides ownership is done above.
    scope.launch(dispatcher) {
      loop?.join()
      reportIf(gen) { offline() }
    }
  }

  /**
   * Runs [open] (it makes the socket) under the lock and only while [conn] is current, so an abort can never miss a
   * socket being made. Null: [conn] is not current any more; dial nothing.
   */
  fun <R : Any> openIfCurrent(
    conn: C,
    open: () -> R?,
  ): R? = synchronized(lock) { if (current === conn) open() else null }

  /** Runs [block] only while [conn] is current: a connection that was aborted never reports a sign-in. */
  fun reportIfCurrent(
    conn: C,
    block: () -> Unit,
  ): Boolean =
    synchronized(reportLock) {
      if (synchronized(lock) { current !== conn }) return false
      block()
      true
    }

  private suspend fun runLoop(gen: Long) {
    running.incrementAndGet()
    try {
      var attempt = 0
      while (true) {
        val target = synchronized(lock) { if (generation == gen) desired else null } ?: return
        try {
          reportIf(gen) { status(if (attempt == 0) "Connecting…" else "Reconnecting…") }
          dialOnce(target, gen)
          attempt = 0
        } catch (err: Throwable) {
          currentCoroutineContext().ensureActive()
          attempt += 1
          reportIf(gen) { status("Gateway error: ${err.message ?: err::class.java.simpleName}") }
          if (pauseAfter(err)) {
            awaitPauseLifted(gen, target)
          } else {
            delay(backoffMs(attempt))
          }
        }
      }
    } finally {
      synchronized(lock) { if (generation == gen) job = null }
      running.decrementAndGet()
    }
  }

  private suspend fun dialOnce(
    target: T,
    gen: Long,
  ) {
    val conn = create(target)
    val owned = synchronized(lock) { (generation == gen).also { if (it) current = conn } }
    if (!owned) {
      abort(conn)
      return
    }
    try {
      run(conn)
    } catch (err: Throwable) {
      if (!takeAbortedOnRequest(conn)) throw err
    } finally {
      // The socket ends with the attempt, whoever ended it (develop's guard, fe24ee0148e).
      abort(conn)
      synchronized(lock) {
        if (abortedOnRequest === conn) abortedOnRequest = null
        if (current === conn) {
          current = null
          ended()
        }
      }
    }
  }

  private fun takeAbortedOnRequest(conn: C): Boolean =
    synchronized(lock) {
      (abortedOnRequest === conn).also { if (it) abortedOnRequest = null }
    }

  private suspend fun awaitPauseLifted(
    gen: Long,
    target: T,
  ) {
    val gate =
      synchronized(lock) {
        // A connect() that came in since the failure already asks for a new attempt.
        if (generation != gen || desired !== target) return
        CompletableDeferred<Unit>().also { pauseGate = it }
      }
    gate.await()
  }

  // Under the lock.
  private fun liftPause() {
    pauseGate?.complete(Unit)
    pauseGate = null
  }

  // Under the lock.
  private fun abortCurrentOnRequest() {
    val conn = current ?: return
    abortedOnRequest = conn
    abort(conn)
    current = null
    ended()
  }

  private inline fun reportIf(
    gen: Long,
    block: () -> Unit,
  ) {
    synchronized(reportLock) {
      if (synchronized(lock) { generation == gen }) block()
    }
  }
}
