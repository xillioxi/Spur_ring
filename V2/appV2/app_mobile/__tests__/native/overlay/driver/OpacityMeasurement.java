package org.spurtest.overlaymatrix;

import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Rect;
import android.hardware.input.InputManager;
import android.os.Build;
import java.util.Locale;

final class OpacityMeasurement {
  static void verify(OverlayMatrix t, int type) throws Exception {
    OverlayMatrix.Observed bar = t.await(() -> t.window(null), "caption bounds", 3000);
    float target = 0.80f;
    if (type == OverlayMatrix.SAW && Build.VERSION.SDK_INT >= 31) {
      InputManager input = t.ctx.getSystemService(InputManager.class);
      float cap = (float)InputManager.class.getMethod("getMaximumObscuringOpacityForTouch").invoke(input);
      target = Math.min(target, cap);
    }
    t.check(Math.abs(bar.alpha - target) < 0.001f, "Expected window alpha " + target + ", got " + bar.alpha);
    t.result.putFloat("windowOpacity", bar.alpha);
    final float expected = target;
    t.await(() -> measure(t, bar.area, expected) ? true : null, "composited backdrop visibility", 3500);
  }

  // Compare the same light/dark backdrop beneath the bar and immediately below it.
  // Taking both samples from one frame avoids races with Android display transitions.
  private static boolean measure(OverlayMatrix t, Rect bar, float alpha) {
    Bitmap shot = t.ui.takeScreenshot();
    if (shot == null) return false;
    Bitmap pixels = shot.getConfig() == Bitmap.Config.HARDWARE ? shot.copy(Bitmap.Config.ARGB_8888, false) : shot;
    try {
      float density = t.ctx.getResources().getDisplayMetrics().density;
      int onBar = bar.top + Math.round(6 * density); // Empty area within the caption's top padding.
      int belowBar = bar.bottom + Math.round(40 * density);
      int left = bar.left + bar.width() / 4, right = bar.right - bar.width() / 4;
      if (left < 0 || right >= pixels.getWidth() || onBar < 0 || belowBar >= pixels.getHeight()) return false;
      double white = Color.red(pixels.getPixel(left, belowBar)) / 255.0;
      double black = Color.red(pixels.getPixel(right, belowBar)) / 255.0;
      if (white - black < 0.45) return false;
      double lit = Color.red(pixels.getPixel(left, onBar)) / 255.0;
      double dark = Color.red(pixels.getPixel(right, onBar)) / 255.0;
      double srgb = (lit - dark) / (white - black);
      double linear = (linear(lit) - linear(dark)) / (linear(white) - linear(black));
      t.result.putString("backdropVisible", String.format(Locale.US, "sRGB %.3f, linear %.3f (expected %.3f)", srgb, linear, 1 - alpha));
      // Android compositors may blend in gamma-encoded sRGB or linear light.
      return Math.min(Math.abs(srgb - (1-alpha)), Math.abs(linear - (1-alpha))) <= 0.03;
    } finally {
      if (pixels != shot) pixels.recycle();
      shot.recycle();
    }
  }

  private static double linear(double v) {
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }
}
