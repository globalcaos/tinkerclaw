package ai.openclaw.app

import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.OutgoingAttachment
import ai.openclaw.app.gateway.DeviceAuthStore
import ai.openclaw.app.gateway.DeviceIdentityStore
import ai.openclaw.app.gateway.GatewayDiscovery
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.gateway.GatewayTlsProbeFailure
import ai.openclaw.app.gateway.GatewayTlsProbeResult
import ai.openclaw.app.gateway.probeGatewayTlsFingerprint
import ai.openclaw.app.jarvis.JARVIS_DEVICE_HEADER
import ai.openclaw.app.jarvis.jarvisDoorHostPort
import ai.openclaw.app.node.A2UIHandler
import ai.openclaw.app.node.CalendarHandler
import ai.openclaw.app.node.CallLogHandler
import ai.openclaw.app.node.CameraCaptureManager
import ai.openclaw.app.node.CameraHandler
import ai.openclaw.app.node.CanvasController
import ai.openclaw.app.node.ConnectionManager
import ai.openclaw.app.node.ContactsHandler
import ai.openclaw.app.node.DEFAULT_SEAM_COLOR_ARGB
import ai.openclaw.app.node.DebugHandler
import ai.openclaw.app.node.DeviceHandler
import ai.openclaw.app.node.DeviceNotificationListenerService
import ai.openclaw.app.node.InvokeDispatcher
import ai.openclaw.app.node.LocationCaptureManager
import ai.openclaw.app.node.LocationHandler
import ai.openclaw.app.node.MotionHandler
import ai.openclaw.app.node.NodePresenceAliveBeacon
import ai.openclaw.app.node.NotificationsHandler
import ai.openclaw.app.node.PhotosHandler
import ai.openclaw.app.node.Quad
import ai.openclaw.app.node.SmsHandler
import ai.openclaw.app.node.SmsManager
import ai.openclaw.app.node.SystemHandler
import ai.openclaw.app.node.asObjectOrNull
import ai.openclaw.app.node.asStringOrNull
import ai.openclaw.app.node.invokeErrorFromThrowable
import ai.openclaw.app.node.parseHexColorArgb
import ai.openclaw.app.protocol.OpenClawCanvasA2UIAction
import ai.openclaw.app.voice.MicCaptureManager
import ai.openclaw.app.voice.TalkModeManager
import ai.openclaw.app.voice.VoiceConversationEntry
import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

/** Off screen and idle this long, the app drops its node link (battery #3, see scheduleIdleDrop). */
private const val IDLE_DROP_MS = 3 * 60 * 1000L

/**
 * The same, after a push wake with the app off screen (2026-11-11). The Pi wakes the phone about 100
 * times a day for one command each (a GPS fix, "when is the next backup"); staying linked 3 minutes
 * after each kept the link up a fifth of the day. A command still running is never cut (invokesInFlight).
 */
private const val PUSH_IDLE_DROP_MS = 45 * 1000L

/** Off screen with no node link this long, the app stops retrying until the next push (battery A2, 2026-11-29). */
private const val OFFLINE_GIVE_UP_MS = 30 * 1000L

/**
 * Battery A3 (2026-11-29): how long one hold of the push wake lock lasts. It outlives the idle window by 30 s so
 * the drop runs on time, and is never above 3 minutes, so a missed release costs at most that.
 */
internal fun pushWakeLockTimeoutMs(idleWindowMs: Long): Long = idleWindowMs.coerceIn(0L, 150_000L) + 30_000L

/**
 * Battery A6 (2026-11-29): a push that finds the node link connected and busy (an invoke running, or a frame in the
 * last 10 s) keeps it. The gateway pushes again when an invoke times out, and a reconnect then killed the command
 * that was still running and made the gateway run it twice.
 */
internal fun pushWakeKeepsLink(
  nodeConnected: Boolean,
  invokesInFlight: Int,
  lastFrameAtElapsedMs: Long,
  nowElapsedMs: Long,
): Boolean {
  if (!nodeConnected) return false
  if (invokesInFlight > 0) return true
  return lastFrameAtElapsedMs > 0L && nowElapsedMs - lastFrameAtElapsedMs in 0L until 10_000L
}

/**
 * Battery S4 (2026-11-29): when the link drops after the app left the screen, not woken by a push. The long window
 * counts from leaving the screen; a command from the Pi keeps the link up for the short (push) window after it, no more.
 * It was the long window after the last command, so a badge update every 3 minutes kept the link up for hours.
 * After a push wake the short window from the last activity applies, as before (scheduleIdleDrop).
 */
internal fun idleDropDueAtMs(
  leftScreenAtMs: Long,
  lastCommandAtMs: Long,
  idleDropMs: Long,
  pushIdleDropMs: Long,
): Long = maxOf(leftScreenAtMs + idleDropMs, lastCommandAtMs + pushIdleDropMs)

/**
 * Battery S3 (2026-11-29): the operator session carries every gateway event (11 to 80 kB/s on the owner's gateway) and
 * serves only what the app shows: the native chat, the microphone and talk mode. Node commands, the push token, the
 * presence beacon and the ledger use the node session. So it is up on screen and down off screen, unless a voice
 * session kept it when the app left the screen (voiceKeepsOperatorSession); then it stays as before, until the idle drop.
 */
internal fun operatorSessionWanted(
  onScreen: Boolean,
  keptForVoice: Boolean,
): Boolean = onScreen || keptForVoice

/**
 * Battery S3: when the app leaves the screen, a voice session still needs the operator session if talk mode is on, the
 * manual mic is on or still sending its last words (it drains, queues and waits for the reply), or a reply is being spoken.
 */
internal fun voiceKeepsOperatorSession(
  captureMode: VoiceCaptureMode,
  micBusy: Boolean,
  replySpeaking: Boolean,
): Boolean = captureMode != VoiceCaptureMode.Off || micBusy || replySpeaking

/**
 * The status line of the Connect screen and the service notification. Battery S3: while the operator session is off on
 * purpose, the node link is the whole story, so a connected node reads "Connected", not "Connected (operator offline)".
 */
internal fun linkStatusText(
  operatorConnected: Boolean,
  nodeConnected: Boolean,
  operatorStatus: String,
  nodeStatus: String,
  operatorOffOnPurpose: Boolean,
): String {
  val operator = operatorStatus.trim()
  val node = nodeStatus.trim()
  return when {
    operatorConnected && nodeConnected -> "Connected"
    operatorConnected && !nodeConnected -> "Connected (node offline)"
    operatorOffOnPurpose -> if (nodeConnected) "Connected" else node
    !operatorConnected && nodeConnected ->
      if (operator.isNotEmpty() && operator != "Offline") {
        "Connected (operator: $operator)"
      } else {
        "Connected (operator offline)"
      }
    operator.isNotBlank() && operator != "Offline" -> operator
    else -> node
  }
}

