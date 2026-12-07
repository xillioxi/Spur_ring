package com.suprring.yanqiang;

import android.app.Application;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothManager;
import android.bluetooth.le.BluetoothLeScanner;
import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import com.eiot.aizo.sdk.callback.AizoDeviceConnectCallback;
import com.eiot.aizo.commend.callback.OnBtAuthListener;
import com.eiot.ringsdk.be.BtHelper;
import com.eiot.ringsdk.Constant;
import com.eiot.ringsdk.ServiceSdkCommandV2;
import com.eiot.ringsdk.bean.ExBluetoothDevice;
import com.eiot.ringsdk.bean.FileUploadStateBean;
import com.eiot.ringsdk.bean.OpusFileBean;
import com.eiot.ringsdk.bean.SmartTouchEventModel;
import com.eiot.ringsdk.bean.VoiceRecordResultBean;
import com.eiot.ringsdk.bean.callback.DeviceStorageCallbackBean;
import com.eiot.ringsdk.bean.device.DeviceStorageState;
import com.eiot.ringsdk.bean.device.DeviceWorkingState;
import com.eiot.ringsdk.bean.devicesetting.VoiceRecordParam;
import com.eiot.ringsdk.bean.devicesetting.VoiceRecordSettingResult;
import com.eiot.ringsdk.callback.BCallback;
import com.eiot.ringsdk.callback.DeviceStorageStateCallback;
import com.eiot.ringsdk.callback.DeviceWorkingStateCallback;
import com.eiot.ringsdk.callback.OggFileCallback;
import com.eiot.ringsdk.callback.OnBluetoothSearchListener;
import com.eiot.ringsdk.callback.ICallback;
import com.eiot.ringsdk.callback.SmartTouchEventCallback;
import com.eiot.ringsdk.callback.VoiceRecordCallback;
import com.eiot.ringsdk.callback.VoiceRecordParamCallback;
import com.eiot.ringsdk.callback.VoiceRecordSettingCallback;
import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.modules.core.DeviceEventManagerModule;
import com.suprring.BuildConfig;
import com.tencent.mmkv.MMKV;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

public class YanqiangVoiceModule extends ReactContextBaseJavaModule {
  private static final String TAG = "YanqiangVoiceModule";
  private static final String AIZO_GATT_SERVICE_UUID = "0000fe02-0000-1000-8000-00805f9b34fb";
  private static final int VOICE_FILE_FUNCTION = 1;
  private static final String RECORDING_DIR = "voice-recordings";
  private static final long CONNECT_AFTER_SCAN_DELAY_MS = 800L;
  private static final long STORAGE_CHECK_INTERVAL_MS = 120_000L;
  private final Handler audioHandler = new Handler(Looper.getMainLooper());
  private volatile boolean ringReady;
  private volatile boolean phoneMicSource;
  private final PhoneRingAudio phoneMic = new PhoneRingAudio(getReactApplicationContext(), event -> {
    if ("start".equals(event.getString("phase")))
      com.suprring.assistant.TranscriptOverlay.listening(getReactApplicationContext(), event.getString("sessionId"), "Listening with phone microphone…");
    sendEvent("yanqiangLiveAudio", event);
  });
  private final RingLiveAudio liveAudio = new RingLiveAudio(new RingLiveAudio.Host() {
    public boolean canQuery() { return ringReady && !storedTransferUsingRadio; }
    public void emit(WritableMap body) {
      if ("start".equals(body.getString("phase")))
        com.suprring.assistant.TranscriptOverlay.listening(getReactApplicationContext(), body.getString("sessionId"),
            "Waiting for ring audio…", (long) body.getDouble("startedAt"));
      sendEvent("yanqiangLiveAudio", body);
    }
    public WritableMap save(long timestamp, byte[] digest, byte[] ogg) throws IOException {
      return saveLiveOgg(timestamp, digest, ogg);
    }
  });
  private final Runnable checkStorage = this::checkPendingRecordings;
  private volatile java.util.function.BiConsumer<String, String> failRecordingTransfer;

  private boolean sdkInitialized = false;
  private volatile boolean syncInProgress = false;
  private volatile boolean storedTransferUsingRadio;
  private volatile int currentWorkingState = -1;
  private volatile long syncGeneration = 0L;
  private final RingHealthReader healthReader = new RingHealthReader();
  private final AtomicInteger healthSession = new AtomicInteger();
  private int listenerCount = 0;
  private android.media.MediaPlayer recordingPlayer;

  private PowerManager.WakeLock holdCpu(String reason, long timeoutMs) {
    PowerManager pm = (PowerManager) getReactApplicationContext().getSystemService(Context.POWER_SERVICE);
    PowerManager.WakeLock lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Spur:" + reason);
    lock.setReferenceCounted(false);
    lock.acquire(timeoutMs);
    return lock;
  }

  private static void release(PowerManager.WakeLock lock) {
    if (lock != null && lock.isHeld()) lock.release();
  }

  // React Native frame timers pause with the Activity. The connected-device service and
  // a native Handler deliver this callback even when the dashboard is off screen.
  @ReactMethod
  public void waitForRecordingSync(double delayMs, Promise promise) {
    long delay = Math.max(0L, Math.min(120_000L, (long) delayMs));
    PowerManager.WakeLock settle = delay <= 1500 && ringReady ? holdCpu("ring-settle", delay + 5000) : null;
    audioHandler.postDelayed(new Runnable() {
      @Override public void run() {
        // AC21 and AC51 share the ring's transfer channel. Let a confirmed live take finish first.
        if (liveAudio.receiving()) { audioHandler.postDelayed(this, 250); return; }
        promise.resolve(null);
        if (settle != null) audioHandler.postDelayed(() -> release(settle), 2000);
      }
    }, delay);
  }

  @ReactMethod
  public void listSavedRingRecordings(Promise promise) {
    try { promise.resolve(listLocalRecordingFiles()); }
    catch (RuntimeException e) { promise.reject("YANQIANG_LOCAL_RECORDINGS", e); }
  }

