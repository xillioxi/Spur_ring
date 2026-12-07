package org.spurtest.walletdriver;

import android.accessibilityservice.AccessibilityService;
import android.app.*;
import android.os.*;
import android.provider.Settings;
import android.view.accessibility.AccessibilityNodeInfo;
import java.io.*;
import java.lang.reflect.*;
import java.util.*;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;

public final class WalletSmoke extends Instrumentation {
    private static final String APP = "org.spurtest.walletscreens";
    private static final String SPUR = "com.suprring";
    private static final String SERVICE = SPUR + "/com.suprring.assistant.SpurAppControlService";
    private UiAutomation ui;
    private Method navigate, scope, walletRoot;
    private AccessibilityService service;
    private String requested;
    private final Bundle results = new Bundle();
    private final List<String> passed = new ArrayList<>();

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        requested = args == null ? "all" : args.getString("scenario", "all");
        start();
    }
    private static void check(boolean passed, String message) {
        if (!passed) throw new AssertionError(message);
    }
    private String shell(String command) throws IOException {
        try (InputStream in = new ParcelFileDescriptor.AutoCloseInputStream(ui.executeShellCommand(command));
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] bytes = new byte[1024];
            int count;
            while ((count = in.read(bytes)) >= 0) out.write(bytes, 0, count);
            return out.toString("UTF-8").trim();
        }
    }
    private static Method matching(Class<?> type, String prefix, int argc) {
        for (Method method : type.getMethods()) {
            if (method.getName().startsWith(prefix) && method.getParameterTypes().length == argc) return method;
        }
        throw new IllegalStateException("Missing bridge method " + prefix);
    }
    private void connectService(ClassLoader loader) throws Exception {
        String pkg = "com.suprring.assistant.";
        Class<?> type = loader.loadClass(pkg + "SpurAppControlService");
        Object companion = type.getField("Companion").get(null);
        Method get = matching(companion.getClass(), "getConnected", 0);
        // Instrumentation restarts the target process. Rebind this one service after it starts.
        service = (AccessibilityService)get.invoke(companion);
        if (service == null) {
            String raw = Settings.Secure.getString(getTargetContext().getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
            List<String> others = new ArrayList<>();
            boolean listed = false;
            if (raw != null && !raw.isEmpty()) {
                check(raw.matches("[a-zA-Z0-9.:/_-]*"), "Unexpected accessibility service list");
                for (String item : raw.split(":")) {
                    if (SERVICE.equals(item) || (SPUR + "/.assistant.SpurAppControlService").equals(item)) listed = true;
                    else if (!item.isEmpty()) others.add(item);
                }
            }
            if (listed) {
                shell(others.isEmpty() ? "settings delete secure enabled_accessibility_services" :
                    "settings put secure enabled_accessibility_services " + String.join(":", others));
                SystemClock.sleep(500);
            }
            others.add(SERVICE);
            shell("settings put secure enabled_accessibility_services " + String.join(":", others));
            shell("settings put secure accessibility_enabled 1");
            long until = SystemClock.elapsedRealtime() + 16000;
            do {
                SystemClock.sleep(125);
                service = (AccessibilityService)get.invoke(companion);
            } while (service == null && SystemClock.elapsedRealtime() < until);
        }
        check(service != null, "Spur accessibility service did not bind");
        String version = getTargetContext().getPackageManager().getPackageInfo(SPUR, 0).versionName;
        if ("1.0.40".equals(version)) {
            scope = matching(type, "setAgentPackage", 1);
            results.putString("rootSource", "active-window (1.0.40 baseline)");
        } else {
            scope = matching(type, "setWalletNavigationPackage", 1);
            walletRoot = matching(type, "walletNavigationRoot", 1);
            results.putString("rootSource", "production wallet-window selection");
        }
        scope.invoke(service, APP);
        Class<?> navigator = loader.loadClass(pkg + "WalletCodeNavigator");
        navigate = navigator.getMethod("navigate", String.class, String.class, Supplier.class, BooleanSupplier.class);
    }

    private boolean marker(String desired) {
        AccessibilityNodeInfo root = ui.getRootInActiveWindow();
        if (root == null || !APP.contentEquals(root.getPackageName() == null ? "" : root.getPackageName())) return false;
        for (AccessibilityNodeInfo node : root.findAccessibilityNodeInfosByText(desired))
            if (desired.contentEquals(node.getText() == null ? "" : node.getText())) return true;
        return false;
    }
    private void waitMarker(String desired) {
        long deadline = SystemClock.elapsedRealtime() + 5000;
        do {
            if (marker("qa_state_" + desired)) return;
            SystemClock.sleep(80);
        } while (SystemClock.elapsedRealtime() < deadline);
        throw new AssertionError("Missing independent host checkpoint: " + desired);
    }
    private boolean fixtureInFront() {
        AccessibilityNodeInfo root = service.getRootInActiveWindow();
        return root != null && APP.equals(String.valueOf(root.getPackageName()));
    }
    private String fixedMenuEvidence(AccessibilityNodeInfo root) {
        if (root == null) return "no-root";
        if (!APP.equals(String.valueOf(root.getPackageName()))) return "outside-fixture";
        android.graphics.Rect bounds = new android.graphics.Rect();
        root.getBoundsInScreen(bounds);
        StringBuilder detail = new StringBuilder("window=").append(root.getWindowId()).append(" root=").append(bounds.toShortString());
        for (String label : new String[]{"qa_state_menu/plus", "发起群聊", "添加朋友", "扫一扫", "收付款"}) {
            List<AccessibilityNodeInfo> matches = root.findAccessibilityNodeInfosByText(label);
            int exact = 0, visible = 0;
            StringBuilder regions = new StringBuilder();
            for (AccessibilityNodeInfo node : matches) {
                if (!APP.equals(String.valueOf(node.getPackageName()))) continue;
                if (!label.equals(String.valueOf(node.getText())) && !label.equals(String.valueOf(node.getContentDescription()))) continue;
                exact++;
                if (node.isVisibleToUser()) visible++;
                if (exact <= 2) {
                    node.getBoundsInScreen(bounds);
                    regions.append(bounds.toShortString()).append(node.isVisibleToUser() ? "V" : "H");
                    regions.append(node.isClickable() ? "/click" : "/label");
                }
            }
            detail.append(" ").append(label).append("(raw/exact/visible)=").append(matches.size())
                .append("/").append(exact).append("/").append(visible).append(regions);
        }
        return detail.toString();
    }
    private void explainPlus(Supplier<AccessibilityNodeInfo> roots, long elapsed) {
        results.putString("wxPlusElapsedMs", String.valueOf(elapsed));
        try {
            AccessibilityNodeInfo selected = roots.get();
            results.putString("wxPlusSelected", fixedMenuEvidence(selected));
            results.putString("wxPlusActive", fixedMenuEvidence(service.getRootInActiveWindow()));
            results.putString("wxPlusUiAutomation", fixedMenuEvidence(ui.getRootInActiveWindow()));
            if (selected == null || !APP.equals(String.valueOf(selected.getPackageName()))) return;
            ClassLoader loader = getTargetContext().getClassLoader();
            String prefix = "com.suprring.assistant.";
            Class<?> menuType = loader.loadClass(prefix + "WalletCodeNavigator$Menu");
            Constructor<?> constructor = menuType.getDeclaredConstructor(AccessibilityNodeInfo.class, String.class);
            constructor.setAccessible(true);
            Object menu = constructor.newInstance(selected, APP);
            for (String name : new String[]{"blocked", "getNavigation", "getPopupContainers"}) {
                try {
                    Method method = menuType.getDeclaredMethod(name);
                    method.setAccessible(true);
                    Object value = method.invoke(menu);
                    String summary = value instanceof Collection ? String.valueOf(((Collection<?>)value).size()) :
                        (name.equals("getNavigation") ? String.valueOf(value != null) : String.valueOf(value));
                    results.putString("wxPlus_" + name, summary);
                } catch (NoSuchMethodException olderApk) { /* Different released source. */ }
            }
            Class<?> wallet = loader.loadClass(prefix + "PayerWallet");
            Class<?> step = loader.loadClass(prefix + "WalletCodeNavigator$Step");
            Object provider = wallet.getField("WECHAT").get(null);
            Field plus = step.getField("PLUS"); plus.setAccessible(true);
            Method next = menuType.getDeclaredMethod("next", wallet, step, boolean.class);
            next.setAccessible(true);
            Object choice = next.invoke(menu, provider, plus.get(null), false);
            results.putString("wxPlusNext", String.valueOf(choice));
            if (choice != null) {
                Method targets = menuType.getDeclaredMethod("targets", choice.getClass());
                targets.setAccessible(true);
                results.putString("wxPlusTargets", String.valueOf(((Collection<?>)targets.invoke(menu, choice)).size()));
            }
        } catch (ReflectiveOperationException | RuntimeException unavailable) {
            results.putString("wxPlusDiagnostics", unavailable.getClass().getSimpleName() + ": " + unavailable.getMessage());
        }
    }
    private void runCase(String scenario, String wallet, String initial, String expected, String end) throws Exception {
        if (!"all".equals(requested) && !scenario.equals(requested)) return;
        results.putString("running", scenario);
        shell("am force-stop " + APP);
        shell("am start -W -n " + APP + "/.WalletScreens --es scenario " + scenario);
        waitMarker(initial);
        long until = SystemClock.elapsedRealtime() + 5000;
        while (!fixtureInFront() && SystemClock.elapsedRealtime() < until) SystemClock.sleep(80);
        check(fixtureInFront(), scenario + ": production service has no matching root");
        long before = SystemClock.elapsedRealtime();
        List<Long> sampleTimes = new ArrayList<>();
        Supplier<AccessibilityNodeInfo> roots = () -> {
            if ("wx_plus".equals(scenario) && sampleTimes.size() < 128)
                sampleTimes.add(SystemClock.elapsedRealtime() - before);
            AccessibilityNodeInfo active = service.getRootInActiveWindow();
            if (walletRoot == null) return active;
            try {
                AccessibilityNodeInfo selected = (AccessibilityNodeInfo)walletRoot.invoke(service, APP);
                if ("wx_popup_layer".equals(scenario) && active != null && selected != null &&
                    active.getWindowId() != selected.getWindowId())
                    results.putString("popupAboveActiveWindow", "observed");
                return selected;
            } catch (ReflectiveOperationException error) {
                throw new IllegalStateException("Wallet window selector failed", error);
            }
        };
        BooleanSupplier cancelled = () -> false;
        String received = (String)navigate.invoke(null, wallet, APP, roots, cancelled);
        if ("wx_plus".equals(scenario) && !expected.equals(received)) {
            results.putString("wxPlusRootReadMs", sampleTimes.toString());
            explainPlus(roots, SystemClock.elapsedRealtime() - before);
        }
        check(expected.equals(received), scenario + ": expected " + expected + ", got " + received);
        check(!received.contains("QA_PRIVATE_MARKER"), scenario + ": returned private fixture content");
        if (end != null) waitMarker(end);
        else check(!fixtureInFront(), scenario + ": expected the home launcher");
        passed.add(scenario + "=" + received);
        results.putString("verified", String.join("; ", passed));
    }

    @Override public void onStart() {
        boolean success = false;
        try {
            check(Build.HARDWARE.equals("ranchu") || Build.HARDWARE.equals("goldfish"), "Requires a disposable Android emulator");
            ui = getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
            check("1".equals(shell("settings get global airplane_mode_on")), "Enable airplane mode for this disposable fixture");
            results.putString("appVersion", getTargetContext().getPackageManager().getPackageInfo(SPUR, 0).versionName);
            connectService(getTargetContext().getClassLoader());
            runCase("wx_plus", "wechat", "wx_home", "requested", "display/plus/entry");
            runCase("wx_me", "wechat", "wx_home", "requested", "display/me/services/entry");
            runCase("wx_chat", "wechat", "chat", "requested", "display/back/plus/entry");
            runCase("wx_unread", "wechat", "wx_home", "requested", "display/plus/entry");
            runCase("wx_unread_me", "wechat", "wx_home", "requested", "display/me/services/entry");
            runCase("wx_popup_layer", "wechat", "wx_home", "requested", "display/plus/entry");
            runCase("wx_menu_role", "wechat", "wx_home", "requested", "display/plus/entry");
            runCase("wx_ambiguous", "wechat", "wx_home", "requested", "display/me/services/entry");
            runCase("wx_noop", "wechat", "wx_home", "requested", "display/plus/me/services/entry");
            runCase("wx_false_home", "wechat", "wx_home", "manual:wechat_home_unrecognized", "wx_home");
            runCase("ali_home", "alipay", "ali_home", "requested", "display/entry");
            runCase("ali_zh", "alipay", "ali_home", "requested", "display/entry");
            runCase("ali_en", "alipay", "ali_home", "requested", "display/entry");
            runCase("ali_zh_guard", "alipay", "ali_home", "manual:protected", "ali_home");
            runCase("ali_en_guard", "alipay", "ali_home", "manual:protected", "ali_home");
            runCase("unavailable", "alipay", "unknown", "manual:unrecognized", "unknown");
            runCase("confirmation", "alipay", "confirm", "manual:protected", "confirm");
            runCase("wx_guard", "wechat", "wx_home", "manual:protected", "confirm/plus");
            runCase("wx_exit", "wechat", "wx_home", "manual:left_wallet", null);
            runCase("already", "wechat", "display", "already_open", "display");
            check(!passed.isEmpty(), "Unrecognized test scenario");
            success = true;
            results.putString("result", "PASS");
        } catch (Throwable error) {
            Throwable reason = error instanceof InvocationTargetException && error.getCause() != null ? error.getCause() : error;
            results.putString("failure", android.util.Log.getStackTraceString(reason));
        } finally {
            if (scope != null && service != null)
                try { scope.invoke(service, (Object)null); } catch (ReflectiveOperationException ignored) {}
            finish(success ? Activity.RESULT_OK : Activity.RESULT_CANCELED, results);
        }
    }
}
