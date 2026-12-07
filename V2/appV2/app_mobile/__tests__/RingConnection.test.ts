import AsyncStorage from '@react-native-async-storage/async-storage';
import { ringConnectionService } from '../src/ring/RingConnectionService';
import { useRingStore } from '../src/ring/store/useRingStore';
import { vendorEvents, vendorModule } from '../src/ring/native';
import { AppState, NativeModules, PermissionsAndroid, Platform, type AppStateStatus } from 'react-native';
import * as recognition from '../src/services/transcriptionApi';
import * as ringControls from '../src/services/ringPhoneControlSettings';
import { useRecordingStore } from '../src/ring/store/useRecordingStore';

jest.mock('../src/ring/native', () => {
  const handlers = new Map();
  const module = {
    initSdk: jest.fn().mockResolvedValue(true),
    startScan: jest.fn().mockResolvedValue(true),
    stopScan: jest.fn(),
    connect: jest.fn().mockResolvedValue(true),
    connectRecoveredRing: jest.fn().mockResolvedValue(true),
    disconnect: jest.fn().mockResolvedValue(true),
    waitForRecordingSync: jest.fn((delay: number) => new Promise<void>(resolve => setTimeout(resolve, delay))),
    listSavedRingRecordings: jest.fn().mockResolvedValue([]),
    syncVoiceRecordings: jest.fn().mockResolvedValue({ files: [] }),
  };
  return {
    vendorModule: () => module,
    vendorEvents: () => ({
      addListener: (name: string, handler: (event: unknown) => void) => {
        handlers.set(name, handler);
        return { remove: () => handlers.delete(name) };
      },
      emit: (name: string, event: unknown) => handlers.get(name)?.(event),
    }),
  };
});

function emit(name: string, event: unknown) {
  (
    vendorEvents() as unknown as {
      emit: (name: string, event: unknown) => void;
    }
  ).emit(name, event);
}
let changeAppState: (state: AppStateStatus) => void;
beforeAll(async () => {
  AppState.currentState = 'active';
  jest
    .spyOn(AppState, 'addEventListener')
    .mockImplementation((_event, handler) => {
      changeAppState = handler;
      return { remove: jest.fn() };
    });
  await ringConnectionService.initialize();
});
beforeEach(() => {
  jest.clearAllMocks();
  changeAppState('active');
  useRingStore.setState({
    status: 'idle',
    devices: [],
    selectedDevice: null,
    errorMessage: null,
    syncError: null,
  });
  useRecordingStore.setState({ files: [], deletedUris: [] });
  (vendorModule().syncVoiceRecordings as jest.Mock).mockResolvedValue({
    files: [],
  });
});
afterEach(async () => {
  await ringConnectionService.disconnect();
  jest.useRealTimers();
});

test('background service recovery only resumes the opted-in saved ring with existing permissions', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android');
  const captions = jest.spyOn(ringControls, 'liveRingTranscriptionEnabled').mockResolvedValue(false);
  const granted = jest.spyOn(PermissionsAndroid, 'check').mockResolvedValue(false);
  const prompt = jest.spyOn(PermissionsAndroid, 'requestMultiple');
  const device = {id: 'AA:01', name: 'Ring'};
  try {
    await AsyncStorage.setItem('supr-last-ring', JSON.stringify(device));
    changeAppState('background');
    await ringConnectionService.restoreInBackground(device.id, 7);
    captions.mockResolvedValue(true);
    await ringConnectionService.restoreInBackground('OTHER', 7);
    expect(granted).not.toHaveBeenCalled();
    await expect(ringConnectionService.restoreInBackground(device.id, 7)).rejects.toThrow('Bluetooth permission');
    expect(vendorModule().connectRecoveredRing).not.toHaveBeenCalled();
    granted.mockResolvedValue(true);
    const task = ringConnectionService.restoreInBackground(device.id, 7);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(vendorModule().connectRecoveredRing).toHaveBeenCalledWith(device.id, 7);
    expect(vendorModule().connect).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
    emit('yanqiangVoiceConnectionChanged', {status:'connected', macAddress:device.id});
    await task;
    expect(useRingStore.getState().status).toBe('connected');
  } finally {
    platform.restore(); captions.mockRestore(); granted.mockRestore(); prompt.mockRestore();
    await AsyncStorage.removeItem('supr-last-ring');
  }
});

