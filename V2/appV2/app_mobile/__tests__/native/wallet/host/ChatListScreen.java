package org.spurtest.walletscreens;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.*;

/** Synthetic chat list with an independent toolbar, scrollable previews and a bottom tab bar. */
final class ChatListScreen {
    interface Navigate { void move(String action, String next); }

    private static int dp(Activity a, int size) {
        return Math.round(size * a.getResources().getDisplayMetrics().density);
    }
    private static TextView text(Activity a, String value) {
        TextView child = new TextView(a);
        child.setText(value);
        child.setTextSize(16);
        child.setGravity(Gravity.CENTER_VERTICAL);
        return child;
    }
    private static FrameLayout control(Activity a, String visual, String description, Runnable action) {
        FrameLayout wrap = new FrameLayout(a);
        wrap.setFocusable(true);
        wrap.setOnClickListener(v -> action.run());
        TextView child = text(a, visual);
        child.setGravity(Gravity.CENTER);
        if (description != null) {
            wrap.setContentDescription(description);
            child.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        } else child.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_YES);
        wrap.addView(child, new FrameLayout.LayoutParams(-1, -1));
        return wrap;
    }

    static void home(Activity a, LinearLayout layout, String scenario, Navigate go) {
        boolean decorated = scenario.startsWith("wx_unread") ||
            scenario.equals("wx_ambiguous") || scenario.equals("wx_noop") || scenario.equals("wx_false_home");
        boolean lookalike = scenario.equals("wx_false_home");
        LinearLayout toolbar = new LinearLayout(a);
        toolbar.setGravity(Gravity.CENTER_VERTICAL);
        layout.addView(toolbar, new LinearLayout.LayoutParams(-1, dp(a, 52)));
        toolbar.addView(text(a, "会话"), new LinearLayout.LayoutParams(0, -1, 1));
        toolbar.addView(control(a, "⌕", "搜索，按钮", () -> go.move("search", "tripped")),
            new LinearLayout.LayoutParams(dp(a, 48), -1));
        if (!scenario.equals("wx_me") && !scenario.equals("wx_unread_me") && !lookalike) {
            int count = scenario.equals("wx_ambiguous") ? 2 : 1;
            for (int i = 0; i < count; i++) {
                String target = "menu";
                if (scenario.equals("wx_unread") || scenario.equals("wx_popup_layer") || scenario.equals("wx_menu_role"))
                    target = "popup";
                if (scenario.equals("wx_guard")) target = "confirm";
                if (scenario.equals("wx_exit")) target = "exit";
                if (scenario.equals("wx_noop")) target = null;
                if (count == 2) target = "tripped";
                final String next = target;
                toolbar.addView(control(a, "＋", decorated ? "更多功能，按钮" : "更多功能按钮",
                    () -> go.move("plus", next)), new LinearLayout.LayoutParams(dp(a, 42), dp(a, 42)));
            }
        }

        ScrollView scroll = new ScrollView(a);
        layout.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        LinearLayout list = new LinearLayout(a);
        list.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(list);
        String[] previews = scenario.equals("wx_noop")
            ? new String[]{"发起群聊", "添加朋友", "收付款", "付款码", "周末徒步示例"}
            : new String[]{"实验笔记", "测试通知", "付款码", "周末徒步示例", "收付款", "离线地图", "样本消息"};
        for (String preview : previews) {
            list.addView(control(a, preview, null, () -> go.move("message", "tripped")),
                new LinearLayout.LayoutParams(-1, dp(a, 44)));
        }
        if (lookalike) {
            // These names belong to four chat messages in one vertical list, not a navigation bar.
            for (String preview : new String[]{"WeChat", "通讯录", "发现", "我", "更多功能按钮"})
                list.addView(control(a, preview, null, () -> go.move("message", "tripped")),
                    new LinearLayout.LayoutParams(-1, dp(a, 28)));
            return;
        }

        LinearLayout bar = new LinearLayout(a);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        layout.addView(bar, new LinearLayout.LayoutParams(-1, dp(a, 60)));
        String[] labels = {decorated ? "WeChat (3)" : "微信", "通讯录", "发现", "我"};
        String[] descriptions = {"WeChat, 3 unread messages, tab 1 of 4", "通讯录，标签，第2项，共4项",
                                 "发现，标签，第3项，共4项", "我，标签，第4项，共4项"};
        for (int i = 0; i < labels.length; i++) {
            final boolean me = i == 3;
            FrameLayout tab = control(a, labels[i], decorated ? descriptions[i] : labels[i],
                () -> go.move(me ? "me" : "other_tab", me ? "profile" : "tripped"));
            tab.setSelected(i == 0);
            bar.addView(tab, new LinearLayout.LayoutParams(0, -1, 1));
        }
    }

    static PopupWindow popup(Activity a, View anchor, String scenario, Navigate go) {
        LinearLayout menu = new LinearLayout(a);
        menu.setOrientation(LinearLayout.VERTICAL);
        // Keep the chat list visible under the Android popup window as in the mobile app.
        for (String name : new String[]{"发起群聊", "添加朋友", "扫一扫", "收付款"}) {
            final boolean payerEntry = name.equals("收付款");
            String description = payerEntry && scenario.equals("wx_menu_role") ? "收付款，按钮" : null;
            menu.addView(control(a, name, description,
                () -> go.move(payerEntry ? "entry" : "wrong_menu", payerEntry ? "display" : "tripped")),
                new LinearLayout.LayoutParams(-1, dp(a, 46)));
        }
        boolean focusable = !scenario.equals("wx_popup_layer");
        PopupWindow window = new PopupWindow(menu, dp(a, 170), ViewGroup.LayoutParams.WRAP_CONTENT, focusable);
        window.setBackgroundDrawable(new ColorDrawable(Color.LTGRAY));
        window.setTouchable(true);
        window.setOutsideTouchable(false);
        window.showAtLocation(anchor, Gravity.TOP | Gravity.RIGHT, dp(a, 8), dp(a, 66));
        return window;
    }
}