class NodeRuntime(
  context: Context,
  val prefs: SecurePrefs = SecurePrefs(context.applicationContext),
  private val tlsFingerprintProbe: suspend (String, Int) -> GatewayTlsProbeResult = ::probeGatewayTlsFingerprint,
) {
  data class GatewayConnectAuth(
    val token: String?,
    val bootstrapToken: String?,
    val password: String?,
  )

  private val appContext = context.applicationContext
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val deviceAuthStore = DeviceAuthStore(prefs)
  val canvas = CanvasController()
  val camera = CameraCaptureManager(appContext)
  val location = LocationCaptureManager(appContext)
  val sms = SmsManager(appContext)
  private val json = Json { ignoreUnknownKeys = true }

  private val externalAudioCaptureActive = MutableStateFlow(false)
  private val _voiceCaptureMode = MutableStateFlow(VoiceCaptureMode.Off)
  val voiceCaptureMode: StateFlow<VoiceCaptureMode> = _voiceCaptureMode.asStateFlow()

  private val discovery = GatewayDiscovery(appContext, scope = scope)
  val gateways: StateFlow<List<GatewayEndpoint>> = discovery.gateways
  val discoveryStatusText: StateFlow<String> = discovery.statusText

  private val identityStore = DeviceIdentityStore(appContext)
  private var connectedEndpoint: GatewayEndpoint? = null
  private var activeGatewayAuth: GatewayConnectAuth? = null

  private val cameraHandler: CameraHandler =
    CameraHandler(
      appContext = appContext,
      camera = camera,
      externalAudioCaptureActive = externalAudioCaptureActive,
      showCameraHud = ::showCameraHud,
      triggerCameraFlash = ::triggerCameraFlash,
      invokeErrorFromThrowable = { invokeErrorFromThrowable(it) },
    )

  private val debugHandler: DebugHandler =
    DebugHandler(
      appContext = appContext,
      identityStore = identityStore,
    )

  private val locationHandler: LocationHandler =
    LocationHandler(
      appContext = appContext,
      location = location,
      json = json,
      isForeground = { _isForeground.value },
      locationPreciseEnabled = { locationPreciseEnabled.value },
    )

  private val deviceHandler: DeviceHandler =
    DeviceHandler(
      appContext = appContext,
      smsEnabled = SensitiveFeatureConfig.smsEnabled,
      callLogEnabled = SensitiveFeatureConfig.callLogEnabled,
    )

  private val notificationsHandler: NotificationsHandler =
    NotificationsHandler(
      appContext = appContext,
    )

  private val systemHandler: SystemHandler =
    SystemHandler(
      appContext = appContext,
    )

  private val photosHandler: PhotosHandler =
    PhotosHandler(
      appContext = appContext,
    )

  private val contactsHandler: ContactsHandler =
    ContactsHandler(
      appContext = appContext,
    )

  private val calendarHandler: CalendarHandler =
    CalendarHandler(
      appContext = appContext,
    )

  private val callLogHandler: CallLogHandler =
    CallLogHandler(
      appContext = appContext,
    )

  private val motionHandler: MotionHandler =
    MotionHandler(
      appContext = appContext,
    )

  private val smsHandlerImpl: SmsHandler =
    SmsHandler(
      sms = sms,
    )

  private val a2uiHandler: A2UIHandler =
    A2UIHandler(
      canvas = canvas,
      json = json,
      getNodeCanvasHostUrl = { nodeSession.currentCanvasHostUrl() },
      getOperatorCanvasHostUrl = { operatorSession.currentCanvasHostUrl() },
    )

  private val connectionManager: ConnectionManager =
    ConnectionManager(
      prefs = prefs,
      cameraEnabled = { cameraEnabled.value },
      locationMode = { locationMode.value },
      voiceWakeMode = { VoiceWakeMode.Off },
      motionActivityAvailable = { motionHandler.isActivityAvailable() },
      motionPedometerAvailable = { motionHandler.isPedometerAvailable() },
      sendSmsAvailable = { SensitiveFeatureConfig.smsEnabled && sms.canSendSms() },
      readSmsAvailable = { SensitiveFeatureConfig.smsEnabled && sms.canReadSms() },
      smsSearchPossible = { SensitiveFeatureConfig.smsEnabled && sms.hasTelephonyFeature() },
      callLogAvailable = { SensitiveFeatureConfig.callLogEnabled },
      hasRecordAudioPermission = { hasRecordAudioPermission() },
      manualTls = { manualTls.value },
    )

  private val invokeDispatcher: InvokeDispatcher =
    InvokeDispatcher(
      canvas = canvas,
      cameraHandler = cameraHandler,
      locationHandler = locationHandler,
      deviceHandler = deviceHandler,
      notificationsHandler = notificationsHandler,
      systemHandler = systemHandler,
      photosHandler = photosHandler,
      contactsHandler = contactsHandler,
      calendarHandler = calendarHandler,
      motionHandler = motionHandler,
      smsHandler = smsHandlerImpl,
      a2uiHandler = a2uiHandler,
      debugHandler = debugHandler,
      callLogHandler = callLogHandler,
      isForeground = { _isForeground.value },
      cameraEnabled = { cameraEnabled.value },
      locationEnabled = { locationMode.value != LocationMode.Off },
      sendSmsAvailable = { SensitiveFeatureConfig.smsEnabled && sms.canSendSms() },
      readSmsAvailable = { SensitiveFeatureConfig.smsEnabled && sms.canReadSms() },
      smsFeatureEnabled = { SensitiveFeatureConfig.smsEnabled },
      smsTelephonyAvailable = { sms.hasTelephonyFeature() },
      callLogAvailable = { SensitiveFeatureConfig.callLogEnabled },
      debugBuild = { BuildConfig.DEBUG },
      refreshNodeCanvasCapability = { nodeSession.refreshNodeCanvasCapability() },
      onCanvasA2uiPush = {
        _canvasA2uiHydrated.value = true
        _canvasRehydratePending.value = false
        _canvasRehydrateErrorText.value = null
      },
      onCanvasA2uiReset = { _canvasA2uiHydrated.value = false },
      motionActivityAvailable = { motionHandler.isActivityAvailable() },
      motionPedometerAvailable = { motionHandler.isPedometerAvailable() },
    )

  data class GatewayTrustPrompt(
    val endpoint: GatewayEndpoint,
    val fingerprintSha256: String,
    val auth: GatewayConnectAuth,
  )

  private val _isConnected = MutableStateFlow(false)
  val isConnected: StateFlow<Boolean> = _isConnected.asStateFlow()
  private val _nodeConnected = MutableStateFlow(false)
  val nodeConnected: StateFlow<Boolean> = _nodeConnected.asStateFlow()

  private val _statusText = MutableStateFlow("Offline")
  val statusText: StateFlow<String> = _statusText.asStateFlow()

  private val _pendingGatewayTrust = MutableStateFlow<GatewayTrustPrompt?>(null)
  val pendingGatewayTrust: StateFlow<GatewayTrustPrompt?> = _pendingGatewayTrust.asStateFlow()

  private fun resolveNodeMainSessionKey(agentId: String? = gatewayDefaultAgentId): String {
    val deviceId = identityStore.loadOrCreate().deviceId
    return buildNodeMainSessionKey(deviceId, agentId)
  }

  private val _mainSessionKey = MutableStateFlow(resolveNodeMainSessionKey())
  val mainSessionKey: StateFlow<String> = _mainSessionKey.asStateFlow()

  private val cameraHudSeq = AtomicLong(0)
  private val _cameraHud = MutableStateFlow<CameraHudState?>(null)
  val cameraHud: StateFlow<CameraHudState?> = _cameraHud.asStateFlow()

  private val _cameraFlashToken = MutableStateFlow(0L)
  val cameraFlashToken: StateFlow<Long> = _cameraFlashToken.asStateFlow()

  private val _canvasA2uiHydrated = MutableStateFlow(false)
  val canvasA2uiHydrated: StateFlow<Boolean> = _canvasA2uiHydrated.asStateFlow()
  private val _canvasRehydratePending = MutableStateFlow(false)
  val canvasRehydratePending: StateFlow<Boolean> = _canvasRehydratePending.asStateFlow()
  private val _canvasRehydrateErrorText = MutableStateFlow<String?>(null)
  val canvasRehydrateErrorText: StateFlow<String?> = _canvasRehydrateErrorText.asStateFlow()

  private val _serverName = MutableStateFlow<String?>(null)
  val serverName: StateFlow<String?> = _serverName.asStateFlow()

  private val _remoteAddress = MutableStateFlow<String?>(null)
  val remoteAddress: StateFlow<String?> = _remoteAddress.asStateFlow()

  private val _seamColorArgb = MutableStateFlow(DEFAULT_SEAM_COLOR_ARGB)
  val seamColorArgb: StateFlow<Long> = _seamColorArgb.asStateFlow()

  // 2026-11-29 (battery A1): starts off screen. A push wake builds the runtime with no activity, and a `true`
  // here never armed the idle drop, so the link and the service stayed up until the app was opened and closed.
  // MainViewModel.ensureRuntime sets it to true as soon as the UI builds the runtime.
  private val _isForeground = MutableStateFlow(false)
  val isForeground: StateFlow<Boolean> = _isForeground.asStateFlow()

  private var gatewayDefaultAgentId: String? = null
  private var gatewayAgents: List<GatewayAgentSummary> = emptyList()
  private var didAutoRequestCanvasRehydrate = false
  private val canvasRehydrateSeq = AtomicLong(0)

  @Volatile private var nodePresenceAliveLastSuccessAtMs: Long? = null
  private var operatorConnected = false
  private var operatorStatusText: String = "Offline"
  private var nodeStatusText: String = "Offline"

  /** Battery S3: a voice session needed the operator session when the app left the screen; cleared by disconnect(). */
  @Volatile private var operatorKeptForVoice = false

  private val operatorSession =
    GatewaySession(
      scope = scope,
      identityStore = identityStore,
      deviceAuthStore = deviceAuthStore,
      onConnected = { name, remote, mainSessionKey ->
        operatorConnected = true
        operatorStatusText = "Connected"
        _serverName.value = name
        _remoteAddress.value = remote
        _seamColorArgb.value = DEFAULT_SEAM_COLOR_ARGB
        syncMainSessionKey(resolveAgentIdFromMainSessionKey(mainSessionKey))
        updateStatus()
        micCapture.onGatewayConnectionChanged(true)
        scope.launch {
          refreshHomeCanvasOverviewIfConnected()
          if (voiceReplySpeakerLazy.isInitialized()) {
            voiceReplySpeaker.refreshConfig()
          }
        }
      },
      onDisconnected = { message ->
        operatorConnected = false
        operatorStatusText = message
        // 2026-11-29 (battery S3): off on purpose, the node link still names the gateway (status line, notification).
        if (!operatorOffOnPurpose() || !_nodeConnected.value) {
          _serverName.value = null
          _remoteAddress.value = null
        }
        _seamColorArgb.value = DEFAULT_SEAM_COLOR_ARGB
        chat.applyMainSessionKey(resolveMainSessionKey())
        chat.onDisconnected(message)
        updateStatus()
        micCapture.onGatewayConnectionChanged(false)
      },
      onEvent = { event, payloadJson ->
        handleGatewayEvent(event, payloadJson)
      },
      requestHeaders = ::jarvisDoorHeaders,
    )

  private val nodeSession =
    GatewaySession(
      scope = scope,
      identityStore = identityStore,
      deviceAuthStore = deviceAuthStore,
      onConnected = { name, remote, _ ->
        _nodeConnected.value = true
        giveUpJob?.cancel()
        nodeStatusText = "Connected"
        // 2026-11-29 (battery S3): with the operator session off on purpose, the node link names the gateway.
        if (operatorOffOnPurpose()) {
          _serverName.value = name
          _remoteAddress.value = remote
        }
        didAutoRequestCanvasRehydrate = false
        _canvasA2uiHydrated.value = false
        _canvasRehydratePending.value = false
        _canvasRehydrateErrorText.value = null
        updateStatus()
        showLocalCanvasOnConnect()
        publishNodePresenceAliveBeacon(NodePresenceAliveBeacon.Trigger.Connect)
        // FORK 2026-10-22: tell the gateway how to wake this app (FCM token, JarvisPush.kt).
        registerPushToken()
        // 2026-11-29 (battery ledger): note the connect and send the waiting ledger lines, once, through this door.
        ai.openclaw.app.jarvis.JarvisLedger.connected(appContext, connectedEndpoint?.host, connectedEndpoint?.port)
        if (!_isForeground.value) scheduleIdleDrop()
        val endpoint = connectedEndpoint
        val auth = activeGatewayAuth
        if (endpoint != null && auth != null) {
          maybeStartOperatorSessionAfterNodeConnect(endpoint, auth)
        }
      },
      onDisconnected = { message ->
        _nodeConnected.value = false
        nodeStatusText = message
        if (operatorOffOnPurpose()) {
          _serverName.value = null
          _remoteAddress.value = null
        }
        didAutoRequestCanvasRehydrate = false
        _canvasA2uiHydrated.value = false
        _canvasRehydratePending.value = false
        _canvasRehydrateErrorText.value = null
        updateStatus()
        showLocalCanvasOnDisconnect()
        ai.openclaw.app.jarvis.JarvisLedger.linkDown(connecting = message == "Connecting…" || message == "Reconnecting…")
        // The link broke off screen and the session keeps retrying (a deliberate disconnect clears the endpoint first).
        if (!_isForeground.value && connectedEndpoint != null) scheduleOfflineGiveUp(restart = false)
      },
      onEvent = { _, _ -> },
      onInvoke = { req ->
        // 2026-11-29 (battery S4 review): counted in flight before the idle drop is rescheduled. With a drop already
        // due (a backup postponed it) the new job checks at once, on another IO thread, and must see this command.
        invokesInFlight.incrementAndGet()
        val invokeStartMs = SystemClock.elapsedRealtime()
        try {
          noteNodeActivity()
          invokeDispatcher.handleInvoke(req.command, req.paramsJson)
        } finally {
          invokesInFlight.decrementAndGet()
          ai.openclaw.app.jarvis.JarvisLedger.invoke(req.command, SystemClock.elapsedRealtime() - invokeStartMs)
          lastCommandAtMs = System.currentTimeMillis() // battery S4
          noteNodeActivity() // the idle time counts from the end of a command, not from its start
        }
      },
      onTlsFingerprint = { stableId, fingerprint ->
        prefs.saveGatewayTlsFingerprint(stableId, fingerprint)
      },
      requestHeaders = ::jarvisDoorHeaders,
    )

  // FORK 2026-10-19 (the architect: phone app) — once paired with a phone door, both gateway sockets go
  // through it and must carry the device token, but only to a door in this phone's list: a gateway
  // set up by hand on the Connect screen never sees it. No-op when not paired.
  private fun jarvisDoorHeaders(endpoint: GatewayEndpoint): Map<String, String> {
    val token = prefs.loadJarvisDeviceToken() ?: return emptyMap()
    val host = endpoint.host.trim(' ', '[', ']').lowercase()
    val target = host to endpoint.port
    val isDoor = prefs.jarvisDoorCandidates.value.any { candidate -> jarvisDoorHostPort(candidate) == target }
    return if (isDoor) mapOf(JARVIS_DEVICE_HEADER to token) else emptyMap()
  }

  init {
    DeviceNotificationListenerService.setNodeEventSink { event, payloadJson ->
      scope.launch {
        nodeSession.sendNodeEvent(event = event, payloadJson = payloadJson)
      }
    }
  }

  private val chat: ChatController =
    ChatController(
      scope = scope,
      session = operatorSession,
      json = json,
      supportsChatSubscribe = false,
    ).also {
      it.applyMainSessionKey(_mainSessionKey.value)
    }
  private val voiceReplySpeakerLazy: Lazy<TalkModeManager> =
    lazy {
      // Reuse the existing TalkMode speech engine for native Android TTS playback
      // without enabling the legacy talk capture loop.
      TalkModeManager(
        context = appContext,
        scope = scope,
        session = operatorSession,
        supportsChatSubscribe = false,
        isConnected = { operatorConnected },
        onBeforeSpeak = { micCapture.pauseForTts() },
        onAfterSpeak = { micCapture.resumeAfterTts() },
      ).also { speaker ->
        speaker.setPlaybackEnabled(prefs.speakerEnabled.value)
      }
    }
  private val voiceReplySpeaker: TalkModeManager
    get() = voiceReplySpeakerLazy.value

  private val micCapture: MicCaptureManager by lazy {
    MicCaptureManager(
      context = appContext,
      scope = scope,
      sendToGateway = { message, onRunIdKnown ->
        val idempotencyKey = UUID.randomUUID().toString()
        // Notify MicCaptureManager of the idempotency key *before* the network
        // call so pendingRunId is set before any chat events can arrive.
        onRunIdKnown(idempotencyKey)
        val params =
          buildJsonObject {
            put("sessionKey", JsonPrimitive(resolveMainSessionKey()))
            put("message", JsonPrimitive(message))
            put("thinking", JsonPrimitive(chatThinkingLevel.value))
            put("timeoutMs", JsonPrimitive(30_000))
            put("idempotencyKey", JsonPrimitive(idempotencyKey))
          }
        val response = operatorSession.request("chat.send", params.toString())
        parseChatSendRunId(response) ?: idempotencyKey
      },
      speakAssistantReply = { text ->
        // Voice-tab replies should speak through the dedicated reply speaker.
        // Relying on talkMode.ttsOnAllResponses here can drop playback if the
        // chat-event path misses the terminal event for this turn.
        voiceReplySpeaker.speakAssistantReply(text)
      },
    )
  }

  val micStatusText: StateFlow<String>
    get() = micCapture.statusText

  val micLiveTranscript: StateFlow<String?>
    get() = micCapture.liveTranscript

  val micIsListening: StateFlow<Boolean>
    get() = micCapture.isListening

  val micEnabled: StateFlow<Boolean>
    get() = micCapture.micEnabled

  val micCooldown: StateFlow<Boolean>
    get() = micCapture.micCooldown

  val micQueuedMessages: StateFlow<List<String>>
    get() = micCapture.queuedMessages

  val micConversation: StateFlow<List<VoiceConversationEntry>>
    get() = micCapture.conversation

  val micInputLevel: StateFlow<Float>
    get() = micCapture.inputLevel

  val micIsSending: StateFlow<Boolean>
    get() = micCapture.isSending

  private val talkMode: TalkModeManager by lazy {
    TalkModeManager(
      context = appContext,
      scope = scope,
      session = operatorSession,
      supportsChatSubscribe = true,
      isConnected = { operatorConnected },
      onBeforeSpeak = { micCapture.pauseForTts() },
      onAfterSpeak = { micCapture.resumeAfterTts() },
    )
  }

  val talkModeEnabled: StateFlow<Boolean>
    get() = talkMode.isEnabled

  val talkModeListening: StateFlow<Boolean>
    get() = talkMode.isListening

  val talkModeSpeaking: StateFlow<Boolean>
    get() = talkMode.isSpeaking

  val talkModeStatusText: StateFlow<String>
    get() = talkMode.statusText

  private fun syncMainSessionKey(agentId: String?) {
    val resolvedKey = resolveNodeMainSessionKey(agentId)
    // Always push the resolved session key into TalkMode, even when the
    // state flow value is unchanged, so lazy TalkMode instances do not
    // stay on the default "main" session key.
    talkMode.setMainSessionKey(resolvedKey)
    if (_mainSessionKey.value == resolvedKey) return
    _mainSessionKey.value = resolvedKey
    chat.applyMainSessionKey(resolvedKey)
    updateHomeCanvasState()
  }

  private fun operatorOffOnPurpose(): Boolean = !operatorSessionWanted(_isForeground.value, operatorKeptForVoice)

  private fun updateStatus() {
    // 2026-11-29 (battery S3): with the operator session off on purpose (off screen), the node link is the link the app
    // reports, so the notification still reads connected.
    val operatorOff = operatorOffOnPurpose()
    _isConnected.value = operatorConnected || (operatorOff && _nodeConnected.value)
    _statusText.value =
      linkStatusText(operatorConnected, _nodeConnected.value, operatorStatusText, nodeStatusText, operatorOff)
    updateHomeCanvasState()
  }

  private fun resolveMainSessionKey(): String {
    val trimmed = _mainSessionKey.value.trim()
    return if (trimmed.isEmpty()) "main" else trimmed
  }

  private fun showLocalCanvasOnConnect() {
    _canvasA2uiHydrated.value = false
    _canvasRehydratePending.value = false
    _canvasRehydrateErrorText.value = null
    canvas.navigate("")
  }

  private fun showLocalCanvasOnDisconnect() {
    _canvasA2uiHydrated.value = false
    _canvasRehydratePending.value = false
    _canvasRehydrateErrorText.value = null
    canvas.navigate("")
  }

  fun refreshHomeCanvasOverviewIfConnected() {
    if (!operatorConnected) {
      updateHomeCanvasState()
      return
    }
    scope.launch {
      refreshBrandingFromGateway()
      refreshAgentsFromGateway()
    }
  }

  fun requestCanvasRehydrate(
    source: String = "manual",
    force: Boolean = true,
  ) {
    scope.launch {
      if (!_nodeConnected.value) {
        _canvasRehydratePending.value = false
        _canvasRehydrateErrorText.value = "Node offline. Reconnect and retry."
        return@launch
      }
      if (!force && didAutoRequestCanvasRehydrate) return@launch
      didAutoRequestCanvasRehydrate = true
      val requestId = canvasRehydrateSeq.incrementAndGet()
      _canvasRehydratePending.value = true
      _canvasRehydrateErrorText.value = null

      val sessionKey = resolveMainSessionKey()
      val prompt =
        "Restore canvas now for session=$sessionKey source=$source. " +
          "If existing A2UI state exists, replay it immediately. " +
          "If not, create and render a compact mobile-friendly dashboard in Canvas."
      val sent =
        nodeSession.sendNodeEvent(
          event = "agent.request",
          payloadJson =
            buildJsonObject {
              put("message", JsonPrimitive(prompt))
              put("sessionKey", JsonPrimitive(sessionKey))
              put("thinking", JsonPrimitive("low"))
              put("deliver", JsonPrimitive(false))
            }.toString(),
        )
      if (!sent) {
        if (!force) {
          didAutoRequestCanvasRehydrate = false
        }
        if (canvasRehydrateSeq.get() == requestId) {
          _canvasRehydratePending.value = false
          _canvasRehydrateErrorText.value = "Failed to request restore. Tap to retry."
        }
        Log.w("OpenClawCanvas", "canvas rehydrate request failed ($source): transport unavailable")
        return@launch
      }
      scope.launch {
        delay(20_000)
        if (canvasRehydrateSeq.get() != requestId) return@launch
        if (!_canvasRehydratePending.value) return@launch
        if (_canvasA2uiHydrated.value) return@launch
        _canvasRehydratePending.value = false
        _canvasRehydrateErrorText.value = "No canvas update yet. Tap to retry."
      }
    }
  }

  val instanceId: StateFlow<String> = prefs.instanceId
  val displayName: StateFlow<String> = prefs.displayName
  val cameraEnabled: StateFlow<Boolean> = prefs.cameraEnabled
  val locationMode: StateFlow<LocationMode> = prefs.locationMode
  val locationPreciseEnabled: StateFlow<Boolean> = prefs.locationPreciseEnabled
  val preventSleep: StateFlow<Boolean> = prefs.preventSleep
  val manualEnabled: StateFlow<Boolean> = prefs.manualEnabled
  val manualHost: StateFlow<String> = prefs.manualHost
  val manualPort: StateFlow<Int> = prefs.manualPort
  val manualTls: StateFlow<Boolean> = prefs.manualTls
  val gatewayToken: StateFlow<String> = prefs.gatewayToken
  val onboardingCompleted: StateFlow<Boolean> = prefs.onboardingCompleted

  fun setGatewayToken(value: String) = prefs.setGatewayToken(value)

  fun setGatewayBootstrapToken(value: String) = prefs.setGatewayBootstrapToken(value)

  fun setGatewayPassword(value: String) = prefs.setGatewayPassword(value)

  fun resetGatewaySetupAuth() {
    prefs.clearGatewaySetupAuth()
    val deviceId = identityStore.loadOrCreate().deviceId
    deviceAuthStore.clearToken(deviceId, "node")
    deviceAuthStore.clearToken(deviceId, "operator")
  }

  fun setOnboardingCompleted(value: Boolean) = prefs.setOnboardingCompleted(value)

  val lastDiscoveredStableId: StateFlow<String> = prefs.lastDiscoveredStableId
  val canvasDebugStatusEnabled: StateFlow<Boolean> = prefs.canvasDebugStatusEnabled
  val notificationForwardingEnabled: StateFlow<Boolean> = prefs.notificationForwardingEnabled
  val notificationForwardingMode: StateFlow<NotificationPackageFilterMode> =
    prefs.notificationForwardingMode
  val notificationForwardingPackages: StateFlow<Set<String>> = prefs.notificationForwardingPackages
  val notificationForwardingQuietHoursEnabled: StateFlow<Boolean> =
    prefs.notificationForwardingQuietHoursEnabled
  val notificationForwardingQuietStart: StateFlow<String> = prefs.notificationForwardingQuietStart
  val notificationForwardingQuietEnd: StateFlow<String> = prefs.notificationForwardingQuietEnd
  val notificationForwardingMaxEventsPerMinute: StateFlow<Int> =
    prefs.notificationForwardingMaxEventsPerMinute
  val notificationForwardingSessionKey: StateFlow<String?> = prefs.notificationForwardingSessionKey

  private var didAutoConnect = false

  /** Battery B5 (2026-11-29): the manual mic was on when the process died; it comes back when the app is on screen. */
  private var restoreManualMicOnScreen = false

  val chatSessionKey: StateFlow<String> = chat.sessionKey
  val chatSessionId: StateFlow<String?> = chat.sessionId
  val chatMessages: StateFlow<List<ChatMessage>> = chat.messages
  val chatError: StateFlow<String?> = chat.errorText
  val chatHealthOk: StateFlow<Boolean> = chat.healthOk
  val chatThinkingLevel: StateFlow<String> = chat.thinkingLevel
  val chatStreamingAssistantText: StateFlow<String?> = chat.streamingAssistantText
  val chatPendingToolCalls: StateFlow<List<ChatPendingToolCall>> = chat.pendingToolCalls
  val chatSessions: StateFlow<List<ChatSessionEntry>> = chat.sessions
  val pendingRunCount: StateFlow<Int> = chat.pendingRunCount

  init {
    if (prefs.voiceWakeMode.value != VoiceWakeMode.Off) {
      prefs.setVoiceWakeMode(VoiceWakeMode.Off)
    }

    scope.launch {
      prefs.loadGatewayToken()
    }

    // 2026-11-29 (battery A7): learn the current FCM token now, so a push that never connects can still check
    // that the gateway holds it before the give-up (A2).
    ai.openclaw.app.jarvis.JarvisPush.withToken(appContext) {}

    // 2026-11-29 (battery B5): not here. A cold start is usually a push wake off screen, and restoring the mic
    // there ran the recognizer in the background, restarting every second. setForeground(true) restores it.
    restoreManualMicOnScreen = prefs.voiceMicEnabled.value

    scope.launch(Dispatchers.Default) {
      gateways.collect { list ->
        seedLastDiscoveredGateway(list)
        autoConnectIfNeeded()
      }
    }

    // Battery: no Wi-Fi multicast scan while a fixed gateway address is set (the Jarvis door).
    scope.launch(Dispatchers.Default) {
      manualEnabled.collect { manual -> discovery.setLocalScanEnabled(!manual) }
    }

    scope.launch {
      combine(
        canvasDebugStatusEnabled,
        statusText,
        serverName,
        remoteAddress,
      ) { debugEnabled, status, server, remote ->
        Quad(debugEnabled, status, server, remote)
      }.distinctUntilChanged()
        .collect { (debugEnabled, status, server, remote) ->
          canvas.setDebugStatusEnabled(debugEnabled)
          if (!debugEnabled) return@collect
          canvas.setDebugStatus(status, server ?: remote)
        }
    }

    updateHomeCanvasState()
  }

  fun setForeground(value: Boolean) {
    _isForeground.value = value
    if (value) {
      wokenByPush = false
      releasePushWakeLock()
      idleDropJob?.cancel()
      giveUpJob?.cancel()
      // After an idle drop the service is gone; on screen Android lets us start it again.
      runCatching { NodeForegroundService.start(appContext) }
      reconnectPreferredGatewayOnForeground()
      if (restoreManualMicOnScreen) {
        restoreManualMicOnScreen = false
        // Read again: an idle drop since the cold start turned the mic off and cleared the flag.
        if (prefs.voiceMicEnabled.value) setVoiceCaptureMode(VoiceCaptureMode.ManualMic, persistManualMic = false)
      }
    } else {
      leftScreenAtMs = System.currentTimeMillis() // battery S4
      noteNodeActivity()
      if (!_nodeConnected.value) scheduleOfflineGiveUp(restart = true)
      // 2026-11-29 (battery S3): off screen the operator session goes down at once, unless a voice session still needs
      // it. Decided before stopManualVoiceSession(), whose last words still go out through it.
      operatorKeptForVoice = voiceKeepsOperatorSession(_voiceCaptureMode.value, micBusy(), replySpeaking())
      stopManualVoiceSession()
      if (!operatorKeptForVoice) stopOperatorSession()
      publishNodePresenceAliveBeacon(NodePresenceAliveBeacon.Trigger.Background, throttleRecentSuccess = true)
    }
    updateStatus()
  }

  private fun micBusy(): Boolean =
    micCapture.micCooldown.value || micCapture.isSending.value || micCapture.queuedMessages.value.isNotEmpty()

  private fun replySpeaking(): Boolean = voiceReplySpeakerLazy.isInitialized() && voiceReplySpeaker.isSpeaking.value

  private fun stopOperatorSession() {
    operatorConnected = false
    operatorStatusText = "Offline"
    operatorSession.disconnect()
    updateStatus()
  }

  private fun publishNodePresenceAliveBeacon(
    trigger: NodePresenceAliveBeacon.Trigger,
    throttleRecentSuccess: Boolean = false,
  ) {
    scope.launch {
      sendNodePresenceAliveBeacon(trigger = trigger, throttleRecentSuccess = throttleRecentSuccess)
    }
  }

  private suspend fun sendNodePresenceAliveBeacon(
    trigger: NodePresenceAliveBeacon.Trigger,
    throttleRecentSuccess: Boolean,
  ) {
    if (!_nodeConnected.value) return
    val nowMs = System.currentTimeMillis()
    if (
      throttleRecentSuccess &&
      NodePresenceAliveBeacon.shouldSkipRecentSuccess(
        nowMs = nowMs,
        lastSuccessAtMs = nodePresenceAliveLastSuccessAtMs,
      )
    ) {
      return
    }

    val client = connectionManager.buildClientInfo(clientId = "openclaw-android", clientMode = "node")
    val payloadJson =
      NodePresenceAliveBeacon.makePayloadJson(
        trigger = trigger,
        sentAtMs = nowMs,
        displayName = client.displayName?.trim()?.takeIf { it.isNotEmpty() } ?: "Android",
        version = client.version,
        platform = NodePresenceAliveBeacon.androidPlatformLabel(),
        deviceFamily = client.deviceFamily,
        modelIdentifier = client.modelIdentifier,
      )
    val result =
      nodeSession.sendNodeEventDetailed(
        event = NodePresenceAliveBeacon.EVENT_NAME,
        payloadJson = payloadJson,
      )
    if (!result.ok) return
    val response = NodePresenceAliveBeacon.decodeResponse(result.payloadJson)
    if (response?.handled == true) {
      nodePresenceAliveLastSuccessAtMs = nowMs
    } else {
      Log.d(
        "OpenClawNode",
        "node.presence.alive not handled: ${NodePresenceAliveBeacon.sanitizeReasonForLog(response?.reason)}",
      )
    }
  }

  private fun seedLastDiscoveredGateway(list: List<GatewayEndpoint>) {
    if (list.isEmpty()) return
    if (lastDiscoveredStableId.value.trim().isNotEmpty()) return
    prefs.setLastDiscoveredStableId(list.first().stableId)
  }

  private fun resolvePreferredGatewayEndpoint(): GatewayEndpoint? {
    if (manualEnabled.value) {
      val host = manualHost.value.trim()
      val port = manualPort.value
      if (host.isEmpty() || port !in 1..65535) return null
      return GatewayEndpoint.manual(host = host, port = port)
    }

    val targetStableId = lastDiscoveredStableId.value.trim()
    if (targetStableId.isEmpty()) return null
    val endpoint = gateways.value.firstOrNull { it.stableId == targetStableId } ?: return null
    val storedFingerprint = prefs.loadGatewayTlsFingerprint(endpoint.stableId)?.trim().orEmpty()
    if (storedFingerprint.isEmpty()) return null
    return endpoint
  }

  private fun autoConnectIfNeeded() {
    if (didAutoConnect) return
    if (_isConnected.value) return
    val endpoint = resolvePreferredGatewayEndpoint() ?: return
    didAutoConnect = true
    connect(endpoint)
  }

  private fun reconnectPreferredGatewayOnForeground() {
    // operatorConnected, not _isConnected: off screen _isConnected also stands for the node link (battery S3).
    if (operatorConnected) return
    if (_pendingGatewayTrust.value != null) return
    val endpoint = connectedEndpoint
    if (endpoint != null) {
      // 2026-11-29 (battery S3): the operator session was off while the app was off screen. A connected node link stays
      // and only the operator session starts; refreshGatewayConnection() would drop the node link too.
      val auth = activeGatewayAuth
      if (_nodeConnected.value && auth != null) {
        maybeStartOperatorSessionAfterNodeConnect(endpoint, auth)
      } else {
        refreshGatewayConnection()
      }
      return
    }
    resolvePreferredGatewayEndpoint()?.let(::connect)
  }

  fun setDisplayName(value: String) {
    prefs.setDisplayName(value)
  }

  fun setCameraEnabled(value: Boolean) {
    prefs.setCameraEnabled(value)
  }

  fun setLocationMode(mode: LocationMode) {
    prefs.setLocationMode(mode)
  }

  fun setLocationPreciseEnabled(value: Boolean) {
    prefs.setLocationPreciseEnabled(value)
  }

  fun setPreventSleep(value: Boolean) {
    prefs.setPreventSleep(value)
  }

  fun setManualEnabled(value: Boolean) {
    prefs.setManualEnabled(value)
  }

  fun setManualHost(value: String) {
    prefs.setManualHost(value)
  }

  fun setManualPort(value: Int) {
    prefs.setManualPort(value)
  }

  fun setManualTls(value: Boolean) {
    prefs.setManualTls(value)
  }

  fun setCanvasDebugStatusEnabled(value: Boolean) {
    prefs.setCanvasDebugStatusEnabled(value)
  }

  fun setNotificationForwardingEnabled(value: Boolean) {
    prefs.setNotificationForwardingEnabled(value)
  }

  fun setNotificationForwardingMode(mode: NotificationPackageFilterMode) {
    prefs.setNotificationForwardingMode(mode)
  }

  fun setNotificationForwardingPackages(packages: List<String>) {
    prefs.setNotificationForwardingPackages(packages)
  }

  fun setNotificationForwardingQuietHours(
    enabled: Boolean,
    start: String,
    end: String,
  ): Boolean = prefs.setNotificationForwardingQuietHours(enabled = enabled, start = start, end = end)

  fun setNotificationForwardingMaxEventsPerMinute(value: Int) {
    prefs.setNotificationForwardingMaxEventsPerMinute(value)
  }

  fun setNotificationForwardingSessionKey(value: String?) {
    prefs.setNotificationForwardingSessionKey(value)
  }

  fun setVoiceScreenActive(active: Boolean) {
    if (!active) {
      stopManualVoiceSession()
    }
    // Don't re-enable on active=true; mic toggle drives that
  }

  fun setMicEnabled(value: Boolean) {
    setVoiceCaptureMode(if (value) VoiceCaptureMode.ManualMic else VoiceCaptureMode.Off)
  }

  fun setTalkModeEnabled(value: Boolean) {
    setVoiceCaptureMode(if (value) VoiceCaptureMode.TalkMode else VoiceCaptureMode.Off)
  }

  val speakerEnabled: StateFlow<Boolean>
    get() = prefs.speakerEnabled

  fun setSpeakerEnabled(value: Boolean) {
    prefs.setSpeakerEnabled(value)
    if (voiceReplySpeakerLazy.isInitialized()) {
      voiceReplySpeaker.setPlaybackEnabled(value)
    }
    // Keep TalkMode in sync so any active Talk playback also respects speaker mute.
    talkMode.setPlaybackEnabled(value)
  }

  private fun setVoiceCaptureMode(
    mode: VoiceCaptureMode,
    persistManualMic: Boolean = true,
  ) {
    if (mode == VoiceCaptureMode.TalkMode && !hasRecordAudioPermission()) {
      _voiceCaptureMode.value = VoiceCaptureMode.Off
      externalAudioCaptureActive.value = false
      return
    }
    if (_voiceCaptureMode.value == mode) return
    _voiceCaptureMode.value = mode
    when (mode) {
      VoiceCaptureMode.Off -> {
        talkMode.ttsOnAllResponses = false
        talkMode.setEnabled(false)
        stopVoicePlayback()
        micCapture.setMicEnabled(false)
        if (persistManualMic) {
          prefs.setVoiceMicEnabled(false)
        }
        NodeForegroundService.setVoiceCaptureMode(appContext, VoiceCaptureMode.Off)
        externalAudioCaptureActive.value = false
      }

      VoiceCaptureMode.ManualMic -> {
        talkMode.ttsOnAllResponses = false
        talkMode.setEnabled(false)
        NodeForegroundService.setVoiceCaptureMode(appContext, VoiceCaptureMode.ManualMic)
        if (persistManualMic) {
          prefs.setVoiceMicEnabled(true)
        }
        // Tapping mic on interrupts any active TTS (barge-in).
        stopVoicePlayback()
        scope.launch { talkMode.ensureChatSubscribed() }
        micCapture.setMicEnabled(true)
        externalAudioCaptureActive.value = true
      }

      VoiceCaptureMode.TalkMode -> {
        if (persistManualMic) {
          prefs.setVoiceMicEnabled(false)
        }
        micCapture.setMicEnabled(false)
        NodeForegroundService.setVoiceCaptureMode(appContext, VoiceCaptureMode.TalkMode)
        talkMode.ttsOnAllResponses = true
        talkMode.setPlaybackEnabled(speakerEnabled.value)
        scope.launch { talkMode.ensureChatSubscribed() }
        talkMode.setEnabled(true)
        externalAudioCaptureActive.value = true
      }
    }
  }

  private fun stopManualVoiceSession() {
    if (_voiceCaptureMode.value != VoiceCaptureMode.ManualMic) return
    setVoiceCaptureMode(VoiceCaptureMode.Off)
  }

  private fun stopActiveVoiceSession() {
    talkMode.ttsOnAllResponses = false
    talkMode.setEnabled(false)
    stopVoicePlayback()
    micCapture.setMicEnabled(false)
    prefs.setVoiceMicEnabled(false)
    NodeForegroundService.setVoiceCaptureMode(appContext, VoiceCaptureMode.Off)
    _voiceCaptureMode.value = VoiceCaptureMode.Off
    externalAudioCaptureActive.value = false
  }

  private fun stopVoicePlayback() {
    talkMode.stopTts()
    if (voiceReplySpeakerLazy.isInitialized()) {
      voiceReplySpeaker.stopTts()
    }
  }

  private fun registerPushToken() {
    val gatewayId = connectedEndpoint?.stableId ?: return
    ai.openclaw.app.jarvis.JarvisPush.withToken(appContext) { token ->
      scope.launch {
        // 2026-11-29 (battery A7): sent only when this gateway has not acknowledged this token, or a day ago; a
        // failed send is retried at the next connect. "Acknowledged" = the gateway answered. It saves the token
        // before it replies, and today it replies with an error even then (push.fcm.register in
        // src/gateway/server-node-events.ts logs through `info`, which its context lacks), so `ok` is not the test.
        // On screen it is always sent, as before 2026-11-29: if the gateway lost the token (a restore, a new
        // node id), opening the app heals it at once instead of up to a day later. The saving is off screen.
        val push = ai.openclaw.app.jarvis.JarvisPush
        val due = _isForeground.value || push.registerDue(appContext, token, gatewayId, System.currentTimeMillis())
        if (!due) return@launch
        if (nodeSession.sendNodeEvent("push.fcm.register", """{"token":"$token"}""")) {
          push.noteAcknowledged(appContext, token, gatewayId, System.currentTimeMillis())
        }
      }
    }
  }

  // FORK 2026-10-22 (battery #3) — once the gateway holds our FCM token it can
  // wake us, so off screen the app drops its socket and foreground service IDLE_DROP_MS after the
  // last command instead of pinging every 30 s all day. A photo backup in progress keeps it up.
  // Without a registered token nothing changes. 2026-11-29 (battery A7): "registered" is now the
  // acknowledgement JarvisPush keeps on disk, not a flag of this process.
  private fun gatewayCanWake(): Boolean =
    ai.openclaw.app.jarvis.JarvisPush.gatewayHasToken(appContext, connectedEndpoint?.stableId)

  @Volatile private var lastNodeActivityMs = 0L

  // Battery S4 (2026-11-29): the inputs of idleDropDueAtMs. A runtime built off screen (a push wake) counts as having
  // left the screen when it was built.
  @Volatile private var leftScreenAtMs = System.currentTimeMillis()

  @Volatile private var lastCommandAtMs = 0L
  private var idleDropJob: Job? = null

  /** A push woke the app while it was off screen: the short idle time applies until it is opened. */
  @Volatile private var wokenByPush = false
  private val invokesInFlight = java.util.concurrent.atomic.AtomicInteger(0)

  private fun noteNodeActivity() {
    lastNodeActivityMs = System.currentTimeMillis()
    if (!_isForeground.value) scheduleIdleDrop()
    if (wokenByPush && !_isForeground.value) holdPushWakeLock() // a new full hold counted from this activity
  }

  /** The idle window after a push wake; the wake lock below is sized from it. */
  private fun pushIdleDropMs(): Long =
    ai.openclaw.app.jarvis.JarvisConfig.long(appContext, "link.pushIdleDropMs", 10_000L, 3_600_000L)

  // 2026-11-29 (battery A3): delay() runs on the monotonic clock, which stops while the phone sleeps, so with
  // nothing holding the CPU the 45 s after a push were 45 s of awake time and could stretch to minutes. This
  // lock is held from the push wake to the drop or the give-up, never on screen, and every hold has a timeout
  // (pushWakeLockTimeoutMs), so a missed release ends by itself. Not reference counted: one release ends it.
  private val pushWakeLockLazy: Lazy<PowerManager.WakeLock> =
    lazy {
      (appContext.getSystemService(Context.POWER_SERVICE) as PowerManager)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "jarvis:push-wake")
        .apply { setReferenceCounted(false) }
    }

  private fun holdPushWakeLock() {
    if (_isForeground.value) return
    runCatching { pushWakeLockLazy.value.acquire(pushWakeLockTimeoutMs(pushIdleDropMs())) }
      .onFailure { Log.w("JarvisPush", "wake lock: ${it.message}") }
    // The app may have come on screen between the check and the acquire, after its release ran.
    if (_isForeground.value) releasePushWakeLock()
  }

  private fun releasePushWakeLock() {
    if (!pushWakeLockLazy.isInitialized()) return
    runCatching { pushWakeLockLazy.value.let { if (it.isHeld) it.release() } }
  }

  private fun scheduleIdleDrop() {
    idleDropJob?.cancel()
    idleDropJob =
      scope.launch {
        var postponed = false
        while (true) {
          // 2026-11-25: both times come from the pack's config (link.*, JarvisConfig), these constants are the defaults.
          val idle =
            if (wokenByPush) {
              pushIdleDropMs()
            } else {
              ai.openclaw.app.jarvis.JarvisConfig.long(appContext, "link.idleDropMs", 30_000L, 3_600_000L)
            }
          // 2026-11-29 (battery S4): not woken by a push, the drop is due at idleDropDueAtMs. A running backup or
          // command still postpones it by a whole window, as before.
          val wait =
            if (wokenByPush || postponed) {
              idle
            } else {
              idleDropDueAtMs(leftScreenAtMs, lastCommandAtMs, idle, pushIdleDropMs()) - System.currentTimeMillis()
            }
          if (wait > 0) delay(wait)
          if (_isForeground.value || !gatewayCanWake()) return@launch
          if (ai.openclaw.app.jarvis.PhotoBackup.isRunning() || invokesInFlight.get() > 0) {
            postponed = true
            continue
          }
          if (wokenByPush && System.currentTimeMillis() - lastNodeActivityMs < idle) continue
          Log.i("JarvisPush", "idle off screen: dropping the node link until the next wake")
          ai.openclaw.app.jarvis.JarvisLedger.end(appContext, "idle-drop")
          disconnect()
          runCatching { NodeForegroundService.stopAfterDrop(appContext) }
          return@launch
        }
      }
  }

  private var giveUpJob: Job? = null

  // 2026-11-29 (battery A2): off screen, a link that cannot come up retried for ever (backoff capped at 8 s,
  // GatewaySession.runLoop) with the service running. After OFFLINE_GIVE_UP_MS with no node link, both sessions
  // and the service stop as at the idle drop, and the next push tries again. On screen nothing changes. A push or
  // leaving the screen starts a fresh count (restart); the retries of a broken link do not reset it.
  private fun scheduleOfflineGiveUp(restart: Boolean) {
    if (_isForeground.value) return
    if (!restart && giveUpJob?.isActive == true) return
    giveUpJob?.cancel()
    giveUpJob =
      scope.launch {
        delay(OFFLINE_GIVE_UP_MS)
        while (true) {
          if (_isForeground.value || _nodeConnected.value || connectedEndpoint == null || !gatewayCanWake()) return@launch
          if (ai.openclaw.app.jarvis.PhotoBackup.isRunning() || invokesInFlight.get() > 0) {
            delay(5_000L)
            continue
          }
          giveUpUnreachableLink()
          return@launch
        }
      }
  }

  private fun giveUpUnreachableLink() {
    Log.i("JarvisPush", "off screen and no link for ${OFFLINE_GIVE_UP_MS / 1000} s: stopping until the next wake")
    ai.openclaw.app.jarvis.JarvisLedger.end(appContext, "gave-up")
    disconnect()
    runCatching { NodeForegroundService.stopAfterDrop(appContext) }
  }

  /**
   * FORK 2026-10-22: a push wake. The old socket may look alive and be dead, so reconnect, unless it is plainly
   * alive and busy (battery A6, 2026-11-29): then only note the activity.
   */
  fun wakeFromPush() {
    if (!_isForeground.value) {
      wokenByPush = true
      holdPushWakeLock()
      if (!_nodeConnected.value) scheduleOfflineGiveUp(restart = true)
    }
    if (
      pushWakeKeepsLink(
        nodeConnected = _nodeConnected.value,
        invokesInFlight = invokesInFlight.get(),
        lastFrameAtElapsedMs = nodeSession.lastFrameAtElapsedMs,
        nowElapsedMs = SystemClock.elapsedRealtime(),
      )
    ) {
      noteNodeActivity()
      registerPushToken() // a new token (onNewToken lands here) still reaches the gateway; a no-op otherwise
      return
    }
    if (connectedEndpoint != null) {
      refreshGatewayConnection()
    } else {
      resolvePreferredGatewayEndpoint()?.let(::connect)
    }
  }

  fun refreshGatewayConnection() {
    val endpoint =
      connectedEndpoint ?: run {
        _statusText.value = "Failed: no cached gateway endpoint"
        return
      }
    operatorStatusText = "Connecting…"
    updateStatus()
    connectWithAuth(endpoint = endpoint, auth = resolveGatewayConnectAuth(), reconnect = true)
  }

  private fun connectWithAuth(
    endpoint: GatewayEndpoint,
    auth: GatewayConnectAuth,
    reconnect: Boolean = false,
  ) {
    activeGatewayAuth = auth
    val tls = connectionManager.resolveTlsParams(endpoint)
    val operatorAuth =
      resolveOperatorSessionConnectAuth(
        auth = auth,
        storedOperatorToken = loadStoredRoleDeviceToken("operator"),
      )
    // 2026-11-29 (battery S3): off screen (a push wake) only the node session connects.
    if (operatorAuth == null || operatorOffOnPurpose()) {
      stopOperatorSession()
    } else {
      operatorSession.connect(
        endpoint,
        operatorAuth.token,
        operatorAuth.bootstrapToken,
        operatorAuth.password,
        connectionManager.buildOperatorConnectOptions(),
        tls,
        fresh = reconnect,
      )
    }
    // 2026-11-29 (battery S2): one call per session. connect() and then reconnect() could close a connection whose
    // socket did not exist yet; that socket then signed in and nothing ever ended it.
    nodeSession.connect(
      endpoint,
      auth.token,
      auth.bootstrapToken,
      auth.password,
      connectionManager.buildNodeConnectOptions(),
      tls,
      fresh = reconnect,
    )
  }

  private fun beginConnect(
    endpoint: GatewayEndpoint,
    auth: GatewayConnectAuth,
  ) {
    val tls = connectionManager.resolveTlsParams(endpoint)
    if (tls?.required == true && tls.expectedFingerprint.isNullOrBlank()) {
      // First-time TLS: capture fingerprint, ask user to verify out-of-band, then store and connect.
      _statusText.value = "Verify gateway TLS fingerprint…"
      scope.launch {
        val tlsProbe = tlsFingerprintProbe(endpoint.host, endpoint.port)
        val fp =
          tlsProbe.fingerprintSha256 ?: run {
            _statusText.value = gatewayTlsProbeFailureMessage(tlsProbe.failure)
            return@launch
          }
        _pendingGatewayTrust.value =
          GatewayTrustPrompt(endpoint = endpoint, fingerprintSha256 = fp, auth = auth)
      }
      return
    }

    connectedEndpoint = endpoint
    operatorStatusText = "Connecting…"
    nodeStatusText = "Connecting…"
    updateStatus()
    connectWithAuth(endpoint = endpoint, auth = auth)
  }

  fun connect(endpoint: GatewayEndpoint) {
    beginConnect(endpoint = endpoint, auth = resolveGatewayConnectAuth())
  }

  fun connect(
    endpoint: GatewayEndpoint,
    auth: GatewayConnectAuth,
  ) {
    beginConnect(endpoint = endpoint, auth = resolveGatewayConnectAuth(auth))
  }

  internal fun resolveGatewayConnectAuth(explicitAuth: GatewayConnectAuth? = null): GatewayConnectAuth =
    explicitAuth
      ?: GatewayConnectAuth(
        token = prefs.loadGatewayToken(),
        bootstrapToken = prefs.loadGatewayBootstrapToken(),
        password = prefs.loadGatewayPassword(),
      )

  fun acceptGatewayTrustPrompt() {
    val prompt = _pendingGatewayTrust.value ?: return
    _pendingGatewayTrust.value = null
    prefs.saveGatewayTlsFingerprint(prompt.endpoint.stableId, prompt.fingerprintSha256)
    beginConnect(endpoint = prompt.endpoint, auth = prompt.auth)
  }

  fun declineGatewayTrustPrompt() {
    _pendingGatewayTrust.value = null
    _statusText.value = "Offline"
  }

  private fun gatewayTlsProbeFailureMessage(failure: GatewayTlsProbeFailure?): String =
    when (failure) {
      GatewayTlsProbeFailure.TLS_UNAVAILABLE ->
        "Failed: this host requires wss:// or Tailscale Serve. No TLS endpoint detected."
      GatewayTlsProbeFailure.ENDPOINT_UNREACHABLE, null ->
        "Failed: couldn't reach the secure gateway endpoint for this host."
    }

  private fun hasRecordAudioPermission(): Boolean =
    (
      ContextCompat.checkSelfPermission(appContext, Manifest.permission.RECORD_AUDIO) ==
        PackageManager.PERMISSION_GRANTED
    )

  fun connectManual() {
    val host = manualHost.value.trim()
    val port = manualPort.value
    if (host.isEmpty() || port <= 0 || port > 65535) {
      _statusText.value = "Failed: invalid manual host/port"
      return
    }
    connect(GatewayEndpoint.manual(host = host, port = port))
  }

  private fun loadStoredRoleDeviceToken(role: String): String? {
    val deviceId = identityStore.loadOrCreate().deviceId
    return deviceAuthStore.loadToken(deviceId, role)
  }

  private fun maybeStartOperatorSessionAfterNodeConnect(
    endpoint: GatewayEndpoint,
    auth: GatewayConnectAuth,
  ) {
    // 2026-11-29 (battery S3): off screen the node session connects alone.
    if (operatorOffOnPurpose()) return
    if (operatorConnected || operatorStatusText == "Connecting…") {
      return
    }
    val operatorAuth =
      resolveOperatorSessionConnectAuth(
        auth = auth,
        storedOperatorToken = loadStoredRoleDeviceToken("operator"),
      ) ?: return
    operatorStatusText = "Connecting…"
    updateStatus()
    operatorSession.connect(
      endpoint,
      operatorAuth.token,
      operatorAuth.bootstrapToken,
      operatorAuth.password,
      connectionManager.buildOperatorConnectOptions(),
      connectionManager.resolveTlsParams(endpoint),
    )
  }

  /** A link is asked for right now (connect ran and no disconnect since). Read by the service's stop after a drop. */
  fun linkWanted(): Boolean = connectedEndpoint != null

  fun disconnect() {
    // Battery A3: the idle drop, the give-up and the service's stop all end here, and so does the push wake lock.
    releasePushWakeLock()
    stopActiveVoiceSession()
    operatorKeptForVoice = false // battery S3: a voice session keeps the operator session until the idle drop at most
    connectedEndpoint = null
    activeGatewayAuth = null
    _pendingGatewayTrust.value = null
    operatorSession.disconnect()
    nodeSession.disconnect()
    // 2026-11-29 (battery S1 review): a session with nothing to stop no longer reports "Offline", and that report used
    // to recompute the status line. Recompute it here, so a "Failed: …" written straight to it does not stay.
    updateStatus()
  }

  fun handleCanvasA2UIActionFromWebView(payloadJson: String) {
    scope.launch {
      val trimmed = payloadJson.trim()
      if (trimmed.isEmpty()) return@launch

      val root =
        try {
          json.parseToJsonElement(trimmed).asObjectOrNull() ?: return@launch
        } catch (_: Throwable) {
          return@launch
        }

      val userActionObj = (root["userAction"] as? JsonObject) ?: root
      val actionId =
        (userActionObj["id"] as? JsonPrimitive)?.content?.trim().orEmpty().ifEmpty {
          java.util.UUID
            .randomUUID()
            .toString()
        }
      val name = OpenClawCanvasA2UIAction.extractActionName(userActionObj) ?: return@launch

      val surfaceId =
        (userActionObj["surfaceId"] as? JsonPrimitive)
          ?.content
          ?.trim()
          .orEmpty()
          .ifEmpty { "main" }
      val sourceComponentId =
        (userActionObj["sourceComponentId"] as? JsonPrimitive)
          ?.content
          ?.trim()
          .orEmpty()
          .ifEmpty { "-" }
      val contextJson = (userActionObj["context"] as? JsonObject)?.toString()

      val sessionKey = resolveMainSessionKey()
      val message =
        OpenClawCanvasA2UIAction.formatAgentMessage(
          actionName = name,
          sessionKey = sessionKey,
          surfaceId = surfaceId,
          sourceComponentId = sourceComponentId,
          host = displayName.value,
          instanceId = instanceId.value.lowercase(),
          contextJson = contextJson,
        )

      val connected = _nodeConnected.value
      var error: String? = null
      if (connected) {
        val sent =
          nodeSession.sendNodeEvent(
            event = "agent.request",
            payloadJson =
              buildJsonObject {
                put("message", JsonPrimitive(message))
                put("sessionKey", JsonPrimitive(sessionKey))
                put("thinking", JsonPrimitive("low"))
                put("deliver", JsonPrimitive(false))
                put("key", JsonPrimitive(actionId))
              }.toString(),
          )
        if (!sent) {
          error = "send failed"
        }
      } else {
        error = "gateway not connected"
      }

      try {
        canvas.eval(
          OpenClawCanvasA2UIAction.jsDispatchA2UIActionStatus(
            actionId = actionId,
            ok = connected && error == null,
            error = error,
          ),
        )
      } catch (_: Throwable) {
        // ignore
      }
    }
  }

  fun isTrustedCanvasActionUrl(rawUrl: String?): Boolean = a2uiHandler.isTrustedCanvasActionUrl(rawUrl)

  fun loadChat(sessionKey: String) {
    val key = sessionKey.trim().ifEmpty { resolveMainSessionKey() }
    chat.load(key)
  }

  fun refreshChat() {
    chat.refresh()
  }

  fun refreshChatSessions(limit: Int? = null) {
    chat.refreshSessions(limit = limit)
  }

  fun setChatThinkingLevel(level: String) {
    chat.setThinkingLevel(level)
  }

  fun switchChatSession(sessionKey: String) {
    chat.switchSession(sessionKey)
  }

  fun abortChat() {
    chat.abort()
  }

  fun sendChat(
    message: String,
    thinking: String,
    attachments: List<OutgoingAttachment>,
  ) {
    chat.sendMessage(message = message, thinkingLevel = thinking, attachments = attachments)
  }

  suspend fun sendChatAwaitAcceptance(
    message: String,
    thinking: String,
    attachments: List<OutgoingAttachment>,
  ): Boolean = chat.sendMessageAwaitAcceptance(message = message, thinkingLevel = thinking, attachments = attachments)

  private fun handleGatewayEvent(
    event: String,
    payloadJson: String?,
  ) {
    micCapture.handleGatewayEvent(event, payloadJson)
    talkMode.handleGatewayEvent(event, payloadJson)
    chat.handleGatewayEvent(event, payloadJson)
  }

  private fun parseChatSendRunId(response: String): String? {
    return try {
      val root = json.parseToJsonElement(response).asObjectOrNull() ?: return null
      root["runId"].asStringOrNull()
    } catch (_: Throwable) {
      null
    }
  }

  private suspend fun refreshBrandingFromGateway() {
    if (!_isConnected.value) return
    try {
      val res = operatorSession.request("config.get", "{}")
      val root = json.parseToJsonElement(res).asObjectOrNull()
      val config = root?.get("config").asObjectOrNull()
      val ui = config?.get("ui").asObjectOrNull()
      val raw = ui?.get("seamColor").asStringOrNull()?.trim()
      syncMainSessionKey(gatewayDefaultAgentId)

      val parsed = parseHexColorArgb(raw)
      _seamColorArgb.value = parsed ?: DEFAULT_SEAM_COLOR_ARGB
      updateHomeCanvasState()
    } catch (_: Throwable) {
      // ignore
    }
  }

  private suspend fun refreshAgentsFromGateway() {
    if (!operatorConnected) return
    try {
      val res = operatorSession.request("agents.list", "{}")
      val root = json.parseToJsonElement(res).asObjectOrNull() ?: return
      val defaultAgentId = root["defaultId"].asStringOrNull()?.trim().orEmpty()
      val mainKey = normalizeMainKey(root["mainKey"].asStringOrNull())
      val agents =
        (root["agents"] as? JsonArray)?.mapNotNull { item ->
          val obj = item.asObjectOrNull() ?: return@mapNotNull null
          val id = obj["id"].asStringOrNull()?.trim().orEmpty()
          if (id.isEmpty()) return@mapNotNull null
          val name = obj["name"].asStringOrNull()?.trim()
          val emoji =
            obj["identity"]
              .asObjectOrNull()
              ?.get("emoji")
              .asStringOrNull()
              ?.trim()
          GatewayAgentSummary(
            id = id,
            name = name?.takeIf { it.isNotEmpty() },
            emoji = emoji?.takeIf { it.isNotEmpty() },
          )
        } ?: emptyList()

      gatewayDefaultAgentId = defaultAgentId.ifEmpty { null }
      gatewayAgents = agents
      syncMainSessionKey(resolveAgentIdFromMainSessionKey(mainKey) ?: gatewayDefaultAgentId)
      updateHomeCanvasState()
    } catch (_: Throwable) {
      // ignore
    }
  }

  private fun updateHomeCanvasState() {
    val payload =
      try {
        json.encodeToString(makeHomeCanvasPayload())
      } catch (_: Throwable) {
        null
      }
    canvas.updateHomeCanvasState(payload)
  }

  private fun makeHomeCanvasPayload(): HomeCanvasPayload {
    val state = resolveHomeCanvasGatewayState()
    val gatewayName = normalized(_serverName.value)
    val gatewayAddress = normalized(_remoteAddress.value)
    val gatewayLabel = gatewayName ?: gatewayAddress ?: "Gateway"
    val activeAgentId = resolveActiveAgentId()
    val agents = homeCanvasAgents(activeAgentId)

    return when (state) {
      HomeCanvasGatewayState.Connected ->
        HomeCanvasPayload(
          gatewayState = "connected",
          eyebrow = "Connected to $gatewayLabel",
          title = "Your agents are ready",
          subtitle =
            "This phone stays dormant until the gateway needs it, then wakes, syncs, and goes back to sleep.",
          gatewayLabel = gatewayLabel,
          activeAgentName = resolveActiveAgentName(activeAgentId),
          activeAgentBadge = agents.firstOrNull { it.isActive }?.badge ?: "OC",
          activeAgentCaption = "Selected on this phone",
          agentCount = agents.size,
          agents = agents.take(6),
          footer = "The overview refreshes on reconnect and when this screen opens.",
        )
      HomeCanvasGatewayState.Connecting ->
        HomeCanvasPayload(
          gatewayState = "connecting",
          eyebrow = "Reconnecting",
          title = "OpenClaw is syncing back up",
          subtitle =
            "The gateway session is coming back online. Agent shortcuts should settle automatically in a moment.",
          gatewayLabel = gatewayLabel,
          activeAgentName = resolveActiveAgentName(activeAgentId),
          activeAgentBadge = "OC",
          activeAgentCaption = "Gateway session in progress",
          agentCount = agents.size,
          agents = agents.take(4),
          footer = "If the gateway is reachable, reconnect should complete without intervention.",
        )
      HomeCanvasGatewayState.Error, HomeCanvasGatewayState.Offline ->
        HomeCanvasPayload(
          gatewayState = if (state == HomeCanvasGatewayState.Error) "error" else "offline",
          eyebrow = "Welcome to OpenClaw",
          title = "Your phone stays quiet until it is needed",
          subtitle =
            "Pair this device to your gateway to wake it only for real work, keep a live agent overview handy, and avoid battery-draining background loops.",
          gatewayLabel = gatewayLabel,
          activeAgentName = "Main",
          activeAgentBadge = "OC",
          activeAgentCaption = "Connect to load your agents",
          agentCount = agents.size,
          agents = agents.take(4),
          footer = "When connected, the gateway can wake the phone with a silent push instead of holding an always-on session.",
        )
    }
  }

  private fun resolveHomeCanvasGatewayState(): HomeCanvasGatewayState {
    val lower = _statusText.value.trim().lowercase()
    return when {
      _isConnected.value -> HomeCanvasGatewayState.Connected
      lower.contains("connecting") || lower.contains("reconnecting") -> HomeCanvasGatewayState.Connecting
      lower.contains("error") || lower.contains("failed") -> HomeCanvasGatewayState.Error
      else -> HomeCanvasGatewayState.Offline
    }
  }

  private fun resolveActiveAgentId(): String {
    val mainKey = _mainSessionKey.value.trim()
    if (mainKey.startsWith("agent:")) {
      val agentId = mainKey.removePrefix("agent:").substringBefore(':').trim()
      if (agentId.isNotEmpty()) return agentId
    }
    return gatewayDefaultAgentId?.trim().orEmpty()
  }

  private fun resolveActiveAgentName(activeAgentId: String): String {
    if (activeAgentId.isNotEmpty()) {
      gatewayAgents.firstOrNull { it.id == activeAgentId }?.let { agent ->
        return normalized(agent.name) ?: agent.id
      }
      return activeAgentId
    }
    return gatewayAgents.firstOrNull()?.let { normalized(it.name) ?: it.id } ?: "Main"
  }

  private fun homeCanvasAgents(activeAgentId: String): List<HomeCanvasAgentCard> {
    val defaultAgentId = gatewayDefaultAgentId?.trim().orEmpty()
    return gatewayAgents
      .map { agent ->
        val isActive = activeAgentId.isNotEmpty() && agent.id == activeAgentId
        val isDefault = defaultAgentId.isNotEmpty() && agent.id == defaultAgentId
        HomeCanvasAgentCard(
          id = agent.id,
          name = normalized(agent.name) ?: agent.id,
          badge = homeCanvasBadge(agent),
          caption =
            when {
              isActive -> "Active on this phone"
              isDefault -> "Default agent"
              else -> "Ready"
            },
          isActive = isActive,
        )
      }.sortedWith(compareByDescending<HomeCanvasAgentCard> { it.isActive }.thenBy { it.name.lowercase() })
  }

  private fun homeCanvasBadge(agent: GatewayAgentSummary): String {
    val emoji = normalized(agent.emoji)
    if (emoji != null) return emoji
    val initials =
      (normalized(agent.name) ?: agent.id)
        .split(' ', '-', '_')
        .filter { it.isNotBlank() }
        .take(2)
        .mapNotNull { token -> token.firstOrNull()?.uppercaseChar()?.toString() }
        .joinToString("")
    return if (initials.isNotEmpty()) initials else "OC"
  }

  private fun normalized(value: String?): String? {
    val trimmed = value?.trim().orEmpty()
    return trimmed.ifEmpty { null }
  }

  private fun triggerCameraFlash() {
    // Token is used as a pulse trigger; value doesn't matter as long as it changes.
    _cameraFlashToken.value = SystemClock.elapsedRealtimeNanos()
  }

  private fun showCameraHud(
    message: String,
    kind: CameraHudKind,
    autoHideMs: Long? = null,
  ) {
    val token = cameraHudSeq.incrementAndGet()
    _cameraHud.value = CameraHudState(token = token, kind = kind, message = message)

    if (autoHideMs != null && autoHideMs > 0) {
      scope.launch {
        delay(autoHideMs)
        if (_cameraHud.value?.token == token) _cameraHud.value = null
      }
    }
  }
}

