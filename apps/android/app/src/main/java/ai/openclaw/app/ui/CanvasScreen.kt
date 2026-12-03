package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import android.annotation.SuppressLint
import android.net.Uri
import android.util.Log
import android.view.View
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.util.concurrent.atomic.AtomicReference

@SuppressLint("SetJavaScriptEnabled")
@Suppress("DEPRECATION")
@Composable
fun CanvasScreen(
  viewModel: MainViewModel,
  visible: Boolean,
  modifier: Modifier = Modifier,
) {
  val context = LocalContext.current
  val isDebuggable = (context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
  val webViewRef = remember { arrayOfNulls<WebView>(1) }
  val currentPageUrlRef = remember { AtomicReference<String?>(null) }

  DisposableEffect(viewModel) {
    onDispose {
      val webView = webViewRef[0] ?: return@onDispose
      viewModel.canvas.detach(webView)
      if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
        WebViewCompat.removeWebMessageListener(webView, CanvasA2UIActionBridge.interfaceName)
      }
      webView.stopLoading()
      webView.destroy()
      webViewRef[0] = null
    }
  }

  // 2026-11-29: timers are process-wide, so only the activity's start and stop may pause or resume
  // them, as on the Tinker screen. A recomposition off screen must not wake every WebView.
  val lifecycleOwner = LocalLifecycleOwner.current
  val currentVisible by rememberUpdatedState(visible)
  DisposableEffect(lifecycleOwner) {
    val observer =
      LifecycleEventObserver { _, event ->
        val webView = webViewRef[0] ?: return@LifecycleEventObserver
        when (event) {
          Lifecycle.Event.ON_START -> {
            webView.resumeTimers()
            if (currentVisible) webView.onResume()
          }
          Lifecycle.Event.ON_STOP -> {
            webView.onPause()
            webView.pauseTimers()
          }
          else -> Unit
        }
      }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
  }

  AndroidView(
    modifier = modifier,
    factory = {
      val webView = WebView(context)
      val webSettings = webView.settings
      webSettings.setAllowContentAccess(false)
      webSettings.setAllowFileAccess(false)
      webSettings.setAllowFileAccessFromFileURLs(false)
      webSettings.setAllowUniversalAccessFromFileURLs(false)
      webSettings.setSafeBrowsingEnabled(true)
      webSettings.javaScriptEnabled = true
      webSettings.domStorageEnabled = true
      webSettings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
      webSettings.useWideViewPort = false
      webSettings.loadWithOverviewMode = false
      webSettings.builtInZoomControls = false
      webSettings.displayZoomControls = false
      webSettings.setSupportZoom(false)
      webView.visibility = if (visible) View.VISIBLE else View.INVISIBLE
      // targetSdk 33+ ignores Force Dark APIs, so only opt out through the supported
      // algorithmic darkening flag when this WebView implementation exposes it.
      if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
        WebSettingsCompat.setAlgorithmicDarkeningAllowed(webSettings, false)
      }
      if (isDebuggable) {
        Log.d("OpenClawWebView", "userAgent: ${webSettings.userAgentString}")
      }
      webView.isScrollContainer = true
      webView.overScrollMode = View.OVER_SCROLL_IF_CONTENT_SCROLLS
      webView.isVerticalScrollBarEnabled = true
      webView.isHorizontalScrollBarEnabled = true
      webView.webViewClient =
        object : WebViewClient() {
          override fun onPageStarted(
            view: WebView,
            url: String?,
            favicon: android.graphics.Bitmap?,
          ) {
            currentPageUrlRef.set(url)
          }

          override fun onReceivedError(
            view: WebView,
            request: WebResourceRequest,
            error: WebResourceError,
          ) {
            if (!isDebuggable || !request.isForMainFrame) return
            Log.e("OpenClawWebView", "onReceivedError: ${error.errorCode} ${error.description} ${request.url}")
          }

          override fun onReceivedHttpError(
            view: WebView,
            request: WebResourceRequest,
            errorResponse: WebResourceResponse,
          ) {
            if (!isDebuggable || !request.isForMainFrame) return
            Log.e(
              "OpenClawWebView",
              "onReceivedHttpError: ${errorResponse.statusCode} ${errorResponse.reasonPhrase} ${request.url}",
            )
          }

          override fun onPageFinished(
            view: WebView,
            url: String?,
          ) {
            currentPageUrlRef.set(url)
            if (isDebuggable) {
              Log.d("OpenClawWebView", "onPageFinished: $url")
            }
            viewModel.canvas.onPageFinished()
          }

          override fun onRenderProcessGone(
            view: WebView,
            detail: android.webkit.RenderProcessGoneDetail,
          ): Boolean {
            if (isDebuggable) {
              Log.e(
                "OpenClawWebView",
                "onRenderProcessGone didCrash=${detail.didCrash()} priorityAtExit=${detail.rendererPriorityAtExit()}",
              )
            }
            return true
          }
        }
      webView.webChromeClient =
        object : WebChromeClient() {
          override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean {
            if (!isDebuggable) return false
            val msg = consoleMessage ?: return false
            Log.d(
              "OpenClawWebView",
              "console ${msg.messageLevel()} @ ${msg.sourceId()}:${msg.lineNumber()} ${msg.message()}",
            )
            return false
          }
        }

      val bridge =
        CanvasA2UIActionBridge(
          isTrustedPage = { viewModel.isTrustedCanvasActionUrl(currentPageUrlRef.get()) },
        ) { payload ->
          viewModel.handleCanvasA2UIActionFromWebView(payload)
        }
      if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
        WebViewCompat.addWebMessageListener(
          webView,
          CanvasA2UIActionBridge.interfaceName,
          CanvasA2UIActionBridge.allowedOriginRules,
          bridge,
        )
      } else if (isDebuggable) {
        Log.w("OpenClawWebView", "WebMessageListener unsupported; canvas actions disabled")
      }
      viewModel.canvas.attach(webView)
      webViewRef[0] = webView
      webView
    },
    update = { webView ->
      webView.visibility = if (visible) View.VISIBLE else View.INVISIBLE
      if (visible && lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
        webView.onResume()
      } else {
        webView.onPause()
      }
    },
  )
}

internal class CanvasA2UIActionBridge(
  private val isTrustedPage: () -> Boolean,
  private val onMessage: (String) -> Unit,
) : WebViewCompat.WebMessageListener {
  override fun onPostMessage(
    view: WebView,
    message: WebMessageCompat,
    sourceOrigin: Uri,
    isMainFrame: Boolean,
    replyProxy: JavaScriptReplyProxy,
  ) {
    if (!isMainFrame) return
    postMessage(message.data)
  }

  fun postMessage(payload: String?) {
    val msg = payload?.trim().orEmpty()
    if (msg.isEmpty()) return
    if (!isTrustedPage()) return
    onMessage(msg)
  }

  companion object {
    const val interfaceName: String = "openclawCanvasA2UIAction"
    val allowedOriginRules: Set<String> = setOf("*")
  }
}