  // Recover files when firmware misses the recording-finished notification. Only request
  // a transfer when the ring reports pending files, and never interrupt a recording.
  private void checkPendingRecordings() {
    if (!ringReady) return;
    final int session = healthSession.get();
    audioHandler.removeCallbacks(checkStorage);
    audioHandler.postDelayed(checkStorage, STORAGE_CHECK_INTERVAL_MS);
    if (syncInProgress || !canReadRecordings()) return;
    try {
      ServiceSdkCommandV2.INSTANCE.getDeviceStorageState(VOICE_FILE_FUNCTION, result -> {
        DeviceStorageState data = result.getData();
        if (session == healthSession.get() && ringReady && !syncInProgress && canReadRecordings()
            && data != null && data.getDataNumber() > 0) {
          WritableMap body = Arguments.createMap();
          PairingAttempt attempt = activePairing;
          if (attempt == null) return;
          body.putString("macAddress", attempt.address);
          sendEvent("yanqiangVoicePendingRecordings", body);
        }
      });
    } catch (RuntimeException e) { Log.w(TAG, "Recording storage check failed", e); }
  }

  private boolean canReadRecordings() {
    int state = currentWorkingState;
    return state == -1 || state == 1 || state == 4;
  }

  @ReactMethod
  public void playRecording(String uri, Promise promise) {
    try {
      File file = new File(android.net.Uri.parse(uri).getPath());
      File allowed = new File(getReactApplicationContext().getFilesDir(), RECORDING_DIR);
      if (!file.getCanonicalPath().startsWith(allowed.getCanonicalPath() + File.separator)) {
        promise.reject("INVALID_RECORDING", "Not a local ring recording"); return;
      }
      stopRecordingPlayback();
      recordingPlayer = new android.media.MediaPlayer();
      recordingPlayer.setDataSource(file.getAbsolutePath());
      recordingPlayer.setOnCompletionListener(player -> stopRecordingPlayback());
      recordingPlayer.setOnErrorListener((player, what, extra) -> { stopRecordingPlayback(); return true; });
      recordingPlayer.prepare();
      recordingPlayer.start();
      promise.resolve(true);
    } catch (Exception error) { stopRecordingPlayback(); promise.reject("PLAYBACK_FAILED", error); }
  }

  @ReactMethod
  public void stopRecordingPlayback() {
    if (recordingPlayer != null) { recordingPlayer.release(); recordingPlayer = null; }
  }

  private final DeviceWorkingStateCallback workingStateCallback = new DeviceWorkingStateCallback() {
    @Override
    public void onState(@NonNull DeviceWorkingState state) {
      if (state.getFunction() == VOICE_FILE_FUNCTION) currentWorkingState = state.getState();
      WritableMap body = Arguments.createMap();
      String liveSessionId = phoneMicSource
          ? (ringReady && liveAudio.isEnabled() ? phoneMic.state(state.getFunction(), state.getState()) : null)
          : liveAudio.state(state.getFunction(), state.getState());
      if (liveSessionId != null) body.putString("liveSessionId", liveSessionId);
      body.putInt("function", state.getFunction());
      body.putInt("state", state.getState());
      body.putInt("remainingTime", state.getRemainingTime());
      body.putString("status", mapWorkingState(state.getState()));
      sendEvent("yanqiangVoiceStatusUpdate", body);
    }
  };

  private final SmartTouchEventCallback smartTouchEventCallback = new SmartTouchEventCallback() {
    @Override
    public void onSmartTouchEvent(@NonNull List<SmartTouchEventModel> events) {
      for (SmartTouchEventModel event : events) {
        String liveSessionId = phoneMicSource
            ? (ringReady && liveAudio.isEnabled() ? phoneMic.touch(event.getEvent(), event.getTime()) : null)
            : liveAudio.touch(event.getEvent(), event.getTime());
        WritableMap body = Arguments.createMap();
        if (liveSessionId != null) body.putString("liveSessionId", liveSessionId);
        body.putDouble("timestamp", event.getTime());
        body.putInt("event", event.getEvent());
        body.putString("action", mapSmartTouchEvent(event.getEvent()));
        sendEvent("yanqiangSmartTouchEvent", body);
      }
    }
  };

  private volatile PairingAttempt activePairing;

  private final class PairingAttempt implements AizoDeviceConnectCallback, OnBtAuthListener {
    final String address;
    volatile boolean authStarted;
    volatile Integer authResult;

    PairingAttempt(String address) { this.address = address; }

    @Override
    public void authStart() {
      if (activePairing != this) return;
      authStarted = true;
      WritableMap body = Arguments.createMap();
      body.putString("status", "connecting");
      body.putString("macAddress", address);
      sendEvent("yanqiangVoiceConnectionChanged", body);
    }

    @Override
    public void authResult(int result) {
      authStarted = true;
      authResult = result;
    }

    private void addPairingDetails(WritableMap body) {
      body.putBoolean("authStarted", authStarted);
      Integer result = authResult;
      if (result != null) body.putInt("authResult", result);
    }

    @Override
    public void connect() {
      if (activePairing != this) return;
      final int session = healthSession.get();
      // Match the old DreameRing integration: finalize the vendor-side binding before exposing
      // the connection as ready. File transfer commands may fail if this step is skipped.
      ServiceSdkCommandV2.INSTANCE.notifyBoundDevice("DREAME RING", address, new BCallback() {
        @Override
        public void result(boolean success) {
          if (activePairing != PairingAttempt.this || session != healthSession.get()) return;
          healthReader.connection(success ? address : null);
          Log.i(TAG, "notifyBoundDevice result=" + success);
          WritableMap body = Arguments.createMap();
          body.putString("macAddress", address);
          body.putBoolean("vendorReady", success);
          if (success) {
            authStarted = true; // Some SDK versions omit authStart on a previously bound ring.
            if (!ringReady) {
              ringReady = true;
              liveAudio.connection(address);
              audioHandler.postDelayed(checkStorage, STORAGE_CHECK_INTERVAL_MS);
            }
            ServiceSdkCommandV2.INSTANCE.requestConnectionPriority();
            body.putString("status", "connected");
          } else {
            body.putString("status", "error");
            stopRingAudio();
            body.putString("message", "Vendor notifyBoundDevice failed");
          }
          sendEvent("yanqiangVoiceConnectionChanged", body);
        }
      });
    }

    @Override
    public void disconnect() {
      if (activePairing != this) return;
      boolean retry = ringReady && liveAudio.isEnabled() && RingAudioService.retryLostConnection(address);
      boolean awaitingPairingRetry = !ringReady && !authStarted && authResult == null;
      clearHealthConnection(retry || awaitingPairingRetry);
      if (awaitingPairingRetry) {
        // JS retries a bare pre-auth drop once after 1.2 s. Keep the service that was
        // started while visible: Android can reject a fresh service start from another app.
        audioHandler.postDelayed(() -> {
          if (activePairing == this && !ringReady && !authStarted) RingAudioService.end();
        }, 5_000L);
      }
      WritableMap body = Arguments.createMap();
      body.putString("status", "disconnected");
      body.putString("macAddress", address);
      addPairingDetails(body);
      sendEvent("yanqiangVoiceConnectionChanged", body);
    }

