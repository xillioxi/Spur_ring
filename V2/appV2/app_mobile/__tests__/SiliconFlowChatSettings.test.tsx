import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { Alert, FlatList, Switch, Text, TextInput } from 'react-native';
import { PrimaryButton } from '../src/components/PrimaryButton';
import { SiliconFlowChatSettings } from '../src/components/SiliconFlowChatSettings';
import {
  getPhoneModelRouting,
  getSiliconFlowSettings,
  listSiliconFlowModels,
  savePhoneModelRouting,
  saveSiliconFlowKey,
  saveSiliconFlowModel,
} from '../src/services/siliconFlowSettings';
import {
  confirmLastPhoneWorkflow,
  getLastPhoneRoutingResult,
  subscribePhoneRoutingResult,
  type PhoneRoutingResult,
} from '../src/services/phoneWorkflowMemory';

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: 'SafeAreaView',
}));
jest.mock('react-native/Libraries/Lists/FlatList', () => ({
  default: 'FlatList',
}));
jest.mock('../src/services/siliconFlowSettings', () => ({
  DEFAULT_SILICONFLOW_MODEL: 'test/default',
  getPhoneModelRouting: jest.fn(),
  getSiliconFlowSettings: jest.fn(),
  listSiliconFlowModels: jest.fn(),
  savePhoneModelRouting: jest.fn(),
  saveSiliconFlowKey: jest.fn(),
  saveSiliconFlowModel: jest.fn(),
}));
jest.mock('../src/services/phoneWorkflowMemory', () => ({
  confirmLastPhoneWorkflow: jest.fn(),
  getLastPhoneRoutingResult: jest.fn(),
  subscribePhoneRoutingResult: jest.fn(),
}));

let tree: TestRenderer.ReactTestRenderer;
let onResult: (result: PhoneRoutingResult) => void;
beforeEach(() => {
  jest.mocked(getPhoneModelRouting).mockResolvedValue('adaptive');
  jest.mocked(getLastPhoneRoutingResult).mockResolvedValue(null);
  jest.mocked(subscribePhoneRoutingResult).mockImplementation(listener => {
    onResult = listener;
    return jest.fn();
  });
});
async function openSettings(key: string) {
  jest
    .mocked(getSiliconFlowSettings)
    .mockResolvedValue({ apiKey: key, model: 'test/default' });
  await act(async () => {
    tree = TestRenderer.create(<SiliconFlowChatSettings />);
  });
}
function button(title: string) {
  return tree.root
    .findAllByType(PrimaryButton)
    .find(node => node.props.title === title)!;
}
afterEach(async () => {
  await act(() => tree?.unmount());
  jest.resetAllMocks();
  jest.restoreAllMocks();
});

test('the bundled key enables model selection without appearing in the input or requiring another save', async () => {
  await openSettings('fixture-key');
  const key = tree.root.findByType(TextInput);
  expect(key.props.secureTextEntry).toBe(true);
  expect(key.props.value).toBe('');
  expect(JSON.stringify(tree.toJSON())).not.toContain('fixture-key');

  jest
    .mocked(listSiliconFlowModels)
    .mockResolvedValue(['test/default', 'org/Alpha', 'org/Beta']);
  await act(async () => button('Choose model').props.onPress());
  expect(listSiliconFlowModels).toHaveBeenCalledWith(
    'fixture-key',
    expect.anything(),
  );
  const search = tree.root
    .findAllByType(TextInput)
    .find(node => node.props.accessibilityLabel === 'Search chat models')!;
  await act(() => search.props.onChangeText('BETA'));
  const list = tree.root.findByType(FlatList);
  expect(list.props.data).toEqual(['org/Beta']);
  const option = list.props.renderItem({ item: list.props.data[0] });
  await act(async () => option.props.onPress());
  expect(saveSiliconFlowModel).toHaveBeenCalledWith('org/Beta');
  expect(tree.root.findByType(Switch).props.value).toBe(false);
  expect(JSON.stringify(tree.toJSON())).toContain('org/Beta');
  expect(saveSiliconFlowKey).not.toHaveBeenCalled();
}, 15000);

test('automatic phone routing can be restored without changing the selected chat model', async () => {
  jest.mocked(getPhoneModelRouting).mockResolvedValue('fixed');
  await openSettings('fixture-key');
  const automatic = () => tree.root.findByType(Switch);
  expect(automatic().props.value).toBe(false);
  await act(async () => automatic().props.onValueChange(true));
  expect(savePhoneModelRouting).toHaveBeenCalledWith('adaptive');
  expect(automatic().props.value).toBe(true);
  expect(saveSiliconFlowModel).not.toHaveBeenCalled();
});

