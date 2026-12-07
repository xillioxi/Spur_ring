package com.suprring.assistant

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.text.InputType
import android.view.accessibility.AccessibilityNodeInfo
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.WritableMap
import java.security.MessageDigest
import java.util.ArrayDeque
import java.util.UUID

/** One explicitly opened app, with a short-lived snapshot for each individual action. */
internal class AgentAppScreen(private val context: Context) {
  private data class AppFrame(val id: String, val window: Int, val bounds: Rect, val image: android.graphics.Bitmap, val time: Long)
  private var frame: AppFrame? = null
  private val main = Handler(Looper.getMainLooper())
  private var expiresAt = 0L
  private val timeout = Runnable { synchronized(this) { if (SystemClock.elapsedRealtime() >= expiresAt) close() } }
  private var session: String? = null
  private var pkg = ""
  private var bound: SpurAppControlService? = null
  private var snapshot: Snapshot? = null
  private data class Snapshot(val id: String, val time: Long, val window: Int, val digest: ByteArray)
  private data class Row(val node: AccessibilityNodeInfo, val click: AccessibilityNodeInfo?, val label: String,
                         val role: String, val actions: List<String>, val privateEntry: Boolean)
  private data class Screen(val window: Int, val digest: ByteArray, val rows: List<Row>, val truncated: Boolean, val reviewOnly: Boolean, val hasHandoffTargets: Boolean)
  private class PrivateDisplay : IllegalStateException("A private display is open. Continue on your phone.")

