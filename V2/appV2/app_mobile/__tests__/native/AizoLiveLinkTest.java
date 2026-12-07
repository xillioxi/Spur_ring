package com.suprring.yanqiang;

import android.bluetooth.BluetoothDevice;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.Map;

/** Runs in an isolated Android test process against the vendor classes in the installed APK. */
public final class AizoLiveLinkTest {
  public static void run(ClassLoader loader) throws Exception {
    String address = "02:AA:00:00:00:01";
    Class<?> helper = Class.forName("com.eiot.ringsdk.be.BtHelper", true, loader);
    Class<?> command = Class.forName("com.eiot.aizo.commend.AizoBtCommend", true, loader);
    Field active = helper.getDeclaredField("aizoBtCommend");
    Field lookupMap = helper.getDeclaredField("mapAizoBtCommend");
    active.setAccessible(true);
    lookupMap.setAccessible(true);
    if (active.get(null) != null || !((Map<?, ?>) lookupMap.get(null)).isEmpty())
      throw new IllegalStateException("This check requires an isolated process without any paired ring");
    Object testLink = command.getConstructor(String.class, BluetoothDevice.class, int.class, boolean.class,
        int.class, String.class, boolean.class, boolean.class, String.class)
        .newInstance(address, null, 1, false, 15, "TEST", false, false, "");
    Class<?> stream = Class.forName("com.suprring.yanqiang.RingLiveAudio", true, loader);
    Method find = stream.getDeclaredMethod("authenticatedLink", String.class);
    find.setAccessible(true);
    try {
      active.set(null, testLink);
      if (find.invoke(null, "02:aa:00:00:00:01") != testLink ||
          find.invoke(null, "02:AA:00:00:00:02") != null)
        throw new AssertionError("Recorder did not select the authenticated SDK connection");
    } finally {
      active.set(null, null);
    }
    if (find.invoke(null, address) != null) throw new AssertionError("A disconnected link was retained");
  }
}
