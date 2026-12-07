package com.suprring.assistant

import android.app.Activity
import android.app.role.RoleManager
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Intent
import android.os.Build
import android.provider.Settings
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

class SpurAssistantModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName() = "SpurAssistant"

  private val assistantSettingsActions = listOf(
    Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS,
    Settings.ACTION_VOICE_INPUT_SETTINGS,
  )

  private fun status(): String {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val roles = context.getSystemService(RoleManager::class.java)
      return when {
        roles == null || !roles.isRoleAvailable(RoleManager.ROLE_ASSISTANT) -> "unavailable"
        roles.isRoleHeld(RoleManager.ROLE_ASSISTANT) -> "selected"
        else -> "available"
      }
    }
    val component = Settings.Secure.getString(context.contentResolver, "assistant")
      ?.let(ComponentName::unflattenFromString)
    return when {
      component?.packageName == context.packageName -> "selected"
      // This lookup is only for Android 7–9, before Android's package visibility filtering.
      assistantSettingsActions.any { Intent(it).resolveActivity(context.packageManager) != null } -> "available"
      else -> "unavailable"
    }
  }

  @ReactMethod
  fun getStatus(promise: Promise) {
    try {
      promise.resolve(status())
    } catch (e: Exception) {
      promise.reject("ASSISTANT_STATUS", e)
    }
  }

  private fun withActivity(promise: Promise, launch: (Activity) -> Unit) {
    context.runOnUiQueueThread {
      try {
        launch(context.currentActivity ?: error("Open Spur to choose a default assistant."))
        promise.resolve(null)
      } catch (e: Exception) {
        promise.reject("ASSISTANT_PICKER", e)
      }
    }
  }

  private fun openAssistantPreferences(activity: Activity) {
    for (action in assistantSettingsActions) {
      try {
        activity.startActivity(Intent(action))
        return
      } catch (_: ActivityNotFoundException) {
        // Some devices omit this settings screen.
      } catch (_: SecurityException) {
        // A vendor may restrict access to this particular screen.
      }
    }
    activity.startActivity(Intent(Settings.ACTION_SETTINGS))
  }

  @ReactMethod
  fun requestRole(promise: Promise) = openAssistantSettings(promise)

  @ReactMethod
  fun openAssistantSettings(promise: Promise) = withActivity(promise, ::openAssistantPreferences)

  @ReactMethod
  fun openPhoneSettings(promise: Promise) = withActivity(promise) { activity ->
    activity.startActivity(Intent(Settings.ACTION_SETTINGS))
  }
}
