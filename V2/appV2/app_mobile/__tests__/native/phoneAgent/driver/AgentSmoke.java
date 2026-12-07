package org.spurtest.phoneagent;

import android.app.*;
import android.content.Context;
import android.os.*;
import android.provider.Settings;
import java.io.InputStream;
import java.lang.reflect.*;
import java.util.*;
import java.util.concurrent.*;

/** Target the installed production bridge in an isolated, unlocked Android emulator. */
public class AgentSmoke extends Instrumentation {
  static final String APP = "org.spurtest.phonehost";
  Object bridge;
  UiAutomation ui;
  Class<?> promise, map;
  String session;
  String workflowMode;
  public void onCreate(Bundle args) {
    super.onCreate(args);
    workflowMode = args.getString("workflow", "");
    start();
  }
  void check(boolean condition, String fail) { if (!condition) throw new AssertionError(fail); }
  void shell(String cmd) throws Exception {
    try (InputStream in = new ParcelFileDescriptor.AutoCloseInputStream(ui.executeShellCommand(cmd))) {
      byte[] b = new byte[512];
      while (in.read(b) >= 0) {}
    }
  }
  Object call(String method, String... args) throws Exception {
    Class<?>[] types = new Class<?>[args.length + 1];
    Arrays.fill(types, String.class);
    types[args.length] = promise;
    Object[] values = Arrays.copyOf(args, types.length, Object[].class);
    CompletableFuture<Object> result = new CompletableFuture<>();
    values[args.length] = Proxy.newProxyInstance(promise.getClassLoader(), new Class<?>[]{promise}, (proxy, m, data) -> {
      if (m.getName().equals("resolve")) result.complete(data[0]);
      else if (m.getName().equals("reject")) result.completeExceptionally(new IllegalStateException(Arrays.toString(data)));
      return null;
    });
    bridge.getClass().getMethod(method,types).invoke(bridge,values);
    Object value = result.get(8, TimeUnit.SECONDS);
    return map.isInstance(value) ? map.getMethod("toHashMap").invoke(value) : value;
  }
  Map<?,?> read() throws Exception { return (Map<?,?>)call("readAgentApp",session); }
  String element(Map<?,?> screen, String label, String action) {
    for (Object item : (List<?>)screen.get("elements")) {
      Map<?,?> row = (Map<?,?>)item;
      if (label.equalsIgnoreCase((String)row.get("label")) && (action == null || ((List<?>)row.get("actions")).contains(action)))
        return (String)row.get("id");
    }
    throw new AssertionError("Missing " + label + "/" + action + " in " + screen);
  }
  String act(String label, String verb, String value) throws Exception {
    for (int attempt = 0; ; attempt++) {
      String observed = element(read(),label,verb);
      try {
        return (String)call("actInAgentApp",session,observed,verb,value);
      } catch (ExecutionException rejected) {
        // Window insets and editable text can settle between inspection and dispatch.
        // Only this specific native check runs before performAction. Never retry accepted
        // commands, timeouts, generic failures or refusals from the target app.
        if (attempt >= 3 || !rejected.toString().contains("The screen changed. Read it again.")) throw rejected;
        SystemClock.sleep(300);
      }
    }
  }
  interface Step { void run() throws Exception; }
  void rejected(String reason, Step step) throws Exception {
    try { step.run(); } catch (ExecutionException expected) {
      check(expected.toString().toLowerCase(Locale.ROOT).contains(reason), "Unexpected refusal: " + expected);
      return;
    }
    throw new AssertionError("Expected refusal: " + reason);
  }
  void open() throws Exception {
    Map<?,?> opened = (Map<?,?>)call("openAgentApp", APP, "Spur Tea Fixture");
    check(Boolean.TRUE.equals(opened.get("foregroundVerified")), "Accessibility service must be enabled");
    session = (String)opened.get("session");
    SystemClock.sleep(300);
  }
  public void onStart() {
    Bundle results = new Bundle();
    try {
      check(Build.MODEL.contains("sdk_gphone") || Build.HARDWARE.equals("ranchu") || Build.HARDWARE.equals("goldfish"), "Require disposable emulator");
      ui = getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
      Context ctx = getTargetContext();
      ClassLoader cl = ctx.getClassLoader();
      shell("am start -W -n com.suprring/.MainActivity");
      Class<?> hostIface = cl.loadClass("com.facebook.react.ReactHost");
      Object app = ctx.getApplicationContext();
      Object host = app.getClass().getMethod("getReactHost").invoke(app);
      Object react = null;
      for (int i = 0; i < 150 && react == null; i++) {
        react = hostIface.getMethod("getCurrentReactContext").invoke(host);
        if (react == null) SystemClock.sleep(150);
      }
      check(react != null, "Missing React context");
      Method module = cl.loadClass("com.facebook.react.bridge.ReactContext").getMethod("getNativeModule",String.class);
      for (int i = 0; i < 100 && bridge == null; i++) {
        react = hostIface.getMethod("getCurrentReactContext").invoke(host);
        if (react != null) bridge = module.invoke(react,"SpurPhoneActions");
        if (bridge == null) SystemClock.sleep(150);
      }
      check(bridge != null, "SpurPhoneActions did not finish registering with React");
      promise = cl.loadClass("com.facebook.react.bridge.Promise");
      map = cl.loadClass("com.facebook.react.bridge.ReadableMap");
      // Starting instrumentation can tear down a bound service. Restore only the Spur
      // test service in this disposable emulator and leave all other entries intact.
      if (!Boolean.TRUE.equals(call("status"))) {
        String saved = Settings.Secure.getString(ctx.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        String service = "com.suprring/com.suprring.assistant.SpurAppControlService";
        List<String> others = new ArrayList<>();
        boolean alreadyListed = false;
        if (saved != null && !saved.isEmpty()) {
          check(saved.matches("[a-zA-Z0-9.:/_-]*"), "Unexpected emulator accessibility service setting");
          for (String component : saved.split(":")) {
            if (service.equals(component) || "com.suprring/.assistant.SpurAppControlService".equals(component)) alreadyListed = true;
            else if (!component.isEmpty()) others.add(component);
          }
        }
        if (alreadyListed) {
          shell(others.isEmpty() ? "settings delete secure enabled_accessibility_services" :
              "settings put secure enabled_accessibility_services " + String.join(":",others));
          SystemClock.sleep(400);
        }
        others.add(service);
        shell("settings put secure enabled_accessibility_services " + String.join(":",others));
        shell("settings put secure accessibility_enabled 1");
      }
      for (int i = 0; i < 100 && !Boolean.TRUE.equals(call("status")); i++) SystemClock.sleep(200);
      check(Boolean.TRUE.equals(call("status")), "Spur accessibility service did not bind after instrumentation started");
      if (!workflowMode.isEmpty()) {
        Object identity = module.invoke(react, "SpurIdentity");
        new WorkflowSmoke(this, ctx, identity).run(workflowMode);
        results.putString("result", "PASS: " + workflowMode + " checked synthetic workflow selector and Android heading");
        finish(Activity.RESULT_OK, results);
        return;
      }
      rejected("protected android", () -> call("openAgentApp","com.suprring","Spur"));
      rejected("protected android", () -> call("openAgentApp","com.android.settings","Settings"));
      shell("am force-stop " + APP);
      open();
      String stale = element(read(),"Find tea","tap");
      act("Search drink","enter_text","Oolong");
      rejected("read the current screen", () -> call("actInAgentApp",session,stale,"tap",""));
      act("Find tea","tap","");
      SystemClock.sleep(350);
      element(read(),"Prepared: Oolong",null);
      act("Choices","forward","");
      SystemClock.sleep(450);
      String oldButton = element(read(),"Review","tap");
      act("Review","tap","");
      SystemClock.sleep(300);
      Map<?,?> review = read();
      check(Boolean.TRUE.equals(review.get("reviewOnly")), "Checkout was not read only");
      element(review,"Total: 4.20",null);
      String submit = element(review,"Place order",null);
      rejected("confirmation", () -> call("actInAgentApp",session,submit,"tap",""));
      shell("am start -W -n com.suprring/.MainActivity");
      rejected("no longer in front", () -> read());
      shell("am force-stop " + APP);
      open();
      rejected("read the current screen", () -> call("actInAgentApp",session,oldButton,"tap",""));
      act("Sensitive","tap","");
      SystemClock.sleep(300);
      rejected("sensitive screen", () -> read());
      shell("am force-stop " + APP);
      open();
      act("Parcel status","tap","");
      SystemClock.sleep(300);
      element(read(),"Tracking 1234567890123456",null);
      act("出行","tap","");
      SystemClock.sleep(300);
      Map<?,?> transit = read();
      boolean heading = false;
      for (Object value : (List<?>)transit.get("elements")) {
        Map<?,?> item = (Map<?,?>)value;
        if ("Transit".equals(item.get("label"))) heading = Boolean.TRUE.equals(item.get("heading"));
      }
      check(heading, "Android accessibility heading metadata missing");
      for (String label : new String[]{"出行码", "出行碼", "Transit code", "Ride QR code"}) {
        String target = element(read(),label,"handoff");
        rejected("does not support", () -> call("actInAgentApp",session,target,"tap",""));
      }
      act("出行码","handoff","");
      open();
      Map<?,?> transitPrivate = read();
      check(Boolean.TRUE.equals(transitPrivate.get("handedOff")) && !transitPrivate.toString().contains("fixture-only-code"),
          "Transit code payload escaped");
      shell("am force-stop " + APP);
      open();
      act("Wallet","tap","");
      SystemClock.sleep(300);
      Map<?,?> menu = read();
      check(Boolean.TRUE.equals(menu.get("reviewOnly")), "Pay action lost read-only protection");
      String pay = element(menu,"付款",null);
      rejected("confirmation", () -> call("actInAgentApp",session,pay,"handoff",""));
      String entry = element(read(),"付款码","handoff");
      rejected("confirmation", () -> call("actInAgentApp",session,entry,"tap",""));
      act("付款码","handoff","");
      rejected("session expired", () -> read());
      SystemClock.sleep(350);
      // Verify only the benign marker from the test harness, independent of the production bridge.
      check(!ui.getRootInActiveWindow().findAccessibilityNodeInfosByText("Fixture display is open").isEmpty(),
          "Handoff did not open the synthetic private display");
      open(); // A NEW task starting on an already-open display must also avoid exposing the payload.
      Map<?,?> privateScreen = read();
      check(Boolean.TRUE.equals(privateScreen.get("handedOff")) && ((List<?>)privateScreen.get("elements")).isEmpty()
          && !privateScreen.toString().contains("9999"), "Private display payload escaped");
      rejected("session expired", () -> read());
      results.putString("result", "PASS: scoped open, inspect, type, tap, scroll, cart review, stale handles, app switches, sensitive screens and private display handoff");
      finish(Activity.RESULT_OK, results);
    } catch (Throwable failure) {
      results.putString("failure", android.util.Log.getStackTraceString(failure));
      finish(Activity.RESULT_CANCELED, results);
    }
  }
}
