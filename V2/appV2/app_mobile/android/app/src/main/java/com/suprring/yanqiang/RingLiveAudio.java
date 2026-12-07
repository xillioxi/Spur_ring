package com.suprring.yanqiang;

import android.os.Handler;
import android.os.HandlerThread;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothGattCharacteristic;
import com.eiot.aizo.base.AizoBeConfig;
import com.eiot.aizo.ble.lib.BleDevice;
import android.util.Base64;
import com.eiot.aizo.commend.AizoBtCommend;
import com.eiot.aizo.commend.callback.OnDeviceOtherHexListener;
import com.eiot.ringsdk.ServiceSdkCommandV2;
import com.eiot.ringsdk.be.BtHelper;
import com.eiot.ringsdk.util.opusogg.OpusOggFileEncapUtil;
import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.WritableMap;
import java.io.IOException;
import java.lang.reflect.Field;
import java.nio.ByteBuffer;
import java.util.List;
import java.util.UUID;

final class RingLiveAudio {
  interface Host {
    void emit(WritableMap event);
    WritableMap save(long timestamp, byte[] digest, byte[] ogg) throws IOException;
    boolean canQuery();
  }
  private static final byte[] QUERY = {(byte)0xac,0x51,1,1,-1,-1,-1,-1,0,0,0,1};
  private static final int MAX_QUERIES = 4;
  private static final Field SDK_LINK = findSdkLink();
  private final Host host;
  private final HandlerThread thread = new HandlerThread("Spur-ring-live-audio");
  private final Handler worker;
  private boolean enabled, online;
  private String authenticatedAddress;
  private boolean requestedTouches, externalTouchReports;
  private AizoBtCommend connection;
  private OnDeviceOtherHexListener previous, listener;
  private Take current;
  private int lastState;
  private volatile long completed;
  private volatile boolean receiving;
  private volatile boolean awaitingFirstPacket;