    @Override
    public void connectError(@NonNull Throwable throwable, int state) {
      if (activePairing != this) return;
      clearHealthConnection();
      Log.w(TAG, "Vendor connection failed with state=" + state, throwable);
      WritableMap body = Arguments.createMap();
      body.putString("status", "error");
      body.putString("macAddress", address);
      addPairingDetails(body);
      body.putInt("state", state);
      body.putString("message", throwable.getMessage());
      sendEvent("yanqiangVoiceConnectionChanged", body);
    }
  }

  private void detachPairing() {
    PairingAttempt previous = activePairing;
    activePairing = null;
    if (previous != null) {
      ServiceSdkCommandV2.INSTANCE.removeCallback(previous);
      if (BtHelper.INSTANCE.getOnBtAuthListener() == previous) {
        BtHelper.INSTANCE.setOnBtAuthListener(null);
      }
    }
  }

  public YanqiangVoiceModule(ReactApplicationContext reactContext) {
    super(reactContext);
  }

  private void stopRingAudio() { stopRingAudio(false); }

  private synchronized void stopRingAudio(boolean keepForegroundService) {
    java.util.function.BiConsumer<String, String> fail = failRecordingTransfer;
    if (fail != null) fail.accept("YANQIANG_RECORDING_DISCONNECTED", "Ring disconnected. Sync will retry after reconnection.");
    ringReady = false;
    phoneMic.cancel("Ring disconnected. Phone dictation stopped.");
    liveAudio.connection(null);
    currentWorkingState = -1;
    audioHandler.removeCallbacks(checkStorage);
    if (!keepForegroundService) RingAudioService.end();
  }

  private void clearHealthConnection() { clearHealthConnection(false); }

  private void clearHealthConnection(boolean keepForegroundService) {
    stopRingAudio(keepForegroundService);
    healthSession.incrementAndGet();
    healthReader.connection(null);
  }

  @Override
  public void invalidate() {
    detachPairing();
    clearHealthConnection();
    SpurPhoneMicService.Companion.disarm(phoneMic, null);
    phoneMic.close();
    liveAudio.close();
    super.invalidate();
  }

  @ReactMethod
  public void setLiveRingAudioEnabled(boolean enabled, Promise promise) {
    try {
      if (!enabled) SpurPhoneMicService.Companion.disarm(phoneMic, null);
      liveAudio.enabled(enabled);
      promise.resolve(null);
    }
    catch (RuntimeException e) { promise.reject("RING_LIVE_UNAVAILABLE", "Live ring audio could not be enabled.", e); }
  }

  @ReactMethod
  public void setLiveRingAudioSource(String source, Promise promise) {
    if (!"phone".equals(source) && !"ring".equals(source)) {
      promise.reject("RING_AUDIO_SOURCE", "Unknown ring dictation audio source.");
      return;
    }
    boolean phone = "phone".equals(source);
    if (phone != phoneMicSource) {
      boolean enabled = liveAudio.isEnabled();
      liveAudio.enabled(false);
      phoneMicSource = phone;
      if (!phone) SpurPhoneMicService.Companion.disarm(phoneMic, null);
      liveAudio.enabled(enabled);
    }
    promise.resolve(null);
  }

  @ReactMethod
  public void setPhoneMicArmed(boolean armed, Promise promise) {
    if (!armed) SpurPhoneMicService.Companion.disarm(phoneMic, promise);
    else if (!phoneMicSource || !liveAudio.isEnabled()) promise.reject("PHONE_MIC_MODE", "Enable live transcription and select the phone microphone first.");
    else SpurPhoneMicService.Companion.arm(getReactApplicationContext(), phoneMic, promise);
  }

  @ReactMethod
  public void isPhoneMicArmed(Promise promise) { promise.resolve(SpurPhoneMicService.Companion.armed()); }

  @ReactMethod
  public void stopPhoneMicTake(String sessionId) { phoneMic.cancelTake(sessionId); }

  @ReactMethod
  public void readRingHealth(String address, String kind, double date, Promise promise) {
    healthReader.read(address, kind, (long) date, promise);
  }

  @ReactMethod
  public void getActivityGoals(Promise promise) {
    try {
      ensureInitialized();
      ServiceSdkCommandV2.INSTANCE.getCurrentActivityGoals(goals -> {
        WritableMap result = Arguments.createMap();
        result.putInt("steps", goals.getStepGoals());
        result.putInt("calories", goals.getCaloriesGoals());
        result.putDouble("distance", goals.getDistanceGoals());
        promise.resolve(result);
      });
    } catch (Exception error) {
      promise.reject("HEALTH_GOALS", "Couldn’t read activity goals.", error);
    }
  }

  @ReactMethod
  public void setActivityGoals(int steps, int calories, int distance, Promise promise) {
    if (steps <= 0 || calories <= 0 || distance <= 0) {
      promise.reject("HEALTH_GOALS", "Enter a positive whole number.");
      return;
    }
    try {
      ensureInitialized();
      ServiceSdkCommandV2.INSTANCE.setActivityGoals(
          new com.eiot.ringsdk.score.ActivityGoals(steps, calories, distance), success -> {
            if (success) promise.resolve(true);
            else promise.reject("HEALTH_GOALS", "Couldn’t save activity goals.");
          });
    } catch (Exception error) {
      promise.reject("HEALTH_GOALS", "Couldn’t save activity goals.", error);
    }
  }

  @NonNull
  @Override
  public String getName() {
    return "YanqiangVoiceModule";
  }

  @ReactMethod
  public void addListener(String eventName) {
    listenerCount += 1;
  }

  @ReactMethod
  public void removeListeners(double count) {
    listenerCount = Math.max(0, listenerCount - (int) count);
  }

  @ReactMethod
  public void initSdk(Promise promise) {
    try {
      initializeSdk();
      promise.resolve(true);
    } catch (Throwable error) {
      Log.e(TAG, "initSdk failed", error);
      Throwable root = error;
      while (root.getCause() != null && root.getCause() != root) {
        root = root.getCause();
      }
      String message = root.getMessage() != null ? root.getMessage() : root.toString();
      if (error.getMessage() != null && !error.getMessage().equals(message)) {
        message = error.getMessage() + " | cause=" + message;
      }
      promise.reject("YANQIANG_INIT_FAILED", message, error);
    }
  }

