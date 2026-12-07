import AsyncStorage from '@react-native-async-storage/async-storage';
import {NativeModules} from 'react-native';
import {createHmac} from 'crypto';
import {
  confirmLastPhoneWorkflow, forgetPhoneWorkflow, getLastPhoneRoutingResult,
  lookupPhoneWorkflow, phoneWorkflowFingerprints, recordPhoneRoutingResult, safeWorkflowLabel,
  savePhoneWorkflow, subscribePhoneRoutingResult, type PhoneRoutingResult, type PhoneWorkflow,
} from '../src/services/phoneWorkflowMemory';

const fingerprint = (value: string) => createHmac('sha256', 'fake-device-key').update(value).digest('hex');
const task = '帮我打开支付宝 出行码';
const recipe: PhoneWorkflow = {packageName: 'com.eg.android.AlipayGphone',
  steps: [{action: 'tap', selector: fingerprint('travel'), label: '出行'}], goal: fingerprint('transit entry')};
const binding = {task, workflow: recipe, expectedRevision: null};
const result = (at: number, outcome: PhoneRoutingResult['outcome']): PhoneRoutingResult =>
  ({at, outcome, route: 'new', model: 'deepseek-ai/DeepSeek-V4-Pro'});

beforeEach(async () => {
  await AsyncStorage.clear();
  NativeModules.SpurIdentity = {phoneWorkflowFingerprints: async (values: string[]) => values.map(fingerprint)};
});
afterEach(() => { delete NativeModules.SpurIdentity; jest.restoreAllMocks(); });

test('reloads confirmed public navigation across spoken variants, without literal requests or private controls in storage', async () => {
  const privateDetail = 'John +012-345-6789';
  const injected = {...recipe, fullScreen: privateDetail, steps: [...recipe.steps, {
    action: 'enter_text' as const, selector: fingerprint(privateDetail), label: privateDetail, id: 'ephemeral-id', value: privateDetail,
  }]};
  expect(await savePhoneWorkflow(task, injected)).toBe(true);
  const saved = await lookupPhoneWorkflow('打开支付宝的出行码');
  expect(saved?.steps).toEqual([recipe.steps[0], {action: 'enter_text', selector: fingerprint(privateDetail)}]);
  expect(await lookupPhoneWorkflow('打开支付宝付款码')).toBeNull();
  const raw = await AsyncStorage.getItem('spur-phone-workflows-v1');
  expect(raw).toContain('出行');
  for (const excluded of [privateDetail, 'ephemeral-id', task, 'fullScreen']) expect(raw).not.toContain(excluded);
  expect(safeWorkflowLabel(privateDetail)).toBeUndefined();
});

test('keeps literal parameters, recipients, amounts, and place names distinct', async () => {
  for (const [first, other] of [
    ['打开地图导航到苏州', '打开地图导航到苏州站'], ['Send 10 to Leon', 'Send 100 to Leon'],
    ['Send 10 to Leon','Send 10 to Leah'], ['Enter John Doe.', 'Enter John Doe'], ['Open A B','Open AB'],
    ['Open Maps search AB', 'Show Maps search ab'], ['Open contacts Alex','Open contacts ALEX'],
    ['Open Atlas Favorites', 'Open Atlas except Favorites'], ['Open Atlas "Places"', 'Open Atlas PLACES'],
    ['打开星图导航到 苏州', '打开星图导航到苏州'], ['打开联系人 陈小明', '打开联系人 陈小名'],
    ['Open Atlas and send 15 to Li','Open Atlas and send 150 to Li'],
  ]) {
    await savePhoneWorkflow(first, recipe);
    expect(await lookupPhoneWorkflow(first)).toMatchObject({goal: recipe.goal});
    expect(await lookupPhoneWorkflow(other)).toBeNull();
  }
});

test('reuses equivalent navigation phrasing across different apps while preserving the requested feature', async () => {
  expect(await savePhoneWorkflow('Please open Trail Atlas Favorites.', recipe)).toBe(true);
  expect(await lookupPhoneWorkflow('Could you bring up ＴＲＡＩＬ  ATLAS Favorites?')).toMatchObject(recipe);
  expect(await lookupPhoneWorkflow('Show me Trail Atlas Downloads')).toBeNull();
  expect(await savePhoneWorkflow('請幫我打開星图 收藏。', recipe)).toBe(true);
  expect(await lookupPhoneWorkflow('出示星图收藏')).toMatchObject(recipe);
  expect(await lookupPhoneWorkflow('出示月图收藏')).toBeNull();
});

