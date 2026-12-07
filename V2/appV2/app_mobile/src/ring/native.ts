import { NativeEventEmitter, NativeModules } from 'react-native';
import type { RingRecording } from './types';
export type LiveMetric = 'hr' | 'oxygen' | 'temp' | 'stress';
export type VitalsReading = { time: number } & Partial<
  Record<LiveMetric | 'hrv', number>
>;
export type SleepSession = {
  start: number;
  end: number;
  nap: boolean;
  minutes: number;
  deep: number;
  light: number;
  rem: number;
  awake: number;
};
export type ActivityTotals = {
  steps?: number;
  distance?: number;
  calories?: number;
};
type HealthResults = {
  activity: ActivityTotals;
  vitals: VitalsReading[];
  sleep: SleepSession[];
} & Record<LiveMetric, VitalsReading>;
type SyncResult = {
  files: RingRecording[];
  skippedLongFiles?: number;
  cleanTransfer?: boolean;
  freshRecordingUri?: string;
  freshRecordingTime?: number;
};
type VendorModule = {
  getActivityGoals(): Promise<Required<ActivityTotals>>;
  setActivityGoals(
    steps: number,
    calories: number,
    distance: number,
  ): Promise<boolean>;
  readRingHealth<K extends keyof HealthResults>(
    address: string,
    kind: K,
    day: number,
  ): Promise<HealthResults[K]>;
  initSdk(): Promise<boolean>;
  setLiveRingAudioEnabled?(enabled: boolean): Promise<void>;
  setLiveRingAudioSource?(source: 'ring' | 'phone'): Promise<void>;
  setPhoneMicArmed?(enabled: boolean): Promise<void>;
  isPhoneMicArmed?(): Promise<boolean>;
  startScan(): Promise<boolean>;
  stopScan(): void;
  connect(address: string): Promise<boolean>;
  connectRecoveredRing?(address: string, recovery: number): Promise<boolean>;
  finishRingRecovery?(recovery: number): void;
  disconnect(): Promise<boolean>;
  queryVoiceRecordingSummary(): Promise<{
    files: RingRecording[];
    fileCount: number;
  }>;
  waitForRecordingSync(delayMs: number): Promise<void>;
  listSavedRingRecordings(): Promise<RingRecording[]>;
  syncVoiceRecordings(): Promise<SyncResult>;
  syncVoiceRecordingsForAttempt?(attemptId: number): Promise<SyncResult>;
  playRecording(uri: string): Promise<boolean>;
  stopRecordingPlayback(): void;
};
export function vendorModule(): VendorModule {
  const native = NativeModules.YanqiangVoiceModule as VendorModule | undefined;
  if (!native) {
    throw new Error('戒指组件尚未加载，请安装最新的原生构建版本。');
  }
  return native;
}
export function vendorEvents() {
  vendorModule();
  return new NativeEventEmitter(NativeModules.YanqiangVoiceModule);
}
