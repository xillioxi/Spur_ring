package org.spurtest.overlayhost;
import android.app.Activity;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.view.Gravity;
import android.widget.Button;

public final class Paper extends Activity {
  private int touches;
  @Override
  public void onCreate(Bundle state) {
    super.onCreate(state);
    if (state != null) touches = state.getInt("touches");
    Button label = new Button(this);
    label.setAllCaps(false);
    label.setText("Fixture tap count " + touches);
    label.setOnClickListener(v -> label.setText("Fixture tap count " + ++touches));
    if (getIntent().getBooleanExtra("opacity", false))
      label.setBackground(new GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT,
          new int[]{Color.WHITE, Color.WHITE, Color.BLACK, Color.BLACK}));
    else label.setBackgroundColor(Color.rgb(250, 247, 225));
    label.setTextColor(Color.rgb(20, 50, 20));
    label.setGravity(Gravity.CENTER);
    setContentView(label);
  }
  @Override public void onSaveInstanceState(Bundle state) {
    state.putInt("touches", touches);
    super.onSaveInstanceState(state);
  }
}
