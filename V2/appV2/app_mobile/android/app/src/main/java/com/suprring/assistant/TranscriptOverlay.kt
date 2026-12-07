package com.suprring.assistant

import android.app.Activity
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.input.InputManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.view.Display
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import androidx.core.content.ContextCompat
import java.lang.ref.WeakReference
import kotlin.math.roundToInt

/** Owns a single pass-through window for the current recording; all state is on the main looper. */
object TranscriptOverlay {
  private const val WINDOW_OPACITY = 0.8f
  private val main = Handler(Looper.getMainLooper())
  private var foreground = WeakReference<Activity>(null)
  private var application: Context? = null
  private var overlayContext: Context? = null
  private var host: Context? = null
  private var bar: TranscriptBar? = null
  private var pendingMapTap: java.util.concurrent.CompletableFuture<Boolean>? = null
  private var sessionShownAt = 0L
  private var choosingWalletEntry = false
  private var observing: Context? = null
  @Volatile private var backgroundWindow: String? = null
  private val retryDelays = longArrayOf(250, 1000, 3000)
  private var retryIndex = 0
  private var retryPending = false
  private val retry = Runnable { retryPending = false; render() }
  private val state = TranscriptBarState()
  private val dismiss = Runnable { render() }
  private val screen = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      when (intent.action) {
        Intent.ACTION_SCREEN_OFF -> { resetRetries(); detach() }
        Intent.ACTION_CONFIGURATION_CHANGED -> configurationChanged()
        else -> render()
      }
    }
  }

  private var react = WeakReference<com.facebook.react.bridge.ReactApplicationContext>(null)
  @JvmStatic fun initialize(context: Context) = onMain {
    application = context.applicationContext
    if (context is com.facebook.react.bridge.ReactApplicationContext) react = WeakReference(context)
  }
  @JvmStatic fun lastBackgroundWindow(): String? = backgroundWindow

  /** Called directly by the opted-in BLE recorder, even without a resumed activity. */
  @JvmStatic @JvmOverloads fun listening(context: Context, sessionId: String, message: String = "Waiting for ring audio…",
                                         ringStartedAt: Long? = null) = onMain {
    application = context.applicationContext
    if (ringStartedAt != null && state.awaitingRecordedIdentity(ringStartedAt)) return@onMain
    if (state.nativeListening(sessionId, SystemClock.elapsedRealtime(), message)) {
      sessionShownAt = SystemClock.uptimeMillis()
      resetRetries()
      main.removeCallbacks(dismiss)
      main.postDelayed(dismiss, TranscriptBarState.NATIVE_START_TIMEOUT)
      render()
    }
  }

  @JvmStatic fun update(sessionId: String, phase: String, text: String) {
    val next = TranscriptPhase.entries.find { it.name.equals(phase, ignoreCase = true) } ?: return
    // Avoid retaining full transcript strings in the main thread's message queue.
    val tail = TranscriptBarState.visibleTail(text)
    onMain {
      val newSession = state.session != sessionId
      val previousPhase = state.phase
      if (!state.update(sessionId, next, tail, SystemClock.elapsedRealtime())) return@onMain
      if (newSession || previousPhase == TranscriptPhase.EXECUTING && next.dismissMs > 0) {
        sessionShownAt = SystemClock.uptimeMillis()
      }
      if (newSession || next == TranscriptPhase.EXECUTING && previousPhase != next) {
        resetRetries()
      }
      main.removeCallbacks(dismiss)
      if (next.timeoutMs > 0) main.postDelayed(dismiss, next.timeoutMs)
      render()
    }
  }

  @JvmStatic fun hide(sessionId: String) = onMain { if (sessionId == state.session) reset() }
  @JvmStatic fun linkSession(previousId: String, nextId: String) = onMain {
    if (state.linkSession(previousId, nextId)) removeWindowAndObserver()
  }
  internal fun handlesResultFeedback(sessionId: String, callback: (Boolean) -> Unit) = onMain {
    callback(state.isDismissed(sessionId) || (state.session == sessionId && bar?.isShown == true))
  }
  internal fun clear() = onMain { reset() }

  internal fun resumed(activity: Activity) {
    initialize(activity)
    foreground = WeakReference(activity)
    resetRetries()
    // On a cold start the application window can acquire its token after onResume.
    activity.window.decorView.post { if (foreground.get() === activity) render() }
  }

  internal fun paused(activity: Activity) {
    if (foreground.get() === activity) foreground.clear()
    resetRetries()
    render()
  }

  internal fun hostChanged() = onMain { resetRetries(); render() }

  internal fun setWalletMenuInProgress(active: Boolean) = onMain {
    choosingWalletEntry = active
    render()
  }

  internal fun configurationChanged() = onMain {
    resetRetries()
    detach()
    overlayContext = null
    render()
  }

  private inline fun onMain(crossinline work: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) work() else main.post { work() }
  }

  private fun reset() {
    state.clear()
    removeWindowAndObserver()
  }

  private fun removeWindowAndObserver() {
    main.removeCallbacks(dismiss)
    resetRetries()
    detach()
    overlayContext = null
    observing?.unregisterReceiver(screen)
    observing = null
  }

  private fun resetRetries() {
    main.removeCallbacks(retry)
    retryPending = false
    retryIndex = 0
  }

  private fun retryAttachment() {
    if (!retryPending && (retryIndex < retryDelays.size || state.phase == TranscriptPhase.EXECUTING)) {
      retryPending = true
      val delay = retryDelays[retryIndex.coerceAtMost(retryDelays.lastIndex)]
      if (retryIndex < retryDelays.size) retryIndex++
      main.postDelayed(retry, delay)
    }
  }

  private fun render() {
    if (state.session == null || pendingMapTap != null) return
    val now = SystemClock.elapsedRealtime()
    if (state.expired(now)) {
      if (!state.reportTimeout(now)) { reset(); return }
      main.removeCallbacks(dismiss)
      main.postDelayed(dismiss, state.phase.dismissMs)
    }
    // The provisional transcript can yield to the wallet toolbar. An admitted command
    // keeps its pass-through progress window while the wallet changes screens.
    if (choosingWalletEntry && state.phase == TranscriptPhase.PROCESSING) {
      detach()
      return
    }
    val service = SpurAppControlService.connected
    val activity = foreground.get()?.takeIf {
      !it.isFinishing && !it.isDestroyed && it.window.decorView.windowToken != null
    }
    val app = application ?: service?.applicationContext ?: activity?.applicationContext ?: return
    if (observing == null) {
      val filter = IntentFilter(Intent.ACTION_SCREEN_OFF).apply {
        addAction(Intent.ACTION_SCREEN_ON)
        addAction(Intent.ACTION_USER_PRESENT)
        addAction(Intent.ACTION_CONFIGURATION_CHANGED)
      }
      ContextCompat.registerReceiver(app, screen, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
      observing = app
    }
    if (app.getSystemService(KeyguardManager::class.java).isKeyguardLocked ||
        !app.getSystemService(PowerManager::class.java).isInteractive) { resetRetries(); detach(); return }
    // Accessibility has its own trusted window token. A granted app overlay can
    // independently host the same bar, including on a headless service restart.
    val canFloat = Settings.canDrawOverlays(app)
    val hasSystemWindow = host != null && (host === service || (host === overlayContext && canFloat))
    if (!hasSystemWindow) {
      if (host != null && host !== activity) detach()
      if (!retryPending && (service != null || canFloat)) {
        val attached = (service != null && attach(WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY) { service }) ||
          (canFloat && attach(floatingType()) { floatingContext(app) })
        if (!attached) {
          overlayContext = null
          retryAttachment()
        }
      }
      if (host == null && activity != null) attach(WindowManager.LayoutParams.TYPE_APPLICATION_PANEL) { activity }
    }
    if (foreground.get() == null) {
      backgroundWindow = when {
        host != null && host === service -> "accessibility-overlay"
        host != null && host === overlayContext -> "app-overlay"
        !canFloat && service == null -> "permission-needed"
        else -> "unavailable"
      }
    }
    bar?.display(state.phase, state.words)
  }

  @Suppress("DEPRECATION")
  private fun floatingType() = if (Build.VERSION.SDK_INT >= 26) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                               else WindowManager.LayoutParams.TYPE_PHONE

  private fun floatingContext(app: Context): Context? {
    overlayContext?.let { return it }
    val display = app.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY) ?: return null
    val displayContext = app.createDisplayContext(display)
    return (if (Build.VERSION.SDK_INT >= 30) displayContext.createWindowContext(floatingType(), null)
            else displayContext).also { overlayContext = it }
  }

  // Token/display failures can occur while obtaining a visual context or its window
  // metrics as well as in addView. Keep the current panel until the new window is accepted.
  private inline fun attach(type: Int, context: () -> Context?): Boolean {
    try {
      val owner = context() ?: return false
      addWindow(owner, type)
      return true
    } catch (_: WindowManager.BadTokenException) { return false }
      catch (_: WindowManager.InvalidDisplayException) { return false }
      catch (_: SecurityException) { return false }
      catch (_: IllegalArgumentException) { return false }
      catch (_: IllegalStateException) { return false }
      catch (_: UnsupportedOperationException) { return false }
  }

  private fun addWindow(owner: Context, type: Int) {
    val wm = owner.getSystemService(WindowManager::class.java)
    val density = owner.resources.displayMetrics.density
    val screenWidth = if (Build.VERSION.SDK_INT >= 30) try {
      val metrics = wm.currentWindowMetrics
      val insets = metrics.windowInsets.getInsetsIgnoringVisibility(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
      metrics.bounds.width() - insets.left - insets.right
    } catch (_: UnsupportedOperationException) { owner.resources.displayMetrics.widthPixels }
    else owner.resources.displayMetrics.widthPixels
    val width = minOf(screenWidth - (24 * density).roundToInt(), (460 * density).roundToInt()).coerceAtLeast(1)
    val params = WindowManager.LayoutParams(width, WindowManager.LayoutParams.WRAP_CONTENT, type,
      WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
        WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH,
      PixelFormat.TRANSLUCENT).apply {
      gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
      y = (8 * density).roundToInt()
      if (owner is Activity) token = owner.window.decorView.windowToken
      alpha = if (Build.VERSION.SDK_INT >= 31 && type == WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY) {
        // A device can require a more transparent app overlay to pass touches through.
        minOf(WINDOW_OPACITY, owner.getSystemService(InputManager::class.java).maximumObscuringOpacityForTouch)
      } else WINDOW_OPACITY
      if (Build.VERSION.SDK_INT >= 28) layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_NEVER
      if (Build.VERSION.SDK_INT >= 30) {
        setFitInsetsTypes(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
        setFitInsetsIgnoringVisibility(true)
      }
      title = "Spur live transcript"
    }
    // Android sends a single outside notification while routing the original gesture to the app below.
    val view = TranscriptBar(owner) { source, downTime ->
      if (source === bar && downTime >= sessionShownAt) {
        val command = state.session.takeIf { state.phase == TranscriptPhase.EXECUTING || state.phase == TranscriptPhase.AWAITING_REPLY }
        if (state.dismissCurrent()) {
          removeWindowAndObserver()
          if (command != null) react.get()?.emitDeviceEvent("SpurCommandDismissed", command)
        }
      }
    }.apply { display(state.phase, state.words) }
    val attachedAt = SystemClock.elapsedRealtime()
    view.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
      override fun onViewAttachedToWindow(v: View) = Unit
      override fun onViewDetachedFromWindow(v: View) {
        if (view !== bar) return // Spur deliberately removed or replaced this window.
        main.post {
          if (view === bar && !view.isAttachedToWindow) {
            // Repeatedly accepting and then discarding the same window must not
            // spin the main looper. A window that lasted a while gets a fresh retry budget.
            if (SystemClock.elapsedRealtime() - attachedAt > retryDelays.sum()) resetRetries()
            detach()
            retryAttachment()
          }
        }
      }
    })
    wm.addView(view, params)
    detach()
    host = owner
    bar = view
  }

  internal fun dispatchMapTap(completion: java.util.concurrent.CompletableFuture<Boolean>, action: () -> Unit) {
    check(Looper.myLooper() == Looper.getMainLooper())
    pendingMapTap = completion
    detach()
    completion.whenComplete { _, _ ->
      main.post {
        if (pendingMapTap === completion) {
          pendingMapTap = null
          render()
        }
      }
    }
    action()
  }

  private fun detach() {
    val owner = host
    val view = bar
    host = null
    bar = null
    if (owner != null && view != null) {
      try { owner.getSystemService(WindowManager::class.java).removeViewImmediate(view) }
      catch (_: IllegalArgumentException) { /* Android already removed the host window. */ }
    }
  }
}
