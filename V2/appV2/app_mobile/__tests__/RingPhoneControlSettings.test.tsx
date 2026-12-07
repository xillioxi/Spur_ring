import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, NativeModules, PermissionsAndroid, Platform, Switch, Text, ToastAndroid } from 'react-native';
import { PrimaryButton } from '../src/components/PrimaryButton';
import { RingPhoneControlSettings } from '../src/screens/SettingsScreen';
import { ActionNeedsReview, requestReview, useRingActionReview } from '../src/services/agentActionReview';
import {
  assistantOnEveryPress, liveRingTranscriptionEnabled, ringPhoneControlEnabled, setLiveRingTranscriptionEnabled, setRingPhoneControlEnabled,
  subscribeRingTranscriptionSettings, reportRingCommandResult, useRingCommandFeedback,
} from '../src/services/ringPhoneControlSettings';

const previous = NativeModules.SpurPhoneActions;
const previousOverlay = NativeModules.SpurTranscriptOverlay;
const previousMics = NativeModules.YanqiangVoiceModule;
let renderer: TestRenderer.ReactTestRenderer;

test('a visible or dismissed caption owns result feedback and an unavailable overlay falls back to a toast', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  const toast = jest.spyOn(ToastAndroid,'show').mockImplementation(() => {});
  const handles = jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('Overlay disconnected'));
  NativeModules.SpurTranscriptOverlay = {handlesResultFeedback:handles};
  for (const id of ['on-screen','dismissed','off-screen','unavailable']) {
    reportRingCommandResult(id, id);
    expect(useRingCommandFeedback.getState().result).toBe(id);
    await Promise.resolve();
  }
  expect(handles.mock.calls).toEqual([['on-screen'],['dismissed'],['off-screen'],['unavailable']]);
  reportRingCommandResult('saved recording');
  NativeModules.SpurTranscriptOverlay = {};
  reportRingCommandResult('older Android bridge','last');
  expect(toast.mock.calls.map(args => args[0])).toEqual(['off-screen','unavailable','saved recording','older Android bridge']);
});

test('a slow overlay query cannot surface an old result after a newer take', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  const toast = jest.spyOn(ToastAndroid, 'show').mockImplementation(() => {});
  let settle!: (handled: boolean) => void;
  NativeModules.SpurTranscriptOverlay = {handlesResultFeedback:() => new Promise(resolve => { settle = resolve; })};
  reportRingCommandResult('previous','a');
  reportRingCommandResult('latest');
  settle(false);
  await Promise.resolve();
  expect(toast.mock.calls.map(args => args[0])).toEqual(['latest']);
  expect(useRingCommandFeedback.getState().result).toBe('latest');
});

test('using every press for the agent is an explicit persistent choice', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  await AsyncStorage.clear();
  await setRingPhoneControlEnabled(true);
  await act(() => { renderer = TestRenderer.create(<RingPhoneControlSettings hasTranscriptionKey />); });
  const control = () => renderer.root.findAllByType(Switch).find(s => s.props.accessibilityLabel === 'Use every press for the assistant')!;
  expect(control().props.value).toBe(false);
  await act(async () => control().props.onValueChange(true));
  expect(await assistantOnEveryPress()).toBe(true);
  expect(control().props.value).toBe(true);
  await act(async () => control().props.onValueChange(false));
  expect(await assistantOnEveryPress()).toBe(false);
});

