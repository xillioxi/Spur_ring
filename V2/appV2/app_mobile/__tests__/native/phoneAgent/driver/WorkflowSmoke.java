package org.spurtest.phoneagent;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Process;
import android.os.SystemClock;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;

/** Run capture then replay in separate installed app processes on the disposable emulator. */
final class WorkflowSmoke {
  private final AgentSmoke t;
  private final Context context;
  private final Object identity;
  WorkflowSmoke(AgentSmoke test, Context ctx, Object bridge) {
    t = test;
    context = ctx;
    identity = bridge;
  }
  private List<String> fingerprints(List<String> values) throws Exception {
    ClassLoader cl = context.getClassLoader();
    Class<?> readable = cl.loadClass("com.facebook.react.bridge.ReadableArray");
    Class<?> writable = cl.loadClass("com.facebook.react.bridge.WritableArray");
    Object array = cl.loadClass("com.facebook.react.bridge.Arguments").getMethod("createArray").invoke(null);
    Method add = writable.getMethod("pushString", String.class);
    for (String value : values) add.invoke(array, value);
    CompletableFuture<Object> completed = new CompletableFuture<>();
    Object promise = Proxy.newProxyInstance(cl, new Class<?>[]{t.promise}, (p, m, a) -> {
      if (m.getName().equals("resolve")) completed.complete(a[0]);
      if (m.getName().equals("reject")) completed.completeExceptionally(new AssertionError("Fingerprint rejected"));
      return null;
    });
    identity.getClass().getMethod("phoneWorkflowFingerprints", readable, t.promise).invoke(identity, array, promise);
    Object output = completed.get(8, TimeUnit.SECONDS);
    List<String> result = new ArrayList<>();
    for (Object item : (List<?>)readable.getMethod("toArrayList").invoke(output)) {
      t.check(item instanceof String && ((String)item).matches("[a-f0-9]{64}"), "Invalid fingerprint");
      result.add((String)item);
    }
    t.check(result.size() == values.size(), "Fingerprint count changed");
    return result;
  }
  private String selector(Map<?,?> row) {
    return new JSONArray().put(row.get("role")).put(row.get("label")).toString();
  }
  void run(String mode) throws Exception {
    boolean capture = mode.equals("capture");
    t.check(capture || mode.equals("replay"), "Unknown workflow smoke test");
    SharedPreferences memory = context.getSharedPreferences("workflow_smoke_fixture_only", Context.MODE_PRIVATE);
    if (!capture) t.check(memory.getInt("pid", -1) != Process.myPid() && memory.contains("goal"), "Capture in a separate process first");
    List<String> basic = fingerprints(Arrays.asList("synthetic-a", "synthetic-b", "synthetic-a"));
    t.check(basic.get(0).equals(basic.get(2)) && !basic.get(0).equals(basic.get(1)), "Input equivalence mismatch");
    t.shell("am force-stop " + AgentSmoke.APP);
    t.open();
    String control = "", handle = "";
    for (int attempt = 0; attempt < 4; attempt++) {
      List<Map<?,?>> rows = new ArrayList<>();
      List<String> inputs = new ArrayList<>();
      for (Object item : (List<?>)t.read().get("elements")) {
        Map<?,?> row = (Map<?,?>)item;
        if (((List<?>)row.get("actions")).contains("tap")) { rows.add(row); inputs.add(selector(row)); }
      }
      List<String> keys = fingerprints(inputs);
      int selected = -1;
      for (int i = 0; i < rows.size(); i++) {
        if (capture ? "Explore trails".equalsIgnoreCase((String)rows.get(i).get("label")) : keys.get(i).equals(memory.getString("selector", ""))) {
          t.check(selected < 0, "Ambiguous workflow control");
          selected = i;
        }
      }
      t.check(selected >= 0, "Saved control not available among " + rows.size() + " synthetic fixture buttons");
      control = keys.get(selected);
      String id = (String)rows.get(selected).get("id");
      handle = fingerprints(Arrays.asList(id)).get(0);
      if (!capture) t.check(!handle.equals(memory.getString("oldHandleHash", "")), "Replayed old element handle");
      try {
        t.call("actInAgentApp", t.session, id, "tap", "");
        break;
      } catch (ExecutionException refused) {
        if (attempt == 3 || !refused.toString().contains("The screen changed. Read it again.")) throw refused;
        SystemClock.sleep(300);
      }
    }
    SystemClock.sleep(350);
    List<String> headings = new ArrayList<>();
    for (Object item : (List<?>)t.read().get("elements")) {
      Map<?,?> row = (Map<?,?>)item;
      if (Boolean.TRUE.equals(row.get("heading")) && "Trail overview".equals(row.get("label"))) headings.add(selector(row));
    }
    t.check(headings.size() == 1, "Missing unique destination accessibility heading");
    String goal = fingerprints(headings).get(0);
    if (capture) {
      t.check(memory.edit().putString("selector", control).putString("goal", goal).putString("oldHandleHash", handle)
            .putInt("pid", Process.myPid()).commit(), "Could not save fixture state");
    } else {
      t.check(goal.equals(memory.getString("goal", "")), "Goal fingerprint changed across process restart");
      t.check(memory.edit().clear().commit(), "Could not clear fixture state");
    }
  }
}
