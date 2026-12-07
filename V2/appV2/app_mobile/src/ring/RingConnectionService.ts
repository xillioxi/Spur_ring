import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, PermissionsAndroid, Platform } from 'react-native';
import { vendorEvents, vendorModule } from './native';
import { useRingStore } from './store/useRingStore';
import { useRecordingStore } from './store/useRecordingStore';
import type { RingDevice, RingRecording } from './types';
import { recordingKey } from './recordingIdentity';
import { processLiveRingRecording } from '../services/liveRingCommands';
import { getLiveAudioSource, liveRingTranscriptionEnabled, ringPhoneControlEnabled, subscribeRingTranscriptionSettings, type LiveAudioSource } from '../services/ringPhoneControlSettings';
import { RingCaptionTake, type RingAudioEvent } from '../services/ringLiveCaptions';
import { captionDeadline } from '../services/captionDeadline';

const LAST_DEVICE = 'supr-last-ring';
// Android's vendor SDK can wait 60 seconds for authentication after opening GATT.
const ANDROID_CONNECT_TIMEOUT_MS = 90_000;
const IOS_CONNECT_TIMEOUT_MS = 30_000;
type PendingConnection = {
  id: string;
  recovery?: number;
  resolve(): void;
  reject(error: Error): void;
  retried: boolean;
  cancelRetry?: () => void;
  followers: { resolve(): void; reject(error: Error): void }[];
};
type SyncAttempt = { id: number; epoch: number; scoped: boolean; interrupt?: () => void };
class RingConnectionService {
  private ready?: Promise<void>;
  private scanTimer?: ReturnType<typeof setTimeout>;
  private subscriptions: Array<{ remove(): void }> = [];
  private pending?: PendingConnection;
  private cancelConnectTimeout?: () => void;
  private nextSyncId = 0;
  private activeSync?: SyncAttempt;
  private get syncing() { return this.activeSync !== undefined; }
  private acceptsSyncEvent(attemptId?: number) {
    const attempt = this.activeSync;
    return !!attempt && attempt.epoch === this.deviceEpoch && (!attempt.scoped || attempt.id === attemptId);
  }
  private initialized = false;
  private scanGeneration = 0;
  private authenticated = false;
  private foreground = false;
  private resumeDevice?: RingDevice;
  private autoSyncTimer?: ReturnType<typeof setTimeout>;
  private scheduledSync?: object;
  private autoSyncPending = false;
  private recordingObserved = false;
  private readySignalHandled = false;
  private deviceEpoch = 0;
  private liveRecordingStartedAt?: number;
  private completedRecordingAt?: number;
  private cleanSyncBeforeRecording = false;
  private captionsEnabled = false;
  private audioSource: LiveAudioSource = 'ring';
  private settingsRequest = 0;
  private takes = new Map<string, RingCaptionTake>();
  private touchPress?: {id: string; take: RingCaptionTake};
  private phoneCapture?: {
    started: number; finished?: number; cleanBefore: boolean; enabled: Promise<boolean>;
    take?: RingCaptionTake; touchOnly?: boolean; source: LiveAudioSource;
  };

  private cancelCaptions(reason: string) {
    this.takes.forEach(take => take.cancel(reason));
    this.takes.clear();
    this.touchPress = undefined;
  }

  private finishTouchCapture() {
    const take = this.touchPress?.take;
    if (!take) return;
    if (!this.recordingObserved) {
      this.liveRecordingStartedAt = take.startedAt;
      this.phoneCapture = {started: take.startedAt, take, source:take.source, cleanBefore: false, touchOnly: true, enabled: take.commands};
    } else if (this.phoneCapture?.take !== take) return;
    useRingStore.getState().setStatus(this.syncing ? 'syncing' : 'connected');
    this.finishObservedRecording();
  }

  private finishObservedRecording() {
    this.touchPress = undefined;
    this.recordingObserved = false;
    if (this.phoneCapture && this.liveRecordingStartedAt !== undefined) {
      this.phoneCapture.finished = Date.now();
      this.phoneCapture.take?.stopped();
    }
    this.completedRecordingAt = this.liveRecordingStartedAt;
    this.liveRecordingStartedAt = undefined;
    this.readySignalHandled = true;
    this.requestAutomaticSync();
  }

