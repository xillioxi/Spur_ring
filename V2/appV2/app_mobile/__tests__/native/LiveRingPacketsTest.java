package com.suprring.yanqiang;

import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

public class LiveRingPacketsTest {
  private static final int STAMP = 1800000000;
  private static byte[] packet(int stamp, int seq, int frame) {
    byte[] b = new byte[27];
    ByteBuffer.wrap(b).put((byte)0xac).put((byte)0x52).put((byte)1).putInt(stamp).putInt(seq).putShort((short)3);
    b[13]=1; b[15]=20; b[17]=3; b[19]=16; b[21]=2; b[22]=1; b[24]=(byte)frame;
    return b;
  }
  private static byte[] end(int stamp, int seq) {
    return ByteBuffer.allocate(11).put((byte)0xac).put((byte)0x54).put((byte)1).putInt(stamp).putInt(seq).array();
  }
  static void check(boolean x) { if (!x) throw new AssertionError(); }
  public static void main(String[] args) {
    LiveRingPackets take = new LiveRingPackets(STAMP*1000L);
    List<byte[]> frames = new ArrayList<>();
    check(!take.packet(packet(STAMP-90,1,1),frames::add));
    check(!take.packet(packet(STAMP,2,1),frames::add));
    check(take.packet(packet(STAMP,1,1),frames::add));
    check(take.packet(packet(STAMP,3,3),frames::add) && frames.size()==1);
    check(!take.packet(packet(STAMP,1,1),frames::add));
    take.receiveEnd(end(STAMP,3));
    check(take.completedFrames() == null);
    check(take.packet(packet(STAMP,2,2),frames::add) && frames.size()==3);
    check(Arrays.equals(frames.get(1),new byte[]{2,0,0}) && frames.get(2)[0]==3);
    check(take.completedFrames().size()==3);
    try { take.receiveEnd(end(STAMP,2)); throw new AssertionError(); } catch (IllegalArgumentException expected) {}
    try { take.packet(packet(STAMP,4,4),frames::add); throw new AssertionError(); } catch (IllegalArgumentException expected) {}
    try { take.packet(packet(STAMP,2,9),frames::add); throw new AssertionError(); } catch (IllegalArgumentException expected) {}
    LiveRingPackets rtc = new LiveRingPackets(STAMP*1000L);
    check(!rtc.packet(packet(STAMP-120,1,4),frames::add));
    rtc.witnessedRingTime = STAMP-120;
    check(rtc.packet(packet(STAMP-120,1,4),frames::add));
    LiveRingPackets early = new LiveRingPackets(STAMP*1000L);
    early.receiveEnd(end(STAMP,1));
    check(early.completedFrames() == null && !early.packet(packet(STAMP,2,2),frames::add));
    check(early.packet(packet(STAMP,1,1),frames::add) && early.completedFrames().size() == 1);
    LiveRingPackets unmatched = new LiveRingPackets(STAMP*1000L);
    unmatched.receiveEnd(end(STAMP-1,1));
    check(unmatched.packet(packet(STAMP,1,1),frames::add) && unmatched.completedFrames() == null);
    unmatched.receiveEnd(end(STAMP-1,1));
    check(unmatched.completedFrames() == null);
    System.out.println("Live ring packet freshness, duplicates, reordering and completion passed.");
  }
}