test('explicit disconnect during a background permission check cancels the pending recovery', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android');
  const captions = jest.spyOn(ringControls, 'liveRingTranscriptionEnabled').mockResolvedValue(true);
  let resolvePermission!: (value: boolean) => void;
  const permission = new Promise<boolean>(resolve => { resolvePermission = resolve; });
  const check = jest.spyOn(PermissionsAndroid, 'check').mockReturnValue(permission);
  const device = {id:'AA:01', name:'Ring'};
  try {
    useRingStore.setState({status:'disconnected', selectedDevice:device});
    await AsyncStorage.setItem('supr-last-ring', JSON.stringify(device));
    const task = ringConnectionService.restoreInBackground(device.id, 7);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(check).toHaveBeenCalled();
    await ringConnectionService.disconnect();
    resolvePermission(true);
    await task;
    expect(vendorModule().connectRecoveredRing).not.toHaveBeenCalled();
    expect(useRingStore.getState().status).toBe('disconnected');
  } finally {
    platform.restore(); captions.mockRestore(); check.mockRestore();
    await AsyncStorage.removeItem('supr-last-ring');
  }
});

test('native dispatch is not treated as an authenticated connection', async () => {
  const task = ringConnectionService.connect({
    id: 'AA:01',
    name: 'Recording Ring',
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(vendorModule().connect).toHaveBeenCalledWith('AA:01');
  expect(useRingStore.getState().status).toBe('connecting');
  emit('yanqiangVoiceConnectionChanged', {
    status: 'connected',
    macAddress: 'OTHER',
  });
  expect(useRingStore.getState().status).toBe('connecting');
  emit('yanqiangVoiceConnectionChanged', {
    status: 'connected',
    macAddress: 'AA:01',
  });
  await task;
  expect(useRingStore.getState().status).toBe('connected');
  emit('yanqiangVoiceConnectionChanged', {
    status: 'disconnected',
    macAddress: 'AA:01',
  });
  expect(useRingStore.getState().status).toBe('disconnected');
});

test('vendor errors reject connection instead of showing success', async () => {
  const task = ringConnectionService.connect({
    id: 'AA:02',
    name: 'Recording Ring',
  });
  const outcome = task.catch(error => error);
  await new Promise<void>(resolve => setImmediate(resolve));
  emit('yanqiangVoiceConnectionChanged', {
    status: 'error',
    macAddress: 'AA:02',
    message: '鉴权失败',
  });
  expect((await outcome).message).toBe('鉴权失败');
  expect(useRingStore.getState().status).toBe('failed');
});

test('scan deduplicates actual native results and stops cleanly', async () => {
  await ringConnectionService.scan();
  emit('yanqiangVoiceScanEvent', {
    type: 'device',
    macAddress: 'AA:03',
    name: 'Ring',
  });
  emit('yanqiangVoiceScanEvent', {
    type: 'device',
    macAddress: 'AA:03',
    name: 'Ring',
    rssi: -50,
  });
  expect(useRingStore.getState().devices).toHaveLength(1);
  expect(useRingStore.getState().devices[0].rssi).toBe(-50);
  ringConnectionService.stopScan();
  expect(useRingStore.getState().status).toBe('idle');
});

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
async function connected() {
  const task = ringConnectionService.connect({
    id: 'AA:AUTO',
    name: 'AIZO RING',
  });
  await flush();
  emit('yanqiangVoiceConnectionChanged', {
    status: 'connected',
    macAddress: 'AA:AUTO',
  });
  await task;
}
async function advance(ms = 1200) {
  jest.advanceTimersByTime(ms);
  await flush();
}

test('a pre-authentication disconnect retries once and still waits for vendor success', async () => {
  jest.useFakeTimers();
  const device = { id: 'AA:12', name: 'AIZO' };
  const connect = ringConnectionService.connect(device);
  const sameSelection = ringConnectionService.connect(device);
  await flush();
  const event = 'yanqiangVoiceConnectionChanged';
  const drop = { status: 'disconnected', macAddress: device.id, authStarted: false };
  emit(event, drop);
  emit(event, drop);
  await advance();
  expect(vendorModule().connect).toHaveBeenCalledTimes(2);
  expect(useRingStore.getState().status).toBe('connecting');
  emit(event, { status: 'connected', macAddress: device.id });
  await Promise.all([connect, sameSelection]);
  await ringConnectionService.connect(device);
  expect(vendorModule().connect).toHaveBeenCalledTimes(2);
});

test('a binding error following a link drop cancels the retry and preserves the SDK result', async () => {
  jest.useFakeTimers();
  const device = { id: 'AA:13', name: 'AIZO' };
  const attempt = ringConnectionService.connect(device).catch(error => error.message);
  await flush();
  const event = 'yanqiangVoiceConnectionChanged';
  emit(event, { status: 'disconnected', macAddress: device.id, authStarted: false });
  emit(event, { status: 'error', macAddress: device.id, message: '绑定失败', state: 1001, authResult: 35 });
  emit(event, { status: 'disconnected', macAddress: device.id, authStarted: true });
  await advance();
  expect(await attempt).toMatch(/1001.*35/);
  expect(useRingStore.getState().errorMessage).toMatch(/1001.*35/);
  expect(useRingStore.getState().status).toBe('failed');
  expect(vendorModule().connect).toHaveBeenCalledTimes(1);
});

test('Android completes a pre-auth retry outside Spur while JS frame timers stay paused', async () => {
  jest.useFakeTimers();
  const os = jest.replaceProperty(Platform, 'OS', 'android');
  const granted = jest.spyOn(PermissionsAndroid, 'requestMultiple').mockImplementation(async names =>
    Object.fromEntries(names.map(name => [name, PermissionsAndroid.RESULTS.GRANTED])) as
      Awaited<ReturnType<typeof PermissionsAndroid.requestMultiple>>);
  const original = NativeModules.SpurTranscriptOverlay;
  const deadlines = new Map<number, { token: number; complete: (elapsed: boolean) => void }>();
  const cancelDeadline = jest.fn();
  NativeModules.SpurTranscriptOverlay = {
    waitForDeadline: (token: number, delay: number) => new Promise<boolean>(complete => {
      deadlines.set(delay, { token, complete });
    }),
    cancelDeadline,
  };
  try {
    const device = { id: 'AA:BG', name: 'AIZO' };
    const connection = ringConnectionService.connect(device);
    await flush();
    changeAppState('background');
    emit('yanqiangVoiceConnectionChanged', { status: 'disconnected', macAddress: device.id, authStarted: false });
    expect(vendorModule().connect).toHaveBeenCalledTimes(1);
    deadlines.get(1200)!.complete(true);
    await flush();
    expect(vendorModule().connect).toHaveBeenCalledTimes(2);
    emit('yanqiangVoiceConnectionChanged', { status: 'connected', macAddress: device.id });
    await connection;
    expect(cancelDeadline).toHaveBeenCalledWith(deadlines.get(90_000)!.token);
    deadlines.get(90_000)!.complete(true);
    await flush();
    expect(useRingStore.getState().status).toBe('connected');
    expect(vendorModule().disconnect).not.toHaveBeenCalled();
  } finally {
    NativeModules.SpurTranscriptOverlay = original;
    granted.mockRestore();
    os.restore();
  }
});

test('a second pre-authentication drop ends pairing and a cancelled attempt never retries', async () => {
  jest.useFakeTimers();
  const device = { id: 'AA:14', name: 'AIZO' };
  const first = ringConnectionService.connect(device).catch(error => error.message);
  const drop = () => emit('yanqiangVoiceConnectionChanged', {
    status: 'disconnected', macAddress: device.id, authStarted: false,
  });
  await flush();
  drop();
  await advance();
  drop();
  expect(await first).toMatch(/身份验证前/);
  const second = ringConnectionService.connect(device).catch(error => error.message);
  await flush();
  drop();
  await ringConnectionService.disconnect();
  await advance();
  expect(await second).toMatch(/取消/);
  expect(vendorModule().connect).toHaveBeenCalledTimes(3);
});

test('Android lets the vendor handshake finish after the old 30-second cutoff', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android');
  const permissions = jest
    .spyOn(PermissionsAndroid, 'requestMultiple')
    .mockResolvedValue(
      Object.fromEntries(
        Object.values(PermissionsAndroid.PERMISSIONS).map(name => [
          name,
          PermissionsAndroid.RESULTS.GRANTED,
        ]),
      ) as Awaited<ReturnType<typeof PermissionsAndroid.requestMultiple>>,
    );
  jest.useFakeTimers();
  try {
    const task = ringConnectionService.connect({ id: 'AA:SLOW', name: 'AIZO RING' });
    const outcome = task.catch(error => error);
    await flush();
    await advance(65_000);
    expect(useRingStore.getState().status).toBe('connecting');
    expect(vendorModule().disconnect).not.toHaveBeenCalled();
    emit('yanqiangVoiceConnectionChanged', { status: 'connected', macAddress: 'AA:SLOW' });
    expect(await outcome).toBeUndefined();
  } finally {
    permissions.mockRestore();
    platform.restore();
  }
});

function status(value: string) {
  emit('yanqiangVoiceStatusUpdate', { status: value, function: 1 });
}

describe('foreground automatic recording sync', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
  });
  test('checks once on authenticated connection, ignores repeated ready/idle echoes', async () => {
    await connected();
    expect(vendorModule().syncVoiceRecordings).not.toHaveBeenCalled();
    await advance();
    expect(vendorModule().syncVoiceRecordings).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i++) {
      status('ready_to_sync');
      status('idle');
    }
    emit('yanqiangVoiceConnectionChanged', {
      status: 'connected',
      macAddress: 'AA:AUTO',
    });
    await advance(10000);
    expect(vendorModule().syncVoiceRecordings).toHaveBeenCalledTimes(1);
  });
  test('recording end synchronizes to the library without opening device page', async () => {
    await connected();
    await advance();
    const file = {
      name: 'auto.m4a',
      uri: 'file:///voice-recordings/auto.m4a',
      size: 100,
      timestamp: 1,
    };
    (vendorModule().syncVoiceRecordings as jest.Mock).mockResolvedValue({
      files: [file],
    });
    status('recording');
    await advance(10000);
    expect(vendorModule().syncVoiceRecordings).toHaveBeenCalledTimes(1);
    status('ready_to_sync');
    status('ready_to_sync');
    status('idle');
    await advance();
    expect(vendorModule().syncVoiceRecordings).toHaveBeenCalledTimes(2);
    expect(useRecordingStore.getState().files).toEqual([
      { ...file, source: 'ring', commandRecordedAt: expect.any(Number) },
    ]);
    expect(useRingStore.getState().status).toBe('connected');
    expect(useRingStore.getState().syncProgress).toBe(100);
  });
  test('a mixed batch never attributes its surviving short clip to a skipped recording', async () => {
    await connected();
    await advance();
    const file = { name: 'short.ogg', uri: 'file:///voice-recordings/short.ogg', timestamp: 1, size: 48 };
    (vendorModule().syncVoiceRecordings as jest.Mock).mockResolvedValueOnce({files: [file], skippedLongFiles: 1});
    status('recording');
    status('idle');
    await advance();
    expect(useRecordingStore.getState().files).toEqual([file]);
    expect(useRingStore.getState().status).toBe('connected');
  });

  test('idle after recording also works, and a second recording gets its own sync', async () => {
    await connected();
    await advance();
    for (let i = 0; i < 2; i++) {
      status('recording');
      status('paused');
      status('idle');
      await advance();
    }
    expect(vendorModule().syncVoiceRecordings).toHaveBeenCalledTimes(3);
  });
  test('iOS background defers the scheduled sync and returning foreground checks only once', async () => {
    await connected();
    changeAppState('background');
    status('recording');
    status('ready_to_sync');
    await advance(10000);
    expect(vendorModule().syncVoiceRecordings).not.toHaveBeenCalled();
    changeAppState('active');
    changeAppState('active');
    await advance();
    expect(vendorModule().syncVoiceRecordings).toHaveBeenCalledTimes(1);
  });
  test('disconnect cancels pending sync and ignores late results', async () => {
    await connected();
    await ringConnectionService.disconnect();
    await advance();
    expect(vendorModule().syncVoiceRecordings).not.toHaveBeenCalled();
    await connected();
    let finish!: (value: unknown) => void;
    (vendorModule().syncVoiceRecordings as jest.Mock).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve;
        }),
    );
    await advance();
    await ringConnectionService.disconnect();
    finish({
      files: [{ uri: 'file:///late.m4a', name: 'late', timestamp: 1, size: 1 }],
    });
    await flush();
    expect(useRecordingStore.getState().files).toEqual([]);
    expect(useRingStore.getState().status).toBe('disconnected');
  });

  test('a new connection never accepts old file events and resumes its own pending sync', async () => {
    await connected();
    let finish!: (value: unknown) => void;
    (vendorModule().syncVoiceRecordings as jest.Mock).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve;
        }),
    );
    await advance();
    await ringConnectionService.disconnect();
    await connected();
    const lateFile = {
      uri: 'file:///late.m4a',
      name: 'late',
      size: 1,
      timestamp: 1,
    };
    emit('yanqiangVoiceFileReady', lateFile);
    expect(useRecordingStore.getState().files).toEqual([]);
    finish({ files: [lateFile] });
    await flush();
    await advance();
    expect(useRecordingStore.getState().files).toEqual([]);
    expect(vendorModule().syncVoiceRecordings).toHaveBeenCalledTimes(2);
  });
  test('manual sync consumes pending auto sync, holding busy state through native conversion', async () => {
    await connected();
    let finish!: (value: unknown) => void;
    (vendorModule().syncVoiceRecordings as jest.Mock).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve;
        }),
    );
    const task = ringConnectionService.syncRecordings();
    emit('yanqiangVoiceConnectionChanged', {
      status: 'connecting',
      macAddress: 'AA:AUTO',
    });
    status('syncing');
    status('idle');
    status('ready_to_sync');
    emit('yanqiangVoiceConnectionChanged', {
      status: 'connected',
      macAddress: 'AA:AUTO',
    });
    expect(useRingStore.getState().status).toBe('syncing');
    await advance(10000);
    expect(vendorModule().syncVoiceRecordings).toHaveBeenCalledTimes(1);
    finish({ files: [] });
    await task;
    await advance(10000);
    expect(vendorModule().syncVoiceRecordings).toHaveBeenCalledTimes(1);
  });
  test('failure exposes home retry instead of repeatedly requesting', async () => {
    await connected();
    (vendorModule().syncVoiceRecordings as jest.Mock).mockRejectedValueOnce(
      new Error('transfer failed'),
    );
    await advance();
    expect(useRingStore.getState().syncError).toContain('同步未完成');
    status('ready_to_sync');
    status('idle');
    await advance(60000);
    expect(vendorModule().syncVoiceRecordings).toHaveBeenCalledTimes(1);
    await ringConnectionService.syncRecordings();
    expect(useRingStore.getState().syncError).toBeNull();
  });
  test('new recording ending during conversion queues one follow-up sync', async () => {
    await connected();
    let finish!: (value: unknown) => void;
    (vendorModule().syncVoiceRecordings as jest.Mock).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve;
        }),
    );
    await advance();
    status('recording');
    status('ready_to_sync');
    expect(useRingStore.getState().status).toBe('syncing');
    await advance();
    expect(vendorModule().syncVoiceRecordings).toHaveBeenCalledTimes(1);
    finish({ files: [] });
    await flush();
    await advance();
    expect(vendorModule().syncVoiceRecordings).toHaveBeenCalledTimes(2);
  });
});