  private async configureCaptions() {
    const native = vendorModule();
    if (!native.setLiveRingAudioEnabled) return;
    const request = ++this.settingsRequest;
    const [enabled, source] = await Promise.all([liveRingTranscriptionEnabled().catch(() => false),
      native.setLiveRingAudioSource ? getLiveAudioSource().catch(() => 'ring' as const) : 'ring' as const]);
    if (request !== this.settingsRequest) return;
    if (!enabled || source !== this.audioSource) this.cancelCaptions(enabled ? 'The recording audio source changed.' : 'Live transcription was turned off.');
    this.audioSource = source;
    this.captionsEnabled = enabled;
    if (native.setLiveRingAudioSource) {
      try { await native.setLiveRingAudioSource(source); }
      catch { this.captionsEnabled = false; return; }
      if (request !== this.settingsRequest) return;
    }
    await native.setLiveRingAudioEnabled(enabled).catch(() => {});
  }

  private addTake(id: string, startedAt: number) {
    const take = new RingCaptionTake(id, startedAt, this.audioSource);
    this.takes.set(id, take);
    if (this.takes.size > 8) {
      const oldest = this.takes.keys().next().value;
      if (oldest) { this.takes.get(oldest)?.cancel('The recording queue evicted this take.'); this.takes.delete(oldest); }
    }
    return take;
  }

  private liveAudio(event: RingAudioEvent) {
    if (!this.authenticated || !this.captionsEnabled || !event.sessionId ||
      (event.source ?? 'ring') !== this.audioSource) return;
    let take = this.takes.get(event.sessionId);
    if (!take && event.phase === 'start') {
      const capture = this.phoneCapture;
      const samePress = capture && !capture.finished && Math.abs(capture.started - event.startedAt) < 3000;
      if (samePress && capture.take?.id.startsWith('stored-')) {
        take = capture.take;
        this.takes.delete(take.id);
        this.takes.set(event.sessionId, take);
        take.useNativeSession(event.sessionId);
      } else take = this.addTake(event.sessionId, event.startedAt);
      if (samePress) capture.take = take;
    }
    take?.audio(event);
  }

  private clearAutoSyncTimer() {
    if (this.autoSyncTimer) clearTimeout(this.autoSyncTimer);
    this.autoSyncTimer = undefined;
    this.scheduledSync = undefined;
  }

  private resetAutomaticSync() {
    this.clearAutoSyncTimer();
    this.cancelCaptions('The ring connection coordinator reset its recording sessions.');
    this.deviceEpoch += 1;
    if (Platform.OS === 'android') {
      this.activeSync?.interrupt?.();
      this.activeSync = undefined;
    }
    this.authenticated = false;
    this.autoSyncPending = false;
    this.recordingObserved = false;
    this.readySignalHandled = false;
    this.liveRecordingStartedAt = undefined;
    this.completedRecordingAt = undefined;
    this.phoneCapture = undefined;
    this.cleanSyncBeforeRecording = false;
  }

  private requestAutomaticSync() {
    this.autoSyncPending = true;
    this.scheduleAutomaticSync();
  }

  private scheduleAutomaticSync() {
    if (
      this.scheduledSync ||
      !this.autoSyncPending ||
      (Platform.OS !== 'android' && !this.foreground) ||
      !this.authenticated ||
      this.syncing ||
      useRingStore.getState().status !== 'connected'
    )
      return;
    const epoch = this.deviceEpoch;
    // Allow the ring to close its recording file and settle its working state.
    const token = {};
    this.scheduledSync = token;
    const run = () => {
      if (this.scheduledSync !== token) return;
      this.scheduledSync = undefined;
      this.autoSyncTimer = undefined;
      if (
        epoch !== this.deviceEpoch ||
        (Platform.OS !== 'android' && !this.foreground) ||
        !this.authenticated ||
        !this.autoSyncPending ||
        this.syncing ||
        useRingStore.getState().status !== 'connected'
      )
        return;
      this.transferRecordings(true).catch(() => {
        // One attempt per recording/connection/foreground entry, never an error loop.
        // syncRecordings stores a non-blocking home retry hint.
      });
    };
    if (Platform.OS === 'android') {
      vendorModule().waitForRecordingSync(1200).then(run, () => {
        if (this.scheduledSync === token) {
          this.scheduledSync = undefined;
          useRingStore.getState().setSyncError('录音同步未完成，请重试');
        }
      });
    } else this.autoSyncTimer = setTimeout(run, 1200);
  }

