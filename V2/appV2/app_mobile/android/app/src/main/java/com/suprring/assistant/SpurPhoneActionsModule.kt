package com.suprring.assistant

import android.app.KeyguardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.common.LifecycleState
import com.suprring.devices.deviceLabel
import com.suprring.devices.launcherActivities
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.CancellationException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class SpurPhoneActionsModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  private val worker = Executors.newSingleThreadExecutor()
  private val busy = AtomicBoolean()
  private val agent = AgentAppScreen(context)
  private class WalletRequest(val id: String, val cancelled: AtomicBoolean = AtomicBoolean())
  private val walletRequest = AtomicReference<WalletRequest?>()
  override fun getName() = "SpurPhoneActions"

  @ReactMethod
  fun status(promise: Promise) = promise.resolve(SpurAppControlService.connected != null)

  @ReactMethod
  fun activeApp(promise: Promise) {
    try {
      val pkg = SpurAppControlService.connected?.activePackage()
      promise.resolve(ControlledApp.entries.find { it.pkg == pkg }?.id)
    } catch (e: Exception) {
      promise.reject("PHONE_ACTION_UNAVAILABLE", "Could not check the foreground app.", e)
    }
  }

  @ReactMethod
  fun openSettings(promise: Promise) {
    context.runOnUiQueueThread {
      try {
        val activity = context.currentActivity ?: error("Open Spur to enable ring controls.")
        activity.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
        promise.resolve(true)
      } catch (e: Exception) {
        promise.reject("PHONE_ACTION_SETTINGS", "Open Android Settings, then Accessibility, then Spur ring controls.", e)
      }
    }
  }

  @ReactMethod
  fun openApp(app: String, promise: Promise) = runCommand(promise) {
    val target = ControlledApp.from(app)
    val service = SpurAppControlService.connected
    launch(target.title, launcherIntent(target))
    if (service == null) "Asked Android to open " + target.title + "."
    else {
      waitFor(service, "Android did not bring " + target.title + " to the foreground.") {
        true.takeIf { service.activePackage() == target.pkg }
      }
      "Opened " + target.title + "."
    }
  }

  @ReactMethod
  fun openInstalledApp(packageName: String, installedLabel: String?, promise: Promise) = runCommand(promise) {
    val title = launchInstalled(packageName, installedLabel)
    "Asked Android to open " + title + "."
  }

  private fun launchInstalled(packageName: String, installedLabel: String?): String {
    require(packageName.isNotBlank()) { "Choose an installed app." }
    val manager = context.packageManager
    val launchers = manager.launcherActivities(packageName).filter {
      it.activityInfo.packageName == packageName && it.activityInfo.exported
    }
    val first = launchers.firstOrNull() ?: error("This app is no longer available in this Android profile.")
    val defaultActivity = if (launchers.size == 1) first else {
      val component = manager.getLaunchIntentForPackage(packageName)?.component
      launchers.firstOrNull { it.activityInfo.name == component?.className } ?: first
    }
    // Some packages expose multiple home-screen icons, each opening a different activity.
    fun matches(label: CharSequence) = label.toString().deviceLabel().equals(installedLabel, ignoreCase = true)
    val entry = if (installedLabel == null) defaultActivity else
      launchers.firstOrNull { matches(it.loadLabel(manager)) }
      ?: defaultActivity.takeIf { matches(it.activityInfo.applicationInfo.loadLabel(manager)) }
      ?: error("This app is no longer available under that name in this Android profile.")
    val title = entry.loadLabel(manager).toString()
    val intent = Intent.makeMainActivity(ComponentName(packageName, entry.activityInfo.name))
      .addFlags(Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
    launch(title, intent)
    return title
  }

  @ReactMethod
  fun openAgentApp(packageName: String, label: String?, promise: Promise) = runCommand(promise) {
    agent.checkPackage(packageName)
    val title = launchInstalled(packageName, label)
    val token = agent.begin(packageName)
    val service = SpurAppControlService.connected
    try {
      if (service != null) waitFor(service, "Android did not bring the selected app to the foreground.") {
        true.takeIf { service.activePackage() == packageName }
      }
      Arguments.createMap().apply {
        putString("session", token)
        putString("app", title)
        putBoolean("foregroundVerified", service != null)
      }
    } catch (e: Exception) {
      agent.end(token)
      throw e
    }
  }

  @ReactMethod
  fun readAgentApp(session: String, promise: Promise) = runCommand(promise) { agent.read(session) }

  @ReactMethod
  fun actInAgentApp(session: String, element: String, action: String, value: String, promise: Promise) =
    runCommand(promise) { agent.act(session, element, action, value) }

  @ReactMethod
  fun captureMapWindow(session: String, promise: Promise) = runCommand(promise) { agent.captureMap(session) }

  @ReactMethod
  fun tapMapImage(session: String, frame: String, x: Double, y: Double, promise: Promise) =
    runCommand(promise) { agent.tapMap(session, frame, x, y) }

  @ReactMethod
  fun closeAgentApp(session: String) { agent.end(session) }

  @ReactMethod
  fun foregroundPaymentWallet(promise: Promise) {
    val pkg = runCatching { SpurAppControlService.connected?.activePackage() }.getOrNull()
    promise.resolve(PayerWallet.entries.firstOrNull { it.pkg == pkg }?.id)
  }

  @ReactMethod
  fun cancelPaymentCode(requestId: String) {
    walletRequest.get()?.takeIf { it.id == requestId }?.cancelled?.set(true)
  }

  @ReactMethod
  fun showPaymentCode(wallet: String, requestId: String, promise: Promise) {
    if (requestId.isBlank() || requestId.length > 160) {
      promise.reject("PHONE_ACTION_INVALID", "Wallet request ID is missing or too long.")
      return
    }
    val request = WalletRequest(requestId)
    if (!walletRequest.compareAndSet(null, request)) {
      promise.reject("PHONE_ACTION_BUSY", "Another wallet command is running.")
      return
    }
    runCommand(promise, onFinished = { walletRequest.compareAndSet(request, null) }) {
      val target = PayerWallet.from(wallet)
      fun checkActive() {
        if (request.cancelled.get() || Thread.currentThread().isInterrupted) throw CancellationException("Wallet navigation was cancelled.")
        ensureUnlocked()
      }
      fun result(status: String, reason: String) = Arguments.createMap().apply {
        putString("wallet", target.id)
        putString("status", status)
        putString("reason", reason)
      }
      checkActive()
      agent.close()
      if (WalletAppShortcuts.openPaymentCode(context, target.pkg, Runnable { checkActive() })) {
        return@runCommand result("requested", "shortcut_requested")
      }
      checkActive()
      val service = SpurAppControlService.connected
      if (service == null) {
        launchInstalled(target.pkg, null)
        return@runCommand result("manual", "accessibility_needed")
      }
      service.setWalletNavigationPackage(target.pkg)
      TranscriptOverlay.setWalletMenuInProgress(true)
      try {
        if (service.activePackage() != target.pkg) {
          checkActive()
          launchInstalled(target.pkg, null)
          waitFor(service, "Android did not bring the selected wallet to the foreground.") {
            checkActive()
            true.takeIf { service.activePackage() == target.pkg }
          }
        }
        val outcome = WalletCodeNavigator.navigate(target.id, target.pkg, {
          checkActive()
          check(SpurAppControlService.connected === service) { "Spur ring controls disconnected." }
          service.walletNavigationRoot(target.pkg)
        }, {
          checkActive()
          false
        })
        when (outcome) {
          "requested" -> result("requested", "menu_requested")
          "already_open" -> result("already_open", "presentation_prompt")
          else -> result("manual", outcome.removePrefix("manual:"))
        }
      } finally {
        TranscriptOverlay.setWalletMenuInProgress(false)
        if (SpurAppControlService.connected === service) service.setWalletNavigationPackage(null)
      }
    }
  }

  @ReactMethod
  fun searchAmap(query: String, promise: Promise) = runCommand(promise) {
    val keywords = query.trim()
    require(keywords.isNotEmpty() && keywords.length <= 512) { "Give Spur a place or search term." }
    val target = ControlledApp.AMAP
    val uri = Uri.Builder().scheme("androidamap").authority("poi")
      .appendQueryParameter("sourceApplication", "Spur")
      .appendQueryParameter("keywords", keywords).appendQueryParameter("dev", "0").build()
    val service = SpurAppControlService.connected
    launch(target.title, Intent(Intent.ACTION_VIEW, uri).setPackage(target.pkg))
    if (service != null) waitFor(service, "Android did not bring Amap to the foreground.") {
      true.takeIf { service.activePackage() == target.pkg }
    }
    "Asked Amap to search for “" + keywords + "”."
  }

  @ReactMethod
  fun tap(app: String, label: String, promise: Promise) = runCommand(promise) {
    val exactLabel = label.trim()
    require(exactLabel.isNotEmpty() && exactLabel.length <= 150) { "Name the control you want to tap." }
    actOnWindow(ControlledApp.from(app), exactLabel, null)
  }

  @ReactMethod
  fun insertText(app: String, text: String, promise: Promise) = runCommand(promise) {
    require(text.isNotEmpty() && text.length <= 8000) { "Provide between 1 and 8,000 characters to insert." }
    actOnWindow(ControlledApp.from(app), null, text)
  }

  private fun foregroundActivity() = context.currentActivity?.takeIf {
    context.lifecycleState == LifecycleState.RESUMED && !it.isFinishing && !it.isDestroyed
  }

  private fun launcherIntent(app: ControlledApp): Intent =
    context.packageManager.getLaunchIntentForPackage(app.pkg)
      ?: error(app.title + " is unavailable in this Android profile.")

  private fun launch(title: String, intent: Intent) {
    val origin: Context = foregroundActivity() ?: SpurAppControlService.connected
      ?: error("Open Spur or enable Spur ring controls in Android Accessibility to open an app from the ring.")
    try {
      origin.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    } catch (e: android.content.ActivityNotFoundException) {
      throw IllegalStateException(title + " is unavailable or does not support this action.", e)
    }
  }

  private fun actOnWindow(target: ControlledApp, label: String?, text: String?): String {
    val service = SpurAppControlService.connected
      ?: error("Enable Spur ring controls in Android Accessibility to tap or enter text.")
    val visible = service.activePackage()
    if (visible != target.pkg && (visible == context.packageName || foregroundActivity() != null)) {
      launch(target.title, launcherIntent(target))
    } else if (visible != null && visible != target.pkg) {
      error("Open " + target.title + " first. Its screen must be visible for this command.")
    }
    var sawTarget = false
    val unavailable = if (label != null && label != "@editable") "No visible control matched “" + label + "”."
      else "No editable field was available. Open the field and try again."
    return waitFor(service, unavailable) {
      val actual = service.activePackage()
      if (actual != target.pkg) {
        check(!sawTarget || actual == null) { "The foreground app changed. Give the command again in " + target.title + "." }
        null
      } else {
        sawTarget = true
        service.perform(target, label, text)
      }
    }
  }

  private fun ensureUnlocked() {
    val unlocked = context.getSystemService(KeyguardManager::class.java)?.isKeyguardLocked == false
    val interactive = context.getSystemService(PowerManager::class.java)?.isInteractive == true
    check(unlocked && interactive) { "Unlock the phone and give the command again." }
  }

  private fun <T : Any> waitFor(service: SpurAppControlService, failed: String, read: () -> T?): T {
    val deadline = SystemClock.elapsedRealtime() + 4000
    do {
      ensureUnlocked()
      check(SpurAppControlService.connected === service) { "Spur ring controls disconnected." }
      read()?.let { return it }
      Thread.sleep(125)
    } while (SystemClock.elapsedRealtime() < deadline)
    error(failed)
  }

  private fun <T> runCommand(promise: Promise, onFinished: () -> Unit = {}, action: () -> T) {
    if (!busy.compareAndSet(false, true)) {
      onFinished()
      promise.reject("PHONE_ACTION_BUSY", "Another app command is running. Try again when it finishes.")
      return
    }
    try {
      worker.execute {
        try {
          ensureUnlocked()
          val result = action()
          onFinished()
          busy.set(false)
          promise.resolve(result)
        } catch (e: Exception) {
          onFinished()
          busy.set(false)
          promise.reject("PHONE_ACTION_FAILED", e.message ?: "Android could not complete the command.", e)
        }
      }
    } catch (e: RejectedExecutionException) {
      onFinished()
      busy.set(false)
      promise.reject("PHONE_ACTION_UNAVAILABLE", "Spur app controls are unavailable.", e)
    }
  }

  override fun invalidate() {
    walletRequest.getAndSet(null)?.cancelled?.set(true)
    agent.close()
    worker.shutdownNow()
    super.invalidate()
  }
}
