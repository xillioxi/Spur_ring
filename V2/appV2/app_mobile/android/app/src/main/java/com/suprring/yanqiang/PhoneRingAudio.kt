package com.suprring.yanqiang

import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Process
import android.os.SystemClock
import android.util.Base64
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.WritableMap
import java.util.UUID
import java.util.concurrent.Executors
import java.util.function.Consumer

/** The phone supplies the audio and an authenticated ring supplies the push-to-talk edges. */
class PhoneRingAudio(private val context: ReactApplicationContext, private val emit: Consumer<WritableMap>) {
    private val worker = Executors.newSingleThreadExecutor()
    private class Take {
        val id = UUID.randomUUID().toString()
        val started = System.currentTimeMillis()
        @Volatile var released = false
        @Volatile var cancelled: String? = null
    }
    private var current: Take? = null
    private var pressId: String? = null
    private var lastState = -1

    @Synchronized fun state(function: Int, state: Int): String? {
        if (function != 1) return null
        val previous = lastState
        lastState = state
        return when {
            state == 2 && previous != 2 -> start()
            state == 3 -> {
                val id = pressId
                cancel("Ring recording paused. Phone dictation stopped.")
                id
            }
            state == 4 || state == 1 && previous == 2 -> release()
            else -> current?.id
        }
    }

    @Synchronized fun touch(code: Int, timestamp: Long): String? {
        // Touch reports can include old gestures from the ring's history. A working-state
        // notification remains a start path on firmware with an unsynchronized clock.
        val timeMs = if (timestamp in 946684800L..4102444800L) timestamp * 1000 else timestamp
        if (code == 0x0103 && timeMs > 0 && kotlin.math.abs(System.currentTimeMillis() - timeMs) > 30_000) return null
        return when (code) {
            0x0103 -> start()
            0x0106 -> release()
            else -> null
        }
    }

    private fun event(take: Take, phase: String) = Arguments.createMap().apply {
        putString("sessionId", take.id)
        putDouble("startedAt", take.started.toDouble())
        putString("phase", phase)
        putString("source", "phone")
    }

    private fun start(): String {
        // Firmware can report the same physical press as both a touch and a working state.
        // Keep that identity through early permission/provider errors until its release.
        pressId?.let { return it }
        val take = Take()
        pressId = take.id
        current = take
        emit.accept(event(take, "start"))
        if (!SpurPhoneMicService.armed()) {
            error(take, "Open Spur and arm the phone microphone in Settings for ring-triggered dictation.")
        } else worker.execute { capture(take) }
        return take.id
    }

    @Synchronized private fun error(take: Take, message: String) {
        take.cancelled = message
        emit.accept(event(take, "error").apply { putString("message", message) })
        if (current === take) current = null
    }

    private fun release(): String? {
        val id = pressId
        pressId = null
        current?.released = true
        return id
    }

    @Synchronized fun cancel(reason: String) {
        lastState = -1
        pressId = null
        current?.let { error(it, reason) }
    }

    @Synchronized fun cancelTake(id: String) {
        current?.takeIf { it.id == id && it.cancelled == null }?.let {
            // JS owns the provider error and its message; a second native error would replace it.
            it.cancelled = "Transcription stopped."
            current = null
        }
    }

    fun close() {
        cancel("Phone dictation closed.")
        worker.shutdown()
    }

    private fun capture(take: Take) {
        Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO)
        var mic: AudioRecord? = null
        var sent = false
        try {
            if (take.cancelled != null) return
            if (take.released) throw IllegalStateException("The ring was released before phone audio started.")
            if (!SpurPhoneMicService.armed()) throw IllegalStateException("Phone dictation is disarmed.")
            val minimum = AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            check(minimum > 0) { "The phone microphone does not support 16 kHz PCM." }
            mic = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, 16000, AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT, maxOf(minimum, 6400))
            check(mic.state == AudioRecord.STATE_INITIALIZED) { "Android could not initialize the phone microphone." }
            val device = context.getSystemService(AudioManager::class.java).getDevices(AudioManager.GET_DEVICES_INPUTS)
                .firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC }
            if (device != null) mic.setPreferredDevice(device)
            if (take.cancelled != null || take.released) throw IllegalStateException("The ring was released before phone audio started.")
            mic.startRecording()
            check(mic.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "Android could not start the phone microphone." }
            SpurPhoneMicService.recording(true)
            val pcm = ByteArray(1600)
            var lastSample = SystemClock.elapsedRealtime()
            val safetyStop = lastSample + 15 * 60_000L
            while (take.cancelled == null) {
                check(SystemClock.elapsedRealtime() < safetyStop) { "Phone dictation stopped after 15 minutes. Press the ring to start another take." }
                // Include bytes already available at release, without waiting for later speech.
                val lastRead = take.released
                val count = mic.read(pcm, 0, pcm.size, AudioRecord.READ_NON_BLOCKING)
                when {
                    count > 0 -> {
                        synchronized(this) {
                            if (take.cancelled == null) {
                                emit.accept(event(take, "pcm").apply {
                                    putString("pcmBase64", Base64.encodeToString(pcm, 0, count, Base64.NO_WRAP))
                                    putInt("sampleRate", 16000)
                                })
                                sent = true
                            }
                        }
                        lastSample = SystemClock.elapsedRealtime()
                    }
                    count < 0 -> error("Android interrupted the phone microphone.")
                    SystemClock.elapsedRealtime() - lastSample > 5000 -> error("No audio arrived from the phone microphone.")
                    else -> SystemClock.sleep(15)
                }
                if (lastRead) break
            }
            if (take.cancelled == null) {
                check(sent) { "No phone audio was captured before release." }
                synchronized(this) {
                    if (take.cancelled == null) {
                        emit.accept(event(take, "pcm_end"))
                        emit.accept(event(take, "end").apply { putBoolean("pcmComplete", true) })
                    }
                }
            }
        } catch (e: RuntimeException) {
            synchronized(this) {
                if (take.cancelled == null) error(take,
                    if (e is SecurityException) "Android denied microphone access. Open Spur and arm phone dictation again."
                    else e.message ?: "Android could not capture phone audio.")
            }
        } finally {
            try { if (mic?.recordingState == AudioRecord.RECORDSTATE_RECORDING) mic.stop() } catch (_: IllegalStateException) {}
            mic?.release()
            SpurPhoneMicService.recording(false)
            synchronized(this) { if (current === take) current = null }
        }
    }
}
