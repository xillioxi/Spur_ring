package org.spurtest.walletscreens;

import android.app.Activity;
import android.os.Bundle;
import android.widget.TextView;

public class ShortcutDisplay extends Activity {
  @Override public void onCreate(Bundle state) {
    super.onCreate(state);
    TextView label = new TextView(this);
    label.setText("org.spurtest.PAYER".equals(getIntent().getAction())
        ? "Synthetic payer shortcut opened" : "Unexpected shortcut");
    setContentView(label);
  }
}