  private async restoreSavedRecordings() {
    if (Platform.OS !== 'android' || !useRecordingStore.persist.hasHydrated()) return;
    try {
      const saved = await vendorModule().listSavedRingRecordings();
      if (saved.length) useRecordingStore.getState().merge(saved);
    } catch {
      // A later foreground entry can reconcile the private recording directory again.
    }
  }

  private async permissions(restoring = false) {
    if (Platform.OS !== 'android') {
      return;
    }
    const names =
      Platform.Version >= 31
        ? [
            PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
            PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
          ]
        : [PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION];
    if (restoring) {
      const granted = await Promise.all(names.map(name => PermissionsAndroid.check(name)));
      if (!granted.every(Boolean)) throw new Error('Bluetooth permission is required to restore the ring.');
      return;
    }
    // The optional notification decision never gates Bluetooth access or recording sync.
    const promptKey = 'spur-ring-message-notifications-requested';
    const askForNotifications = Platform.Version >= 33 &&
      !(await AsyncStorage.getItem(promptKey).catch(() => null));
    const notification = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
    const result = await PermissionsAndroid.requestMultiple(askForNotifications ? [...names, notification] : names);
    if (askForNotifications && result[notification]) {
      await AsyncStorage.setItem(promptKey, '1').catch(() => {});
    }
    if (
      names.some(name => result[name] !== PermissionsAndroid.RESULTS.GRANTED)
    ) {
      throw new Error('请在系统设置中允许蓝牙 / 附近设备权限后重试。');
    }
  }

  initialize() {
    if (!this.ready) {
      this.ready = this.setup().catch(error => {
        this.ready = undefined;
        throw error;
      });
    }
    return this.ready;
  }

