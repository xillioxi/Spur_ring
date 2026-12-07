package org.spurtest.overlaymatrix;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.Rect;
import android.graphics.drawable.GradientDrawable;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.ViewGroup;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.Button;
import android.widget.FrameLayout;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

/** Uses Android input dispatch; neither the underlying view nor the overlay is invoked directly. */
final class DismissGesture {
  private static final String PREFIX = "Fixture tap count ";
  private final OverlayMatrix t;
  private final Object react;
  private final boolean measureOpacity;
  private Button panelButton;

  DismissGesture(OverlayMatrix instrumentation, Object reactContext, boolean measureOpacity) {
    t = instrumentation;
    react = reactContext;
    this.measureOpacity = measureOpacity;
  }
  private void mountPanelButton() throws Exception {
    Method getActivity = t.ctx.getClassLoader().loadClass("com.facebook.react.bridge.ReactContext")
        .getMethod("getCurrentActivity");
    Activity activity = t.await(() -> (Activity)getActivity.invoke(react), "resumed Spur activity", 5000);
    t.runOnMainSync(() -> {
      if (panelButton != null && panelButton.getContext() == activity && panelButton.isAttachedToWindow()) return;
      FrameLayout content = activity.findViewById(android.R.id.content);
      panelButton = new Button(activity);
      if (measureOpacity) panelButton.setBackground(new GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT,
          new int[]{Color.WHITE, Color.WHITE, Color.BLACK, Color.BLACK}));
      panelButton.setAllCaps(false);
      int[] count = {0};
      panelButton.setText(PREFIX + count[0]);
      panelButton.setOnClickListener(view -> ((Button)view).setText(PREFIX + ++count[0]));
      content.addView(panelButton, new FrameLayout.LayoutParams(-1, -1));
    });
  }
  private AccessibilityNodeInfo pressable() {
    AccessibilityNodeInfo root = t.ui.getRootInActiveWindow();
    String pkg = t.external ? OverlayMatrix.HOST : OverlayMatrix.SPUR;
    if (root != null && pkg.equals(String.valueOf(root.getPackageName())))
      for (AccessibilityNodeInfo node : root.findAccessibilityNodeInfosByText(PREFIX))
        if (node.isClickable() && node.isVisibleToUser() && String.valueOf(node.getText()).startsWith(PREFIX))
          return node;
    return null;
  }
  private int count(AccessibilityNodeInfo node) {
    return Integer.parseInt(node.getText().toString().substring(PREFIX.length()));
  }
  private void inject(int x, int y, int endY) {
    long down = SystemClock.uptimeMillis();
    for (int action : new int[]{MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP}) {
      if (action == MotionEvent.ACTION_UP) SystemClock.sleep(65);
      MotionEvent input = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, x, action == MotionEvent.ACTION_UP ? endY : y, 0);
      try {
        input.setSource(InputDevice.SOURCE_TOUCHSCREEN);
        t.check(t.ui.injectInputEvent(input, true), "Android rejected a touchscreen event");
      } finally { input.recycle(); }
    }
  }
  private void tapAndCheck(String name, boolean inside, int expectedClicks) throws Exception {
    tapAndCheck(name, inside, expectedClicks, null, 0);
  }
  private void tapAndCheck(String name, boolean inside, int expectedClicks, String running, int type) throws Exception {
    t.result.putString("lastCheck", name);
    OverlayMatrix.Observed bar = t.await(() -> t.window(null), name + " mounted caption", 4500);
    AccessibilityNodeInfo target = t.await(this::pressable, name + " underlying pressable", 4000);
    Rect targetArea = new Rect();
    target.getBoundsInScreen(targetArea);
    int x = inside ? bar.area.centerX() : targetArea.centerX();
    int y = inside ? bar.area.centerY() : targetArea.centerY();
    t.check(targetArea.contains(x, y) && bar.area.contains(x, y) == inside,
        "Invalid test coordinates; underlying=" + targetArea + ", caption=" + bar.area);
    int before = count(target);
    inject(x, y, y);
    int expected = before + expectedClicks;
    t.await(() -> {
      AccessibilityNodeInfo observed = pressable();
      if (observed == null) return null;
      int actual = count(observed);
      t.check(actual <= expected, name + " duplicate or unintended underlying click: " + actual);
      return actual == expected ? true : null;
    }, name + " expected underlying clicks=" + expectedClicks, 1500);
    t.result.putString(name, "one down/up at " + x + "," + y + "; underlying taps " + before + " -> " + expected);
    if (running == null)
      t.check(t.window(null) != null, name + " tap unexpectedly dismissed bar");
    else
      t.observe(name + " still running", running, type);
    SystemClock.sleep(250);
    AccessibilityNodeInfo stable = pressable();
    t.check(stable != null && count(stable) == expected, name + " did not keep exact underlying click count");
  }
  private void swipeAway(String name) throws Exception {
    OverlayMatrix.Observed bar = t.await(() -> t.window(null), name + " visible", 2000);
    inject(bar.area.centerX(), bar.area.bottom - 2, bar.area.top);
    t.await(() -> t.window(null) == null ? true : null, name + " swipe dismissed bar", 1800);
  }
  private void show(String id, String text, int type) throws Exception {
    t.listen.invoke(null, t.ctx, id, "Synthetic test press");
    t.update.invoke(t.bridge, id, "partial", text);
    t.observe("visible_" + id, text, type);
  }
  private void quiet(String name) throws Exception {
    t.waitForIdleSync();
    t.assertNoOverlay(name);
  }
  private void late(String id, String phase) throws Exception {
    t.update.invoke(t.bridge, id, phase, "Synthetic late " + phase);
    quiet("dismissed_" + phase);
  }
  private void feedback(String phase, String id, boolean expected) throws Exception {
    t.result.putString("lastCheck", phase);
    Method handles = t.bridge.getClass().getMethod("handlesResultFeedback", String.class, t.promiseType);
    CompletableFuture<Object> answer = new CompletableFuture<>();
    Object promise = Proxy.newProxyInstance(t.promiseType.getClassLoader(), new Class<?>[]{t.promiseType},
        (proxy, method, args) -> {
          if (method.getName().equals("resolve")) answer.complete(args[0]);
          else if (method.getName().equals("reject"))
            answer.completeExceptionally(new IllegalStateException("Feedback query was rejected"));
          return null;
        });
    handles.invoke(t.bridge, id, promise);
    Object value = answer.get(2, TimeUnit.SECONDS);
    t.check(Boolean.valueOf(expected).equals(value), phase + ": expected " + expected + ", got " + value);
    t.result.putString(phase, String.valueOf(value));
  }

  void verifyActive(String a, String b, int type) throws Exception {
    // Drive the equivalent running signal when reproducing the 1.0.45 failure.
    String active = "1.0.45".equals(t.result.getString("version")) ? "processing" : "executing";
    String waiting = "Waiting for a synthetic tool";
    String c = b + "-question";
    try {
      show(a, "Synthetic transit command", type);
      t.update.invoke(t.bridge, a, active, waiting);
      t.observe("startedInSpur", waiting, type);
      t.focus(OverlayMatrix.HOST, ".Paper");
      t.external = true;
      t.observe("workingAcrossApps", waiting, type);
      tapAndCheck("activeOutsideTap", false, 1, waiting, type);
      tapAndCheck("activeInsideTap", true, 0, waiting, type);
      SystemClock.sleep(5300);
      t.observe("stillWorkingAfterResultLifetime", waiting, type);
      t.walletMenu(true);
      t.observe("workingDuringWalletNavigation", waiting, type);
      t.walletMenu(false);
      t.observe("workingAfterWalletNavigation", waiting, type);
      swipeAway("dismissExecutingCommand");
      late(a, active);
      a += "-next";
      show(a, "Synthetic next command", type);
      String next = "Checking the selected destination";
      t.update.invoke(t.bridge, a, active, next);
      t.observe("progressChanged", next, type);
      t.update.invoke(t.bridge, a, "result", "Synthetic command finished");
      t.observe("completed", "Synthetic command finished", type);
      swipeAway("dismissFinishedResult");
      late(a, active);

      show(b, "Synthetic second recording", type);
      swipeAway("dismissEarlyTranscript");
      t.update.invoke(t.bridge, b, active, waiting);
      t.observe("admittedAfterTranscriptDismissal", waiting, type);
      t.update.invoke(t.bridge, b, "error", "Synthetic command stopped");
      t.observe("failed", "Synthetic command stopped", type);
      t.await(() -> t.window(null) == null ? true : null, "terminal error expires", 10000);
      late(b, active);

      show(c, "Synthetic request with two choices", type);
      t.update.invoke(t.bridge, c, active, waiting);
      t.observe("decidingWhetherToAsk", waiting, type);
      String question = "Which route should I open?";
      t.update.invoke(t.bridge, c, "awaiting_reply", question);
      t.observe("clarificationShown", question, type);
      SystemClock.sleep(5500);
      t.observe("clarificationStillAnswerable", question, type);
      t.update.invoke(t.bridge, c, active, "Stale synthetic progress");
      t.observe("staleProgressKeptQuestion", question, type);
      swipeAway("dismissQuestion");
      late(c, active);
    } finally {
      t.walletMenu(false);
      t.hide.invoke(t.bridge, a);
      t.hide.invoke(t.bridge, b);
      t.hide.invoke(t.bridge, c);
    }
  }

  void verify(String a, String b, int type) throws Exception {
    boolean panel = type == OverlayMatrix.PANEL;
    String c = b + "-next";
    try {
      if (panel) mountPanelButton();
      else {
        if (measureOpacity) t.shell("am force-stop " + OverlayMatrix.HOST);
        t.focus(OverlayMatrix.HOST, measureOpacity ? ".Paper --ez opacity true" : ".Paper");
        t.external = true;
      }
      show(a, "First synthetic recording", type);
      if (measureOpacity) OpacityMeasurement.verify(t, type);
      tapAndCheck("outsideTap", false, 1);
      swipeAway("dismissTranscript");
      feedback("feedbackDismissed", a, true);
      feedback("feedbackSavedAliasBeforeStart", a + "-saved", true);
      late(a, "partial");
      late(a, "processing");
      late(a, "final");
      late(a, "error");
      t.focus(panel ? OverlayMatrix.HOST : OverlayMatrix.SPUR, panel ? ".Paper" : ".MainActivity");
      t.external = panel;
      quiet("dismissedAfterHostChange");
      t.focus(panel ? OverlayMatrix.SPUR : OverlayMatrix.HOST, panel ? ".MainActivity" : ".Paper");
      t.external = !panel;
      if (panel) mountPanelButton();
      quiet("dismissedAfterReturning");
      t.listen.invoke(null, t.ctx, a, "Duplicate native press");
      quiet("dismissedAfterDuplicateStart");
      t.update.invoke(t.bridge, a + "-saved", "listening", "Saved audio for the same take");
      quiet("dismissedSavedAlias");
      late(a + "-saved", "result");
      feedback("feedbackSavedAliasAfterResult", a + "-saved", true);
      show(b, "Second synthetic recording", type);
      feedback("feedbackVisible", b, true);
      feedback("feedbackNeverShown", b + "-unrelated", false);
      tapAndCheck("insideTap", true, 0);
      swipeAway("insideSwipe");
      late(b, "partial");
      show(c, "Third synthetic recording", type);
    } finally {
      for (String id : new String[]{a, a + "-saved", b, c}) t.hide.invoke(t.bridge, id);
      if (panelButton != null) t.runOnMainSync(() -> {
        if (panelButton.getParent() instanceof ViewGroup) ((ViewGroup)panelButton.getParent()).removeView(panelButton);
      });
    }
  }
}