test('reports the last model and forwards feedback for the result the user saw', async () => {
  const task: PhoneRoutingResult = {at: 1, model: 'tested/pro', route: 'new', outcome: 'needs_confirmation'};
  jest.mocked(getLastPhoneRoutingResult).mockResolvedValue(task);
  jest.mocked(confirmLastPhoneWorkflow).mockImplementation(async (at, worked) => {
    onResult({...task, at, outcome: worked ? 'saved' : 'invalidated'});
    return true;
  });
  await openSettings('fixture-key');
  expect(JSON.stringify(tree.toJSON())).toContain('tested/pro');
  expect(JSON.stringify(tree.toJSON())).toContain('tap Worked to save this workflow for next time');
  await act(async () => button('Worked').props.onPress());
  expect(confirmLastPhoneWorkflow).toHaveBeenCalledWith(1, true);
  expect(button('Worked')).toBeUndefined();
  expect(JSON.stringify(tree.toJSON())).toContain('Workflow saved');
  await act(() => onResult({...task, at: 2, model: 'tested/flash', route: 'repeat', outcome: 'verified'}));
  expect(JSON.stringify(tree.toJSON())).toContain('tested/flash');
  await act(async () => button('Didn’t work').props.onPress());
  expect(confirmLastPhoneWorkflow).toHaveBeenCalledWith(2, false);
  expect(button('Didn’t work')).toBeUndefined();
});

test('a late initial read cannot replace a newer live result with an older receipt', async () => {
  let finish!: (result: PhoneRoutingResult) => void;
  const first: PhoneRoutingResult = {at: 1, model: 'old/pro', route: 'new', outcome: 'saved'};
  jest.mocked(getLastPhoneRoutingResult).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await openSettings('fixture-key');
  await act(() => onResult({...first, at: 2, model: 'new/flash'}));
  await act(async () => finish(first));
  expect(JSON.stringify(tree.toJSON())).toContain('new/flash');
  expect(JSON.stringify(tree.toJSON())).not.toContain('old/pro');
});

test('feedback for a stale result refreshes the card without applying to the newer task', async () => {
  const first: PhoneRoutingResult = {at: 3, model: 'old/pro', route: 'new', outcome: 'needs_confirmation'};
  const next: PhoneRoutingResult = {at: 4, model: 'current/model', route: 'fixed', outcome: 'unverified'};
  jest.mocked(getLastPhoneRoutingResult).mockResolvedValueOnce(first).mockResolvedValue(next);
  jest.mocked(confirmLastPhoneWorkflow).mockResolvedValue(false);
  await openSettings('fixture-key');
  await act(async () => button('Worked').props.onPress());
  expect(confirmLastPhoneWorkflow).toHaveBeenCalledTimes(1);
  expect(confirmLastPhoneWorkflow).toHaveBeenCalledWith(3, true);
  expect(JSON.stringify(tree.toJSON())).toContain('current/model');
  expect(button('Worked')).toBeUndefined();
});

test('enabling, replacing and removing credentials updates the active controls', async () => {
  await openSettings('');
  const field = () => tree.root.findByType(TextInput);
  expect(button('Enable direct chat').props.disabled).toBe(true);
  await act(() => field().props.onChangeText('  fixture-key  '));
  await act(async () => button('Enable direct chat').props.onPress());
  expect(saveSiliconFlowKey).toHaveBeenLastCalledWith('fixture-key');
  expect(field().props.value).toBe('');
  await act(() => field().props.onChangeText('replacement-fixture'));
  await act(async () => button('Replace key').props.onPress());
  expect(saveSiliconFlowKey).toHaveBeenLastCalledWith('replacement-fixture');
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const remove = tree.root
    .findAllByType(Text)
    .find(
      node => node.props.children === 'Remove key and turn off direct chat',
    )!;
  await act(() => remove.props.onPress());
  const confirm = alert.mock.calls[0][2]!.find(
    action => action.text === 'Remove',
  )!;
  await act(async () => {
    await confirm.onPress?.();
  });
  expect(saveSiliconFlowKey).toHaveBeenLastCalledWith('');
  expect(button('Choose model')).toBeUndefined();
  expect(button('Enable direct chat').props.disabled).toBe(true);
});
