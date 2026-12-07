package com.suprring.assistant

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService
import com.suprring.MainActivity

internal fun assistantChatIntent(context: Context) =
  Intent(Intent.ACTION_VIEW, Uri.parse("spur-ring://assistant/chat"), context, MainActivity::class.java)

class SpurVoiceInteractionService : VoiceInteractionService() {
  override fun onReady() {
    super.onReady()
    setDisabledShowContext(VoiceInteractionSession.SHOW_WITH_ASSIST or VoiceInteractionSession.SHOW_WITH_SCREENSHOT)
  }
}

class SpurSessionService : VoiceInteractionSessionService() {
  override fun onNewSession(args: Bundle?): VoiceInteractionSession =
    object : VoiceInteractionSession(this) {
      override fun onPrepareShow(args: Bundle?, showFlags: Int) {
        super.onPrepareShow(args, showFlags)
        setUiEnabled(false)
      }

      override fun onShow(args: Bundle?, showFlags: Int) {
        super.onShow(args, showFlags)
        startAssistantActivity(assistantChatIntent(context))
      }
    }
}