  @ReactMethod
  public void startScan(Promise promise) {
    try {
      initializeSdk();
      String bluetoothError = ensureBluetoothScannerReady(true);
      if (bluetoothError != null) {
        // When adapter is enabled but scanner is briefly null, retry once after a short delay.
        if ("RETRY".equals(bluetoothError)) {
          new Handler(Looper.getMainLooper()).postDelayed(() -> {
            try {
              String retryError = ensureBluetoothScannerReady(false);
              if (retryError != null && !"RETRY".equals(retryError)) {
                promise.reject("YANQIANG_BT_NOT_READY", retryError);
                return;
              }
              if (retryError != null) {
                promise.reject(
                  "YANQIANG_BT_NOT_READY",
                  "Bluetooth scanner not ready. Toggle Bluetooth off/on and try again."
                );
                return;
              }
              beginVendorScan(promise);
            } catch (Throwable error) {
              Log.e(TAG, "startScan retry failed", error);
              promise.reject("YANQIANG_SCAN_FAILED", rootErrorMessage(error), error);
            }
          }, 400L);
          return;
        }
        promise.reject("YANQIANG_BT_NOT_READY", bluetoothError);
        return;
      }
      beginVendorScan(promise);
    } catch (Throwable error) {
      Log.e(TAG, "startScan failed", error);
      promise.reject("YANQIANG_SCAN_FAILED", rootErrorMessage(error), error);
    }
  }

  /**
   * Vendor searchBtDevice NPEs when BluetoothLeScanner is null (BT off / not ready).
   * Returns null when ready, "RETRY" when a short wait may help, otherwise an error message.
   */
  @Nullable
  private String ensureBluetoothScannerReady(boolean requestEnable) {
    Context context = getReactApplicationContext();
    BluetoothManager manager = (BluetoothManager) context.getSystemService(Context.BLUETOOTH_SERVICE);
    BluetoothAdapter adapter = manager != null ? manager.getAdapter() : null;
    if (adapter == null) {
      return "Bluetooth adapter unavailable on this device";
    }
    if (!adapter.isEnabled()) {
      if (requestEnable) {
        try {
          Intent enableBtIntent = new Intent(BluetoothAdapter.ACTION_REQUEST_ENABLE);
          if (getCurrentActivity() != null) {
            getCurrentActivity().startActivity(enableBtIntent);
          } else {
            enableBtIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(enableBtIntent);
          }
        } catch (Throwable error) {
          Log.w(TAG, "Unable to request Bluetooth enable", error);
        }
      }
      return "Bluetooth is turned off. Enable Bluetooth and try again.";
    }
    BluetoothLeScanner scanner = adapter.getBluetoothLeScanner();
    if (scanner == null) {
      return "RETRY";
    }
    return null;
  }

  private void beginVendorScan(Promise promise) {
    ServiceSdkCommandV2.INSTANCE.searchBtDevice(null, null, new java.util.ArrayList<>(), true,
      new OnBluetoothSearchListener() {
        @Override
        public void start() {
          sendSimpleScanEvent("start", null);
        }

        @Override
        public void end() {
          sendSimpleScanEvent("end", null);
        }

        @Override
        public void search(@NonNull ExBluetoothDevice device) {
          WritableMap body = Arguments.createMap();
          body.putString("type", "device");
          body.putString("name", safeString(device.getName()));
          body.putString("macAddress", safeString(device.getAddress()));
          body.putString("address", safeString(device.getAddress()));
          sendEvent("yanqiangVoiceScanEvent", body);
        }
      });
    promise.resolve(true);
  }

  @ReactMethod
  public void stopScan() {
    ServiceSdkCommandV2.INSTANCE.stopSearchBtDevice();
  }

  @ReactMethod
  public void connectRecoveredRing(String macAddress, double recovery, Promise promise) {
    if (!RingAudioService.claimRecovery(macAddress, (long) recovery)) {
      promise.reject("YANQIANG_RECOVERY_ENDED", "Ring recovery has ended.");
      return;
    }
    connect(macAddress, promise);
  }

  @ReactMethod
  public void finishRingRecovery(double recovery) {
    RingAudioService.finishedRecovery((long) recovery);
  }

  @ReactMethod
  public void connect(String macAddress, Promise promise) {
    try {
      ensureInitialized();
      clearHealthConnection(true);
      // The vendor scanner releases Bluetooth asynchronously. Connecting before its end callback
      // can be reported by the SDK as the generic bind error 1001.
      ServiceSdkCommandV2.INSTANCE.stopSearchBtDevice();
      detachPairing();
      PairingAttempt attempt = new PairingAttempt(macAddress);
      activePairing = attempt;
      // Start during the user-visible connection request, before asynchronous authentication.
      try {
        RingAudioService.start(getReactApplicationContext(), macAddress);
        audioHandler.postDelayed(() -> {
          if (activePairing == attempt && !ringReady) RingAudioService.end();
        }, 90_000L);
      } catch (RuntimeException e) {
        Log.w(TAG, "Cannot start connected-device service", e);
        WritableMap warning = Arguments.createMap();
        warning.putString("code", "YANQIANG_BACKGROUND_SYNC");
        warning.putString("message", "Background sync didn’t start. Open Spur and reconnect your ring.");
        sendEvent("yanqiangVoiceError", warning);
      }
      new Handler(Looper.getMainLooper()).postDelayed(() -> {
        if (activePairing != attempt) {
          promise.reject("YANQIANG_CONNECT_CANCELLED", "Connection canceled.");
          return;
        }
        try {
          ServiceSdkCommandV2.INSTANCE.addCallback(attempt);
          BtHelper.INSTANCE.setOnBtAuthListener(attempt);
          Log.i(TAG, "connect after scan release mac=" + macAddress);
          ServiceSdkCommandV2.INSTANCE.connect(macAddress);
          promise.resolve(true);
        } catch (Throwable error) {
          stopRingAudio();
          Log.e(TAG, "connect failed", error);
          promise.reject("YANQIANG_CONNECT_FAILED", rootErrorMessage(error), error);
        }
      }, CONNECT_AFTER_SCAN_DELAY_MS);
    } catch (Exception error) {
      promise.reject("YANQIANG_CONNECT_FAILED", error);
    }
  }