test('ring connector reviews expose all arguments with captions off, confirm once, and cancel a new request', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  await AsyncStorage.clear();
  await setRingPhoneControlEnabled(true);
  await setLiveRingTranscriptionEnabled(false);
  const invoke = jest.fn().mockResolvedValue('Fixture list saved');
  const review = new ActionNeedsReview('Fixture notes', 'save_list', { title: 'Shopping list', entries: ['tea', 'rice'] });
  const question = requestReview('ring', 'Save a test list', review, invoke);
  await act(() => { renderer = TestRenderer.create(<RingPhoneControlSettings hasTranscriptionKey />); });
  const labels = () => renderer.root.findAllByType(Text).map(node => node.props.children);
  const button = (title: string) => renderer.root.findAllByType(PrimaryButton).find(node => node.props.title === title)!;
  expect(labels()).toContain(question);
  expect(question).toContain('{"title":"Shopping list","entries":["tea","rice"]}');
  const confirm = button('Confirm action').props.onPress;
  await act(async () => { confirm(); confirm(); });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(labels()).toContain('Service response\nFixture list saved');
  await act(() => { requestReview('ring', 'Save another test list', review, invoke); });
  await act(async () => { button('Cancel action').props.onPress(); });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(labels()).toContain('Action was not run.');
  invoke.mockRejectedValueOnce(new Error('Fixture is offline'));
  await act(() => { requestReview('ring', 'Save my test list', review, invoke); });
  await act(async () => { button('Confirm action').props.onPress(); });
  expect(labels()).toContain('Fixture is offline');
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  useRingActionReview.setState(useRingActionReview.getInitialState(), true);
  NativeModules.SpurPhoneActions = previous;
  NativeModules.SpurTranscriptOverlay = previousOverlay;
  NativeModules.YanqiangVoiceModule = previousMics;
  jest.restoreAllMocks();
});

test('choosing the phone microphone requires a separate foreground arm action', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  await AsyncStorage.clear();
  await setRingPhoneControlEnabled(true);
  let armed = false;
  const mic = {
    setLiveRingAudioSource: jest.fn(async (source: string) => { if (source === 'ring') armed = false; }),
    isPhoneMicArmed: jest.fn(async () => armed),
    setLiveRingAudioEnabled: jest.fn(async () => {}),
    setPhoneMicArmed: jest.fn(async (value: boolean) => {armed = value;}),
  };
  NativeModules.YanqiangVoiceModule = mic;
  jest.spyOn(PermissionsAndroid, 'check').mockResolvedValue(true);
  await act(() => {renderer = TestRenderer.create(<RingPhoneControlSettings hasTranscriptionKey />);});
  const radios = () => renderer.root.findAll(node => node.props.accessibilityRole === 'radio' && typeof node.type !== 'string');
  const first = radios()[0];
  const choose = (name: string) => radios().find(r => r.findAll(node => node.props.children === name).length)!;
  expect(first.props.accessibilityState.checked).toBe(true);
  await act(async () => choose('Phone microphone').props.onPress());
  expect(mic.setPhoneMicArmed).not.toHaveBeenCalled();
  await act(async () => renderer.root.findAllByType(PrimaryButton).find(b => b.props.title === 'Arm phone microphone')!.props.onPress());
  expect(mic.setPhoneMicArmed).toHaveBeenCalledWith(true);
  const liveSwitch = () => renderer.root.findAllByType(Switch).find(s => s.props.accessibilityLabel === 'Live ring transcription')!;
  await act(async () => liveSwitch().props.onValueChange(false));
  expect(mic.setPhoneMicArmed).toHaveBeenLastCalledWith(false);
  await act(async () => liveSwitch().props.onValueChange(true));
  expect(armed).toBe(false);
  await act(async () => choose('Ring microphone').props.onPress());
  expect(armed).toBe(false);
});

test('floating captions can be enabled independently of phone control accessibility', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  await AsyncStorage.clear();
  NativeModules.SpurPhoneActions = { status: async () => false };
  const overlay = { canDrawOverApps: jest.fn().mockResolvedValue(false), openOverlaySettings: jest.fn().mockResolvedValue(true) };
  NativeModules.SpurTranscriptOverlay = overlay;
  const transitions = jest.spyOn(AppState, 'addEventListener').mockClear();
  await act(() => { renderer = TestRenderer.create(<RingPhoneControlSettings hasTranscriptionKey />); });
  const live = renderer.root.findAllByType(Switch).find(s => s.props.accessibilityLabel === 'Live ring transcription')!;
  await act(async () => live.props.onValueChange(true));
  const button = renderer.root.findAllByType(PrimaryButton).find(b => b.props.title === 'Allow floating captions')!;
  await act(async () => button.props.onPress());
  expect(overlay.openOverlaySettings).toHaveBeenCalledTimes(1);
  overlay.canDrawOverApps.mockResolvedValue(true);
  await act(async () => transitions.mock.calls.find(([event]) => event === 'change')![1]('active'));
  expect(JSON.stringify(renderer.toJSON())).toContain('Display over other apps is enabled');
  expect(await ringPhoneControlEnabled()).toBe(false);
});