test('a private handoff needs feedback before reuse, survives storage reload, and is bound to its precise turn', async () => {
  const changed = jest.fn();
  const unsubscribe = subscribePhoneRoutingResult(changed);
  try {
    expect(await recordPhoneRoutingResult(result(10, 'needs_confirmation'), binding)).toBe('needs_confirmation');
    expect(await lookupPhoneWorkflow(task)).toBeNull();
    expect(await getLastPhoneRoutingResult()).toEqual(result(10, 'needs_confirmation'));
    expect(await confirmLastPhoneWorkflow(9, true)).toBe(false);
    expect(await confirmLastPhoneWorkflow(10, true)).toBe(true);
    expect(changed).toHaveBeenLastCalledWith(result(10, 'saved'));
    expect(await lookupPhoneWorkflow(task)).toMatchObject(recipe);
    expect(await confirmLastPhoneWorkflow(10, true)).toBe(false);
    expect(await confirmLastPhoneWorkflow(10, false)).toBe(true);
    expect(await lookupPhoneWorkflow(task)).toBeNull();
    expect(await getLastPhoneRoutingResult()).toEqual(result(10, 'invalidated'));
  } finally { unsubscribe(); }
});

test('an older run or stale rejection cannot erase a newer verified route; failures keep it available', async () => {
  await recordPhoneRoutingResult(result(1, 'saved'), binding);
  const first = (await lookupPhoneWorkflow(task))!;
  await recordPhoneRoutingResult({...result(3, 'verified'), route: 'repeat'}, {...binding, expectedRevision: first.revision});
  expect(await recordPhoneRoutingResult(result(2, 'invalidated'), {...binding, expectedRevision: first.revision})).toBeUndefined();
  expect(await getLastPhoneRoutingResult()).toMatchObject({at: 3, outcome: 'verified'});
  expect(await forgetPhoneWorkflow(task, first.revision)).toBe(false);
  await recordPhoneRoutingResult(result(4, 'failed'));
  expect(await confirmLastPhoneWorkflow(3, false)).toBe(false);
  const current = (await lookupPhoneWorkflow(task))!;
  expect(current.revision).not.toEqual(first.revision);
  await recordPhoneRoutingResult(result(5, 'invalidated'), {...binding, expectedRevision: current.revision});
  expect(await lookupPhoneWorkflow(task)).toBeNull();
});

test('writes are serialized, storage is bounded, and only exact package and opaque selectors are accepted', async () => {
  expect(await Promise.all([savePhoneWorkflow(task, recipe), savePhoneWorkflow(task, recipe)])).toEqual([true, false]);
  expect(await savePhoneWorkflow('bad', {...recipe, goal:'private screen'})).toBe(false);
  expect(await savePhoneWorkflow('bad', {...recipe, steps:[{action:'tap', selector:'ephemeral control'}]})).toBe(false);
  expect(await savePhoneWorkflow('bad', {...recipe, packageName:'literal text to send'})).toBe(false);
  await Promise.all(Array.from({length: 65}, (_, i) => savePhoneWorkflow('other task ' + i, recipe)));
  expect(await lookupPhoneWorkflow(task)).toBeNull();
  expect(await lookupPhoneWorkflow('other task 64')).toMatchObject(recipe);
});

test('keystore/storage failure cannot derail a task or present a workflow as saved', async () => {
  NativeModules.SpurIdentity.phoneWorkflowFingerprints = jest.fn(async () => {throw new Error('unavailable');});
  expect(await phoneWorkflowFingerprints(['x'])).toEqual([]);
  expect(await savePhoneWorkflow(task, recipe)).toBe(false);
  expect(await recordPhoneRoutingResult(result(5, 'saved'), binding)).toBe('unverified');
  expect(await getLastPhoneRoutingResult()).toEqual(result(5, 'unverified'));
  (AsyncStorage.setItem as jest.Mock).mockRejectedValueOnce(new Error('disk full'));
  expect(await recordPhoneRoutingResult(result(6, 'failed'))).toBeUndefined();
  expect(await getLastPhoneRoutingResult()).toEqual(result(5, 'unverified'));
  await AsyncStorage.setItem('spur-phone-workflows-v1', 'corrupt');
  expect(await getLastPhoneRoutingResult()).toBeNull();
});

test('cancellation during a fingerprint discards both recipe and pending feedback', async () => {
  const controller = new AbortController();
  NativeModules.SpurIdentity.phoneWorkflowFingerprints = async (values: string[]) => {
    controller.abort();
    return values.map(fingerprint);
  };
  expect(await recordPhoneRoutingResult(result(1, 'saved'), binding, controller.signal)).toBeUndefined();
  expect(await recordPhoneRoutingResult(result(2, 'needs_confirmation'), binding, controller.signal)).toBeUndefined();
  expect(await lookupPhoneWorkflow(task)).toBeNull();
  expect(await getLastPhoneRoutingResult()).toBeNull();
});
