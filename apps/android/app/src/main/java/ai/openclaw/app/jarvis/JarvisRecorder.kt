package ai.openclaw.app.jarvis

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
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
  private var audio: DictationAudio? = null
  private var currentListener: RecognitionListener? = null
  private var stopRequested = false
  private var started = false
  private val committed = StringBuilder()
  private var partial = ""
  private var lang: String? = null

  fun start(language: String? = null) {
    main.post {
      if (recognizer != null || started) return@post
      lang = language?.trim()?.takeIf { it.isNotEmpty() }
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
        val listener = listener()
        currentListener = listener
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
      if (!started || stopRequested) return@post
      stopRequested = true
      try {
        val source = audio
        if (source != null) source.stop() else recognizer?.stopListening()
      } catch (t: Throwable) {
        Log.w(JarvisNativeBridge.LOG_TAG, "dictation stop failed", t)
        finish("stop-error")
      }
      // Let the recognizer flush the last segment after EOF or stopListening.
      main.postDelayed({ if (started) finish() }, 2_000)
    }
  }

  fun close() {
    main.post { closeInternal() }
  }

  @SuppressLint("MissingPermission") // start() checks RECORD_AUDIO before calling this.
  private fun listen() {
    val rec = recognizer ?: return
    val intent =
      Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        lang?.let { putExtra(RecognizerIntent.EXTRA_LANGUAGE, it) }
        putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          putExtra(RecognizerIntent.EXTRA_ENABLE_FORMATTING, RecognizerIntent.FORMATTING_OPTIMIZE_QUALITY)
          putExtra(RecognizerIntent.EXTRA_HIDE_PARTIAL_TRAILING_PUNCTUATION, true)
          val source = DictationAudio { source, error ->
            main.post {
              if (audio !== source || stopRequested) return@post
              Log.w(JarvisNativeBridge.LOG_TAG, "dictation input failed", error)
              finish("audio-error")
              send("rec", "state" to JsonPrimitive("error"), "message" to JsonPrimitive("The microphone stopped unexpectedly."))
            }
          }
          audio = source
          putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, source.input)
          putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
          putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
          putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, DICTATION_SAMPLE_RATE)
          putExtra(RecognizerIntent.EXTRA_SEGMENTED_SESSION, RecognizerIntent.EXTRA_AUDIO_SOURCE)
        }
      }
    Log.i(JarvisNativeBridge.LOG_TAG, "dictation startListening lang=$lang")
    rec.startListening(intent)
    audio?.start()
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
    partial = ""
    if (piece.isEmpty()) return
    if (committed.isNotEmpty()) committed.append(' ')
    committed.append(piece)
    emitText("final")
  }

  private fun finish(reason: String = "stop-timeout") {
    if (!started) return
    val text = spoken()
    closeInternal()
    send("rec", "state" to JsonPrimitive("ended"), "text" to JsonPrimitive(text), "reason" to JsonPrimitive(reason))
  }

  private fun closeInternal() {
    started = false
    stopRequested = true
    main.removeCallbacksAndMessages(null)
    try {
      recognizer?.destroy()
    } catch (_: Throwable) {
    }
    recognizer = null
    runCatching { audio?.close() }.onFailure { Log.w(JarvisNativeBridge.LOG_TAG, "dictation input close failed", it) }
    audio = null
    currentListener = null
    committed.clear()
    partial = ""
  }

  private fun listener(): RecognitionListener =
    object : RecognitionListener {
      private fun active() = started && currentListener === this
      override fun onReadyForSpeech(params: Bundle?) {}

      override fun onBeginningOfSpeech() {}

      override fun onRmsChanged(rmsdB: Float) {}

      override fun onBufferReceived(buffer: ByteArray?) {}

      override fun onEndOfSpeech() {
        if (active()) Log.i(JarvisNativeBridge.LOG_TAG, "dictation end of speech")
      }

      override fun onError(error: Int) {
        if (!active()) return
        Log.i(JarvisNativeBridge.LOG_TAG, "dictation error=$error manualStop=$stopRequested")
        if (stopRequested || error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) {
          finish("recognizer-error-$error")
          return
        }
        finish("recognizer-error-$error")
        val message = if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) {
          requestMic()
          "Allow the microphone for Jarvis, then press record again."
        } else {
          "The microphone could not continue. Tap the microphone to try again."
        }
        send("rec", "state" to JsonPrimitive("error"), "message" to JsonPrimitive(message))
      }

      override fun onResults(results: Bundle?) {
        if (!active()) return
        Log.i(JarvisNativeBridge.LOG_TAG, "dictation final result manualStop=$stopRequested")
        val text = transcript(results)
        if (text.isNotBlank()) commit(text)
        finish("recognizer-result")
      }

      override fun onSegmentResults(segmentResults: Bundle) {
        if (!active()) return
        Log.i(JarvisNativeBridge.LOG_TAG, "dictation segment")
        commit(transcript(segmentResults))
      }

      override fun onEndOfSegmentedSession() {
        if (!active()) return
        Log.i(JarvisNativeBridge.LOG_TAG, "dictation segmented session ended manualStop=$stopRequested")
        finish("recognizer-segments-ended")
      }

      override fun onPartialResults(partialResults: Bundle?) {
        if (!active()) return
        partial = transcript(partialResults)
        emitText("partial")
      }

      override fun onEvent(eventType: Int, params: Bundle?) {}
    }

  private fun transcript(results: Bundle?): String =
    results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()

  private fun send(
    ev: String,
    vararg fields: Pair<String, JsonElement>,
  ) {
    val msg = JsonObject(mapOf("ev" to JsonPrimitive(ev)) + fields).toString()
    main.post { runCatching { emit(msg) }.onFailure { Log.w(JarvisNativeBridge.LOG_TAG, "rec reply failed: ${it.message}") } }
  }
}


