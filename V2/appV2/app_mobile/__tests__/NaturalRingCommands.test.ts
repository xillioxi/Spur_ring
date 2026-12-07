import { NativeModules, Platform } from 'react-native';
import { RingAssistantTurn } from '../src/services/ringAssistant';
import { setRingPhoneControlEnabled } from '../src/services/ringPhoneControlSettings';
import { saveSiliconFlowKey, saveSiliconFlowModel } from '../src/services/siliconFlowSettings';

const apps = {
  AllTrails: ['com.alltrails.alltrails'],
  微信: ['com.tencent.mm'],
  支付宝: ['com.eg.android.AlipayGphone'],
};
const listApps = jest.fn(async () => apps);
const actions = {
  openInstalledApp: jest.fn(async () => 'Opened AllTrails.'),
  openApp: jest.fn(),
  activeApp: jest.fn(),
  tap: jest.fn(),
  insertText: jest.fn(),
  searchAmap: jest.fn(),
};
const request = jest.fn();
const originals = {
  SpurDevices: NativeModules.SpurDevices, SpurPhoneActions: NativeModules.SpurPhoneActions,
  SpurIdentity: NativeModules.SpurIdentity, SpurMcpHttp: NativeModules.SpurMcpHttp,
};
const selectedModel = 'offline-fixture/selected';
let turn: RingAssistantTurn;

function press() {
  turn = new RingAssistantTurn(Date.now());
}
function speak(text: string) {
  return turn.run(text, new AbortController().signal);
}
function reply(text: string) {
  request.mockResolvedValueOnce({status: 200, body: JSON.stringify({
    choices: [{message: {role: 'assistant', content: text}}],
  })});
}
function providerConversation(index: number) {
  const [,url, method,, raw] = request.mock.calls[index];
  expect(url).toBe('https://api.poe.com/v1/chat/completions');
  expect(method).toBe('POST');
  const body = JSON.parse(raw);
  expect(body.model).toBe(selectedModel);
  return body.messages.filter((message: {role: string}) => message.role !== 'system');
}
function expectNoPhoneAction() {
  for (const action of Object.values(actions)) expect(action).not.toHaveBeenCalled();
}

beforeEach(async () => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  jest.replaceProperty(Platform, 'OS', 'android');
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network call in an offline test.'));
  request.mockReset().mockRejectedValue(new Error('Unexpected provider request.'));
  NativeModules.SpurDevices = {launchableAppPackages: listApps};
  NativeModules.SpurPhoneActions = actions;
  NativeModules.SpurMcpHttp = {request, cancel: jest.fn()};
  const vault = new Map<string, string>();
  NativeModules.SpurIdentity = {
    read: async (scope: string) => vault.get(scope) ?? null,
    write: async (scope: string, value: string) => { vault.set(scope, value); return true; },
  };
  await saveSiliconFlowKey('offline-fixture-key');
  await saveSiliconFlowModel(selectedModel);
  await setRingPhoneControlEnabled(true);
  press();
});
afterEach(() => {
  turn.cancel();
  Object.assign(NativeModules, originals);
  const externalFetchCalls = jest.mocked(globalThis.fetch).mock.calls.length;
  jest.restoreAllMocks();
  jest.useRealTimers();
  expect(externalFetchCalls).toBe(0);
});

test.each(['打开Alltrails', 'Alltrails', '打开Alltrails。Alltrails'])(
  'one fresh ring utterance opens the verified installed app once: %s', async spoken => {
    expect(await speak(spoken)).toBe('Opened AllTrails.');
    expect(await speak(spoken)).toBeNull();
    expect(actions.openInstalledApp.mock.calls).toEqual([['com.alltrails.alltrails', 'AllTrails']]);
    expect(actions.openApp).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

test('an imperative for an unmatched app feature reaches the configured provider in one turn', async () => {
  const spoken = '打开离线地图';
  reply('你想用哪个地图应用？');
  expect(await speak(spoken)).toContain('你想用哪个地图应用？');
  expect(await speak(spoken)).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
  expect(providerConversation(0)).toEqual([{role: 'user', content: spoken}]);
  expectNoPhoneAction();
});

test.each(['你想用微信还是支付宝？', '你想用哪个钱包？'])('a bare installed app answers the clarification “%s” without launching separately', async question => {
  const spoken = '打开账单';
  reply(question);
  expect(await speak(spoken)).toContain(question);
  expect(request).toHaveBeenCalledTimes(1);
  expect(providerConversation(0)).toEqual([{role: 'user', content: spoken}]);
  press();
  reply('选了微信。');
  expect(await speak('微信')).toBe('选了微信。');
  expect(await speak('微信')).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
  expect(providerConversation(1)).toEqual([
    {role: 'user', content: spoken}, {role: 'assistant', content: question}, {role: 'user', content: '微信'},
  ]);
  expectNoPhoneAction();
});

test('an ordinary note mentioning an installed app stays local', async () => {
  expect(await speak('今天在 AllTrails 上记录了我的徒步路线。')).toBeNull();
  expect(request).not.toHaveBeenCalled();
  expectNoPhoneAction();
});
