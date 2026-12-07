package com.suprring.yanqiang;

import java.io.IOException;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.List;

/** Run with the installed APK's class loader in an isolated Android test process. No radio is opened. */
public final class RingReleaseTest {
  private static byte[] audio(int stamp, int seq) {
    int frames = 10;
    byte[] data = new byte[24 + frames * 3];
    ByteBuffer b = ByteBuffer.wrap(data);
    b.put((byte)0xac).put((byte)0x52).put((byte)1).putInt(stamp).putInt(seq).putShort((short)(frames * 3));
    data[13] = 1; data[15] = 20; data[17] = 3; data[19] = 16; data[21] = 2; data[22] = 1;
    b.position(24);
    for (int i = 0; i < frames; i++) b.put((byte)0xf8).put((byte)0xff).put((byte)0xfe); // 20 ms Opus silence
    return data;
  }

  private static byte[] marker(int stamp, int count) {
    return ByteBuffer.allocate(11).put((byte)0xac).put((byte)0x54).put((byte)1).putInt(stamp).putInt(count).array();
  }

  private static Method method(Class<?> type, String name, Class<?>... parameters) throws Exception {
    Method result = type.getDeclaredMethod(name, parameters);
    result.setAccessible(true);
    return result;
  }

  private static void check(boolean value, String message) {
    if (!value) throw new AssertionError(message);
  }

  private static final class Session implements AutoCloseable {
    final List<String> phases = new ArrayList<>();
    final Class<?> stream;
    final Object receiver, take;
    final Method consume;
    final int stamp;
    String reason;
    boolean pcmComplete, hasFile;
    int saves;

    Session(ClassLoader loader, boolean failSave) throws Exception {
      stream = loader.loadClass("com.suprring.yanqiang.RingLiveAudio");
      Class<?> host = loader.loadClass(stream.getName() + "$Host");
      Class<?> map = loader.loadClass("com.facebook.react.bridge.ReadableMap");
      Method string = map.getMethod("getString", String.class);
      Method has = map.getMethod("hasKey", String.class);
      Method bool = map.getMethod("getBoolean", String.class);
      Method createMap = loader.loadClass("com.facebook.react.bridge.Arguments").getMethod("createMap");
      Object observer = Proxy.newProxyInstance(loader, new Class<?>[]{host}, (proxy, call, args) -> {
        switch (call.getName()) {
          case "canQuery": return false;
          case "save":
            saves++;
            check(((byte[])args[2]).length > 0, "Missing encoded Ogg");
            if (failSave) throw new IOException("Simulated storage failure");
            return createMap.invoke(null);
          case "emit":
            Object event = args[0];
            String phase = (String) string.invoke(event,"phase");
            phases.add(phase);
            if ("end".equals(phase) || "error".equals(phase)) {
              reason = (boolean)has.invoke(event,"reasonCode") ? (String)string.invoke(event,"reasonCode") : null;
              hasFile = (boolean)has.invoke(event,"file");
              pcmComplete = (boolean)has.invoke(event,"pcmComplete") && (boolean)bool.invoke(event,"pcmComplete");
            }
            return null;
          default: throw new AssertionError(call.getName());
        }
      });
      Constructor<?> constructor = stream.getDeclaredConstructor(host);
      constructor.setAccessible(true);
      receiver = constructor.newInstance(observer);
      method(stream,"start", boolean.class).invoke(receiver,false);
      Field current = stream.getDeclaredField("current");
      current.setAccessible(true);
      take = current.get(receiver);
      Field started = take.getClass().getDeclaredField("startedAt");
      started.setAccessible(true);
      stamp = (int)(started.getLong(take) / 1000);
      consume = method(stream,"consume",take.getClass(),byte[].class);
    }
    void release() throws Exception { method(stream,"stop").invoke(receiver); }
    void send(byte[] packet) throws Exception { consume.invoke(receiver,take,packet); }
    void timeout() throws Exception { method(stream,"unavailable",take.getClass()).invoke(receiver,take); }
    boolean reserved() throws Exception { return (boolean) method(stream,"receiving").invoke(receiver); }
    public void close() throws Exception { method(stream,"close").invoke(receiver); }
  }

  public static void run(ClassLoader loader) throws Exception {
    try (Session test = new Session(loader,true)) {
      test.release();
      check(test.reserved(), "Quick release gave up the radio before the first audio packet");
      test.send(audio(test.stamp,1));
      test.send(marker(test.stamp,2));
      check(!test.phases.contains("pcm_end") && !test.phases.contains("error") && test.saves == 0,
          "Early end marker discarded or committed audio while its tail was outstanding");
      test.send(audio(test.stamp,2));
      check(test.phases.contains("pcm") && test.phases.contains("pcm_end") && !test.phases.contains("error") &&
          test.phases.get(test.phases.size()-1).equals("end") && test.saves == 1 && !test.hasFile &&
          test.pcmComplete && "archive_failed".equals(test.reason) && !test.reserved(),
          "Archive failure lost a complete live take: " + test.phases + ", " + test.reason);
      test.send(marker(test.stamp,2));
      check(test.saves == 1, "Duplicate end saved the take twice");
    }
    try (Session test = new Session(loader,false)) {
      test.send(marker(test.stamp,1));
      test.send(audio(test.stamp-30,1));
      check(test.phases.size() == 1 && test.saves == 0, "Stale audio closed a fresh end marker");
      test.send(audio(test.stamp,1));
      check(test.pcmComplete && test.hasFile && test.saves == 1, "Fresh complete take did not save");
    }
    try (Session test = new Session(loader,false)) {
      test.send(audio(test.stamp,1));
      test.send(audio(test.stamp,3));
      test.send(marker(test.stamp,3));
      test.release();
      test.timeout();
      check(!test.pcmComplete && !test.hasFile && test.saves == 0 && !test.phases.contains("error") &&
          !test.phases.contains("pcm_end") && "awaiting_saved_recording".equals(test.reason) && !test.reserved(),
          "An unfilled gap should await the saved recording: " + test.phases + ", " + test.reason);
    }
    try (Session test = new Session(loader,false)) {
      test.send(audio(test.stamp,1));
      test.release();
      test.timeout();
      check(!test.pcmComplete && !test.hasFile && test.saves == 0 && !test.phases.contains("pcm_end") &&
          "awaiting_saved_recording".equals(test.reason), "Release without a marker finalized an unverified tail");
    }
  }
}
