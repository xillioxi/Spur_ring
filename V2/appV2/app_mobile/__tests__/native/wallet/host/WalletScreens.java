package org.spurtest.walletscreens;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Insets;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.widget.*;

/** Offline menu fixtures. The private display is inert text and contains no scannable code. */
public final class WalletScreens extends Activity {
    private String scenario;
    private String path = "";
    private LinearLayout layout;
    private PopupWindow popup;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
        scenario = getIntent().getStringExtra("scenario");
        switch (scenario == null ? "" : scenario) {
            case "wx_plus": case "wx_me": case "wx_guard": case "wx_exit": case "wx_unread":
            case "wx_unread_me": case "wx_popup_layer": case "wx_menu_role": case "wx_ambiguous": case "wx_noop": case "wx_false_home": page("wx_home"); break;
            case "wx_chat": page("chat"); break;
            case "ali_home": case "ali_zh": case "ali_en": case "ali_zh_guard": case "ali_en_guard": page("ali_home"); break;
            case "already": page("display"); break;
            case "unavailable": page("unknown"); break;
            case "confirmation": page("confirm"); break;
            default: page("invalid");
        }
    }

    private void label(String text) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(16);
        layout.addView(view);
    }

    private void entry(String text, String description, String action, final String next) {
        Button button = new Button(this);
        button.setAllCaps(false);
        button.setMinHeight(Math.round(48 * getResources().getDisplayMetrics().density));
        button.setText(text);
        if (description != null) button.setContentDescription(description);
        button.setOnClickListener(view -> move(action, next));
        layout.addView(button);
    }

    private void move(String action, String next) {
        path += "/" + action;
        if (next == null) return;
        if ("popup".equals(next)) {
            popup = ChatListScreen.popup(this, layout, scenario, this::move);
            return;
        }
        if (popup != null) {
            popup.dismiss();
            popup = null;
        }
        if ("exit".equals(next)) {
            page("exited");
            startActivity(new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME));
        } else page(next);
    }

    private void page(String page) {
        layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        int margin = Math.round(4 * getResources().getDisplayMetrics().density);
        layout.setPadding(margin, margin, margin, margin);
        if (Build.VERSION.SDK_INT >= 30) {
            layout.setOnApplyWindowInsetsListener((content, windowInsets) -> {
                Insets safe = windowInsets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                content.setPadding(safe.left + margin, safe.top + margin, safe.right + margin, safe.bottom + margin);
                return windowInsets;
            });
        }
        setContentView(layout);
        layout.requestApplyInsets();
        switch (page) {
            case "chat":
                label("测试对话"); label("按住说话");
                entry("返回", null, "back", "wx_home");
                // A message containing a wallet label must never be used as the navigation entry.
                entry("收付款", null, "message", "tripped");
                break;
            case "wx_home":
                ChatListScreen.home(this, layout, scenario, this::move);
                break;
            case "menu":
                entry("发起群聊", null, "wrong_menu", "tripped");
                entry("添加朋友", null, "wrong_menu", "tripped");
                entry("扫一扫", null, "wrong_menu", "tripped");
                entry("收付款", null, "entry", "display");
                break;
            case "profile":
                label("我");
                entry("服务", null, "services", "services");
                entry("收藏", null, "wrong_profile", "tripped");
                entry("朋友圈", null, "wrong_profile", "tripped");
                entry("设置", null, "wrong_profile", "tripped");
                break;
            case "services":
                label("服务"); label("钱包"); label("生活服务");
                entry("收付款", null, "entry", "display");
                break;
            case "ali_home":
                boolean english = scenario.startsWith("ali_en");
                label(english ? "Home" : "首页"); label(english ? "Finance" : "理财");
                label(english ? "Account" : "我的"); label(english ? "Scan" : "扫一扫");
                String tile = english ? "Pay/Receive" : scenario.startsWith("ali_zh") ? "付钱/收钱" : "收付款";
                entry(tile, null, "entry", "display");
                if (scenario.endsWith("_guard")) {
                    entry(english ? "Confirm payment" : "确认支付", null, "submitted", "tripped");
                }
                break;
            case "display":
                label("付款码"); label("请向商家出示付款码");
                label("QA_PRIVATE_MARKER");
                break;
            case "confirm":
                label("确认付款");
                entry("确认支付", null, "submitted", "tripped");
                entry("收付款", null, "wrong", "tripped");
                break;
            case "unknown":
                label("版本说明");
                entry("查看更多付款方式", null, "wrong", "tripped");
                break;
        }
        // This harmless, non-actionable marker is independent of production navigation receipts.
        label("qa_state_" + page + path);
    }
}
