import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeModules, Platform, ToastAndroid } from 'react-native';
import { create } from 'zustand';

const key = 'spur-ring-phone-commands-v1';
const everyPressKey = 'spur-ring-assistant-every-press-v1';
const liveKey = 'spur-ring-live-transcription-v1';
export type LiveAudioSource = 'ring' | 'phone';
const sourceKey = 'spur-ring-live-audio-source-v1';
const listeners = new Set<() => void>();

export function subscribeRingTranscriptionSettings(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyRingTranscriptionSettingsChanged(): void {
  listeners.forEach(listener => listener());
}

export async function liveRingTranscriptionEnabled(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  const setting = await AsyncStorage.getItem(liveKey);
  // Existing ring-command users already opted into ElevenLabs ring transcription.
  return setting === null ? ringPhoneControlEnabled() : setting === 'on';
}

export async function setLiveRingTranscriptionEnabled(enabled: boolean): Promise<void> {
  await AsyncStorage.setItem(liveKey, enabled ? 'on' : 'off');
  notifyRingTranscriptionSettingsChanged();
}

export async function getLiveAudioSource(): Promise<LiveAudioSource> {
  return (await AsyncStorage.getItem(sourceKey)) === 'phone' ? 'phone' : 'ring';
}

export async function setLiveAudioSource(source: LiveAudioSource): Promise<void> {
  await AsyncStorage.setItem(sourceKey, source);
  notifyRingTranscriptionSettingsChanged();
}

export async function ringPhoneControlEnabled(): Promise<boolean> {
  return Platform.OS === 'android' && (await AsyncStorage.getItem(key)) === 'on';
}

export async function setRingPhoneControlEnabled(enabled: boolean): Promise<void> {
  await AsyncStorage.setItem(key, enabled ? 'on' : 'off');
  notifyRingTranscriptionSettingsChanged();
}

export async function assistantOnEveryPress(): Promise<boolean> {
  return (await AsyncStorage.getItem(everyPressKey)) === 'on';
}

export async function setAssistantOnEveryPress(enabled: boolean): Promise<void> {
  await AsyncStorage.setItem(everyPressKey, enabled ? 'on' : 'off');
  notifyRingTranscriptionSettingsChanged();
}

export const useRingCommandFeedback = create<{ result: string }>(() => ({ result: '' }));
let feedbackSequence = 0;

export function reportRingCommandResult(result: string, overlaySession?: string): void {
  useRingCommandFeedback.setState({ result });
  if (Platform.OS !== 'android') return;
  const sequence = ++feedbackSequence;
  const overlay = NativeModules.SpurTranscriptOverlay;
  if (!overlaySession || !overlay?.handlesResultFeedback) {
    ToastAndroid.show(result, ToastAndroid.LONG);
    return;
  }
  void (async () => {
    try {
      if (await overlay.handlesResultFeedback(overlaySession) === true) return;
    } catch { /* Older or unavailable overlays leave the toast as feedback. */ }
    if (sequence === feedbackSequence) ToastAndroid.show(result, ToastAndroid.LONG);
  })();
}
