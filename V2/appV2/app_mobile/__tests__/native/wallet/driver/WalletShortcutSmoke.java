package org.spurtest.walletdriver;

import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.content.ComponentName;
import android.content.Context;
import android.content.pm.LauncherApps;
import android.os.Bundle;
import android.os.SystemClock;
import android.service.voice.VoiceInteractionService;
import android.view.accessibility.AccessibilityNodeInfo;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.util.concurrent.atomic.AtomicInteger;

public class WalletShortcutSmoke extends Instrumentation {
  private static final String FIXTURE = "org.spurtest.walletscreens";
  @Override public void onCreate(Bundle args) { super.onCreate(args); start(); }
  static void require(boolean ok, String detail) { if (!ok) throw new AssertionError(detail); }
  @Override public void onStart() {
    Bundle results = new Bundle();
    try {
      Context target = getTargetContext();
      ComponentName service = new ComponentName(target, "com.suprring.assistant.SpurVoiceInteractionService");
      require(VoiceInteractionService.isActiveService(target, service), "Spur is not the test device's active voice service");
      require(target.getSystemService(LauncherApps.class).hasShortcutHostPermission(), "Missing shortcut host permission");
      Class<?> helper = target.getClassLoader().loadClass("com.suprring.assistant.WalletAppShortcuts");
      Method open = helper.getMethod("openPaymentCode", Context.class, String.class, Runnable.class);
      Object instance = helper.getField("INSTANCE").get(null);
      AtomicInteger starts = new AtomicInteger();
      require(!(Boolean)open.invoke(instance, target, target.getPackageName(), (Runnable)starts::incrementAndGet),
          "An app without wallet shortcuts should use menu navigation");
      require(starts.get() == 0, "A fallback dispatched a shortcut");
      try {
        open.invoke(instance, target, FIXTURE, (Runnable)() -> { throw new IllegalStateException("cancelled"); });
        throw new AssertionError("A cancelled request continued");
      } catch (InvocationTargetException expected) {
        require("cancelled".equals(expected.getCause().getMessage()), "Unexpected shortcut rejection");
      }
      UiAutomation ui = getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
      require((Boolean)open.invoke(instance, target, FIXTURE, (Runnable)starts::incrementAndGet), "Fixture shortcut unavailable");
      require(starts.get() == 1, "Expected one dispatch");
      for (int attempt = 0; attempt < 35; attempt++) {
        AccessibilityNodeInfo root = ui.getRootInActiveWindow();
        if (root != null && FIXTURE.contentEquals(root.getPackageName())
            && !root.findAccessibilityNodeInfosByText("Synthetic payer shortcut opened").isEmpty()) {
          results.putString("result", "PASS: active assistant launched the publisher payer shortcut; missing shortcut and cancellation checked");
          finish(Activity.RESULT_OK, results);
          return;
        }
        SystemClock.sleep(200);
      }
      throw new AssertionError("Synthetic payer shortcut did not come to the foreground");
    } catch (Throwable failure) {
      results.putString("failure", android.util.Log.getStackTraceString(failure));
      finish(Activity.RESULT_CANCELED, results);
    }
  }
}
