package com.suprring.devices

import android.os.Build
import android.provider.Settings
import android.util.Base64
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.common.LifecycleState
import java.security.SecureRandom
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

class SpurDevicesModule(private val context: ReactApplicationContext) :
  ReactContextBaseJavaModule(context), LifecycleEventListener {
  override fun getName() = "SpurDevices"

  private val random = SecureRandom()
  private val worker = Executors.newSingleThreadExecutor()
  private val iconWorker = Executors.newSingleThreadExecutor()
  private val launcherIcons = LauncherIcons(context)
  private var session: DeviceLan? = null // Accessed on worker only.
  @Volatile private var foreground = context.lifecycleState == LifecycleState.RESUMED

  init { context.addLifecycleEventListener(this) }

  @ReactMethod
  fun getLauncherIcon(packageName: String, promise: Promise) {
    try {
      iconWorker.execute {
        // Packages can be disabled, updated or uninstalled between inventory and rendering.
        val icon = try { launcherIcons.read(packageName) } catch (_: Exception) { null }
        promise.resolve(icon)
      }
    } catch (_: RejectedExecutionException) {
      promise.resolve(null)
    }
  }

  @ReactMethod
  fun mcpPkceChallenge(verifier: String, promise: Promise) {
    try {
      val digest = MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII))
      promise.resolve(Base64.encodeToString(digest, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP))
    } catch (e: Exception) {
      promise.reject("PKCE_UNAVAILABLE", e)
    }
  }

  @ReactMethod
  fun randomHex(byteCount: Double, promise: Promise) {
    if (byteCount != 16.0 && byteCount != 32.0) {
      promise.reject("INVALID_LENGTH", "Expected 16 or 32 random bytes.")
      return
    }
    try {
      val bytes = ByteArray(byteCount.toInt()).also(random::nextBytes)
      promise.resolve(bytes.joinToString("") { "%02x".format(it) })
    } catch (e: Exception) {
      promise.reject("RANDOM_UNAVAILABLE", e)
    }
  }

  private fun launcherPackages(includeActivityLabels: Boolean): Map<String, Set<String>> {
    val manager = context.packageManager
    val packages = sortedMapOf<String, MutableSet<String>>(String.CASE_INSENSITIVE_ORDER)
    fun add(label: CharSequence, pkg: String) {
      val name = label.toString().deviceLabel()
      if (name.isNotEmpty()) packages.getOrPut(name) { mutableSetOf() }.add(pkg)
    }
    for (entry in manager.launcherActivities()) {
      val activity = entry.activityInfo
      if (includeActivityLabels && !activity.exported) continue
      add(activity.applicationInfo.loadLabel(manager), activity.packageName)
      if (includeActivityLabels) add(entry.loadLabel(manager), activity.packageName)
    }
    return packages
  }

  private fun packageMap(packages: Map<String, Set<String>>, labels: Collection<String>) =
    Arguments.createMap().apply {
      for (label in labels) {
        putArray(label, Arguments.createArray().apply { packages.getValue(label).forEach(::pushString) })
      }
    }

  @ReactMethod
  fun launchableAppPackages(promise: Promise) {
    try {
      val packages = launcherPackages(includeActivityLabels = true)
      promise.resolve(packageMap(packages, packages.keys))
    } catch (e: Exception) {
      promise.reject("INVENTORY_UNAVAILABLE", "Unable to read the apps in this Android profile.", e)
    }
  }

  @ReactMethod
  fun inventory(promise: Promise) {
    try {
      val launchers = launcherPackages(includeActivityLabels = false)
      val configuredName = runCatching {
        Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME)
      }.getOrNull()?.deviceLabel().orEmpty()
      val name = configuredName.ifBlank { Build.MODEL.orEmpty().deviceLabel().ifBlank { "Android" } }
      promise.resolve(Arguments.createMap().apply {
        putString("name", name)
        putString("platform", "android")
        val labels = launchers.keys.take(512)
        putArray("apps", Arguments.createArray().apply { labels.forEach(::pushString) })
        putMap("appPackages", packageMap(launchers, labels))
        putArray("mcps", Arguments.createArray())
      })
    } catch (e: Exception) {
      promise.reject("INVENTORY_UNAVAILABLE", "Unable to read the Android app inventory.", e)
    }
  }

  @ReactMethod
  fun lanHeartbeat(code: String, json: String, promise: Promise) {
    try {
      worker.execute {
        try {
          check(foreground) { "Device discovery runs in the foreground." }
          val lan = LanInterface.find(context)
          val current = session
          if (current == null || current.isClosed || current.code != code || current.lan != lan) {
            closeSession()
            session = DeviceLan(context, code, lan)
          }
          promise.resolve(checkNotNull(session).heartbeat(json))
        } catch (e: Exception) {
          closeSession()
          promise.reject("LAN_UNAVAILABLE", "Unable to discover devices on this LAN.", e)
        }
      }
    } catch (e: RejectedExecutionException) {
      promise.reject("LAN_UNAVAILABLE", e)
    }
  }

  private fun closeSession() {
    session?.close()
    session = null
  }

  @ReactMethod
  fun stopLan() {
    try {
      worker.execute { closeSession() }
    } catch (_: RejectedExecutionException) {
      // Invalidation has already enqueued the final close.
    }
  }

  override fun onHostResume() { foreground = true }
  override fun onHostPause() {
    foreground = false
    stopLan()
  }
  override fun onHostDestroy() = onHostPause()

  override fun invalidate() {
    context.removeLifecycleEventListener(this)
    onHostPause()
    worker.shutdown()
    iconWorker.shutdown()
    super.invalidate()
  }
}
