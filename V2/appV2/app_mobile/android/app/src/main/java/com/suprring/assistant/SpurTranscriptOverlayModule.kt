package com.suprring.assistant

import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

class SpurTranscriptOverlayModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  init { TranscriptOverlay.initialize(context) }
  private val handler = Handler(Looper.getMainLooper())
  private data class Deadline(val end: Long, val callback: Runnable, val promise: Promise)
  private val deadlines = mutableMapOf<Double, Deadline>()
  private var watchingWake = false
  @Volatile private var invalidated = false
  private val wake = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      val now = SystemClock.elapsedRealtime()
      deadlines.filterValues { it.end <= now }.keys.toList().forEach { settle(it, true) }
    }
  }

  private fun settle(token: Double, elapsed: Boolean) {
    val entry = deadlines.remove(token) ?: return
    handler.removeCallbacks(entry.callback)
    entry.promise.resolve(elapsed)
    if (deadlines.isEmpty() && watchingWake) {
      context.unregisterReceiver(wake)
      watchingWake = false
    }
  }

  // React Native frame timers can pause while the user is dictating over a different app.
  @ReactMethod fun waitForDeadline(token: Double, delayMs: Double, promise: Promise) {
    handler.post {
      if (invalidated || !token.isFinite() || !delayMs.isFinite()) {
        promise.resolve(false)
        return@post
      }
      settle(token, false)
      val delay = delayMs.toLong().coerceAtLeast(0L)
      val task = Runnable { settle(token, true) }
      deadlines[token] = Deadline(SystemClock.elapsedRealtime() + delay, task, promise)
      if (!watchingWake) {
        ContextCompat.registerReceiver(context, wake, IntentFilter(Intent.ACTION_SCREEN_ON), ContextCompat.RECEIVER_NOT_EXPORTED)
        watchingWake = true
      }
      handler.postDelayed(task, delay)
    }
  }

  @ReactMethod fun cancelDeadline(token: Double) { handler.post { settle(token, false) } }

  override fun getName() = "SpurTranscriptOverlay"

  @ReactMethod fun canDrawOverApps(promise: Promise) {
    promise.resolve(Settings.canDrawOverlays(context))
  }

  @ReactMethod fun lastBackgroundWindow(promise: Promise) {
    promise.resolve(TranscriptOverlay.lastBackgroundWindow())
  }

  @ReactMethod fun openOverlaySettings(promise: Promise) {
    context.runOnUiQueueThread {
      val activity = context.currentActivity
      if (activity == null) {
        promise.resolve(false)
      } else {
        val settings = Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION)
        if (Build.VERSION.SDK_INT < 30) settings.data = Uri.parse("package:" + context.packageName)
        try {
          activity.startActivity(settings)
          promise.resolve(true)
        } catch (_: ActivityNotFoundException) { promise.resolve(false) }
          catch (_: SecurityException) { promise.resolve(false) }
      }
    }
  }

  @ReactMethod fun update(sessionId: String, phase: String, text: String) = TranscriptOverlay.update(sessionId, phase, text)
  @ReactMethod fun hide(sessionId: String) = TranscriptOverlay.hide(sessionId)
  @ReactMethod fun linkSession(previousId: String, nextId: String) = TranscriptOverlay.linkSession(previousId, nextId)
  @ReactMethod fun handlesResultFeedback(sessionId: String, promise: Promise) =
    TranscriptOverlay.handlesResultFeedback(sessionId) { promise.resolve(it) }

  override fun invalidate() {
    invalidated = true
    handler.post { deadlines.keys.toList().forEach { settle(it, false) } }
    TranscriptOverlay.clear()
    super.invalidate()
  }
}
