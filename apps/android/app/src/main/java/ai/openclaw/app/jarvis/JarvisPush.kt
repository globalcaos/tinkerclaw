package ai.openclaw.app.jarvis

import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeForegroundService
import android.content.Context
import android.util.Log
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * Lets the gateway wake this app when Android has put it to sleep (2026-10-22: wake
 * the sleeping app with a Firebase push). The gateway sends a high-priority FCM data message
 * {type:"wake"} (src/infra/push-fcm.ts); Android delivers it even to a sleeping app, which then
 * restarts its node service and opens a fresh socket. The token reaches the gateway as node event
 * push.fcm.register on every connect. A build without google-services.json has no Firebase app,
 * and everything here is a no-op.
 */
object JarvisPush {
  private const val TAG = "JarvisPush"

  // 2026-11-29 (battery A7): the token the gateway acknowledged, and which gateway, survive the process. Before,
  // a flag of the process meant every connect re-sent it, and one failed send kept the idle drop off for that
  // whole connection.
  private const val PREFS = "jarvis-push"
  private const val ACKED_TOKEN = "ackedToken"
  private const val ACKED_GATEWAY = "ackedGateway"
  private const val ACKED_AT_MS = "ackedAtMs"

  /** The token Firebase last gave this process; null until withToken or onNewToken has delivered one. */
  @Volatile private var currentToken: String? = null

  private fun enabled(context: Context): Boolean = FirebaseApp.getApps(context).isNotEmpty()

  private fun prefs(context: Context) = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  internal fun noteToken(token: String) {
    if (token.isNotBlank()) currentToken = token
  }

  /** The gateway at [gatewayId] holds this app's current token, so it can wake the app: the link may drop. */
  fun gatewayHasToken(
    context: Context,
    gatewayId: String?,
  ): Boolean {
    val p = prefs(context)
    return pushTokenAcked(p.getString(ACKED_TOKEN, null), p.getString(ACKED_GATEWAY, null), currentToken, gatewayId)
  }

  /** At connect: send the token only when it is new to this gateway or its acknowledgement is over a day old. */
  fun registerDue(
    context: Context,
    token: String,
    gatewayId: String,
    nowMs: Long,
  ): Boolean {
    val p = prefs(context)
    val acked = p.getString(ACKED_TOKEN, null)
    val ackedGateway = p.getString(ACKED_GATEWAY, null)
    return pushRegisterDue(acked, ackedGateway, p.getLong(ACKED_AT_MS, 0L), token, gatewayId, nowMs)
  }

  fun noteAcknowledged(
    context: Context,
    token: String,
    gatewayId: String,
    nowMs: Long,
  ) {
    prefs(context).edit().putString(ACKED_TOKEN, token).putString(ACKED_GATEWAY, gatewayId).putLong(ACKED_AT_MS, nowMs).apply()
  }

  /** The current FCM token, delivered asynchronously; nothing when Firebase is not set up. */
  // firebase-messaging 26 marks the token API deprecated; it still works and has no drop-in successor.
  @Suppress("DEPRECATION")
  fun withToken(
    context: Context,
    use: (String) -> Unit,
  ) {
    if (!enabled(context)) return
    runCatching {
      FirebaseMessaging.getInstance().token
        .addOnSuccessListener { token ->
          if (!token.isNullOrBlank()) {
            noteToken(token)
            use(token)
          }
        }
        .addOnFailureListener { Log.w(TAG, "token: ${it.message}") }
    }.onFailure { Log.w(TAG, "token: ${it.message}") }
  }

  fun onWake(
    context: Context,
    reason: String?,
    sentAtMs: Long? = null,
    priority: Int? = null,
    originalPriority: Int? = null,
  ) {
    Log.i(TAG, "wake ($reason)")
    // 2026-11-29 (battery ledger): a wake episode starts here, before the runtime and the reconnect. It carries
    // what Firebase says about the push (sent time, priorities), so a late or downgraded push shows in the ledger.
    JarvisLedger.pushWake(context, reason, sentAtMs, priority, originalPriority)
    val app = context.applicationContext as NodeApp
    val runtime = app.ensureRuntime()
    // A high-priority FCM message is one of the cases Android allows a foreground service start from.
    runCatching { NodeForegroundService.start(app) }.onFailure { Log.w(TAG, "service: ${it.message}") }
    runtime.wakeFromPush()
    // 2026-10-23: a wake is also when a newly published content pack arrives (JarvisPack).
    JarvisPack.onWake(app, reason)
  }
}

class JarvisPushService : FirebaseMessagingService() {
  @Suppress("OVERRIDE_DEPRECATION")
  override fun onNewToken(token: String) {
    // The next connect registers it; a live connection gets it now through a reconnect.
    Log.i("JarvisPush", "new token")
    JarvisPush.noteToken(token)
    (applicationContext as NodeApp).peekRuntime()?.wakeFromPush()
  }

  override fun onMessageReceived(message: RemoteMessage) {
    if (message.data["type"] == "wake") {
      JarvisPush.onWake(
        applicationContext,
        message.data["reason"],
        sentAtMs = message.sentTime.takeIf { it > 0 },
        priority = message.priority,
        originalPriority = message.originalPriority,
      )
    }
  }
}

/** A day: an acknowledged token is sent again after this, in case the gateway lost its registration (2026-11-29). */
internal const val PUSH_REGISTER_REFRESH_MS = 24 * 60 * 60 * 1000L

/** Battery A7 (2026-11-29): the drop is allowed when the token this gateway acknowledged is the current one. */
internal fun pushTokenAcked(
  ackedToken: String?,
  ackedGateway: String?,
  currentToken: String?,
  gatewayId: String?,
): Boolean = currentToken != null && gatewayId != null && ackedToken == currentToken && ackedGateway == gatewayId

/** Battery A7 (2026-11-29): register at connect when the token or the gateway changed, or the ack is a day old. */
internal fun pushRegisterDue(
  ackedToken: String?,
  ackedGateway: String?,
  ackedAtMs: Long,
  token: String,
  gatewayId: String,
  nowMs: Long,
): Boolean = ackedToken != token || ackedGateway != gatewayId || nowMs - ackedAtMs !in 0L until PUSH_REGISTER_REFRESH_MS