  @ReactMethod
  public void disconnect(Promise promise) {
    try {
      SpurPhoneMicService.Companion.disarm(phoneMic, null);
      detachPairing();
      clearHealthConnection();
      ServiceSdkCommandV2.INSTANCE.disconnect(new BCallback() {
        @Override
        public void result(boolean success) {
          promise.resolve(success);
        }
      });
    } catch (Exception error) {
      promise.reject("YANQIANG_DISCONNECT_FAILED", error);
    }
  }

  @ReactMethod
  public void setTouchEventReporting(boolean enabled, Promise promise) {
    try {
      ensureInitialized();
      ServiceSdkCommandV2.INSTANCE.setTouchEventReportSwitch(enabled ? 1 : 0, new ICallback() {
        @Override
        public void result(int result) {
          WritableMap body = Arguments.createMap();
          body.putBoolean("enabled", enabled);
          body.putInt("result", result);
          promise.resolve(body);
        }
      });
      liveAudio.externalTouchReports(enabled);
    } catch (Exception error) {
      promise.reject("YANQIANG_TOUCH_REPORT_FAILED", error);
    }
  }

  @ReactMethod
  public void queryVoiceRecordingSummary(Promise promise) {
    try {
      ensureInitialized();
      ServiceSdkCommandV2.INSTANCE.getDeviceStorageState(VOICE_FILE_FUNCTION, new DeviceStorageStateCallback() {
        @Override
        public void onResult(@NonNull DeviceStorageCallbackBean result) {
          WritableMap body = Arguments.createMap();
          body.putInt("code", result.getCode());
          body.putString("message", result.getMessage());

          DeviceStorageState data = result.getData();
          if (data != null) {
            body.putBoolean("supported", true);
            body.putInt("function", data.getFunction());
            body.putInt("fileCount", data.getDataNumber());
            body.putInt("totalBytes", data.getDataTotalBytes());
          } else {
            body.putBoolean("supported", false);
            body.putInt("fileCount", 0);
            body.putInt("totalBytes", 0);
          }

          body.putArray("files", listLocalRecordingFiles());
          promise.resolve(body);
        }
      });
    } catch (Exception error) {
      promise.reject("YANQIANG_QUERY_RECORDING_FAILED", error);
    }
  }

  @ReactMethod
  public void syncVoiceRecordings(Promise promise) {
    syncVoiceRecordingsForAttempt(0, promise);
  }