test('returning to Spur reports the actual last background window even when overlay permission is granted', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  await AsyncStorage.clear();
  await setRingPhoneControlEnabled(true);
  const overlay = {
    canDrawOverApps: jest.fn().mockResolvedValue(true),
    lastBackgroundWindow: jest.fn().mockResolvedValue(null),
    openOverlaySettings: jest.fn().mockResolvedValue(true),
  };
  NativeModules.SpurTranscriptOverlay = overlay;
  const transitions = jest.spyOn(AppState, 'addEventListener').mockClear();
  await act(() => { renderer = TestRenderer.create(<RingPhoneControlSettings hasTranscriptionKey />); });
  const visibleText = () => JSON.stringify(renderer.toJSON());
  expect(visibleText()).not.toContain('last background caption window');
  const refresh = () => act(async () => transitions.mock.calls.find(([event]) => event === 'change')![1]('active'));
  overlay.lastBackgroundWindow.mockResolvedValue('unavailable');
  await refresh();
  expect(visibleText()).toContain('Android could not open the last background caption window');
  const review = renderer.root.findAllByType(PrimaryButton).find(b => b.props.title === 'Review floating captions access')!;
  await act(async () => review.props.onPress());
  expect(overlay.openOverlaySettings).toHaveBeenCalledTimes(1);
  overlay.lastBackgroundWindow.mockResolvedValue('app-overlay');
  await refresh();
  expect(visibleText()).toContain('The last background caption window opened using Display over other apps');
  expect(visibleText()).not.toContain('Review floating captions access');
});

test('ring recording consent and Android accessibility activation are independent', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  await AsyncStorage.clear();
  const bridge = { status: jest.fn().mockResolvedValue(false), openSettings: jest.fn().mockResolvedValue(true) };
  NativeModules.SpurPhoneActions = bridge;
  const listen = jest.spyOn(AppState, 'addEventListener').mockClear();
  await act(() => { renderer = TestRenderer.create(<RingPhoneControlSettings hasTranscriptionKey={false} />); });
  const toggle = () => renderer.root.findAllByType(Switch).find(s => s.props.accessibilityLabel === 'Ring phone commands')!;
  expect(toggle().props.value).toBe(false);
  expect(JSON.stringify(renderer.toJSON())).toContain('Add your ElevenLabs key');
  await act(async () => renderer.root.findByType(PrimaryButton).props.onPress());
  expect(bridge.openSettings).toHaveBeenCalledTimes(1);
  bridge.status.mockResolvedValue(true);
  await act(async () => listen.mock.calls.find(([event]) => event === 'change')![1]('active'));
  expect(toggle().props.value).toBe(false);
  await act(async () => toggle().props.onValueChange(true));
  expect(await ringPhoneControlEnabled()).toBe(true);
  await act(async () => toggle().props.onValueChange(false));
  expect(await ringPhoneControlEnabled()).toBe(false);
});

test('existing ring commands enable live captions until the user chooses a separate caption setting', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  await AsyncStorage.clear();
  await setRingPhoneControlEnabled(true);
  expect(await liveRingTranscriptionEnabled()).toBe(true);
  NativeModules.SpurPhoneActions = { status: async () => true };
  await act(() => { renderer = TestRenderer.create(<RingPhoneControlSettings hasTranscriptionKey />); });
  const switchFor = (name: string) => renderer.root.findAllByType(Switch).find(s => s.props.accessibilityLabel === name)!;
  const changed = jest.fn();
  const stop = subscribeRingTranscriptionSettings(changed);
  try {
    await act(async () => switchFor('Live ring transcription').props.onValueChange(false));
    expect(await liveRingTranscriptionEnabled()).toBe(false);
    expect(await ringPhoneControlEnabled()).toBe(true);
    await act(async () => switchFor('Ring phone commands').props.onValueChange(false));
    await act(async () => switchFor('Live ring transcription').props.onValueChange(true));
    expect(await liveRingTranscriptionEnabled()).toBe(true);
    expect(await ringPhoneControlEnabled()).toBe(false);
    expect(changed).toHaveBeenCalledTimes(3);
  } finally { stop(); }
});