  private static final class Take {
    final String id = UUID.randomUUID().toString();
    final long startedAt = System.currentTimeMillis();
    final LiveRingPackets packets = new LiveRingPackets(startedAt);
    boolean announced, stopped, recordingState, decoded, decoderFailed, emptyQueue, stalePacket, writeFailed;
    int queries;
    boolean dedicatedChannel, gotQueueReply;
    long lastQueryMs;
    long touchedAt, ringTouchTime;
    RingOpusDecoder decoder;
    Runnable deadline;
    Runnable query;
  }
  RingLiveAudio(Host host) {
    this.host = host; thread.start(); worker = new Handler(thread.getLooper());
  }
  synchronized void enabled(boolean value) { enabled = value; attach(); }
  synchronized boolean isEnabled() { return enabled; }
  synchronized void connection(String address) {
    if (address == null) { requestedTouches = false; externalTouchReports = false; }
    authenticatedAddress = address;
    online = address != null; lastState = 0; completed = 0; attach();
  }
  private static Field findSdkLink() {
    // The pinned server SDK's connect(), mac() and requestHex() use this field.
    // getCurrentBtCommend() reads a separate map that 2.2.6 never populates.
    try {
      Field field = BtHelper.class.getDeclaredField("aizoBtCommend");
      if (field.getType() != AizoBtCommend.class) return null;
      field.setAccessible(true);
      return field;
    } catch (ReflectiveOperationException | SecurityException unavailable) { return null; }
  }
  static AizoBtCommend authenticatedLink(String address) {
    if (address == null) return null;
    try {
      AizoBtCommend link = SDK_LINK == null ? BtHelper.INSTANCE.getCurrentBtCommend()
          : (AizoBtCommend) SDK_LINK.get(null);
      return link != null && address.equalsIgnoreCase(link.getMac()) ? link : null;
    } catch (ReflectiveOperationException | RuntimeException unavailable) { return null; }
  }
  private void detachListener() {
    if (connection != null && connection.getOtherHexLis() == listener) connection.setOtherHexLis(previous);
    connection = null; previous = null; listener = null;
  }
  synchronized void externalTouchReports(boolean value) {
    externalTouchReports = value;
    requestedTouches = false;
  }
  private void attach() {
    if (online && !externalTouchReports && requestedTouches != enabled) {
      try {
        // Some firmware sends physical record/release only after gesture reports are armed.
        ServiceSdkCommandV2.INSTANCE.setTouchEventReportSwitch(enabled ? 1 : 0, result -> {});
        requestedTouches = enabled;
      } catch (RuntimeException ignored) { /* Working-state and stored-file callbacks remain active. */ }
    }
    if (!enabled || !online) {
      if (current != null) terminate(current, "Live ring audio stopped.");
      detachListener();
      return;
    }
    AizoBtCommend link = authenticatedLink(authenticatedAddress);
    if (link != connection) detachListener();
    if (link == null || (link == connection && link.getOtherHexLis() == listener)) return;
    // The vendor's authenticated, reassembled application payload is available here.
    // Always preserve its normal dispatcher; never replace an absent dispatcher.
    OnDeviceOtherHexListener delegate = link.getOtherHexLis();
    if (delegate == null) return;
    connection = link; previous = delegate;
    listener = packet -> {
      delegate.sendHex(packet);
      if (packet != null && packet.length >= 7 && packet[0] == (byte)0xac && (packet[1] == 0x52 || packet[1] == 0x54)) {
        synchronized (RingLiveAudio.this) {
          Take t = current;
          if (t != null && connection == link) {
            byte[] copy = packet.clone();
            worker.post(() -> consume(t,copy));
          }
        }
      }
    };
    link.setOtherHexLis(listener);
  }
  synchronized String state(int function, int state) {
    if (!enabled || !online || function != 1) return null;
    if (state == 2) {
      if (lastState != 2) physicalStart();
      if (current != null) { current.recordingState = true; confirmTouchClock(current); }
    } else if (state == 4 || (state == 1 && current != null && current.recordingState)) {
      stop();
    } else if (state == 1 && lastState != 1 && current == null) {
      // On some firmware state 1 starts a live take. Confirm with a fresh AC52 before showing UI.
      start(true);
    }
    lastState = state;
    return current == null ? null : current.id;
  }
  synchronized String touch(int event, long ringTime) {
    if (!enabled || !online) return null;
    if (event == 0x0103) {
      physicalStart();
      if (current != null) {
        current.touchedAt = System.currentTimeMillis();
        current.ringTouchTime = ringTime >= 946684800000L ? ringTime / 1000 : ringTime;
        confirmTouchClock(current);
      }
    } else if (event == 0x0106) stop();
    else return null;
    return current == null ? null : current.id;
  }
  private void physicalStart() {
    if (current == null || current.stopped || (!current.announced && System.currentTimeMillis() - current.startedAt > 2500)) start(false);
    else if (!current.announced) {
      awaitingFirstPacket = true;
      announce(current);
      // An idle-state probe may have been ignored before the microphone opened.
      if (current.queries > 0 && current.packets.timestamp == 0) {
        long sinceQuery = System.nanoTime() / 1_000_000L - current.lastQueryMs;
        scheduleQuery(current, current.emptyQueue ? 0 : Math.max(0, 700 - sinceQuery));
      }
      deadline(current,15000);
    }
  }
  private void confirmTouchClock(Take t) {
    if (t.recordingState && t.ringTouchTime >= 946684800L && t.ringTouchTime <= 4102444800L &&
        Math.abs(t.touchedAt - t.startedAt) <= 3000 && Math.abs(System.currentTimeMillis() - t.startedAt) <= 3000)
      t.packets.witnessedRingTime = t.ringTouchTime;
  }
  private void start(boolean probe) {
    if (current != null) terminate(current,"Another ring recording started.");
    Take t = current = new Take();
    if (!probe) { awaitingFirstPacket = true; announce(t); }
    scheduleQuery(t, 0);
    deadline(t,probe ? 4000 : 15_000);
  }
  private void scheduleQuery(Take t, long delayMs) {
    if (t.query != null) worker.removeCallbacks(t.query);
    t.query = () -> {
      synchronized (RingLiveAudio.this) {
        if (current != t || !enabled || !online || t.packets.timestamp != 0 || t.queries >= MAX_QUERIES) return;
        attach();
        if (connection == null || !host.canQuery()) {
          worker.postDelayed(t.query, 100);
          return;
        }
        try {
          // AA11 comes from the SDK's main-thread dispatcher. Its GATT writer
          // silently discards commands on that thread, so all raw writes run here.
          // A usable GATT write characteristic can still get no application reply.
          // Try the regular command route on silence, then keep the first route that responds.
          if (t.queries == 0) t.dedicatedChannel = hasDedicatedFileChannel(connection);
          else if (!t.gotQueueReply && hasDedicatedFileChannel(connection)) t.dedicatedChannel = !t.dedicatedChannel;
          t.queries++;
          t.lastQueryMs = System.nanoTime() / 1_000_000L;
          t.writeFailed = false;
          write(t, QUERY.clone());
        } catch (RuntimeException failed) { t.writeFailed = true; }
        if (t.announced && t.queries < MAX_QUERIES)
          scheduleQuery(t, t.queries == 1 ? 750 : 1500);
      }
    };
    worker.postDelayed(t.query, delayMs);
  }

