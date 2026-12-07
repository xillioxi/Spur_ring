import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { identityStore } from '../src/services/identityStore';
import {
  DEFAULT_SILICONFLOW_MODEL,
  getPhoneModelRouting,
  getSiliconFlowSettings,
  listSiliconFlowModels,
  savePhoneModelRouting,
  saveSiliconFlowKey,
  saveSiliconFlowModel,
} from '../src/services/siliconFlowSettings';

jest.mock('../src/services/identityStore');
const nativeStore = {
  read: jest.fn(),
  write: jest.fn(),
  poeTestKey: jest.fn(),
};
const originalFetch = global.fetch;

beforeEach(async () => {
  jest.clearAllMocks();
  await AsyncStorage.clear();
  jest.replaceProperty(Platform, 'OS', 'android');
  (identityStore as jest.Mock).mockReturnValue(nativeStore);
  const secrets = new Map<string, string>();
  nativeStore.read.mockImplementation(
    async scope => secrets.get(scope) ?? null,
  );
  nativeStore.write.mockImplementation(async (scope, key) => {
    secrets.set(scope, key);
    return true;
  });
  nativeStore.poeTestKey.mockResolvedValue('private-build-fixture');
  global.fetch = jest.fn();
});

afterEach(() => {
  global.fetch = originalFetch;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test('fresh install uses the private Android default; replacing or clearing it survives another read', async () => {
  expect(await getSiliconFlowSettings()).toEqual({
    apiKey: 'private-build-fixture',
    model: DEFAULT_SILICONFLOW_MODEL,
  });
  await saveSiliconFlowKey('  replacement-fixture ');
  await saveSiliconFlowModel('  Qwen/chat ');
  expect(await getSiliconFlowSettings()).toEqual({
    apiKey: 'replacement-fixture',
    model: 'Qwen/chat',
  });
  await saveSiliconFlowKey('');
  expect(await getSiliconFlowSettings()).toEqual({
    apiKey: '',
    model: 'Qwen/chat',
  });
  expect(nativeStore.poeTestKey).toHaveBeenCalledTimes(1);
  expect(await getPhoneModelRouting()).toBe('fixed');
  expect(fetch).not.toHaveBeenCalled();
});

test('fresh installs and upgrades using the default model start with adaptive ring tasks', async () => {
  expect(await getPhoneModelRouting()).toBe('adaptive');
  await AsyncStorage.setItem('spur-poe-chat-model-v1', DEFAULT_SILICONFLOW_MODEL);
  expect(await getPhoneModelRouting()).toBe('adaptive');
});

test('an upgrade preserves the selected model for ring tasks until automatic routing is enabled', async () => {
  await AsyncStorage.setItem('spur-poe-chat-model-v1', 'selected/custom');
  expect(await getPhoneModelRouting()).toBe('fixed');
  await savePhoneModelRouting('adaptive');
  expect(await getPhoneModelRouting()).toBe('adaptive');
  expect((await getSiliconFlowSettings()).model).toBe('selected/custom');
  await saveSiliconFlowModel('next/selected');
  expect(await getPhoneModelRouting()).toBe('fixed');
  expect((await getSiliconFlowSettings()).model).toBe('next/selected');
  await savePhoneModelRouting('fixed');
  expect(await getPhoneModelRouting()).toBe('fixed');
});

test('reading on iOS or an older Android build never requires a private build asset', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios');
  expect((await getSiliconFlowSettings()).apiKey).toBe('');
  expect(nativeStore.poeTestKey).not.toHaveBeenCalled();
  jest.replaceProperty(Platform, 'OS', 'android');
  (identityStore as jest.Mock).mockReturnValue({
    read: nativeStore.read,
    write: nativeStore.write,
  });
  expect((await getSiliconFlowSettings()).apiKey).toBe('');
});

test('secure storage errors propagate without silently using the build key', async () => {
  nativeStore.read.mockRejectedValueOnce(new Error('Keystore unavailable'));
  await expect(getSiliconFlowSettings()).rejects.toThrow(
    'Keystore unavailable',
  );
  expect(nativeStore.poeTestKey).not.toHaveBeenCalled();
  nativeStore.write.mockResolvedValueOnce(false);
  await expect(saveSiliconFlowKey('fixture')).rejects.toThrow('Could not save');
  await expect(saveSiliconFlowKey('one\ntwo')).rejects.toThrow(
    'invalid characters',
  );
});

test('discovery uses the provider key and chat filters, retaining order and removing duplicates', async () => {
  (fetch as jest.Mock).mockResolvedValueOnce({
    ok: true,
    json: async () => ({
      data: [{ id: 'z/chat' }, { id: 'a/chat' }, { id: 'z/chat' }],
    }),
  });
  expect(await listSiliconFlowModels(' fixture ')).toEqual([
    'z/chat',
    'a/chat',
  ]);
  expect(fetch).toHaveBeenCalledWith(
    'https://api.poe.com/v1/models',
    {
      method: 'GET',
      headers: { Authorization: 'Bearer fixture' },
      signal: expect.anything(),
    },
  );
  expect(identityStore).not.toHaveBeenCalled();
});

test('discovery distinguishes an empty list from a malformed or rejected response', async () => {
  const request = fetch as jest.Mock;
  request.mockResolvedValueOnce({ ok: true, json: async () => ({ data: [] }) });
  await expect(listSiliconFlowModels('fixture')).resolves.toEqual([]);
  request.mockResolvedValueOnce({
    ok: true,
    json: async () => ({ models: [] }),
  });
  await expect(listSiliconFlowModels('fixture')).rejects.toThrow(
    'invalid model list',
  );
  request.mockResolvedValueOnce({
    ok: false,
    status: 401,
    json: async () => ({ message: 'sensitive provider text' }),
  });
  await expect(listSiliconFlowModels('fixture')).rejects.toThrow(
    'Poe rejected this key (HTTP 401)',
  );
  await expect(listSiliconFlowModels('  ')).rejects.toThrow(
    'Enter a Poe API key',
  );
  expect(fetch).toHaveBeenCalledTimes(3);
});

test('in-flight discovery handles user cancellation and timeout separately', async () => {
  jest.useFakeTimers();
  (fetch as jest.Mock).mockImplementation(
    (_url, request) =>
      new Promise((_resolve, reject) => {
        request.signal.addEventListener('abort', () =>
          reject(new Error('transport aborted')),
        );
      }),
  );
  const controller = new AbortController();
  const cancelled = listSiliconFlowModels('fixture', controller.signal);
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  const timeout = listSiliconFlowModels('fixture');
  jest.advanceTimersByTime(20_000);
  await expect(timeout).rejects.toThrow('timed out');
  expect(jest.getTimerCount()).toBe(0);
});
