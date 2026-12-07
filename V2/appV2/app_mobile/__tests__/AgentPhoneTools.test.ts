import { NativeModules, Platform } from 'react-native';
import { phoneAgentTools } from '../src/services/agentPhoneTools';

const platform = Platform as { OS: string };
const original = { os: platform.OS, phone: NativeModules.SpurPhoneActions, devices: NativeModules.SpurDevices };
const phone = {
  openAgentApp: jest.fn(), closeAgentApp: jest.fn(), readAgentApp: jest.fn(), actInAgentApp: jest.fn(),
};
const makeTools = () => Object.fromEntries(phoneAgentTools().map(tool => [tool.name, tool.run]));

beforeEach(() => {
  platform.OS = 'android';
  NativeModules.SpurPhoneActions = phone;
  NativeModules.SpurDevices = { launchableAppPackages: async () => ({ 'Tea Shop': ['example.tea'] }) };
  phone.openAgentApp.mockResolvedValue({ session: 'native-only', app: 'Tea Shop', foregroundVerified: true });
});
afterEach(() => {
  platform.OS = original.os;
  NativeModules.SpurPhoneActions = original.phone;
  NativeModules.SpurDevices = original.devices;
  jest.clearAllMocks();
});

test('requires an app selected from this task and does not expose its native session token', async () => {
  const tools = makeTools();
  const abort = new AbortController();
  await expect(tools.phone_open_app({ id: 'com.android.settings' }, abort.signal)).rejects.toThrow(/latest search/);
  const matched = await tools.phone_find_apps({ query: 'Tea' }, abort.signal) as { apps: {id: string}[] };
  const app = await tools.phone_open_app({ id: matched.apps[0].id }, abort.signal);
  expect(app).toEqual({ app: 'Tea Shop', packageName: 'example.tea', foregroundVerified: true });
  const otherTask = makeTools();
  await expect(otherTask.phone_read_screen({}, abort.signal)).rejects.toThrow(/first/);
  await tools.phone_enter_text({ element: 'observed:1', text: 'Oolong' }, abort.signal);
  expect(phone.actInAgentApp).toHaveBeenCalledWith('native-only','observed:1','enter_text','Oolong');
  await expect(tools.phone_scroll({ element: 'observed:2', direction: 'sideways' }, abort.signal)).rejects.toThrow(/direction/);
  abort.abort();
  expect(phone.closeAgentApp).toHaveBeenCalledWith('native-only');
  await expect(tools.phone_tap({ element: 'observed:3' }, abort.signal)).rejects.toThrow(/stopped/);
  expect(phone.actInAgentApp).toHaveBeenCalledTimes(1);
});

test('tools are absent on other platforms and when the native build lacks this bridge', () => {
  platform.OS = 'ios';
  expect(phoneAgentTools()).toEqual([]);
  platform.OS = 'android';
  NativeModules.SpurPhoneActions = {};
  expect(phoneAgentTools()).toEqual([]);
});

test('display handoff clicks only the observed element and closes every phone tool for this task', async () => {
  const tools = makeTools();
  const { signal } = new AbortController();
  await tools.phone_find_apps({ query: 'tea' }, signal);
  await tools.phone_open_app({ id: 'app-1-1' }, signal);
  phone.actInAgentApp.mockResolvedValueOnce('Android accepted the tap. Control has returned to you.');
  await expect(tools.phone_handoff({ element: 'observed:4' }, signal)).resolves.toMatchObject({ handedOff: true });
  expect(phone.actInAgentApp).toHaveBeenCalledWith('native-only', 'observed:4', 'handoff', '');
  expect(phone.closeAgentApp).toHaveBeenCalledWith('native-only');
  await expect(tools.phone_read_screen({}, signal)).rejects.toThrow(/returned to the user/);
  await expect(tools.phone_open_app({ id: 'app-1-1' }, signal)).rejects.toThrow(/returned to the user/);
  expect(phone.readAgentApp).not.toHaveBeenCalled();
  expect(phone.openAgentApp).toHaveBeenCalledTimes(1);
});

test('an already-open private display returns a fixed handoff response and forbids rereading', async () => {
  const tools = makeTools();
  const { signal } = new AbortController();
  await tools.phone_find_apps({ query: 'Tea' }, signal);
  await tools.phone_open_app({ id: 'app-1-1' }, signal);
  phone.readAgentApp.mockResolvedValueOnce({ handedOff: true, elements: ['synthetic-private-marker'] });
  const response = await tools.phone_read_screen({}, signal);
  expect(response).toEqual({ handedOff: true, message: 'A private screen is open for the user.' });
  await expect(tools.phone_read_screen({}, signal)).rejects.toThrow(/returned to the user/);
  expect(phone.readAgentApp).toHaveBeenCalledTimes(1);
});