  private async setup() {
    this.subscriptions.forEach(item => item.remove());
    this.subscriptions = [];
    const events = vendorEvents();
    this.foreground = AppState.currentState === 'active';
    this.subscriptions.push(
      AppState.addEventListener('change', state => {
        const wasForeground = this.foreground;
        this.foreground = state === 'active';
        if (this.foreground && !wasForeground) this.restoreSavedRecordings();
        if (!this.foreground) {
          if (Platform.OS !== 'android') this.clearAutoSyncTimer();
        } else if (!wasForeground && this.authenticated && !this.syncing)
          this.requestAutomaticSync();
        else if (
          Platform.OS === 'ios' &&
          !wasForeground &&
          this.foreground &&
          this.resumeDevice &&
          !this.pending &&
          ['disconnected', 'failed'].includes(useRingStore.getState().status)
        ) {
          this.connect(this.resumeDevice).catch(error =>
            useRingStore.getState().setError(error.message),
          );
        }
      }),
      events.addListener('yanqiangVoiceScanEvent', event => {
        if (event.type === 'device' && event.macAddress) {
          useRingStore.getState().addDevice({
            id: event.macAddress,
            name: event.name || '录音戒指',
            rssi: event.rssi,
          });
        }
        if (event.type === 'end') {
          this.finishScan();
        }
      }),
      events.addListener('yanqiangVoiceConnectionChanged', event => {
        const store = useRingStore.getState();
        const expected = this.pending?.id ?? store.selectedDevice?.id;
        if (event.macAddress && expected && event.macAddress.toUpperCase() !== expected.toUpperCase()) {
          return;
        }
        const pending = this.pending;
        if (pending && event.status !== 'disconnected') {
          pending.cancelRetry?.();
          pending.cancelRetry = undefined;
        }
        if (event.status === 'connected') {
          // Auth/ready can be reported repeatedly. Do not reset a live transfer.
          if (this.authenticated) {
            this.settle();
            return;
          }
          this.authenticated = true;
          store.setStatus('connected');
          const device = store.selectedDevice;
          if (device) {
            this.resumeDevice = device;
            AsyncStorage.setItem(LAST_DEVICE, JSON.stringify(device)).catch(
              () => {},
            );
          }
          this.settle();
          this.requestAutomaticSync();
        } else if (event.status === 'connecting') {
          if (!this.authenticated) store.setStatus('authenticating');
        } else {
          const pairingDrop = event.status === 'disconnected' && pending && typeof event.authStarted === 'boolean';
          if (pairingDrop && !event.authStarted && event.authResult == null && !pending.retried && pending.recovery === undefined) {
            // Give the SDK's error or recovery callback priority over a bare link loss.
            if (!pending.cancelRetry) pending.cancelRetry = captionDeadline(1200, () => {
              if (this.pending !== pending) return;
              pending.retried = true;
              pending.cancelRetry = undefined;
              this.dispatchConnect(pending);
            });
            return;
          }
          if (
            [
              'AuthBound',
              'AuthRefused',
              'AuthIllegal',
              'BoundOtherCharging',
              'BoundOtherNotCharging',
              'PairingRemoved',
            ].includes(event.label)
          ) {
            this.resumeDevice = undefined;
          }
          this.resetAutomaticSync();
          const failed = event.status === 'error' || pairingDrop;
          const sdkMessage = Platform.OS === 'android' && /[\u3400-\u9fff]/.test(event.message ?? '')
            ? 'The ring could not complete pairing. Check that it is awake and available, then retry.' : event.message;
          const reason = sdkMessage || (pairingDrop
            ? event.authStarted ? '戒指在身份验证期间断开。' : '蓝牙在身份验证前断开，重试后仍无法连接。'
            : '戒指已断开连接，请重试。');
          const details = [
            typeof event.state === 'number' ? `SDK ${event.state}` : '',
            typeof event.authResult === 'number' ? `验证结果 ${event.authResult}` : '',
          ].filter(Boolean);
          const error = new Error(details.length
            ? Platform.OS === 'android' ? `${reason} (${details.join(', ')})` : `${reason}（${details.join('，')}）`
            : reason);
          if (failed) store.setError(error.message);
          if (failed || store.status !== 'failed') store.setStatus(failed ? 'failed' : 'disconnected');
          this.settle(error);
        }
      }),
      events.addListener('yanqiangSmartTouchEvent', event => {
        if (Platform.OS !== 'android' || !this.captionsEnabled || !this.authenticated) return;
        if (event.event === 0x0103) {
          const take = this.takes.get(event.liveSessionId);
          if (!take) return;
          this.touchPress = {id: event.liveSessionId, take};
        } else if (event.event === 0x0106 && this.touchPress &&
            (!event.liveSessionId || event.liveSessionId === this.touchPress.id)) {
          this.finishTouchCapture();
        }
      }),
      events.addListener('yanqiangVoiceStatusUpdate', event => {
        const store = useRingStore.getState();
        if (
          !this.authenticated || (Platform.OS === 'android' && event.function != null && event.function !== 1) ||
          !['connected', 'recording', 'syncing'].includes(store.status)
        ) {
          return;
        }
        if (event.status === 'recording' || event.status === 'paused') {
          if (this.liveRecordingStartedAt === undefined && Platform.OS === 'android') {
            this.phoneCapture = event.status === 'recording' ? {
              started: Date.now(), cleanBefore: this.cleanSyncBeforeRecording,
              source: this.captionsEnabled ? this.audioSource : 'ring',
              enabled: ringPhoneControlEnabled().catch(() => false),
              take: this.takes.get(event.liveSessionId) ?? this.touchPress?.take,
            } : undefined;
            if (this.phoneCapture && this.captionsEnabled && this.audioSource === 'ring' && !this.phoneCapture.take) {
              // Stored-audio firmware can expose working state before the live observer is armed.
              const id = event.liveSessionId || 'stored-' + this.phoneCapture.started;
              this.phoneCapture.take = this.addTake(id, this.phoneCapture.started);
            }
            this.cleanSyncBeforeRecording = false;
          }
          this.liveRecordingStartedAt ??= Date.now();
          this.recordingObserved = true;
          this.readySignalHandled = false;
          this.clearAutoSyncTimer();
          store.setStatus('recording');
        } else if (event.status === 'syncing') {
          // Android can replay working state 5 after the SDK request has ended.
          if (Platform.OS !== 'android' || this.activeSync?.epoch === this.deviceEpoch)
            store.setStatus('syncing');
        } else if (
          event.status === 'idle' ||
          event.status === 'ready_to_sync'
        ) {
          if (this.touchPress && !this.recordingObserved && event.status === 'ready_to_sync') {
            this.finishTouchCapture();
            return;
          }
          // Keep the busy status until both BLE transfer and native conversion finish.
          store.setStatus(this.syncing ? 'syncing' : 'connected');
          if (
            this.recordingObserved ||
            (event.status === 'ready_to_sync' && !this.readySignalHandled)
          ) {
            this.finishObservedRecording();
          } else this.scheduleAutomaticSync();
        }
      }),
      events.addListener('yanqiangVoicePendingRecordings', event => {
        const {status, syncError, selectedDevice} = useRingStore.getState();
        // The storage poll keeps reporting the same pending file until it transfers.
        // Preserve a failed attempt for manual retry, a fresh capture or reconnect.
        if (this.authenticated && !this.syncing && !syncError && status === 'connected' &&
            event.macAddress?.toUpperCase() === selectedDevice?.id.toUpperCase()) {
          this.requestAutomaticSync();
        }
      }),
      events.addListener('yanqiangVoiceFileReady', (event: RingRecording & { attemptId?: number }) => {
        const {attemptId, ...file} = event;
        if (this.authenticated && this.acceptsSyncEvent(attemptId) && file.uri) {
          useRecordingStore.getState().merge([file]);
        }
      }),
      events.addListener('yanqiangVoiceSyncState', event => {
        if (!this.acceptsSyncEvent(event.attemptId)) return;
        if (event.phase === 'resume') useRingStore.setState({resumingRecording: true, syncStage: 'waiting'});
        if (event.phase === 'finish') useRingStore.setState({syncStage: 'saving'});
      }),
      events.addListener('yanqiangVoiceSyncProgress', event => {
        if (!this.acceptsSyncEvent(event.attemptId) || !Number.isFinite(event.progress)) return;
        useRingStore.setState({
          syncStage: 'downloading',
          syncProgress: Math.max(0, Math.min(100, event.progress)),
          currentSyncFile: Number.isInteger(event.currentFile) ? event.currentFile : 0,
          totalSyncFiles: Number.isInteger(event.totalFiles) ? event.totalFiles : 0,
        });
      }),
      events.addListener('yanqiangVoiceError', event => {
        if (event.code === 'YANQIANG_RECORDING_CONVERSION' || event.code === 'YANQIANG_BACKGROUND_SYNC') {
          if (event.attemptId !== undefined && !this.acceptsSyncEvent(event.attemptId)) return;
          useRingStore.getState().setSyncError(event.message || '录音转换失败');
          return;
        }
        if (event.code === 'YANQIANG_BLUETOOTH_OFF') this.resetAutomaticSync();
        const error = new Error(event.message || '戒指通信异常');
        useRingStore.getState().setError(error.message);
        useRingStore.getState().setStatus('failed');
        this.settle(error);
      }),
    );
    if (Platform.OS === 'android') {
      const unsubscribe = useRecordingStore.persist.onFinishHydration(() => this.restoreSavedRecordings());
      this.subscriptions.push({remove: unsubscribe});
      this.restoreSavedRecordings();
    }
    await vendorModule().initSdk();
    if (Platform.OS === 'android' && vendorModule().setLiveRingAudioEnabled) {
      this.subscriptions.push(events.addListener('yanqiangLiveAudio', event => this.liveAudio(event)));
      this.subscriptions.push({ remove: subscribeRingTranscriptionSettings(() => { void this.configureCaptions(); }) });
      await this.configureCaptions();
    }
    this.initialized = true;
  }

