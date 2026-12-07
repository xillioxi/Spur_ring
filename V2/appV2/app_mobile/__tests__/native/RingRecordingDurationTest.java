package com.suprring.yanqiang;

public final class RingRecordingDurationTest {
  private static void check(int bytes, int frameSize, int ms, boolean expected) {
    if (RingRecordingDuration.exceedsSyncLimit(bytes, frameSize, ms) != expected) {
      throw new AssertionError("Unexpected decision for " + bytes + " bytes, frame size "
          + frameSize + ", duration " + ms + " ms");
    }
  }

  public static void main(String[] args) {
    for (int ms : new int[]{5, 10, 20, 40, 60, 80, 100, 120}) {
      for (int frameSize : new int[]{3, 24, 60, 255}) {
        int frames = 120_000 / ms;
        check((frames - 1) * frameSize, frameSize, ms, false);
        check(frames * frameSize, frameSize, ms, false);
        check(frames * frameSize + frameSize - 1, frameSize, ms, false);
        check((frames + 1) * frameSize, frameSize, ms, true);
      }
    }
    check(Integer.MAX_VALUE, 1, 120, true);
    check(0, 24, 20, false);
  }
}
