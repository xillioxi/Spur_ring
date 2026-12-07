package com.suprring

import android.content.Intent
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowInsets
import androidx.annotation.RequiresApi
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate
import com.suprring.assistant.assistantChatIntent
import com.suprring.assistant.TranscriptOverlay

class MainActivity : ReactActivity() {

  override fun onResume() {
    super.onResume()
    TranscriptOverlay.resumed(this)
  }

  override fun onPause() {
    TranscriptOverlay.paused(this)
    super.onPause()
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    TranscriptOverlay.configurationChanged()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    if (intent.action == Intent.ACTION_ASSIST) setIntent(assistantChatIntent(this))
    super.onCreate(savedInstanceState)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) fitContentAboveKeyboard()
  }

  @RequiresApi(Build.VERSION_CODES.R)
  private fun fitContentAboveKeyboard() {
    val content = findViewById<View>(android.R.id.content) ?: return
    val basePadding = content.paddingBottom
    val position = IntArray(2)
    fun update() {
      val insets = content.rootWindowInsets ?: return
      if (!content.isLaidOut) return
      content.getLocationInWindow(position)
      // adjustResize may already have moved the bottom of the content above the IME.
      val spaceBelow = (content.rootView.height - position[1] - content.height).coerceAtLeast(0)
      val overlap = (insets.getInsets(WindowInsets.Type.ime()).bottom - spaceBelow).coerceAtLeast(0)
      if (content.paddingBottom != basePadding + overlap) {
        content.setPadding(content.paddingLeft, content.paddingTop, content.paddingRight, basePadding + overlap)
      }
    }
    content.setOnApplyWindowInsetsListener { view, insets ->
      val remaining = view.onApplyWindowInsets(insets)
      update()
      remaining
    }
    content.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> update() }
    content.requestApplyInsets()
  }

  override fun onNewIntent(intent: Intent) {
    val incoming = if (intent.action == Intent.ACTION_ASSIST) assistantChatIntent(this) else intent
    setIntent(incoming)
    super.onNewIntent(incoming)
  }

  /**
   * Returns the name of the main component registered from JavaScript. This is used to schedule
   * rendering of the component.
   */
  override fun getMainComponentName(): String = "SuprRing"

  /**
   * Returns the instance of the [ReactActivityDelegate]. We use [DefaultReactActivityDelegate]
   * which allows you to enable New Architecture with a single boolean flags [fabricEnabled]
   */
  override fun createReactActivityDelegate(): ReactActivityDelegate =
      DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled)
}
