package com.suprring.yanqiang;

public class RingTransferRecoveryTest {
  public static void main(String[] args) {
    RingTransferRecovery transfer = new RingTransferRecovery(false, 0);
    check(!transfer.shouldResume(1, 1), "ordinary success");
    check(!transfer.shouldResume(2, 1), "ordinary failure");
    check(!transfer.shouldResume(7, -1), "absent file");
    check(!transfer.shouldResume(7, 2), "another file type");
    check(transfer.shouldResume(7, 1), "unfinished Opus transfer");
    check(!transfer.shouldResume(7, 1), "duplicate resume request");
    check(!new RingTransferRecovery(true, 0).shouldResume(7, 1), "already in resume mode");
    check(!transfer.advanced(0, 0, 0, 0, 100), "SDK empty cache check");
    check(transfer.advanced(123, 1, 2, 1, 200), "first real packet");
    check(!transfer.advanced(0, 0, 0, 0, 29_000), "empty end/cache does not refresh silence clock");
    check(transfer.remaining(30_200) == 0, "30 seconds of silence");
    check(transfer.resumeIfStalled(30_200), "resume cached audio once");
    check(!transfer.advanced(123, 1, 2, 1, 50_000), "repeated rounded percentage");
    check(!transfer.advanced(123, 1, 2, 0, 55_000), "out of order");
    check(!transfer.advanced(9, 1, 2, 1, 56_000), "different timestamp cannot replace current file");
    check(transfer.remaining(60_200) == 0 && !transfer.resumeIfStalled(60_200),
        "retry identical callbacks cannot extend the deadline");
    check(transfer.matchesResume(123) && !transfer.matchesResume(321), "only witnessed resumed file can get fresh receipt");

    RingTransferRecovery slow = new RingTransferRecovery(false, 0);
    for (int sample = 0; sample < 25; sample++) {
      slow.advanced(321, 1, 2, 1 + sample / 5, sample * 20_000L);
      check(slow.remaining(sample * 20_000L + 19_999) > 0, "healthy slow transfer runs beyond 3 minutes");
    }
    check(slow.advanced(321, 1, 2, 100, 500_000), "file complete");
    slow.received(321, 500_100);
    check(slow.advanced(321, 2, 2, 0, 501_000), "next file can share hardware timestamp");
    check(!slow.advanced(321, 1, 2, 100, 520_000), "late previous file must not refresh timeout");
    slow.finishing(522_000);
    slow.finishing(650_000);
    check(slow.remaining(702_000) == 0 && !slow.resumeIfStalled(702_000), "never resume while saving; repeated finish cannot extend");
    RingTransferRecovery plateau = new RingTransferRecovery(false, 0);
    for (int i = 0; i < 19; i++) plateau.advanced(42, 1, 1, 1, i * 10_000L);
    check(plateau.remaining(180_000) == 0 && plateau.resumeIfStalled(180_000), "duplicate callbacks cannot keep 1% alive");
    check(plateau.advanced(42, 1, 1, 2, 181_000), "real progress resumes the transfer");
    check(plateau.remaining(211_000) == 0 && !plateau.resumeIfStalled(211_000), "second stall terminates");
    RingTransferRecovery waiting = new RingTransferRecovery(false, 0);
    check(waiting.remaining(30_000) == 0 && !waiting.resumeIfStalled(30_000), "never issue fresh BLE request for silent startup");
  }

  private static void check(boolean ok, String scenario) {
    if (!ok) throw new AssertionError(scenario);
  }
}