  @ReactMethod
  public synchronized void syncVoiceRecordingsForAttempt(double attemptId, Promise promise) {
    if (liveAudio.receiving()) {
      promise.reject("YANQIANG_RECORDING_SYNC_BUSY", "The ring is finishing the live recording.");
      return;
    }
    if (syncInProgress) {
      promise.reject("YANQIANG_RECORDING_SYNC_BUSY", "Voice recording sync is already running");
      return;
    }
    if (!ringReady) {
      promise.reject("YANQIANG_RECORDING_DISCONNECTED", "Connect your ring first.");
      return;
    }

    // State 5 may survive an interrupted request. Only resume the cached voice file in that state.
    boolean resumeOnly = currentWorkingState == 5;
    if (!resumeOnly && !canReadRecordings()) {
      promise.reject("YANQIANG_DEVICE_NOT_READY_FOR_SYNC",
          "Ring cannot sync in workingState=" + currentWorkingState + ". Wait for state=1 or state=4.");
      return;
    }

    PowerManager.WakeLock transferWakeLock;
    try {
      ensureInitialized();
      syncInProgress = true;
      storedTransferUsingRadio = true;
      long generation = ++syncGeneration;
      long wakeInterval = RingTransferRecovery.PLATEAU_MS + 65_000L;
      transferWakeLock = holdCpu("ring-audio-transfer", wakeInterval);

      RingTransferRecovery recovery = new RingTransferRecovery(resumeOnly, android.os.SystemClock.elapsedRealtime());
      java.util.concurrent.atomic.AtomicLong lastWakeRenewal =
          new java.util.concurrent.atomic.AtomicLong(android.os.SystemClock.elapsedRealtime());
      Runnable renewWakeLock = () -> {
        long now = android.os.SystemClock.elapsedRealtime();
        long renewal = lastWakeRenewal.get();
        if (now - renewal > 60_000L && lastWakeRenewal.compareAndSet(renewal, now)) {
          transferWakeLock.acquire(wakeInterval);
        }
      };
      AtomicInteger skippedLongFiles = new AtomicInteger();
      AtomicInteger pendingConversions = new AtomicInteger(0);
      AtomicInteger receivedFiles = new AtomicInteger();
      AtomicReference<String> freshUri = new AtomicReference<>();
      java.util.concurrent.atomic.AtomicLong freshFileTime = new java.util.concurrent.atomic.AtomicLong();
      AtomicBoolean cleanTransfer = new AtomicBoolean(!resumeOnly);
      AtomicBoolean finishSeen = new AtomicBoolean(false);
      AtomicReference<String> finishError = new AtomicReference<>();
      AtomicBoolean conversionFailed = new AtomicBoolean(false);
      AtomicBoolean resolved = new AtomicBoolean(false);
      Handler timeoutHandler = new Handler(Looper.getMainLooper());
      Runnable[] timeoutTask = new Runnable[1];

      java.util.function.BiConsumer<String, String> failTransfer = (code, message) -> {
        if (!resolved.compareAndSet(false, true)) return;
        ++syncGeneration;
        timeoutHandler.removeCallbacks(timeoutTask[0]);
        release(transferWakeLock);
        failRecordingTransfer = null;
        storedTransferUsingRadio = false;
        syncInProgress = false;
        promise.reject(code, message);
      };
      failRecordingTransfer = failTransfer;

      Runnable tryResolve = new Runnable() {
        @Override
        public void run() {
          if (finishSeen.get() && pendingConversions.get() == 0 && resolved.compareAndSet(false, true)) {
            timeoutHandler.removeCallbacks(timeoutTask[0]);
            if (generation == syncGeneration) {
              release(transferWakeLock);
              failRecordingTransfer = null;
              syncInProgress = false;
            }
            if (finishError.get() != null) {
              promise.reject("YANQIANG_SYNC_FINISH_FAILED", finishError.get());
            } else if (conversionFailed.get()) {
              promise.reject("YANQIANG_RECORDING_CONVERSION", "Spur could not save one or more received recordings. Retry sync.");
            } else try {
              WritableMap body = Arguments.createMap();
              body.putArray("files", listLocalRecordingFiles());
              body.putInt("skippedLongFiles", skippedLongFiles.get());
              boolean clean = cleanTransfer.get() && recovery.matchesResume(freshFileTime.get());
              body.putBoolean("cleanTransfer", clean);
              if (clean && receivedFiles.get() == 1 && freshUri.get() != null) {
                body.putString("freshRecordingUri", freshUri.get());
                long rawTime = freshFileTime.get();
                if (rawTime >= 946684800000L || (rawTime >= 946684800L && rawTime <= 4102444800L)) {
                  body.putDouble("freshRecordingTime", normalizeFileTimestamp(rawTime));
                }
              }
              promise.resolve(body);
            } catch (RuntimeException error) {
              promise.reject("YANQIANG_LOCAL_RECORDINGS", "Could not read the saved recordings. Retry sync.", error);
            }
          }
        }
      };

      VoiceRecordCallback callback = new VoiceRecordCallback() {
        private final Set<String> receivedIds = new HashSet<>();

        @Override
        public void onStart(@NonNull VoiceRecordResultBean result) {
          if (generation != syncGeneration || resolved.get()) return;
          int code = result.getCode();
          int fileType = result.getData() == null ? -1 : result.getData().getFileType();
          boolean resume = recovery.shouldResume(code, fileType);
          if (code == Constant.RESULT_CODE_SUCCESS) recovery.started(android.os.SystemClock.elapsedRealtime());
          if (code != Constant.RESULT_CODE_SUCCESS) cleanTransfer.set(false);
          WritableMap body = Arguments.createMap();
          body.putDouble("attemptId", attemptId);
          body.putString("phase", recovery.isResume() ? "resume" : "start");
          body.putInt("code", result.getCode());
          body.putString("message", result.getMessage());
          sendEvent("yanqiangVoiceSyncState", body);
          if (resume) {
            synchronized (YanqiangVoiceModule.this) {
              if (generation != syncGeneration || resolved.get()) return;
              try {
                // The normal request reports code 7 without sending a packet.
                // The resume request sends the next packet number for the cached Opus file.
                ServiceSdkCommandV2.INSTANCE.getVoiceRecordFile(true, this);
              } catch (RuntimeException error) {
                failTransfer.accept("YANQIANG_SYNC_START_FAILED", rootErrorMessage(error));
              }
            }
          } else if (code != Constant.RESULT_CODE_SUCCESS) {
            failTransfer.accept("YANQIANG_SYNC_START_FAILED",
                "Recording transfer failed (SDK " + code + " · " + result.getMessage() + "). Disconnect and reconnect your ring, then retry.");
          }
        }

        @Override
        public void onProgress(@NonNull FileUploadStateBean state) {
          if (generation != syncGeneration || resolved.get()) return;
          if (!recovery.advanced(state.getCurFileTime(), state.getCurFileNum(), state.getTotalFiles(),
              state.getCurFileProgress(), android.os.SystemClock.elapsedRealtime())) return;
          renewWakeLock.run();
          WritableMap body = Arguments.createMap();
          body.putDouble("attemptId", attemptId);
          body.putString("fileName", state.getCurFileName());
          body.putDouble("fileTime", state.getCurFileTime());
          body.putInt("progress", state.getCurFileProgress());
          body.putInt("currentFile", state.getCurFileNum());
          body.putInt("totalFiles", state.getTotalFiles());
          sendEvent("yanqiangVoiceSyncProgress", body);
        }

        @Override
        public synchronized void onReceive(@NonNull OpusFileBean opusFile) {
          if (generation != syncGeneration || resolved.get()) return;
          if (!receivedIds.add(opusFile.getFileTime() + "/" + opusFile.getFileName())) return;
          receivedFiles.incrementAndGet();
          recovery.received(opusFile.getFileTime(), android.os.SystemClock.elapsedRealtime());
          renewWakeLock.run();
          byte[] frames = opusFile.getFileBytes();
          if (frames != null && RingRecordingDuration.exceedsSyncLimit(
              frames.length, opusFile.getFrameSize(), opusFile.getFrameDuration())) {
            skippedLongFiles.incrementAndGet();
            cleanTransfer.set(false);
            return;
          }
          pendingConversions.incrementAndGet();
          OggFileCallback conversion = new OggFileCallback() {
            @Override
            public void onResult(@Nullable byte[] oggBytes) {
              try {
                if (generation != syncGeneration || resolved.get()) return;
                recovery.converted(android.os.SystemClock.elapsedRealtime());
                renewWakeLock.run();
                if (oggBytes == null || oggBytes.length == 0) {
                  conversionFailed.set(true);
                  Log.w(TAG, "Ring recording conversion returned empty audio");
                  return;
                }
                WritableMap file = saveOggFile(opusFile, oggBytes);
                if (file.getBoolean("newRecording")) {
                  freshUri.set(file.getString("uri"));
                  freshFileTime.set(opusFile.getFileTime());
                }
                file.putDouble("attemptId", attemptId);
                sendEvent("yanqiangVoiceFileReady", file);
              } catch (Exception error) {
                conversionFailed.set(true);
                cleanTransfer.set(false);
                Log.e(TAG, "save ogg failed", error);
                WritableMap body = Arguments.createMap();
                body.putString("code", "YANQIANG_RECORDING_CONVERSION");
                body.putDouble("attemptId", attemptId);
                body.putString("message", error.getMessage());
                body.putString("fileName", opusFile.getFileName());
                sendEvent("yanqiangVoiceError", body);
              } finally {
                pendingConversions.decrementAndGet();
                tryResolve.run();
              }
            }
          };
          try {
            ServiceSdkCommandV2.INSTANCE.opusToOgg(opusFile, conversion);
          } catch (RuntimeException error) {
            conversionFailed.set(true);
            pendingConversions.decrementAndGet();
            tryResolve.run();
          }
        }

        @Override
        public void onFinish(@NonNull VoiceRecordResultBean result) {
          if (generation != syncGeneration || resolved.get()) return;
          // The radio is free even when persisted-file conversion is still pending.
          storedTransferUsingRadio = false;
          if (result.getCode() != Constant.RESULT_CODE_SUCCESS) {
            finishError.set("Ring transfer ended with SDK code " + result.getCode() + ". Retry sync.");
          }
          recovery.finishing(android.os.SystemClock.elapsedRealtime());
          renewWakeLock.run();
          WritableMap body = Arguments.createMap();
          body.putDouble("attemptId", attemptId);
          body.putString("phase", "finish");
          body.putInt("code", result.getCode());
          body.putString("message", result.getMessage());
          sendEvent("yanqiangVoiceSyncState", body);
          finishSeen.set(true);
          tryResolve.run();
        }
      };
      timeoutTask[0] = () -> {
        synchronized (YanqiangVoiceModule.this) {
          if (generation != syncGeneration || resolved.get()) return;
          long now = android.os.SystemClock.elapsedRealtime();
          long remaining;
          boolean resume;
          synchronized (recovery) {
            remaining = recovery.remaining(now);
            resume = remaining <= 0 && ringReady && recovery.resumeIfStalled(now);
          }
          if (resume) {
            renewWakeLock.run();
            WritableMap state = Arguments.createMap();
            state.putDouble("attemptId", attemptId);
            state.putString("phase", "resume");
            sendEvent("yanqiangVoiceSyncState", state);
            try {
              // SDK checks the cached file is Opus and requests the next packet.
              // The bridge keeps the same callback, generation and pending conversions.
              ServiceSdkCommandV2.INSTANCE.getVoiceRecordFile(true, callback);
            } catch (RuntimeException error) {
              failTransfer.accept("YANQIANG_SYNC_START_FAILED", "Could not resume the ring recording. Retry sync.");
              return;
            }
            if (resolved.get()) return;
            remaining = RingTransferRecovery.SILENT_MS;
          } else if (remaining <= 0) {
            String detail = recovery.location();
            Log.w(TAG, "Ring sync timed out: " + detail);
            failTransfer.accept("YANQIANG_SYNC_TIMEOUT", "Ring sync timed out (" + detail + "). Keep the ring nearby and retry sync.");
            return;
          }
          timeoutHandler.postDelayed(timeoutTask[0], remaining);
        }
      };
      timeoutHandler.postDelayed(timeoutTask[0], RingTransferRecovery.SILENT_MS);
      ServiceSdkCommandV2.INSTANCE.getVoiceRecordFile(resumeOnly, callback);
    } catch (Exception error) {
      java.util.function.BiConsumer<String, String> fail = failRecordingTransfer;
      if (fail != null) {
        fail.accept("YANQIANG_SYNC_RECORDING_FAILED", rootErrorMessage(error));
      } else {
        storedTransferUsingRadio = false;
        syncInProgress = false;
        promise.reject("YANQIANG_SYNC_RECORDING_FAILED", error);
      }
    }
  }