private const val DICTATION_SAMPLE_RATE = 16_000

/** Owns the PCM stream. Silence is audio; only stopping capture closes the writer. */
@SuppressLint("MissingPermission") // JarvisRecorder has already checked RECORD_AUDIO.
private class DictationAudio(private val onFailure: (DictationAudio, Exception) -> Unit) {
  private val pipe = ParcelFileDescriptor.createPipe()
  val input: ParcelFileDescriptor = pipe[0]
  private val output = pipe[1]
  @Volatile private var running = false
  private var worker: Thread? = null

  fun start() {
    check(worker == null)
    running = true
    worker = Thread(::capture, "jarvis-dictation-input").also { it.start() }
  }

  fun stop() {
    running = false
  }

  fun close() {
    stop()
    try {
      input.close()
    } finally {
      // Once started, the worker owns the writer.
      if (worker == null) output.close()
    }
  }

  private fun capture() {
    try {
      val descriptor = output.fileDescriptor
      // A provider that ignores EXTRA_AUDIO_SOURCE may never read the pipe.
      // Keep writes cancellable so Stop and WebView teardown still release the mic.
      Os.fcntlInt(descriptor, OsConstants.F_SETFL, OsConstants.O_NONBLOCK)
      val minimum = AudioRecord.getMinBufferSize(
        DICTATION_SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
      )
      check(minimum > 0) { "Phone cannot capture 16 kHz PCM" }
      val mic = AudioRecord(
        MediaRecorder.AudioSource.VOICE_RECOGNITION,
        DICTATION_SAMPLE_RATE,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT,
        maxOf(minimum, 3_200),
      )
      try {
        if (!running) return
        mic.startRecording()
        check(mic.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "Microphone did not start" }
        val frames = ByteArray(640)
        while (running) {
          val count = mic.read(frames, 0, frames.size)
          check(count >= 0) { "AudioRecord read failed: $count" }
          var offset = 0
          while (running && offset < count) {
            try {
              offset += Os.write(descriptor, frames, offset, count - offset)
            } catch (error: ErrnoException) {
              if (error.errno != OsConstants.EAGAIN) throw error
              Thread.sleep(10)
            }
          }
        }
      } finally {
        mic.release()
      }
    } catch (error: Exception) {
      if (running) onFailure(this, error)
    } finally {
      running = false
      output.close()
    }
  }
}
