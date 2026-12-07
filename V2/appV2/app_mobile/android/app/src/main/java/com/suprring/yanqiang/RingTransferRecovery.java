package com.suprring.yanqiang;

import com.eiot.ringsdk.Constant;
import java.util.HashSet;
import java.util.Set;

final class RingTransferRecovery {
  static final long SILENT_MS = 30_000;
  static final long PLATEAU_MS = 180_000;
  private boolean resumeRequested;
  private boolean repaired;
  private boolean awaitingRepairProgress;
  private boolean received;
  private boolean finishing;
  private boolean started;
  private long advancedAt;
  private long packetAt;
  private String file;
  private final Set<String> previousFiles = new HashSet<>();
  private long fileTime;
  private long repairFileTime;
  private int index;
  private int total;
  private int progress = -1;

  RingTransferRecovery(boolean resumeOnly, long now) {
    resumeRequested = resumeOnly;
    advancedAt = packetAt = now;
  }

  synchronized boolean shouldResume(int code, int fileType) {
    if (resumeRequested || code != Constant.RESULT_CODE_INTRANS
        || fileType != Constant.FILE_TYPE_AUDIO_OPUS) return false;
    resumeRequested = true;
    return true;
  }

  synchronized void started(long now) {
    if (!started && file == null && !finishing) advancedAt = packetAt = now;
    started = true;
  }

  synchronized boolean advanced(long time, int slot, int count, int percent, long now) {
    // The SDK emits an all-zero bean during cache checks, including at file end.
    if (finishing || percent < 0 || percent > 100 || (time == 0 && slot == 0 && count == 0)) return false;
    String key = slot + "/" + time;
    if (!key.equals(file)) {
      if (previousFiles.contains(key) || (file != null && !received && slot <= index)) return false;
      if (file != null) previousFiles.add(file);
      file = key;
      fileTime = time;
      index = slot;
      total = count;
      progress = -1;
      received = false;
    }
    if (received || percent < progress) return false;
    packetAt = now;
    // Percent is rounded; identical samples can mean legitimate packets on a slow link.
    // They extend the silence timer only, never the no-forward-progress deadline.
    if (percent == progress) return false;
    progress = percent;
    awaitingRepairProgress = false;
    advancedAt = now;
    return true;
  }

  synchronized void received(long time, long now) {
    if (file == null || time == fileTime) {
      received = true;
      awaitingRepairProgress = false;
      advancedAt = packetAt = now;
    }
  }

  synchronized boolean matchesResume(long receivedTime) {
    return !repaired || (repairFileTime > 0 && repairFileTime == receivedTime);
  }

  synchronized boolean isResume() { return resumeRequested; }

  synchronized void finishing(long now) {
    if (!finishing) {
      finishing = true;
      advancedAt = now;
    }
  }

  synchronized void converted(long now) {
    if (finishing) advancedAt = now;
  }

  synchronized long remaining(long now) {
    if (finishing) return advancedAt + PLATEAU_MS - now;
    if (awaitingRepairProgress) return advancedAt + SILENT_MS - now;
    return Math.min(packetAt + SILENT_MS, advancedAt + PLATEAU_MS) - now;
  }

  synchronized boolean resumeIfStalled(long now) {
    if (remaining(now) > 0 || repaired || received || finishing || progress < 0 || progress == 100) return false;
    repaired = resumeRequested = awaitingRepairProgress = true;
    repairFileTime = fileTime;
    advancedAt = packetAt = now;
    return true;
  }

  synchronized String location() {
    String phase = finishing ? "saving audio" : received ? "waiting for the ring to finish" :
        awaitingRepairProgress ? "resuming audio" : progress >= 0 ? "receiving audio" : "waiting for audio";
    return phase + (index > 0 && total >= index ? ", file " + index + " of " + total : "") +
        (progress >= 0 ? " at " + progress + "%" : "");
  }
}
