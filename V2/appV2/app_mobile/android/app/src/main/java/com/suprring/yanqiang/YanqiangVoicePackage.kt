package com.suprring.yanqiang

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager
import com.suprring.assistant.SpurAssistantModule
import com.suprring.assistant.SpurPhoneActionsModule
import com.suprring.assistant.SpurTranscriptOverlayModule
import com.suprring.devices.SpurDevicesModule
import com.suprring.devices.SpurMcpHttp

class YanqiangVoicePackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> {
    return listOf(
      YanqiangVoiceModule(reactContext),
      PhoneAudioModule(reactContext),
      SpurFeedbackModule(reactContext),
      SpurIdentityModule(reactContext),
      SpurAssistantModule(reactContext),
      SpurPhoneActionsModule(reactContext),
      SpurTranscriptOverlayModule(reactContext),
      SpurDevicesModule(reactContext),
      SpurMcpHttp(reactContext),
    )
  }

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> {
    return emptyList()
  }
}