  private static boolean hasDedicatedFileChannel(AizoBtCommend link) {
    // The pinned AIZO AAR exposes its existing GATT via a Kotlin synthetic
    // accessor. Reuse that connection and never open another GATT client.
    try {
      BleDevice device = (BleDevice) AizoBtCommend.class.getMethod("access$getBleDe", AizoBtCommend.class).invoke(null, link);
      BluetoothGatt gatt = device.getBluetoothGatt();
      if (gatt == null) return false;
      AizoBeConfig config = AizoBeConfig.INSTANCE;
      BluetoothGattService service = gatt.getService(config.getBLE_SERVICE_UUID());
      BluetoothGattCharacteristic channel = service == null ? null : service.getCharacteristic(config.getHEX_WRITE_ECG());
      return channel != null && (channel.getProperties() &
          (BluetoothGattCharacteristic.PROPERTY_WRITE | BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE)) != 0;
    } catch (ReflectiveOperationException | RuntimeException unavailable) {
      return false;
    }
  }
  private void write(Take t, byte[] data) {
    if (t.dedicatedChannel) connection.requestHex(data, connection.getHEX_WRITE_STR_ECG());
    else connection.requestHex(data);
  }
  boolean receiving() { return receiving || awaitingFirstPacket; }
  private void announce(Take t) {
    if (t.announced) return;
    t.announced = true; host.emit(event(t,"start"));
  }
  private void stop() {
    if (current == null || current.stopped) return;
    // The microphone can close before its first AC52 reaches Android. Keep the radio
    // reserved for the bounded drain so stored-file sync cannot preempt that response.
    current.stopped = true; deadline(current,5000);
  }
  private void deadline(Take t, long delay) {
    if (t.deadline != null) worker.removeCallbacks(t.deadline);
    t.deadline = () -> {
      synchronized (RingLiveAudio.this) {
        if (current == t) unavailable(t);
      }
    };
    worker.postDelayed(t.deadline,delay);
  }
  private void unavailable(Take t) {
    if (t.stopped && t.packets.timestamp != 0) {
      // A physical release alone cannot verify a missing tail. The matched stored file
      // can finish this take even on firmware that does not deliver a usable AC54.
      end(t,false,null,"awaiting_saved_recording");
    } else if (connection == null) terminate(t,"no_audio_link","The ring is connected but its audio channel is unavailable.");
    else if (t.writeFailed) terminate(t,"request_failed","The live audio request could not be sent.");
    else if (t.queries == 0) terminate(t,"radio_busy","The ring was busy syncing another recording.");
    else if (t.decoded || t.packets.timestamp != 0) terminate(t,"stream_interrupted","The ring audio stream was interrupted.");
    else if (t.emptyQueue) terminate(t,"queue_empty","The ring reported an empty live audio queue.");
    else if (t.stalePacket) terminate(t,"unmatched_audio","The ring returned audio that could not be matched to this press.");
    else terminate(t,"no_stream_reply","The ring did not answer the live audio request.");
  }
  private WritableMap event(Take t, String phase) {
    WritableMap body = Arguments.createMap();
    body.putString("sessionId",t.id); body.putDouble("startedAt",t.startedAt); body.putString("phase",phase);
    return body;
  }
  private void consume(Take t, byte[] packet) {
    synchronized (this) { if (current != t) return; }
    try {
      if (packet[1] == 0x52) {
        if (LiveRingPackets.u32(packet,3) == completed) return;
        boolean added = t.packets.packet(packet, frame -> {
          synchronized (this) { if (current != t) return; receiving = true; announce(t); }
          if (t.decoderFailed) return;
          try {
            if (t.decoder == null) t.decoder = new RingOpusDecoder(t.packets.channels,t.packets.duration,pcm -> {
              synchronized (this) {
                if (current != t) return;
                t.decoded = true;
                WritableMap b = event(t,"pcm");
                b.putString("pcmBase64",Base64.encodeToString(pcm,Base64.NO_WRAP)); b.putInt("sampleRate",16000); host.emit(b);
              }
            });
            t.decoder.decode(frame);
          } catch (Exception e) { t.decoderFailed = true; closeDecoder(t); }
        });
        synchronized (this) {
          if (current != t) return;
          if (added) {
            if (t.query != null) worker.removeCallbacks(t.query);
            deadline(t,t.stopped ? 5000 : 15_000);
          } else if (t.packets.timestamp == 0) t.stalePacket = true;
        }
      } else {
        if (packet.length == 11 && packet[2] == 1 && LiveRingPackets.u32(packet,3) == 0xffffffffL &&
            LiveRingPackets.u32(packet,7) == 0) {
          synchronized (this) {
            if (current == t && t.queries > 0 && t.packets.timestamp == 0) {
              t.emptyQueue = true;
              t.gotQueueReply = true;
              // Some rings signal the press before the microphone queue opens.
              if (t.announced && t.queries < MAX_QUERIES)
                scheduleQuery(t, t.queries == 1 ? 300 : 1200);
            }
          }
          return;
        }
        t.packets.receiveEnd(packet);
      }
      List<byte[]> frames = t.packets.completedFrames();
      if (frames == null) return;
      if (t.decoder != null) {
        try { t.decoder.finish(); } catch (RuntimeException e) { t.decoderFailed = true; }
        closeDecoder(t);
      }
      boolean pcmComplete = t.decoded && !t.decoderFailed;
      synchronized (this) {
        if (current != t) return;
        if (pcmComplete) host.emit(event(t,"pcm_end"));
      }
      WritableMap file;
      try {
        byte[] ogg = OpusOggFileEncapUtil.INSTANCE.createOggFileWithCRC(frames,48000,t.packets.duration,t.packets.channels);
        if (ogg == null || ogg.length == 0) throw new IOException("Empty ring recording");
        java.security.MessageDigest digest = java.security.MessageDigest.getInstance("SHA-256");
        for (byte[] frame : frames) digest.update(frame);
        file = host.save(t.packets.timestamp,digest.digest(),ogg);
        if (file == null) throw new IOException("No saved ring recording");
      } catch (Exception failedToSave) {
        synchronized (this) { if (current == t) end(t,pcmComplete,null,"archive_failed"); }
        return;
      }
      synchronized (this) {
        if (current != t) return;
        // Only acknowledge the ring after confirming contiguous packets and atomic local save.
        byte[] ack = ByteBuffer.allocate(8).put((byte)0xac).put((byte)0x55).put((byte)1)
            .putInt((int)t.packets.timestamp).put((byte)1).array();
        try { write(t,ack); } catch (RuntimeException ignored) { /* File is already safe locally. */ }
        end(t,pcmComplete,file,null);
      }
    } catch (Exception e) {
      synchronized (this) {
        if (current == t) terminate(t,"invalid_audio_packet","The ring sent invalid audio data. Waiting for the saved recording.");
      }
    }
  }
  private void end(Take t, boolean pcmComplete, WritableMap file, String reason) {
    WritableMap result = event(t,"end");
    result.putBoolean("pcmComplete",pcmComplete);
    if (file != null) result.putMap("file",file);
    if (reason != null) result.putString("reasonCode",reason);
    clear(t);
    host.emit(result);
  }
  private void clear(Take t) {
    // Unacknowledged audio may still be first in the ring's queue on the next press.
    if (online && t.packets.timestamp != 0) completed = t.packets.timestamp;
    current = null; receiving = false; awaitingFirstPacket = false;
    if (t.query != null) worker.removeCallbacks(t.query);
    if (t.deadline != null) worker.removeCallbacks(t.deadline);
    worker.post(() -> closeDecoder(t));
  }
  private void terminate(Take t, String message) {
    terminate(t,"interrupted",message);
  }
  private void terminate(Take t, String reason, String message) {
    clear(t);
    if (t.announced) {
      WritableMap b = event(t,"error"); b.putString("message",message); b.putString("reasonCode",reason); host.emit(b);
    }
  }
  private static void closeDecoder(Take t) {
    if (t.decoder != null) {
      try { t.decoder.close(); } catch (RuntimeException ignored) { /* Codec is already unusable. */ }
      finally { t.decoder = null; }
    }
  }
  synchronized void close() { enabled = false; attach(); thread.quitSafely(); }
}
