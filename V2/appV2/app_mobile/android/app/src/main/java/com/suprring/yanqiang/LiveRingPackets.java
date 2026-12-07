package com.suprring.yanqiang;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;

/** AC52/54 from an authenticated physical take, using the desktop ring transport's wire format. */
final class LiveRingPackets {
  final long startedAt;
  volatile long witnessedRingTime;
  long timestamp;
  int channels, duration, frameSize;
  private final Map<Integer,byte[]> packets = new HashMap<>();
  private final List<byte[]> frames = new ArrayList<>();
  private byte[] format, endMarker;
  private int next = 1, bytes, highestSequence;

  LiveRingPackets(long startedAt) { this.startedAt = startedAt; }
  static long u32(byte[] b, int i) {
    return ((b[i] & 255L) << 24) | ((b[i+1] & 255L) << 16) | ((b[i+2] & 255L) << 8) | (b[i+3] & 255L);
  }
  private static int le16(byte[] b, int i) { return (b[i] & 255) | ((b[i+1] & 255) << 8); }
  boolean packet(byte[] b, Consumer<byte[]> contiguous) {
    if (b.length < 24 || b[0] != (byte)0xac || b[1] != 0x52 || b[2] != 1) return false;
    long stamp = u32(b,3), seq = u32(b,7);
    if (timestamp == 0 && (seq != 1 || !fresh(stamp))) return false;
    if (timestamp != 0 && stamp != timestamp) return false;
    int len = ((b[11] & 255) << 8) | (b[12] & 255), width = le16(b,17), ms = le16(b,15);
    if (b[13] != 1 || (ms != 5 && ms != 10 && ms != 20 && ms != 40 && ms != 60 && ms != 80 && ms != 100 && ms != 120) ||
        width == 0 || le16(b,19) == 0 || b[21] < 1 || b[21] > 4 || (b[22] != 1 && b[22] != 2) ||
        seq < 1 || seq > 100000 || len == 0 || b.length != len + 24 || len % width != 0)
      throw new IllegalArgumentException("Unsupported live ring audio packet.");
    byte[] header = Arrays.copyOfRange(b,13,23);
    if (format != null && !Arrays.equals(format,header)) throw new IllegalArgumentException("The ring audio format changed.");
    byte[] data = Arrays.copyOfRange(b,24,b.length);
    byte[] old = packets.get((int)seq);
    if (old != null) {
      if (!Arrays.equals(data,old)) throw new IllegalArgumentException("Conflicting ring audio packets.");
      return false;
    }
    if (bytes + len > 16 * 1024 * 1024 || (bytes + len) / width > 150000)
      throw new IllegalArgumentException("Live recording exceeded the streaming buffer.");
    if (endMarker != null && u32(endMarker,3) != stamp) endMarker = null;
    if (endMarker != null && seq > u32(endMarker,7)) throw new IllegalArgumentException("Audio exceeded the ring's final packet count.");
    highestSequence = Math.max(highestSequence, (int)seq);
    channels = b[22]; duration = ms; frameSize = width; timestamp = stamp; format = header;
    packets.put((int)seq, data); bytes += len;
    while ((data = packets.get(next)) != null) {
      next++;
      for (int pos = 0; pos < data.length; pos += width) {
        byte[] frame = Arrays.copyOfRange(data,pos,pos + width);
        frames.add(frame); contiguous.accept(frame);
      }
    }
    return true;
  }
  private boolean fresh(long stamp) {
    return Math.abs(stamp - startedAt / 1000) <= 3 ||
        (witnessedRingTime != 0 && Math.abs(stamp - witnessedRingTime) <= 3);
  }
  void receiveEnd(byte[] end) {
    if (end.length != 11 || end[0] != (byte)0xac || end[1] != 0x54 || end[2] != 1) return;
    long stamp = u32(end,3);
    if (timestamp == 0 ? !fresh(stamp) : stamp != timestamp) return;
    long count = u32(end,7);
    if (count < 1 || count > 100000 || count < highestSequence ||
        (endMarker != null && u32(endMarker,3) == stamp && count != u32(endMarker,7)))
      throw new IllegalArgumentException("The ring reported a conflicting final packet count.");
    endMarker = end.clone();
  }
  List<byte[]> completedFrames() {
    if (endMarker == null || timestamp == 0) return null;
    long count = u32(endMarker,7);
    return u32(endMarker,3) == timestamp && next == count + 1 && packets.size() == count ? frames : null;
  }
}