internal fun resolveOperatorSessionConnectAuth(
  auth: NodeRuntime.GatewayConnectAuth,
  storedOperatorToken: String?,
): NodeRuntime.GatewayConnectAuth? {
  val explicitToken = auth.token?.trim()?.takeIf { it.isNotEmpty() }
  if (explicitToken != null) {
    return NodeRuntime.GatewayConnectAuth(
      token = explicitToken,
      bootstrapToken = null,
      password = null,
    )
  }

  val explicitPassword = auth.password?.trim()?.takeIf { it.isNotEmpty() }
  if (explicitPassword != null) {
    return NodeRuntime.GatewayConnectAuth(
      token = null,
      bootstrapToken = null,
      password = explicitPassword,
    )
  }

  val storedToken = storedOperatorToken?.trim()?.takeIf { it.isNotEmpty() }
  if (storedToken != null) {
    return NodeRuntime.GatewayConnectAuth(
      token = null,
      bootstrapToken = null,
      password = null,
    )
  }

  val explicitBootstrapToken = auth.bootstrapToken?.trim()?.takeIf { it.isNotEmpty() }
  if (explicitBootstrapToken != null) {
    return NodeRuntime.GatewayConnectAuth(
      token = null,
      bootstrapToken = explicitBootstrapToken,
      password = null,
    )
  }

  return null
}

internal fun shouldConnectOperatorSession(
  auth: NodeRuntime.GatewayConnectAuth,
  storedOperatorToken: String?,
): Boolean = resolveOperatorSessionConnectAuth(auth, storedOperatorToken) != null

private enum class HomeCanvasGatewayState {
  Connected,
  Connecting,
  Error,
  Offline,
}

private data class GatewayAgentSummary(
  val id: String,
  val name: String?,
  val emoji: String?,
)

@Serializable
private data class HomeCanvasPayload(
  val gatewayState: String,
  val eyebrow: String,
  val title: String,
  val subtitle: String,
  val gatewayLabel: String,
  val activeAgentName: String,
  val activeAgentBadge: String,
  val activeAgentCaption: String,
  val agentCount: Int,
  val agents: List<HomeCanvasAgentCard>,
  val footer: String,
)

@Serializable
private data class HomeCanvasAgentCard(
  val id: String,
  val name: String,
  val badge: String,
  val caption: String,
  val isActive: Boolean,
)
