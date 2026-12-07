package com.suprring.yanqiang;

final class RingRecordingDuration {
  private static final long MAX_SYNC_DURATION_MS = 120_000L;

  private RingRecordingDuration() {}

  static boolean exceedsSyncLimit(int payloadBytes, int frameSize, int frameDurationMs) {
    if (frameSize <= 0 || frameDurationMs <= 0) return false;
    // AIZO's Ogg converter consumes only complete fixed-size frames from OpusFileBean.fileBytes.
    long completeFrames = payloadBytes / frameSize;
    return completeFrames * frameDurationMs > MAX_SYNC_DURATION_MS;
  }
}