  @Suppress("DEPRECATION")
  fun checkPackage(name: String) {
    val manager = context.packageManager
    require(name.isNotBlank() && name != context.packageName && name != "android" &&
        manager.checkSignatures(name, "android") != PackageManager.SIGNATURE_MATCH) {
      "Spur cannot control itself or protected Android apps."
    }
    val restricted = listOf(Intent(Settings.ACTION_SETTINGS), Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME))
    require(restricted.none { intent -> manager.queryIntentActivities(intent.setPackage(name), 0).isNotEmpty() }) {
      "Choose an ordinary app instead of Settings or the launcher."
    }
  }

  @Synchronized fun begin(packageName: String): String {
    close()
    pkg = packageName
    bound = SpurAppControlService.connected
    // Keep the service's event filter specific to the selected package. It never records events.
    bound?.setAgentPackage(pkg)
    val token = UUID.randomUUID().toString()
    session = token
    renew()
    return token
  }
  @Synchronized fun end(token: String) { if (session == token) close() }
  @Synchronized fun close() {
    frame = null
    main.removeCallbacks(timeout)
    if (bound != null && bound === SpurAppControlService.connected) bound?.setAgentPackage(null)
    snapshot = null
    session = null
    bound = null
    pkg = ""
  }
  private fun renew() {
    main.removeCallbacks(timeout)
    expiresAt = SystemClock.elapsedRealtime() + 120_000
    main.postDelayed(timeout, 120_000)
  }

  private fun activeRoot(token: String): AccessibilityNodeInfo {
    check(token == session) { "This app session expired. Open the app again." }
    val service = bound
    check(service != null && SpurAppControlService.connected === service) {
      "Enable Spur ring controls in Android Accessibility, then open the app again."
    }
    check(context.getSystemService(KeyguardManager::class.java)?.isKeyguardLocked == false &&
      context.getSystemService(PowerManager::class.java)?.isInteractive == true) { "Unlock the phone to continue." }
    val root = service.foregroundAppRoot()
    check(root != null && root.packageName?.toString() == pkg) { "The selected app is no longer in front." }
    return root
  }

  @Synchronized fun read(token: String): WritableMap {
    check(token == session) { "This app session expired. Open the app again." }
    snapshot = null
    val screen = try { inspect(token) } catch (_: PrivateDisplay) {
      close()
      return Arguments.createMap().apply {
        putBoolean("handedOff", true)
        putString("message", "A private display is open. Continue on your phone.")
        putArray("elements", Arguments.createArray())
      }
    }
    val snap = Snapshot(UUID.randomUUID().toString(), SystemClock.elapsedRealtime(), screen.window, screen.digest)
    snapshot = snap
    renew()
    return Arguments.createMap().apply {
      putString("packageName", pkg)
      putBoolean("truncated", screen.truncated)
      putBoolean("reviewOnly", screen.reviewOnly)
      putArray("elements", Arguments.createArray().apply {
        screen.rows.forEachIndexed { index, row ->
          pushMap(Arguments.createMap().apply {
            putString("id", snap.id + ":" + index)
            putString("role", row.role)
            if (row.node.isEditable && row.node.isFocused) putBoolean("focused", true)
            putString("label", row.label)
            if (row.actions.isEmpty() && ((Build.VERSION.SDK_INT >= 28 && row.node.isHeading) ||
                row.node.viewIdResourceName?.substringAfterLast('/') in toolbarTitles)) putBoolean("heading", true)
            putArray("actions", Arguments.createArray().apply { row.actions.forEach(::pushString) })
          })
        }
      })
    }
  }

  @Synchronized fun act(token: String, element: String, action: String, value: String): String {
    check(token == session) { "This app session expired. Open the app again." }
    val snap = snapshot
    snapshot = null // A snapshot is single-use even if Android refuses the action.
    check(snap != null && element.substringBefore(':') == snap.id &&
      SystemClock.elapsedRealtime() - snap.time <= 30_000) { "Read the current screen again before acting." }
    val screen = try { inspect(token) } catch (e: PrivateDisplay) { close(); throw e }
    check(screen.window == snap.window && screen.digest.contentEquals(snap.digest)) { "The screen changed. Read it again." }
    val row = element.substringAfter(':').toIntOrNull()?.let(screen.rows::getOrNull)
    check(!screen.reviewOnly || (action == "handoff" && row?.privateEntry == true && action in row.actions)) {
      "Review the order here and complete the final confirmation yourself."
    }
    require(row != null && action in row.actions) { "This element does not support that action." }
    val target = if (action == "tap" || action == "handoff") checkNotNull(row.click) else row.node
    check(target.refresh() && !sensitive(target) && target.isVisibleToUser && target.isEnabled &&
      target.packageName?.toString() == pkg && target.windowId == activeRoot(token).windowId) { "The target changed. Read the screen again." }
    if (action == "handoff") {
      try {
        check(target.performAction(AccessibilityNodeInfo.ACTION_CLICK)) { "Android declined the handoff. Continue in the app." }
        return "Android accepted the tap. Control has returned to you."
      } finally {
        // Do not inspect the destination, even to verify the transition.
        close()
      }
    }
    val accepted = when (action) {
      "tap" -> target.performAction(AccessibilityNodeInfo.ACTION_CLICK)
      "forward" -> target.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)
      "backward" -> target.performAction(AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD)
      "enter_text" -> {
        require(value.isNotEmpty() && value.length <= 1000 && target.isEditable) { "Enter up to 1,000 characters in an editable field." }
        val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value) }
        target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
      }
      else -> false
    }
    check(accepted) { "The app declined this action." }
    renew()
    return "Android accepted the action. Read the screen to verify the result."
  }

  private fun appWindow(token: String): Pair<Int, Rect> {
    val root = activeRoot(token)
    check(Build.VERSION.SDK_INT >= 34) { "Window vision requires Android 14 or later." }
    val screen = inspect(token)
    check(!screen.reviewOnly && !screen.hasHandoffTargets) { "Continue this confirmation in the app." }
    val window = root.window ?: error("App window is unavailable.")
    check(window.displayId == android.view.Display.DEFAULT_DISPLAY)
    return window.id to Rect().also(window::getBoundsInScreen)
  }

  private class WindowMoved : IllegalStateException("Window geometry changed. Capture again.")

  private fun imageOf(token: String): AppFrame {
    repeat(2) {
      try { return captureStableWindow(token) } catch (_: WindowMoved) { SystemClock.sleep(450) }
    }
    return captureStableWindow(token)
  }

  private fun captureStableWindow(token: String): AppFrame {
    val (id, bounds) = appWindow(token)
    val service = bound ?: error("Accessibility disconnected.")
    check(Build.VERSION.SDK_INT >= 34)
    val future = java.util.concurrent.CompletableFuture<android.graphics.Bitmap>()
    service.takeScreenshotOfWindow(id, context.mainExecutor, object : android.accessibilityservice.AccessibilityService.TakeScreenshotCallback {
      override fun onFailure(code: Int) { future.completeExceptionally(IllegalStateException("Android declined the window screenshot ($code).")) }
      override fun onSuccess(result: android.accessibilityservice.AccessibilityService.ScreenshotResult) {
        result.hardwareBuffer.use { buffer ->
          try {
            val wrapped = android.graphics.Bitmap.wrapHardwareBuffer(buffer, result.colorSpace) ?: error("No image.")
            val copy = try { wrapped.copy(android.graphics.Bitmap.Config.ARGB_8888, false) } finally { wrapped.recycle() }
            future.complete(copy)
          } catch (e: Exception) { future.completeExceptionally(e) }
        }
      }
    })
    val raw = future.get(5, java.util.concurrent.TimeUnit.SECONDS)
    if (appWindow(token) != (id to bounds)) { raw.recycle(); throw WindowMoved() }
    val displayBounds = service.getSystemService(android.view.WindowManager::class.java).maximumWindowMetrics.bounds
    val windowImage = when {
      raw.width == bounds.width() && raw.height == bounds.height() -> raw
      raw.width == displayBounds.width() && raw.height == displayBounds.height() && displayBounds.contains(bounds) ->
        android.graphics.Bitmap.createBitmap(raw, bounds.left-displayBounds.left, bounds.top-displayBounds.top, bounds.width(), bounds.height())
      else -> error("Window image ${raw.width}x${raw.height} does not match window $bounds or display $displayBounds.")
    }
    val scale = minOf(1.0, 1000.0 / maxOf(windowImage.width, windowImage.height))
    val bitmap = android.graphics.Bitmap.createScaledBitmap(windowImage, maxOf(1,(windowImage.width*scale).toInt()), maxOf(1,(windowImage.height*scale).toInt()), true)
    if(windowImage !== raw && raw !== bitmap) raw.recycle()
    if(windowImage !== bitmap) windowImage.recycle()
    return AppFrame(UUID.randomUUID().toString(), id, bounds, bitmap, SystemClock.elapsedRealtime())
  }

  fun captureApp(token: String): WritableMap {
    val shot = imageOf(token)
    synchronized(this) { activeRoot(token); frame = shot }
    val bytes = java.io.ByteArrayOutputStream()
    shot.image.compress(android.graphics.Bitmap.CompressFormat.JPEG, 82, bytes)
    return Arguments.createMap().apply {
      putString("frame",shot.id)
      putString("image",android.util.Base64.encodeToString(bytes.toByteArray(),android.util.Base64.NO_WRAP))
    }
  }

  fun tapApp(token: String, id: String, x: Double, y: Double): String {
    require(x in 0.0..999.0 && y in 0.0..999.0)
    val old = synchronized(this) { activeRoot(token); frame.also { frame = null } } ?: error("Capture the app window again.")
    check(old.id == id && SystemClock.elapsedRealtime()-old.time < 45_000) { "Visual target expired." }
    val fresh = imageOf(token)
    check(old.window == fresh.window && old.bounds == fresh.bounds) { "The app changed windows." }
    val px = (x/1000 * old.image.width).toInt()
    val py = (y/1000 * old.image.height).toInt()
    for (dy in -16..16 step 2) for (dx in -16..16 step 2) {
      val i=(px+dx).coerceIn(0,old.image.width-1); val j=(py+dy).coerceIn(0,old.image.height-1)
      check(old.image.getPixel(i,j)==fresh.image.getPixel(i,j)) { "The visual target changed. Locate it again." }
    }
    val done=java.util.concurrent.CompletableFuture<Boolean>()
    main.post {
      try {
        if (done.isDone) return@post
        val root=activeRoot(token)
        val pointX=old.bounds.left+(old.bounds.width()*x/1000).toFloat()
        val pointY=old.bounds.top+(old.bounds.height()*y/1000).toFloat()
        val service=bound ?: error("Accessibility disconnected.")
        check(root.windowId==old.window && root.window?.let { w -> Rect().also(w::getBoundsInScreen)==old.bounds }==true)
        TranscriptOverlay.dispatchAppTap(done) {
          val windows=service.windows
          val index=windows.indexOfFirst { it.id==old.window }
          check(index>=0 && windows.take(index).none { Rect().also(it::getBoundsInScreen).contains(pointX.toInt(),pointY.toInt()) }) { "The tap is covered by another window." }
          val path=android.graphics.Path().apply { moveTo(pointX,pointY) }
          val gesture=android.accessibilityservice.GestureDescription.Builder().addStroke(android.accessibilityservice.GestureDescription.StrokeDescription(path,0,50)).build()
          if(!service.dispatchGesture(gesture,object:android.accessibilityservice.AccessibilityService.GestureResultCallback(){
            override fun onCompleted(g:android.accessibilityservice.GestureDescription){done.complete(true)}
            override fun onCancelled(g:android.accessibilityservice.GestureDescription){done.complete(false)}
          },main)) done.complete(false)
        }
      } catch(e:Exception){done.completeExceptionally(e)}
    }
    val delivered = try { done.get(3,java.util.concurrent.TimeUnit.SECONDS) } finally { done.complete(false) }
    check(delivered) { "Android cancelled the visual tap." }
    return "Visual tap delivered. Verify the resulting page."
  }

  private fun inspect(token: String): Screen {
    val root = activeRoot(token)
    val queue = ArrayDeque<AccessibilityNodeInfo>()
    queue.add(root)
    val rows = mutableListOf<Row>()
    val digest = MessageDigest.getInstance("SHA-256")
    var visited = 0
    var truncated = false
    var reviewOnly = false
    var hasLongNumber = false
    var hasCodeContext = false
    val handoffTargets = mutableSetOf<AccessibilityNodeInfo>()
    val confirmationTargets = mutableSetOf<AccessibilityNodeInfo>()
    while (queue.isNotEmpty()) {
      val node = queue.removeFirst()
      visited++
      if (node.packageName?.toString() != pkg || node.windowId != root.windowId) continue
      if (node.isVisibleToUser) {
        check(!sensitive(node)) { "Finish this sensitive screen yourself, then continue." }
        val hint = if (Build.VERSION.SDK_INT >= 26) node.hintText else null
        val visibleText = (if (node.isEditable) hint else node.text?.takeIf { it.isNotBlank() } ?: node.contentDescription)
          ?.toString()?.trim().orEmpty()
        val label = visibleText.take(120)
        val role = node.className?.toString().orEmpty().substringAfterLast('.').take(50)
        val resource = node.viewIdResourceName.orEmpty().substringAfterLast('/')
        val click = if (node.isEnabled) clickable(node) else null
        val caption = node.contentDescription?.toString()?.trim().orEmpty()
        val entry = privateEntry.matches(label) || privateEntry.matches(caption)
        if (longNumber.containsMatchIn(visibleText) || longNumber.containsMatchIn(caption)) hasLongNumber = true
        if (entry || listOf(visibleText, caption, resource, hint?.toString().orEmpty()).any(codeContext::containsMatchIn)) hasCodeContext = true
        // Classify the value before truncating the outgoing label. A long prefix
        // must not expose the first few digits of an otherwise protected code.
        if (privateValue.containsMatchIn(visibleText) || privateValue.containsMatchIn(caption) ||
            codeDisplay.containsMatchIn(resource) || (entry && click == null)) throw PrivateDisplay()
        if (entry && click != null) handoffTargets.add(click)
        check(!sensitiveLabel.containsMatchIn("$label $resource")) { "Finish this sensitive screen yourself, then continue." }
        // Unlabelled containers can share their click handler with a labelled payment child.
        if (manualAction.containsMatchIn(label) || manualAction.containsMatchIn(caption)) {
          reviewOnly = true
          click?.let(confirmationTargets::add)
        }
        val actions = mutableListOf<String>()
        if (click != null) { actions.add("tap"); actions.add("handoff") }
        if (node.isEnabled) {
          val supported = node.actionList.map { it.id }
          if (node.isEditable && AccessibilityNodeInfo.ACTION_SET_TEXT in supported) actions.add("enter_text")
          if (AccessibilityNodeInfo.ACTION_SCROLL_FORWARD in supported) actions.add("forward")
          if (AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD in supported) actions.add("backward")
        }
        // Include the surrounding screen in the proof: list rows may recycle the same Android node.
        val bounds = Rect().also(node::getBoundsInScreen)
        digest.update(listOf(visited, node.childCount, role, resource, label, bounds, actions).toString().toByteArray())
        if (node.isEditable) digest.update(node.text?.toString().orEmpty().toByteArray())
        if (label.isNotEmpty() || actions.isNotEmpty()) {
          if (rows.size < 60) rows.add(Row(node, click, label, role, actions, entry)) else truncated = true
        }
      }
      check(node.childCount <= 512 - visited - queue.size) { "This screen is too complex to inspect safely." }
      for (index in 0 until node.childCount) node.getChild(index)?.let(queue::addLast)
    }
    check(activeRoot(token).windowId == root.windowId) { "The selected app changed screens. Read it again." }
    if (hasLongNumber && hasCodeContext) throw PrivateDisplay()
    // A labelled child and its unlabelled clickable parent can represent the same
    // Android action. Both must offer only the non-inspecting path to a private display.
    val visible = rows.map { row ->
      when {
        row.click in handoffTargets && row.click !in confirmationTargets && (!reviewOnly || row.privateEntry) ->
          row.copy(actions = listOf("handoff"))
        reviewOnly -> row.copy(actions = emptyList())
        else -> row
      }
    }
    return Screen(root.windowId, digest.digest(), visible, truncated, reviewOnly, handoffTargets.isNotEmpty())
  }

  private fun clickable(node: AccessibilityNodeInfo): AccessibilityNodeInfo? {
    var candidate: AccessibilityNodeInfo? = node
    repeat(4) {
      val current = candidate ?: return null
      if (!current.isEnabled || !current.isVisibleToUser || current.packageName?.toString() != pkg ||
          current.windowId != node.windowId || sensitive(current)) return null
      if (current.isClickable) return current
      candidate = current.parent
    }
    return null
  }

  private fun sensitive(node: AccessibilityNodeInfo): Boolean {
    if (node.isPassword || (Build.VERSION.SDK_INT >= 34 && node.isAccessibilityDataSensitive)) return true
    val type = node.inputType
    val variation = type and InputType.TYPE_MASK_VARIATION
    return when (type and InputType.TYPE_MASK_CLASS) {
      InputType.TYPE_CLASS_TEXT -> variation == InputType.TYPE_TEXT_VARIATION_PASSWORD ||
          variation == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD || variation == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD
      InputType.TYPE_CLASS_NUMBER -> variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD
      else -> false
    }
  }

  companion object {
    private val toolbarTitles = setOf("action_bar_title", "toolbar_title", "toolbarTitle", "collapsing_toolbar_title")
    private const val transitLabel = """(?:出行|乘[车車])[码碼]|(?:transit|ride)\s+(?:QR\s+)?code"""
    private val privateEntry = Regex("""(?:我的|出示|显示|顯示|查看|打开|打開)?\s*(?:[付收]款[码碼]|支付[码碼]|收付[款碼码]|收[钱錢][码碼]|$transitLabel|会[员員][码碼]|會員碼|登[机機]牌|二[维維][码碼])|(?:(?:show|view|open|display|my|your)\s+)*(?:pay(?:ment)? code|receive money code|$transitLabel|QR code|barcode|boarding pass|membership code)""", RegexOption.IGNORE_CASE)
    private val privateValue = Regex("""(?:[付收]款[码碼]|支付[码碼]|$transitLabel|(?:pay(?:ment)?|QR|verification)\s*code)\s*[:：=]\s*\S|(?:otpauth(?:-migration)?://|https?://(?:qr\.|[^/\s]+/(?:qr|barcode|paycode)/))|(?:请|請).{0,6}(?:商家|收银员|收銀員).{0,5}(?:扫|掃)|show (?:this|your) code to (?:the )?(?:cashier|merchant)""", RegexOption.IGNORE_CASE)
    private val longNumber = Regex("""\p{Nd}(?:[\s\-‐‑]*\p{Nd}){11}""")
    private val codeContext = Regex("""bar[ _-]?code|qr[ _-]?code|pay(?:ment)?[ _-]?code|$transitLabel|[付收]款[码碼]|支付[码碼]|二[维維][码碼]|[条條][形碼码]""", RegexOption.IGNORE_CASE)
    private val codeDisplay = Regex("""(?:barcode|bar_code|(?:pay|qr|transit|ride)_?code).*(?:value|payload|number|digits|bitmap)|(?:value|payload|digits|bitmap).*(?:barcode|(?:pay|qr|transit|ride)_?code)""", RegexOption.IGNORE_CASE)
    private val sensitiveLabel = Regex("password|passcode|one.?time.?code|verification.?code|card.?number|security.?code|credit.?card|cvv|cvc|密码|密碼|验证码|驗證碼|银行卡号|銀行卡號", RegexOption.IGNORE_CASE)
    private val manualAction = Regex("^(?:place order|confirm (?:order|purchase|payment)|pay(?: now| [£¥￥$€].*)?|buy now|submit order|send money|提交[订訂][单單]|确认(?:付款|支付|下单)|確認(?:付款|支付|下單)|立即(?:付款|支付|下单|下單)|去支付|付款|支付)(?:[\\s:：¥￥$0-9.,元].*)?$", RegexOption.IGNORE_CASE)
  }
}
