package ai.openclaw.app.gateway

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * 2026-11-29: the rule GatewaySession's listener now follows, tested against OkHttp itself. A close that the
 * SERVER starts (a gateway restart sends 1012 "service restart") reaches onClosed only after the client answers
 * it in onClosing. The app's listener had no onClosing, so after a gateway restart the phone kept a dead socket
 * until a ping went unanswered: no redial, no "link lost", for 30 to 60 s (seen 29 Nov 13:16:53).
 * Plain JVM: OkHttp and its mock server only, so it runs on machines where Robolectric does not.
 */
class ServerCloseContractTest {
  private class Probe(
    private val answer: Boolean,
  ) : WebSocketListener() {
    val closing = CountDownLatch(1)
    val closed = CountDownLatch(1)

    @Volatile var closedCode = -1

    override fun onClosing(
      webSocket: WebSocket,
      code: Int,
      reason: String,
    ) {
      closing.countDown()
      if (answer) webSocket.close(1000, null)
    }

    override fun onClosed(
      webSocket: WebSocket,
      code: Int,
      reason: String,
    ) {
      closedCode = code
      closed.countDown()
    }
  }

  private fun serverThatRestarts(): MockWebServer =
    MockWebServer().apply {
      enqueue(
        MockResponse().withWebSocketUpgrade(
          object : WebSocketListener() {
            override fun onOpen(
              webSocket: WebSocket,
              response: Response,
            ) {
              webSocket.close(1012, "service restart")
            }
          },
        ),
      )
      start()
    }

  private fun dial(
    server: MockWebServer,
    probe: Probe,
  ): Pair<OkHttpClient, WebSocket> {
    val client = OkHttpClient.Builder().readTimeout(0, TimeUnit.SECONDS).build()
    return client to client.newWebSocket(Request.Builder().url(server.url("/")).build(), probe)
  }

  @Test
  fun aCloseTheServerStartsIsNotFinishedUntilTheClientAnswers() {
    val server = serverThatRestarts()
    val probe = Probe(answer = false)
    val (client, ws) = dial(server, probe)
    try {
      assertTrue("the client hears the server's close", probe.closing.await(5, TimeUnit.SECONDS))
      assertFalse("without an answer the socket never reports closed", probe.closed.await(2, TimeUnit.SECONDS))
    } finally {
      ws.cancel()
      client.dispatcher.executorService.shutdown()
      server.shutdown()
    }
  }

  @Test
  fun answeringInOnClosingFinishesTheCloseAtOnce() {
    val server = serverThatRestarts()
    val probe = Probe(answer = true)
    val (client, ws) = dial(server, probe)
    try {
      assertTrue("answered: the socket reports closed", probe.closed.await(5, TimeUnit.SECONDS))
      assertEquals("with the server's own code", 1012, probe.closedCode)
    } finally {
      ws.cancel()
      client.dispatcher.executorService.shutdown()
      server.shutdown()
    }
  }
}
