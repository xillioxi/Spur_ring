package org.spurtest.overlaymatrix;
import android.app.*;
import android.content.*;
import android.graphics.*;
import android.os.*;
import android.provider.Settings;
import android.util.Log;
import android.view.*;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.inspector.WindowInspector;
import android.widget.TextView;
import java.io.*;
import java.lang.reflect.*;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/** Synthetic events at Spur's production native listening and JS-to-native caption boundaries. */
public final class OverlayMatrix extends Instrumentation {
  static final String SPUR = "com.suprring", HOST = "org.spurtest.overlayhost",
                      TITLE = "Spur live transcript";
  static final int PANEL = WindowManager.LayoutParams.TYPE_APPLICATION_PANEL,
                   SAW = WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                   ACCESS = WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY;
  Bundle args, result = new Bundle();
  UiAutomation ui;
  Context ctx;
  Object bridge;
  Method update, hide, listen, diagnostic;
  Class<?> promiseType;
  Field connected;
  boolean external;
  @Override
  public void onCreate(Bundle data) {
    super.onCreate(data);
    args = data;
    start();
  }
  void check(boolean ok, String why) {
    if (!ok)
      throw new AssertionError(why);
  }
  interface Probe<T> {
    T read() throws Exception;
  }
  <T> T await(Probe<T> p, String why, int ms) throws Exception {
    long end = SystemClock.elapsedRealtime() + ms;
    do {
      T value = p.read();
      if (value != null)
        return value;
      SystemClock.sleep(85);
    } while (SystemClock.elapsedRealtime() < end);
    throw new AssertionError("Timed out: " + why);
  }
  String shell(String cmd) throws IOException {
    try (
        InputStream in = new ParcelFileDescriptor.AutoCloseInputStream(ui.executeShellCommand(cmd));
        ByteArrayOutputStream out = new ByteArrayOutputStream()) {
      byte[] b = new byte[2048];
      for (int n; (n = in.read(b)) >= 0;) out.write(b, 0, n);
      return out.toString("UTF-8");
    }
  }
  @Override
  public void onStart() {
    try {
      check(Build.MODEL.contains("sdk_gphone") || Build.HARDWARE.equals("ranchu")
              || Build.HARDWARE.equals("goldfish"),
          "Disposable emulator required");
      ui = getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
      ctx = getTargetContext();
      result.putString("version", ctx.getPackageManager().getPackageInfo(SPUR, 0).versionName);
      String mode = args.getString("mode", "");
      result.putString("mode", mode);
      boolean opacityMode = mode.equals("opacityPanel") || mode.equals("opacityApp") || mode.equals("opacityAccess");
      boolean dismissMode = opacityMode || mode.equals("dismissPanel") || mode.equals("dismissApp") || mode.equals("dismissAccess");
      boolean activeMode = mode.equals("activeApp") || mode.equals("activeAccess");
      boolean saw =
          mode.equals("app") || mode.equals("grantWhileOpen") || mode.equals("lostWindow") || mode.equals("dismissApp") || mode.equals("opacityApp") || mode.equals("activeApp");
      boolean access = mode.equals("access") || mode.equals("walletMenu") || mode.equals("dismissAccess") || mode.equals("opacityAccess") || mode.equals("activeAccess");
      check(saw || access || mode.equals("none") || mode.equals("dismissPanel") || mode.equals("opacityPanel"), "Invalid mode");
      focus(SPUR, ".MainActivity");
      ClassLoader cl = ctx.getClassLoader();
      Object app = ctx.getApplicationContext(),
             host = app.getClass().getMethod("getReactHost").invoke(app);
      Method getReact =
          cl.loadClass("com.facebook.react.ReactHost").getMethod("getCurrentReactContext");
      Object react = await(() -> getReact.invoke(host), "Spur React context", 25000);
      Method module = cl.loadClass("com.facebook.react.bridge.ReactContext")
                          .getMethod("getNativeModule", String.class);
      bridge = await(()
                         -> module.invoke(react, "SpurTranscriptOverlay"),
          "registered transcript bridge", 15000);
      update = bridge.getClass().getMethod("update", String.class, String.class, String.class);
      hide = bridge.getClass().getMethod("hide", String.class);
      if (!"1.0.36".equals(result.getString("version"))) {
        promiseType = cl.loadClass("com.facebook.react.bridge.Promise");
        diagnostic = bridge.getClass().getMethod("lastBackgroundWindow", promiseType);
      }
      listen = cl.loadClass("com.suprring.assistant.TranscriptOverlay")
                   .getMethod("listening", Context.class, String.class, String.class);
      connected = cl.loadClass("com.suprring.assistant.SpurAppControlService")
                      .getDeclaredField("connected");
      connected.setAccessible(true);
      if (access) {
        // Instrumentation start can tear down and restart a previously bound service.
        String services = shell("settings get secure enabled_accessibility_services").trim();
        String service = "com.suprring/com.suprring.assistant.SpurAppControlService";
        if (!services.contains("SpurAppControlService")) {
          check(services.matches("[a-zA-Z0-9.:/_-]*"), "Unexpected emulator service list");
          shell("settings put secure enabled_accessibility_services "
              + (services.isEmpty() || services.equals("null") ? "" : services + ":") + service);
        }
        shell("settings put secure accessibility_enabled 1");
      }
      boolean initialSaw = saw && !mode.equals("grantWhileOpen");
      await(()
                -> Settings.canDrawOverlays(ctx) == initialSaw
                  && (connected.get(null) != null) == access
              ? true
              : null,
          "expected actual SAW/service grants", 20000);
      String a = "qa-" + mode + "-A", b = "qa-" + mode + "-B";
      int expected = access ? ACCESS : saw ? SAW : PANEL;
      if (activeMode) {
        new DismissGesture(this, react, false).verifyActive(a, b, expected);
        result.putString("result", "PASS");
        finish(Activity.RESULT_OK, result);
        return;
      }
      if (dismissMode) {
        new DismissGesture(this, react, opacityMode).verify(a, b, expected);
        result.putString("result", "PASS");
        finish(Activity.RESULT_OK, result);
        return;
      }
      listen.invoke(null, ctx, a, "QA ring A pressed");
      update.invoke(bridge, a, "partial", "Synthetic A inside Spur");
      observe("inside", "Synthetic A inside Spur", initialSaw ? SAW : access ? ACCESS : PANEL);
      if (mode.equals("grantWhileOpen")) {
        shell("cmd appops set com.suprring SYSTEM_ALERT_WINDOW allow");
        await(() -> Settings.canDrawOverlays(ctx) ? true : null, "new overlay grant", 6000);
      }
      focus(HOST, ".Paper");
      external = true;
      if (saw || access)
        observe("handoff", "Synthetic A inside Spur", expected);
      else
        assertNoOverlay("outsideWithoutGrant");
      String status = access ? "accessibility-overlay" : saw ? "app-overlay" : "permission-needed";
      verifyDiagnostic("handoffDiagnostic", status);
      if (mode.equals("walletMenu")) {
        verifyWalletNavigation(a, b);
        result.putString("result", "PASS");
        finish(Activity.RESULT_OK, result);
        return;
      }
      update.invoke(bridge, a, "partial", "Across apps: northbound trains");
      if (saw || access)
        observe("outsidePartial", "Across apps: northbound trains", expected);
      else
        assertNoOverlay("outsidePartial");
      update.invoke(bridge, a, "final", "Cross-app final: hills and water");
      if (saw || access)
        observe("outsideFinal", "Cross-app final: hills and water", expected);
      else
        assertNoOverlay("outsideFinal");
      hide.invoke(bridge, a);
      await(() -> window(null) == null ? true : null, "between-press dismissal", 5000);
      listen.invoke(null, ctx, b, "QA ring B while already outside");
      if (saw || access)
        observe("backgroundStart", "QA ring B while already outside", expected);
      else
        assertNoOverlay("backgroundStart");
      update.invoke(bridge, b, "partial", "River birds: untouched background press");
      if (saw || access)
        observe("backgroundPartial", "River birds: untouched background press", expected);
      else
        assertNoOverlay("backgroundPartial");
      if (mode.equals("lostWindow")) {
        // Controlled fault injection. The natural handoff checks above run before this fault.
        runOnMainSync(() -> {
          for (View root : WindowInspector.getGlobalWindowViews())
            if (isBar(root)) {
              root.getContext().getSystemService(WindowManager.class).removeViewImmediate(root);
              return;
            }
          throw new AssertionError("No attached overlay available to detach");
        });
        observe("reattachedWithoutNewEvent", "River birds: untouched background press", expected);
        update.invoke(bridge, b, "partial", "Recovered after induced window loss");
        observe("simulatedWindowLoss", "Recovered after induced window loss", expected);
      }
      update.invoke(bridge, b, "final", "Final words from the second ring press");
      if (saw || access)
        observe("backgroundFinal", "Final words from the second ring press", expected);
      else
        assertNoOverlay("backgroundFinal");
      verifyDiagnostic("secondPressDiagnostic", status);
      focus(SPUR, ".MainActivity");
      external = false;
      if (!saw && !access)
        observe("returnWithoutGrant", "Final words from the second ring press", PANEL);
      verifyDiagnostic("retainedAfterResume", status);
      hide.invoke(bridge, b);
      result.putString("result", "PASS");
      finish(Activity.RESULT_OK, result);
    } catch (Throwable e) {
      result.putString("error", Log.getStackTraceString(e));
      finish(Activity.RESULT_CANCELED, result);
    }
  }
  void verifyWalletNavigation(String a, String b) throws Exception {
    try {
      update.invoke(bridge, a, "processing", "Synthetic menu search");
      observe("beforeMenu", "Synthetic menu search", ACCESS);
      walletMenu(true);
      waitForIdleSync();
      assertNoOverlay("processingHidden");
      walletMenu(false);
      observe("gateReleased", "Synthetic menu search", ACCESS);

      walletMenu(true);
      waitForIdleSync();
      assertNoOverlay("processingHiddenAgain");
      listen.invoke(null, ctx, b, "New synthetic recording");
      update.invoke(bridge, b, "partial", "Blue hills and willow trees");
      observe("newPartialDuringMenu", "Blue hills and willow trees", ACCESS);
      update.invoke(bridge, b, "processing", "Synthetic second search");
      waitForIdleSync();
      assertNoOverlay("newProcessingHidden");
      update.invoke(bridge, b, "result", "Synthetic menu result");
      observe("resultDuringMenu", "Synthetic menu result", ACCESS);
    } finally {
      walletMenu(false);
      hide.invoke(bridge, a);
      hide.invoke(bridge, b);
    }
  }
  void walletMenu(boolean active) throws Exception {
    Class<?> overlay = ctx.getClassLoader().loadClass("com.suprring.assistant.TranscriptOverlay");
    // Kotlin adds the build module name after '$' to this internal method.
    Method gate = null;
    for (Method method : overlay.getDeclaredMethods()) {
      if (method.getName().split("\\$", 2)[0].equals("setWalletMenuInProgress")
          && java.util.Arrays.equals(method.getParameterTypes(), new Class<?>[] {boolean.class})) {
        gate = method;
        break;
      }
    }
    check(gate != null, "Wallet navigation gate is unavailable");
    gate.invoke(overlay.getField("INSTANCE").get(null), active);
  }
  void verifyDiagnostic(String phase, String expected) throws Exception {
    if (diagnostic == null)
      return;
    result.putString("lastCheck", phase);
    await(() -> {
      CountDownLatch complete = new CountDownLatch(1);
      Object[] value = {null};
      Object promise = Proxy.newProxyInstance(promiseType.getClassLoader(),
          new Class<?>[] {promiseType}, (proxy, method, arguments) -> {
            if (method.getName().equals("resolve")) {
              value[0] = arguments[0];
              complete.countDown();
            }
            if (method.getName().equals("reject")) {
              value[0] = "REJECTED";
              complete.countDown();
            }
            return null;
          });
      diagnostic.invoke(bridge, promise);
      check(complete.await(1, TimeUnit.SECONDS), "lastBackgroundWindow did not settle");
      result.putString(phase, String.valueOf(value[0]));
      return expected.equals(value[0]) ? true : null;
    }, phase + " reports " + expected, 2200);
  }
  void focus(String pkg, String activity) throws Exception {
    shell("am start -W -n " + pkg + "/" + activity);
    await(() -> {
      AccessibilityNodeInfo root = ui.getRootInActiveWindow();
      return root != null
              && pkg.contentEquals(root.getPackageName() == null ? "" : root.getPackageName())
          ? true
          : null;
    }, "foreground " + pkg, 8000);
  }
  boolean isBar(View root) {
    if (!(root.getLayoutParams() instanceof WindowManager.LayoutParams))
      return false;
    WindowManager.LayoutParams lp = (WindowManager.LayoutParams) root.getLayoutParams();
    return TITLE.contentEquals(lp.getTitle());
  }
  static class Observed {
    Rect area;
    int type, flags;
    float alpha;
    String text;
  }
  View words(View root, String expected) {
    if (root instanceof TextView && expected.contentEquals(((TextView) root).getText())
        && root.isShown())
      return root;
    if (root instanceof ViewGroup) {
      ViewGroup g = (ViewGroup) root;
      for (int i = 0; i < g.getChildCount(); i++) {
        View found = words(g.getChildAt(i), expected);
        if (found != null)
          return found;
      }
    }
    return null;
  }
  Observed window(String expected) {
    Observed[] slot = {null};
    runOnMainSync(() -> {
      for (View root : WindowInspector.getGlobalWindowViews()) {
        if (!isBar(root) || !root.isAttachedToWindow() || !root.isShown())
          continue;
        WindowManager.LayoutParams lp = (WindowManager.LayoutParams) root.getLayoutParams();
        View view = expected == null ? root : words(root, expected);
        if (view == null || view.getWidth() <= 0 || view.getHeight() <= 0)
          continue;
        int[] xy = new int[2];
        view.getLocationOnScreen(xy);
        Observed o = new Observed();
        o.area = new Rect(xy[0], xy[1], xy[0] + view.getWidth(), xy[1] + view.getHeight());
        o.type = lp.type;
        o.flags = lp.flags;
        o.alpha = lp.alpha;
        o.text = expected;
        slot[0] = o;
        return;
      }
    });
    return slot[0];
  }
  boolean painted(Rect area) throws Exception {
    Bitmap shot = ui.takeScreenshot();
    if (shot == null)
      return false;
    Bitmap copy = shot;
    if (shot.getConfig() == Bitmap.Config.HARDWARE)
      copy = shot.copy(Bitmap.Config.ARGB_8888, false);
    try {
      Rect visible = new Rect(area);
      if (!visible.intersect(0, 0, copy.getWidth(), copy.getHeight())
          || visible.top > copy.getHeight() / 2)
        return false;
      int dark = 0, white = 0, total = 0;
      for (int y = visible.top; y < visible.bottom; y += 2)
        for (int x = visible.left; x < visible.right; x += 2) {
          int c = copy.getPixel(x, y);
          int r = Color.red(c), g = Color.green(c), b = Color.blue(c);
          if (r < 140 && g < 150 && b < 160)
            dark++;
          if (r > 220 && g > 220 && b > 220 && Math.abs(r - b) < 22)
            white++;
          total++;
        }
      return dark > total / 3 && white > 5;
    } finally {
      if (copy != shot)
        copy.recycle();
      shot.recycle();
    }
  }
  void observe(String phase, String words, int type) throws Exception {
    result.putString("lastCheck", phase);
    Observed o = await(() -> {
      Observed v = window(words);
      return v != null && v.type == type ? v : null;
    }, phase + " attached word view, window type " + type, 4200);
    int required = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
        | ("1.0.36".equals(result.getString("version")) ? WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE : WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL);
    check((o.flags & required) == required, "Overlay must preserve underlying app focus and outside input");
    if (external) {
      await(()
                -> painted(o.area) ? true : null,
          phase + " text rendered on external display screenshot", 1700);
      AccessibilityNodeInfo root = ui.getRootInActiveWindow();
      check(root != null
              && HOST.contentEquals(root.getPackageName() == null ? "" : root.getPackageName()),
          "Other app lost input focus");
    }
    result.putString(phase,
        "type=" + o.type + "; " + (external ? "external pixels+" : "") + "attached words=" + words);
  }
  void assertNoOverlay(String phase) throws Exception {
    result.putString("lastCheck", phase);
    SystemClock.sleep(170);
    check(window(null) == null, "Spur unexpectedly held a mounted cross-app bar without a grant");
    result.putString(phase, "no mounted cross-app bar");
  }
}
