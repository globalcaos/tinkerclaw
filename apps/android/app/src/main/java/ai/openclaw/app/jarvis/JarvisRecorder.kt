package ai.openclaw.app.jarvis

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.util.Log
import androidx.core.content.ContextCompat
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

// FORK 2026-12-04 — the composer mic is dictation, not an audio attachment. MediaRecorder on the
// WebView thread killed the app on a real phone; SpeechRecognizer on the main thread appends words to the
// draft instead. recStart / recStop stay the same; the page now reads {ev:"rec", state, text}.

class JarvisRecorder(
  private val context: Context,
  private val emit: (String) -> Unit,
  private val requestMic: () -> Unit,
) {
  private val main = Handler(Looper.getMainLooper())
  private var recognizer: SpeechRecognizer? = null
  private var stopRequested = false
  private var started = false
  private val committed = StringBuilder()
  private var partial = ""

  fun start() {
    main.post {
      if (recognizer != null || started) return@post
      if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
        requestMic()
        send("rec", "state" to JsonPrimitive("error"), "message" to JsonPrimitive("Allow the microphone for Jarvis, then press record again."))
        return@post
      }
      if (!SpeechRecognizer.isRecognitionAvailable(context)) {
        send("rec", "state" to JsonPrimitive("error"), "message" to JsonPrimitive("This phone cannot turn speech into text."))
        return@post
      }
      stopRequested = false
      started = true
      committed.clear()
      partial = ""
      try {
        recognizer = SpeechRecognizer.createSpeechRecognizer(context).also { it.setRecognitionListener(listener) }
        listen()
        send("rec", "state" to JsonPrimitive("started"))
      } catch (t: Throwable) {
        Log.w(JarvisNativeBridge.LOG_TAG, "dictation start failed", t)
        closeInternal()
        send("rec", "state" to JsonPrimitive("error"), "message" to JsonPrimitive("The microphone could not start: ${t.message ?: t.javaClass.simpleName}"))
      }
    }
  }

  fun stop() {
    main.post {
      if (!started) return@post
      stopRequested = true
      try {
        recognizer?.stopListening()
      } catch (t: Throwable) {
        Log.w(JarvisNativeBridge.LOG_TAG, "dictation stop failed", t)
        finish()
      }
      // stopListening should deliver onResults / onError; do not hang the page if it does not.
      main.postDelayed({ if (started) finish() }, 2_000)
    }
  }

  fun close() {
    main.post { closeInternal() }
  }

  private fun listen() {
    val rec = recognizer ?: return
    val intent =
      Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)
        putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 2500L)
        putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 1800L)
      }
    rec.startListening(intent)
  }

  private fun spoken(): String {
    val head = committed.toString().trim()
    val tail = partial.trim()
    return when {
      head.isEmpty() -> tail
      tail.isEmpty() -> head
      else -> "$head $tail"
    }
  }

  private fun emitText(state: String) {
    send("rec", "state" to JsonPrimitive(state), "text" to JsonPrimitive(spoken()))
  }

  private fun commit(text: String) {
    val piece = text.trim()
    if (piece.isEmpty()) return
    if (committed.isNotEmpty()) committed.append(' ')
    committed.append(piece)
    partial = ""
    emitText("final")
  }

  private fun finish() {
    if (!started) return
    val text = spoken()
    closeInternal()
    send("rec", "state" to JsonPrimitive("ended"), "text" to JsonPrimitive(text))
  }

  private fun closeInternal() {
    started = false
    stopRequested = true
    main.removeCallbacksAndMessages(null)
    try {
      recognizer?.cancel()
    } catch (_: Throwable) {
    }
    try {
      recognizer?.destroy()
    } catch (_: Throwable) {
    }
    recognizer = null
    committed.clear()
    partial = ""
  }

  private val listener =
    object : RecognitionListener {
      override fun onReadyForSpeech(params: Bundle?) {}

      override fun onBeginningOfSpeech() {}

      override fun onRmsChanged(rmsdB: Float) {}

      override fun onBufferReceived(buffer: ByteArray?) {}

      override fun onEndOfSpeech() {}

      override fun onError(error: Int) {
        if (!started) return
        if (stopRequested || error == SpeechRecognizer.ERROR_CLIENT && committed.isNotEmpty()) {
          finish()
          return
        }
        if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) {
          requestMic()
          closeInternal()
          send("rec", "state" to JsonPrimitive("error"), "message" to JsonPrimitive("Allow the microphone for Jarvis, then press record again."))
          return
        }
        if (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT || error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY) {
          if (stopRequested) {
            finish()
          } else {
            main.postDelayed({ if (started && !stopRequested) runCatching { listen() } }, 350)
          }
          return
        }
        closeInternal()
        send("rec", "state" to JsonPrimitive("error"), "message" to JsonPrimitive("The microphone could not continue."))
      }

      override fun onResults(results: Bundle?) {
        if (!started) return
        val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
        commit(text)
        if (stopRequested) {
          finish()
        } else if (started) {
          runCatching { listen() }
        }
      }

      override fun onPartialResults(partialResults: Bundle?) {
        if (!started) return
        partial = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
        emitText("partial")
      }

      override fun onEvent(eventType: Int, params: Bundle?) {}
    }

  private fun send(
    ev: String,
    vararg fields: Pair<String, JsonElement>,
  ) {
    val msg = JsonObject(mapOf("ev" to JsonPrimitive(ev)) + fields).toString()
    main.post { runCatching { emit(msg) }.onFailure { Log.w(JarvisNativeBridge.LOG_TAG, "rec reply failed: ${it.message}") } }
  }
}