  async scan() {
    this.stopScan();
    const generation = this.scanGeneration;
    await this.permissions();
    await this.initialize();
    if (generation !== this.scanGeneration) {
      return;
    }
    useRingStore.getState().clearDevices();
    useRingStore.getState().setError(null);
    useRingStore.getState().setStatus('scanning');
    try {
      await vendorModule().startScan();
      if (generation !== this.scanGeneration) {
        vendorModule().stopScan();
        return;
      }
      this.scanTimer = setTimeout(() => this.stopScan(), 12000);
    } catch (error) {
      this.finishScan();
      throw error;
    }
  }

  private finishScan() {
    if (this.scanTimer) {
      clearTimeout(this.scanTimer);
    }
    if (useRingStore.getState().status === 'scanning') {
      useRingStore.getState().setStatus('idle');
    }
  }

  stopScan() {
    this.scanGeneration += 1;
    if (this.scanTimer) {
      clearTimeout(this.scanTimer);
    }
    if (this.initialized) {
      vendorModule().stopScan();
    }
    this.finishScan();
  }

  async connect(device: RingDevice, recovery?: number) {
    const epoch = this.deviceEpoch;
    const restoring = recovery !== undefined;
    await this.permissions(restoring);
    await this.initialize();
    if (restoring && (epoch !== this.deviceEpoch || !this.canRestore(device.id))) return;
    this.stopScan();
    if (this.pending) {
      const pending = this.pending;
      if (pending.id === device.id) return new Promise<void>((resolve, reject) => {
        pending.followers.push({ resolve, reject });
      });
      throw new Error('正在连接，请稍候。');
    }
    const store = useRingStore.getState();
    if (this.authenticated && store.selectedDevice?.id === device.id) {
      // The SDK may return silently when the selected ring is already connected.
      if (!['connected', 'syncing', 'recording'].includes(store.status)) store.setStatus('connected');
      return;
    }
    if (this.resumeDevice?.id !== device.id) this.resumeDevice = undefined;
    this.resetAutomaticSync();
    useRingStore.getState().selectDevice(device);
    useRingStore.getState().setError(null);
    useRingStore.getState().setSyncError(null);
    useRingStore.getState().setStatus('connecting');
    return new Promise<void>((resolve, reject) => {
      this.pending = { id: device.id, recovery, resolve, reject, retried: false, followers: [] };
      const timeout = Platform.OS === 'android' ? ANDROID_CONNECT_TIMEOUT_MS : IOS_CONNECT_TIMEOUT_MS;
      this.cancelConnectTimeout = captionDeadline(timeout, () => {
        useRingStore.getState().setStatus('failed');
        this.settle(new Error('连接超时，请确认戒指已激活且未连接其他设备。'));
        vendorModule()
          .disconnect()
          .catch(() => {});
      });
      // Native connect resolves after dispatch; authenticated event means success.
      this.dispatchConnect(this.pending);
    });
  }