  @ReactMethod
  public void getVoiceRecordParam(Promise promise) {
    try {
      ensureInitialized();
      ServiceSdkCommandV2.INSTANCE.getVoiceRecordParam(new VoiceRecordParamCallback() {
        @Override
        public void onResult(@NonNull VoiceRecordSettingResult result) {
          promise.resolve(voiceRecordSettingToMap(result));
        }
      });
    } catch (Exception error) {
      promise.reject("YANQIANG_GET_RECORD_PARAM_FAILED", error);
    }
  }

  @ReactMethod
  public void setVoiceRecordParam(int bitrate, int volume, int lightBrightness, Promise promise) {
    try {
      ensureInitialized();
      ServiceSdkCommandV2.INSTANCE.setVoiceRecordParam(bitrate, volume, lightBrightness,
          new VoiceRecordSettingCallback() {
            @Override
            public void onResult(@NonNull VoiceRecordSettingResult result) {
              promise.resolve(voiceRecordSettingToMap(result));
            }
          });
    } catch (Exception error) {
      promise.reject("YANQIANG_SET_RECORD_PARAM_FAILED", error);
    }
  }

  private void ensureInitialized() {
    if (!sdkInitialized) {
      throw new IllegalStateException("Call initSdk() before using YanqiangVoiceModule");
    }
  }

  private synchronized void initializeSdk() {
    if (sdkInitialized) return;

    // DreameRing 原注释："Dreame Ring" 与官方 applicationId 参数不可随意更改。
    Application application = (Application) getReactApplicationContext().getApplicationContext();
    String versionName = BuildConfig.VERSION_NAME != null ? BuildConfig.VERSION_NAME : "0.1.0";
    String vendorAppId = "com.aierdream.dreamering";
    Log.i(TAG, "initSdk begin version=" + versionName + " vendorAppId=" + vendorAppId
        + " actualPackage=" + application.getPackageName());

    String mmkvRoot = MMKV.initialize(application);
    Log.i(TAG, "MMKV.initialize root=" + mmkvRoot);
    ServiceSdkCommandV2.INSTANCE.init(application, 1, versionName, "Dreame Ring",
        vendorAppId, "CN", "ZH", "", true);
    // The SDK caches the scan filters on first use. Match both services accepted by Windows.
    ServiceSdkCommandV2.INSTANCE.setBleDiscoveryUuid(Arrays.asList(
        Constant.BLE_DISCOVERY_UUID_RING, AIZO_GATT_SERVICE_UUID));
    ServiceSdkCommandV2.INSTANCE.registerDeviceWorkingStateListener(workingStateCallback);
    ServiceSdkCommandV2.INSTANCE.addSmartTouchEventListener(smartTouchEventCallback);
    sdkInitialized = true;
    Log.i(TAG, "initSdk success");
  }

  private String rootErrorMessage(Throwable error) {
    Throwable root = error;
    while (root.getCause() != null && root.getCause() != root) root = root.getCause();
    return root.getMessage() != null ? root.getMessage() : root.toString();
  }

  private void sendSimpleScanEvent(String type, @Nullable String message) {
    WritableMap body = Arguments.createMap();
    body.putString("type", type);
    if (message != null) body.putString("message", message);
    sendEvent("yanqiangVoiceScanEvent", body);
  }

  private void sendEvent(String eventName, @Nullable WritableMap body) {
    if (listenerCount <= 0 && !eventName.equals("yanqiangVoiceFileReady")) {
      // RN may still receive after listener registration; skip noisy background events before JS subscribes.
    }
    getReactApplicationContext()
        .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
        .emit(eventName, body);
  }