test('audio conversion errors leave an authenticated ring connected', async () => {
  await connected();
  emit('yanqiangVoiceError', {
    code: 'YANQIANG_RECORDING_CONVERSION',
    message: '转码失败',
  });
  expect(useRingStore.getState().status).toBe('connected');
  expect(useRingStore.getState().syncError).toBe('转码失败');
});

test('foreground return reconnects after link loss but respects manual disconnect', async () => {
  await connected();
  changeAppState('background');
  emit('yanqiangVoiceConnectionChanged', {
    status: 'disconnected',
    macAddress: 'AA:AUTO',
  });
  changeAppState('active');
  await flush();
  expect(vendorModule().connect).toHaveBeenCalledTimes(2);
  emit('yanqiangVoiceConnectionChanged', {
    status: 'connected',
    macAddress: 'AA:AUTO',
  });
  await ringConnectionService.disconnect();
  changeAppState('background');
  changeAppState('active');
  await flush();
  expect(vendorModule().connect).toHaveBeenCalledTimes(2);
});


describe('Android connected-device audio sync', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.replaceProperty(Platform, 'OS', 'android');
    jest.spyOn(PermissionsAndroid, 'requestMultiple').mockImplementation(async names =>
      Object.fromEntries(names.map(name => [name, PermissionsAndroid.RESULTS.GRANTED])) as Awaited<ReturnType<typeof PermissionsAndroid.requestMultiple>>);
  });
  afterEach(() => { jest.restoreAllMocks(); });

  test('a new link syncs while the old bridge request is unsettled and ignores its late callbacks', async () => {
    const native = vendorModule();
    let finishOld!: (result: {files: never[]}) => void;
    let failNew!: (error: Error) => void;
    const receive = jest.fn<ReturnType<typeof native.syncVoiceRecordings>, [number]>()
      .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { failNew = reject; }))
      .mockResolvedValue({files: []});
    native.syncVoiceRecordingsForAttempt = receive;
    try {
      await connected();
      const oldTask = ringConnectionService.syncRecordings();
      const oldId = receive.mock.calls[0][0];
      emit('yanqiangVoiceSyncProgress', {attemptId: oldId, progress: 1});
      expect(useRingStore.getState().syncProgress).toBe(1);
      emit('yanqiangVoiceConnectionChanged', {status: 'disconnected', macAddress: 'AA:AUTO'});
      await oldTask;
      await connected();
      await advance();
      const newId = receive.mock.calls[1][0];
      expect(newId).not.toBe(oldId);
      emit('yanqiangVoiceSyncProgress', {attemptId: newId, progress: 10, currentFile: 2, totalFiles: 4});
      emit('yanqiangVoiceSyncProgress', {attemptId: oldId, progress: 85});
      emit('yanqiangVoiceSyncState', {attemptId: oldId, phase: 'finish'});
      emit('yanqiangVoiceFileReady', {attemptId: oldId, uri: 'file:///old.ogg', size: 64});
      finishOld({files: []});
      await flush();
      expect(useRingStore.getState()).toMatchObject({status: 'syncing', syncProgress: 10,
        syncStage: 'downloading', currentSyncFile: 2, totalSyncFiles: 4});
      expect(useRecordingStore.getState().files).toEqual([]);
      emit('yanqiangVoiceSyncState', {attemptId: newId, phase: 'resume'});
      expect(useRingStore.getState()).toMatchObject({syncStage: 'waiting', resumingRecording: true});
      emit('yanqiangVoiceSyncState', {attemptId: newId, phase: 'finish'});
      expect(useRingStore.getState().syncStage).toBe('saving');
      failNew(Object.assign(new Error('Transfer interrupted.'), {code: 'YANQIANG_SYNC_FINISH_FAILED'}));
      await flush();
      expect(useRingStore.getState()).toMatchObject({status: 'connected', syncError: 'Transfer interrupted.'});
      for (let poll = 0; poll < 3; poll++) {
        emit('yanqiangVoicePendingRecordings', {macAddress: 'AA:AUTO'});
        await advance();
      }
      expect(receive).toHaveBeenCalledTimes(2);
      await ringConnectionService.syncRecordings();
      expect(receive).toHaveBeenCalledTimes(3);
      expect(useRingStore.getState()).toMatchObject({status: 'connected', syncError: null});
    } finally {
      delete native.syncVoiceRecordingsForAttempt;
    }
  });

  test('a live ring press while another app is open executes the final transcript once', async () => {
    const file = { name: 'command.ogg', uri: 'file:///voice-recordings/command.ogg', size: 45, timestamp: 42 };
    const recognize = jest.spyOn(recognition, 'transcribe').mockResolvedValue('打开微信。');
    const report = jest.spyOn(ringControls, 'reportRingCommandResult').mockImplementation(() => {});
    jest.spyOn(ringControls, 'ringPhoneControlEnabled').mockResolvedValue(true);
    const native = NativeModules.SpurPhoneActions;
    const openApp = jest.fn().mockResolvedValue('Opened WeChat.');
    NativeModules.SpurPhoneActions = { openApp };
    try {
      await connected();
      (vendorModule().syncVoiceRecordings as jest.Mock).mockResolvedValueOnce({ files: [], cleanTransfer: true });
      await advance();
      changeAppState('background');
      status('recording');
      status('idle');
      // This ring's clock is wrong. The preceding clean sync and a newly delivered file identify the clip.
      (vendorModule().syncVoiceRecordings as jest.Mock).mockResolvedValue({
        files: [file], cleanTransfer: true, freshRecordingUri: file.uri, freshRecordingTime: 42,
      });
      await advance();
      await flush();
      expect(openApp).toHaveBeenCalledWith('wechat');
      expect(report).toHaveBeenCalledWith('Opened WeChat.', expect.stringMatching(/^stored-\d+$/));
      expect(useRecordingStore.getState().files[0].transcript).toBe('打开微信。');
      changeAppState('active');
      status('ready_to_sync');
      await advance();
      await ringConnectionService.syncRecordings();
      expect(recognize).toHaveBeenCalledTimes(1);
      expect(openApp).toHaveBeenCalledTimes(1);
    } finally {
      NativeModules.SpurPhoneActions = native;
    }
  });

  test('offline imports, resumed files and a disabled switch never start command recognition', async () => {
    const recognize = jest.spyOn(recognition, 'transcribe').mockResolvedValue('Open WeChat');
    const enabled = jest.spyOn(ringControls, 'ringPhoneControlEnabled').mockResolvedValue(true);
    let seq = 0;
    function receive(fresh: boolean) {
      const file = { name: 'test.ogg', uri: 'file:///test-' + (++seq) + '.ogg', size: 20, timestamp: Date.now() };
      (vendorModule().syncVoiceRecordings as jest.Mock).mockResolvedValueOnce({
        files: [file], cleanTransfer: fresh, freshRecordingUri: fresh ? file.uri : undefined,
        freshRecordingTime: Date.now(),
      });
    }
    await connected();
    receive(true);
    await advance(); // initial offline batch
    status('recording');
    status('idle');
    receive(false);
    await advance(); // no fresh receipt
    enabled.mockResolvedValue(false);
    status('recording');
    status('idle');
    receive(true);
    await advance(); // disabled
    expect(recognize).not.toHaveBeenCalled();
  });

  test('a cached transfer can resume and a late transfer status cannot block retry', async () => {
    await connected();
    status('syncing');
    expect(useRingStore.getState().status).toBe('connected');
    let reject!: (error: Error) => void;
    (vendorModule().syncVoiceRecordings as jest.Mock).mockImplementationOnce(
      () => new Promise((_resolve, fail) => { reject = fail; }),
    );
    const task = ringConnectionService.syncRecordings();
    emit('yanqiangVoiceSyncState', {phase: 'resume', code: 7});
    emit('yanqiangVoiceSyncProgress', {progress: 38});
    expect(useRingStore.getState()).toMatchObject({status: 'syncing', resumingRecording: true, syncProgress: 38});
    const error = Object.assign(new Error('录音传输没有进展'), {code: 'YANQIANG_SYNC_TIMEOUT'});
    reject(error);
    await expect(task).rejects.toBe(error);
    status('syncing');
    expect(useRingStore.getState()).toMatchObject({status: 'connected', syncError: error.message});
    await ringConnectionService.syncRecordings();
    expect(useRingStore.getState()).toMatchObject({status: 'connected', resumingRecording: false, syncError: null});
  });

  test('finishing a recording while locked delivers the file without resuming or advancing JS timers', async () => {
    const wakeups: Array<() => void> = [];
    const wait = vendorModule().waitForRecordingSync as jest.Mock;
    wait.mockImplementation(() => new Promise<void>(resolve => wakeups.push(resolve)));
    const clip = { name:'locked.ogg', uri:'file:///voice-recordings/locked.ogg', timestamp:10, size:55 };
    try {
      await connected();
      changeAppState('background');
      status('recording');
      status('ready_to_sync');
      status('idle');
      (vendorModule().syncVoiceRecordings as jest.Mock).mockResolvedValueOnce({files:[clip]});
      wakeups.forEach(wake => wake());
      await flush();
      expect(vendorModule().syncVoiceRecordings).toHaveBeenCalledTimes(1);
      expect(useRecordingStore.getState().files[0]).toMatchObject(clip);
      expect(useRingStore.getState().status).toBe('connected');
      emit('yanqiangVoicePendingRecordings', {macAddress:'AA:OTHER'});
      expect(wait).toHaveBeenCalledTimes(2);
      emit('yanqiangVoicePendingRecordings', {macAddress:'AA:AUTO'});
      await ringConnectionService.disconnect();
      wakeups[wakeups.length-1]();
      await flush();
      expect(vendorModule().syncVoiceRecordings).toHaveBeenCalledTimes(1);
    } finally {
      wait.mockImplementation((delay: number) => new Promise<void>(resolve => setTimeout(resolve, delay)));
    }
  });

  test('a storage report recovers a missed recording-end event while the app stays in the background', async () => {
    await connected();
    await advance();
    changeAppState('background');
    emit('yanqiangVoicePendingRecordings', {macAddress:'AA:AUTO'});
    emit('yanqiangVoicePendingRecordings', {macAddress:'AA:AUTO'});
    await advance();
    expect(vendorModule().syncVoiceRecordings).toHaveBeenCalledTimes(2);
  });
});

test('Android notification permission is optional and prompted once across scans', async () => {
  const os = jest.replaceProperty(Platform, 'OS', 'android');
  const version = jest.spyOn(Platform, 'Version', 'get').mockReturnValue(34 as never);
  const permission = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
  await AsyncStorage.removeItem('spur-ring-message-notifications-requested');
  const ask = jest.spyOn(PermissionsAndroid, 'requestMultiple').mockImplementation(async names =>
    Object.fromEntries(names.map(name => [name, name === permission ? 'denied' : 'granted'])) as Awaited<ReturnType<typeof PermissionsAndroid.requestMultiple>>);
  try {
    await ringConnectionService.scan();
    expect(ask.mock.calls[0][0]).toContain(permission);
    ringConnectionService.stopScan();
    await ringConnectionService.scan();
    expect(ask.mock.calls[1][0]).not.toContain(permission);
    expect(vendorModule().startScan).toHaveBeenCalledTimes(2);
  } finally {
    ringConnectionService.stopScan();
    ask.mockRestore(); version.mockRestore(); os.restore();
  }
});