  private dispatchConnect(pending: PendingConnection) {
    const native = vendorModule();
    const attempt = pending.recovery === undefined ? native.connect(pending.id) :
      native.connectRecoveredRing!(pending.id, pending.recovery);
    attempt.catch(error => {
      if (this.pending !== pending) return;
      useRingStore.getState().setStatus('failed');
      this.settle(error);
    });
  }

  private settle(error?: Error) {
    this.cancelConnectTimeout?.();
    this.cancelConnectTimeout = undefined;
    const pending = this.pending;
    this.pending = undefined;
    if (!pending) return;
    pending.cancelRetry?.();
    if (error) {
      pending.reject(error);
      pending.followers.forEach(waiter => waiter.reject(error));
    } else {
      pending.resolve();
      pending.followers.forEach(waiter => waiter.resolve());
    }
  }

  async disconnect() {
    this.resumeDevice = undefined;
    this.resetAutomaticSync();
    this.settle(new Error('已取消连接'));
    await vendorModule().disconnect();
    useRingStore.getState().setStatus('disconnected');
  }

  async forget() {
    await this.disconnect();
    useRingStore.getState().selectDevice(null);
    await AsyncStorage.removeItem(LAST_DEVICE);
  }

  async reconnectLast() {
    const raw = await AsyncStorage.getItem(LAST_DEVICE);
    if (raw && useRingStore.getState().status === 'idle') {
      const device: RingDevice = JSON.parse(raw);
      this.resumeDevice = device;
      await this.connect(device);
    }
  }

  private canRestore(address: string) {
    const {status, selectedDevice} = useRingStore.getState();
    return !this.pending && ['idle', 'disconnected', 'failed'].includes(status) &&
      (!selectedDevice || selectedDevice.id === address);
  }

  async restoreInBackground(address: string, recovery: number) {
    const epoch = this.deviceEpoch;
    if (Platform.OS !== 'android' || !address || !vendorModule().connectRecoveredRing ||
        !await liveRingTranscriptionEnabled()) return;
    const raw = await AsyncStorage.getItem(LAST_DEVICE);
    if (!raw || epoch !== this.deviceEpoch || !this.canRestore(address)) return;
    const device: RingDevice = JSON.parse(raw);
    if (device.id !== address) return;
    await this.connect(device, recovery);
  }

  syncRecordings() {
    return this.transferRecordings(false);
  }