  private WritableArray listLocalRecordingFiles() {
    WritableArray files = Arguments.createArray();
    File dir = getRecordingDir();
    File[] list = dir.listFiles();
    if (list == null) return files;

    class Entry {
      final File file;
      final long timestamp;
      Entry(File file) { this.file = file; timestamp = file.lastModified(); }
    }
    List<Entry> recordings = new ArrayList<>();
    for (File file : list) {
      if (file.getName().toLowerCase(java.util.Locale.ROOT).endsWith(".ogg") && file.isFile())
        recordings.add(new Entry(file));
    }
    recordings.sort((a, b) -> Long.compare(b.timestamp, a.timestamp));
    for (Entry entry : recordings) {
      File file = entry.file;
      WritableMap item = Arguments.createMap();
      item.putString("name", file.getName());
      item.putString("uri", "file://" + file.getAbsolutePath());
      item.putDouble("timestamp", entry.timestamp);
      item.putDouble("size", file.length());
      files.pushMap(item);
    }
    return files;
  }

  // AC21 may deliver the same take as AC52. Compare the actual encoded frames and timestamp.
  private final java.util.LinkedHashMap<String,File> recentStoredAudio = new java.util.LinkedHashMap<>();

  private static String liveName(long seconds, byte[] digest) {
    return "ring-live-" + seconds + "-" + android.util.Base64.encodeToString(digest,
        android.util.Base64.URL_SAFE | android.util.Base64.NO_WRAP | android.util.Base64.NO_PADDING) + ".ogg";
  }

  private synchronized WritableMap saveLiveOgg(long seconds, byte[] digest, byte[] ogg) throws IOException {
    String name = liveName(seconds,digest);
    File saved = recentStoredAudio.get(name);
    if (saved != null && saved.isFile() && saved.length() != 0) return savedRecording(saved,seconds,false);
    OpusFileBean file = new OpusFileBean();
    file.setFileName(name); file.setFileTime(seconds);
    return saveOggFile(file,ogg);
  }

  private synchronized WritableMap saveOggFile(OpusFileBean opusFile, byte[] oggBytes) throws IOException {
    File dir = getRecordingDir();
    if (!dir.exists() && !dir.mkdirs()) {
      throw new IOException("Unable to create recording dir: " + dir.getAbsolutePath());
    }

    String baseName = opusFile.getFileName();
    if (baseName == null || baseName.trim().isEmpty()) {
      baseName = "voice-" + opusFile.getFileTime();
    }
    baseName = sanitizeFileName(baseName);
    if (!baseName.toLowerCase().endsWith(".ogg")) {
      baseName += ".ogg";
    }

    File out = new File(dir, baseName);
    String equivalent = null;
    if (opusFile.getFileBytes() != null && opusFile.getFileTime() >= 946684800L) {
      try {
        byte[] digest = java.security.MessageDigest.getInstance("SHA-256").digest(opusFile.getFileBytes());
        equivalent = liveName(normalizeFileTimestamp(opusFile.getFileTime()) / 1000,digest);
        File live = new File(dir,equivalent);
        if (live.isFile() && live.length() != 0) return savedRecording(live,opusFile.getFileTime(),false);
      } catch (java.security.NoSuchAlgorithmException impossible) { throw new AssertionError(impossible); }
    }
    boolean newRecording = !out.exists();
    File pending = File.createTempFile("recording-", ".part", dir);
    try {
      try (FileOutputStream stream = new FileOutputStream(pending)) {
        stream.write(oggBytes);
      }
      android.system.Os.rename(pending.getAbsolutePath(), out.getAbsolutePath());
    } catch (android.system.ErrnoException e) {
      throw new IOException("Unable to save recording", e);
    } finally {
      if (pending.exists()) pending.delete();
    }

    long rawFileTime = opusFile.getFileTime();
    long timestamp = normalizeFileTimestamp(rawFileTime);
    out.setLastModified(timestamp);

    if (equivalent != null) {
      recentStoredAudio.put(equivalent,out);
      if (recentStoredAudio.size() > 8) recentStoredAudio.remove(recentStoredAudio.keySet().iterator().next());
    }
    if (newRecording) RingMessageNotifications.received(getReactApplicationContext(), out);
    return savedRecording(out,rawFileTime,newRecording);
  }

  private WritableMap savedRecording(File out, long rawFileTime, boolean newRecording) {
    WritableMap item = Arguments.createMap();
    item.putString("name", out.getName());
    item.putString("uri", "file://" + out.getAbsolutePath());
    item.putDouble("timestamp", out.lastModified());
    item.putDouble("size", out.length());
    item.putDouble("rawFileTime", rawFileTime);
    item.putBoolean("newRecording", newRecording);
    return item;
  }

  private long normalizeFileTimestamp(long rawFileTime) {
    // Accept Unix milliseconds or Unix seconds. Other positive values may be a duration/vendor value.
    if (rawFileTime >= 946684800000L) return rawFileTime;
    if (rawFileTime >= 946684800L && rawFileTime <= 4102444800L) return rawFileTime * 1000L;
    return System.currentTimeMillis();
  }

  private File getRecordingDir() {
    return new File(getReactApplicationContext().getFilesDir(), RECORDING_DIR);
  }

  private WritableMap voiceRecordSettingToMap(VoiceRecordSettingResult result) {
    WritableMap body = Arguments.createMap();
    body.putInt("code", result.getCode());
    body.putString("message", result.getMessage());
    VoiceRecordParam data = result.getData();
    if (data != null) {
      WritableMap param = Arguments.createMap();
      param.putInt("volume", data.getVolume());
      param.putInt("bitrate", data.getCurBitrate());
      param.putInt("lightBrightness", data.getLightBrightness());
      body.putMap("data", param);
    }
    return body;
  }

  private String mapWorkingState(int state) {
    switch (state) {
      case 1:
        return "idle";
      case 2:
        return "recording";
      case 3:
        return "paused";
      case 4:
        return "ready_to_sync";
      case 5:
        return "syncing";
      default:
        return "unknown";
    }
  }

  private String mapSmartTouchEvent(int event) {
    switch (event) {
      case 4353:
        return "single_click";
      case 4354:
        return "double_click";
      case 4355:
        return "volume_up";
      case 4356:
        return "volume_down";
      case 4357:
        return "swipe_up";
      case 4358:
        return "swipe_down";
      case 4359:
        return "swipe_left";
      case 4360:
        return "swipe_right";
      default:
        return "unknown";
    }
  }

  private String sanitizeFileName(String value) {
    return value.replaceAll("[\\\\/:*?\"<>|\\s]+", "_");
  }

  private String safeString(@Nullable String value) {
    return value == null ? "" : value;
  }
}
