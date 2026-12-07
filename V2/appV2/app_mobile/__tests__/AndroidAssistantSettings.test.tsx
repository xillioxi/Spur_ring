import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { AppState, NativeModules, Text } from 'react-native';
import { PrimaryButton } from '../src/components/PrimaryButton';
import { AndroidAssistantSettings } from '../src/screens/SettingsScreen';

const bridge = {
  getStatus: jest.fn(),
  openAssistantSettings: jest.fn(),
  openPhoneSettings: jest.fn(),
};
const previousBridge = NativeModules.SpurAssistant;
let renderer: TestRenderer.ReactTestRenderer;

beforeEach(() => {
  NativeModules.SpurAssistant = bridge;
  bridge.getStatus.mockResolvedValue('available');
  bridge.openAssistantSettings.mockResolvedValue(undefined);
  bridge.openPhoneSettings.mockResolvedValue(undefined);
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  NativeModules.SpurAssistant = previousBridge;
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

async function renderSettings() {
  await act(() => {
    renderer = TestRenderer.create(<AndroidAssistantSettings />);
  });
}
function settingsLink(label: string) {
  return renderer.root.findAllByType(Text).find(node => node.props.children === label)!;
}

test('a silently dismissed picker leaves instructions and only reports success after Android confirms selection', async () => {
  const listener = jest.spyOn(AppState, 'addEventListener');
  await renderSettings();
  await act(() => renderer.root.findByType(PrimaryButton).props.onPress());
  expect(bridge.openAssistantSettings).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(renderer.toJSON())).toContain('open Apps → Default apps');
  expect(JSON.stringify(renderer.toJSON())).not.toContain('Spur is your default assistant');
  expect(settingsLink('Open phone Settings')).toBeDefined();

  bridge.getStatus.mockResolvedValue('selected');
  await act(() => listener.mock.calls.find(([event]) => event === 'change')![1]('active'));
  expect(JSON.stringify(renderer.toJSON())).toContain('Spur is your default assistant');
  expect(renderer.root.findAllByType(PrimaryButton)).toHaveLength(0);
});

test('phone Settings stays reachable when the assistant role or its settings screen is unavailable', async () => {
  bridge.getStatus.mockResolvedValue('unavailable');
  bridge.openAssistantSettings.mockRejectedValue(new Error('Unavailable'));
  await renderSettings();
  await act(() => renderer.root.findByType(PrimaryButton).props.onPress());
  expect(bridge.openAssistantSettings).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(renderer.toJSON())).toContain('couldn’t open that system screen');
  await act(() => settingsLink('Open phone Settings').props.onPress());
  expect(bridge.openPhoneSettings).toHaveBeenCalledTimes(1);
});