  private async transferRecordings(automatic: boolean) {
    if (this.syncing) {
      throw new Error('录音正在同步，请稍候。');
    }
    if (useRingStore.getState().status !== 'connected') {
      throw new Error('请先连接戒指，并结束当前录音。');
    }
    const epoch = this.deviceEpoch;
    const knownFiles = new Set(
      useRecordingStore.getState().files.map(file => recordingKey(file.uri)),
    );
    // A ring file synced after handset dictation is a different recording.
    const commandRecordedAt = this.phoneCapture?.source !== 'phone' &&
      (automatic || !this.phoneCapture?.touchOnly) ? this.completedRecordingAt : undefined;
    const capture = automatic ? this.phoneCapture : undefined;
    this.phoneCapture = undefined;
    this.cleanSyncBeforeRecording = false;
    this.completedRecordingAt = undefined;
    this.clearAutoSyncTimer();
    this.autoSyncPending = false;
    this.readySignalHandled = true;
    const native = vendorModule();
    const scoped = Platform.OS === 'android' && typeof native.syncVoiceRecordingsForAttempt === 'function';
    const attempt: SyncAttempt = {id: ++this.nextSyncId, epoch, scoped};
    this.activeSync = attempt;
    useRingStore.setState({resumingRecording: false, syncStage: 'waiting', currentSyncFile: 0,
      totalSyncFiles: 0, syncError: null, syncProgress: 0, status: 'syncing'});
    try {
      // A dropped Android link may leave its bridge request unsettled. Release this
      // caller on disconnect and identify callbacks from any replacement transfer.
      const interrupted = new Promise<never>((_, reject) => {
        attempt.interrupt = () => reject(new Error('Ring disconnected during transfer.'));
      });
      const result = await Promise.race([interrupted,
        scoped ? native.syncVoiceRecordingsForAttempt!(attempt.id) : native.syncVoiceRecordings()]);
      if (epoch === this.deviceEpoch && this.authenticated) {
        useRecordingStore.getState().merge(result.files || []);
        const newFiles = useRecordingStore
          .getState()
          .files.filter(file => !knownFiles.has(recordingKey(file.uri)));
        this.cleanSyncBeforeRecording = result.cleanTransfer === true && !this.recordingObserved &&
          this.completedRecordingAt === undefined;
        const freshClock = !!capture?.finished && result.freshRecordingTime !== undefined &&
          result.freshRecordingTime >= capture.started - 15_000 && result.freshRecordingTime <= capture.finished + 15_000;
        // A single file from an observed live recording can safely inherit its start time.
        // Batch imports/offline recordings retain unknown provenance and require confirmation.
        if (
          newFiles.length === 1 &&
          !result.skippedLongFiles &&
          commandRecordedAt && (!capture?.touchOnly || (freshClock && result.freshRecordingUri === newFiles[0].uri)) &&
          Date.now() - commandRecordedAt < 10 * 60 * 1000
        ) {
          useRecordingStore
            .getState()
            .merge([{ ...newFiles[0], source: 'ring', commandRecordedAt }]);
          if (capture?.finished && result.freshRecordingUri === newFiles[0].uri &&
              (capture.cleanBefore || freshClock)) {
            if (capture.take) capture.take.acceptFile(newFiles[0]);
            else void processLiveRingRecording(newFiles[0], capture.finished, capture.enabled,
              () => this.deviceEpoch === epoch && this.authenticated);
          }
        }
        useRingStore.getState().setSyncProgress(100);
      }
    } catch (error) {
      if (Platform.OS === 'android' && this.activeSync !== attempt) return;
      if (epoch === this.deviceEpoch) {
        const native = error as { code?: string; message?: string } | null;
        const detail = native?.code === 'YANQIANG_SYNC_START_FAILED' || native?.code === 'YANQIANG_SYNC_TIMEOUT' ||
          native?.code === 'YANQIANG_SYNC_FINISH_FAILED' || native?.code === 'YANQIANG_RECORDING_CONVERSION';
        useRingStore.getState().setSyncError(detail && native?.message ? native.message : '录音同步未完成，请重试');
      }
      throw error;
    } finally {
      if (this.activeSync === attempt) {
        this.activeSync = undefined;
        if (epoch === this.deviceEpoch && useRingStore.getState().status === 'syncing') {
          useRingStore.getState().setStatus('connected');
        }
        this.scheduleAutomaticSync();
      }
    }
  }
}
export const ringConnectionService = new RingConnectionService();
