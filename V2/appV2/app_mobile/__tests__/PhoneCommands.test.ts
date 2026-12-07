import { NativeModules, Platform } from 'react-native';
import { runPhoneCommand } from '../src/services/phoneCommands';

const native = {
  openApp: jest.fn(), openInstalledApp: jest.fn(), searchAmap: jest.fn(), tap: jest.fn(),
  insertText: jest.fn(), activeApp: jest.fn(),
};
const devices = { launchableAppPackages: jest.fn() };
const allTrails = 'com.alltrails.alltrails';
const platform = Platform as { OS: string };
const originalOS = platform.OS;
const originalModule = NativeModules.SpurPhoneActions;
const originalDevices = NativeModules.SpurDevices;
beforeEach(() => {
  platform.OS = 'android';
  NativeModules.SpurPhoneActions = native;
  NativeModules.SpurDevices = devices;
  devices.launchableAppPackages.mockResolvedValue({ AllTrails: [allTrails], '山野日记': ['example.diary'] });
  native.openApp.mockResolvedValue('Opened.');
  native.openInstalledApp.mockResolvedValue('Launched.');
  native.searchAmap.mockResolvedValue('Search opened.');
  native.tap.mockResolvedValue('Tapped.');
  native.insertText.mockResolvedValue('Inserted.');
  native.activeApp.mockResolvedValue('wechat');
});
afterEach(() => {
  platform.OS = originalOS;
  NativeModules.SpurPhoneActions = originalModule;
  NativeModules.SpurDevices = originalDevices;
  jest.clearAllMocks();
});

test.each(['Open WeChat.', 'Spur, please open WeChat', '打开微信。', '請打開微信'])(
  '%s launches the selected app', async command => {
    expect(await runPhoneCommand(command)).toBe('Opened.');
    expect(native.openApp).toHaveBeenCalledWith('wechat');
  });
test.each([
  ['Search Amap for a pharmacy', 'a pharmacy'], ['Find a nearby pharmacy in Amap.', 'a nearby pharmacy'],
  ['用高德地图搜索附近药店', '附近药店'], ['在高德地圖搜尋藥店', '藥店'],
])('%s opens an Amap search', async (command, query) => {
  expect(await runPhoneCommand(command)).toBe('Search opened.');
  expect(native.searchAmap).toHaveBeenCalledWith(query);
});

test.each([
  ['Open WeChat, tap the message box and then type I’m downstairs, then tap Send.', 'I’m downstairs, then tap Send.'],
  ['打开微信，点击输入框，然后输入我到了，然后点击发送。', '我到了，然后点击发送。'],
])('runs a sequence and preserves every word of the draft in %s', async (command, body) => {
  expect(await runPhoneCommand(command)).toBe('Opened. Tapped. Inserted.');
  expect(native.openApp).toHaveBeenCalledWith('wechat');
  expect(native.tap).toHaveBeenCalledTimes(1);
  expect(native.tap).toHaveBeenCalledWith('wechat', '@editable');
  expect(native.insertText).toHaveBeenCalledWith('wechat', body);
});
test.each([
  ['Type in WeChat: “Meet me in Amap”', 'Meet me in Amap'],
  ['在微信输入「我在高德地图」', '我在高德地图'],
  ['Enter “Hi, tap Send!” in WeChat.', 'Hi, tap Send!'],
])('keeps the literal draft in %s', async (command, body) => {
  await runPhoneCommand(command);
  expect(native.insertText).toHaveBeenCalledWith('wechat', body);
  expect(native.tap).not.toHaveBeenCalled();
});
test('resolves commands without an app from the actual foreground each time', async () => {
  await runPhoneCommand('Tap the Search button');
  expect(native.tap).toHaveBeenCalledWith('wechat', 'Search');
  native.activeApp.mockResolvedValueOnce('amap');
  await runPhoneCommand('输入咖啡店');
  expect(native.insertText).toHaveBeenCalledWith('amap', '咖啡店');
  native.activeApp.mockResolvedValueOnce(null);
  expect(await runPhoneCommand('点击发送')).toBeNull();
  expect(native.tap).toHaveBeenCalledTimes(1);
});
test('stops on a native failure and reports which steps completed', async () => {
  native.tap.mockRejectedValueOnce(new Error('Multiple matching controls.'));
  expect(await runPhoneCommand('Open WeChat then tap Search then type hello')).toBe('Opened. Multiple matching controls.');
  expect(native.insertText).not.toHaveBeenCalled();
});
test('a ring command cannot interleave with another sequence from the composer', async () => {
  let opened!: (value: string) => void;
  native.openApp.mockImplementationOnce(() => new Promise<string>(resolve => { opened = resolve; }));
  const first = runPhoneCommand('Open WeChat then tap Search');
  expect(await runPhoneCommand('Open Amap')).toMatch(/another phone command/i);
  opened('Opened.');
  expect(await first).toBe('Opened. Tapped.');
  expect(native.openApp).toHaveBeenCalledTimes(1);
});
test('ordinary notes, quoted examples and unsupported sequences never execute', async () => {
  for (const note of ['He said “Open WeChat”', '"Open Amap"', '打开微信是他说的', 'Open WeChat and book a flight', 'ordinary note']) {
    expect(await runPhoneCommand(note)).toBeNull();
  }
  expect(native.openApp).not.toHaveBeenCalled();
});

test.each(['打开AllTrails', '打開 All Trails。', 'Spur, please OPEN alltrails!', '打开 OTrails', '打开 O Trails。'])(
  '%s resolves the hiking app on the local device', async command => {
    expect(await runPhoneCommand(command)).toBe('Launched.');
    expect(native.openInstalledApp).toHaveBeenCalledWith(allTrails, 'AllTrails');
    expect(native.openApp).not.toHaveBeenCalled();
    expect(native.activeApp).not.toHaveBeenCalled();
  });

test('launches arbitrary installed apps by name, including launcher aliases from one package', async () => {
  devices.launchableAppPackages.mockResolvedValue({
    '山野日记': ['example.diary'], '山野相机': ['example.diary'], 'Yahoo!': ['example.yahoo'],
  });
  await runPhoneCommand('請打開「山野相机」');
  expect(native.openInstalledApp).toHaveBeenCalledWith('example.diary', '山野相机');
  await runPhoneCommand('Switch to Yahoo!');
  expect(native.openInstalledApp).toHaveBeenCalledWith('example.yahoo', 'Yahoo!');
});

test('the official package also works when Android returns a localized launcher label', async () => {
  devices.launchableAppPackages.mockResolvedValue({ '户外路线': [allTrails] });
  await runPhoneCommand('打开 OTrails');
  expect(native.openInstalledApp).toHaveBeenCalledWith(allTrails, null);
});

test('a genuine OTrails and an installed AllTrails require a choice, and each choice works', async () => {
  devices.launchableAppPackages.mockResolvedValue({ AllTrails: [allTrails], OTrails: ['example.other'] });
  const response = await runPhoneCommand('打开 OTrails');
  expect(response).toContain('open example.other');
  expect(response).toContain(`open ${allTrails}`);
  expect(native.openInstalledApp).not.toHaveBeenCalled();
  await runPhoneCommand('打开 example.other');
  expect(native.openInstalledApp).toHaveBeenCalledWith('example.other', null);
  await runPhoneCommand('打开 AllTrails');
  expect(native.openInstalledApp).toHaveBeenCalledWith(allTrails, 'AllTrails');
});

test('exact app labels take precedence over spacing-only matches; duplicate labels need a choice', async () => {
  devices.launchableAppPackages.mockResolvedValue({ 'Hike Log': ['example.two'], HikeLog: ['example.one'] });
  await runPhoneCommand('打开 Hike Log');
  expect(native.openInstalledApp).toHaveBeenCalledWith('example.two', 'Hike Log');
  devices.launchableAppPackages.mockResolvedValue({ HikeLog: ['example.one', 'example.two'] });
  expect(await runPhoneCommand('open HikeLog')).toMatch(/more than one/i);
  expect(native.openInstalledApp).toHaveBeenCalledTimes(1);
});

test('a partial name or unrelated near-match never opens an app', async () => {
  devices.launchableAppPackages.mockResolvedValue({ 'Trail': ['example.trail'], 'AllTrails Pro': ['example.pro'] });
  for (const command of ['打开AllTrails', '打开 OTrails', 'Open Trails']) {
    expect(await runPhoneCommand(command)).toBeNull();
  }
  expect(native.openInstalledApp).not.toHaveBeenCalled();
  expect(native.openApp).not.toHaveBeenCalled();
});

test('unmatched composer requests fall through to chat while installed names still launch', async () => {
  for (const command of ['Open the file I sent', '打开刚才的文件', 'Open my hiking project']) {
    expect(await runPhoneCommand(command, undefined, 'composer')).toBeNull();
  }
  expect(native.openInstalledApp).not.toHaveBeenCalled();
  expect(await runPhoneCommand('打开AllTrails', undefined, 'composer')).toBe('Launched.');
  expect(native.openInstalledApp).toHaveBeenCalledWith(allTrails, 'AllTrails');
});

test('generic opening cannot extend tap and text controls to other apps', async () => {
  expect(await runPhoneCommand('打开AllTrails然后点击发送')).toBeNull();
  expect(native.openInstalledApp).not.toHaveBeenCalled();
  expect(native.tap).not.toHaveBeenCalled();
});

test('cancelling while reading installed apps prevents a delayed launch', async () => {
  const controller = new AbortController();
  let finish!: (value: Record<string, string[]>) => void;
  devices.launchableAppPackages.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const result = runPhoneCommand('open AllTrails', controller.signal);
  controller.abort();
  finish({ AllTrails: [allTrails] });
  expect(await result).toMatch(/stopped/i);
  expect(native.openInstalledApp).not.toHaveBeenCalled();
});
test('a cancelled command and a non-Android device never execute', async () => {
  const controller = new AbortController();
  controller.abort();
  await runPhoneCommand('Open WeChat', controller.signal);
  platform.OS = 'ios';
  expect(await runPhoneCommand('Open WeChat')).toBeNull();
  expect(native.openApp).not.toHaveBeenCalled();
});

test.each(['ring', 'composer'] as const)('a bare installed launcher name opens on %s; other speech does not', async origin => {
  for (const command of ['AllTrails', ' All Trails。  ', '山野日记！']) {
    expect(await runPhoneCommand(command, undefined, origin)).toBe('Launched.');
  }
  expect(native.openInstalledApp.mock.calls).toEqual([
    [allTrails, 'AllTrails'], [allTrails, 'AllTrails'], ['example.diary', '山野日记'],
  ]);
  for (const text of ['Unknown', 'my AllTrails', '“AllTrails”', '我昨天打开AllTrails。', 'AllTrails。到了。']) {
    expect(await runPhoneCommand(text, undefined, origin)).toBeNull();
  }
  expect(native.openInstalledApp).toHaveBeenCalledTimes(3);
});

test.each(['打开AllTrails。AllTrails', '打开， All Trails。 AllTrails。', 'Open: AllTrails, All Trails!',
  'AllTrails AllTrails', '打开 OTrails。AllTrails', '山野日记。 山野日记'])(
  'a single repeated spoken name launches exactly once from %s', async command => {
    expect(await runPhoneCommand(command)).toBe('Launched.');
    expect(native.openInstalledApp).toHaveBeenCalledTimes(1);
    expect(devices.launchableAppPackages).toHaveBeenCalledTimes(1);
  });

test('competing names, launcher aliases, over-repetition and literal dictation do not collapse to one launch', async () => {
  devices.launchableAppPackages.mockResolvedValue({
    AllTrails:[allTrails], Explore:[allTrails], '山野日记':['example.diary'], 'Yahoo!':['example.yahoo'], Yahoo:['example.other'],
  });
  for (const command of ['打开AllTrails。山野日记', '打开AllTrails。Explore', 'AllTrails。AllTrails。AllTrails']) {
    expect(await runPhoneCommand(command)).toBeNull();
  }
  const dictation = '打开AllTrails。AllTrails';
  expect(await runPhoneCommand('在微信输入' + dictation)).toBe('Inserted.');
  expect(native.insertText).toHaveBeenCalledWith('wechat',dictation);
  expect(native.openInstalledApp).not.toHaveBeenCalled();
  expect(await runPhoneCommand('Yahoo! Yahoo!')).toBe('Launched.');
  expect(native.openInstalledApp).toHaveBeenCalledWith('example.yahoo', 'Yahoo!');
});

test('ambiguous bare names and echoes keep all choices when either half collides', async () => {
  devices.launchableAppPackages.mockResolvedValue({AllTrails:[allTrails], OTrails:['example.other']});
  for (const command of ['OTrails', '打开 OTrails。AllTrails', 'OTrails OTrails']) {
    const response = await runPhoneCommand(command);
    expect(response).toContain('open example.other');
    expect(response).toContain(`open ${allTrails}`);
  }
  expect(native.openInstalledApp).not.toHaveBeenCalled();
});

test.each(['ring', 'composer'] as const)('unmatched feature launches and standalone unscoped controls reach the harness on %s', async origin => {
  native.activeApp.mockResolvedValue(null);
  for (const text of ['打开扫一扫', 'Open search settings', '输入咖啡', 'Click Camera']) {
    expect(await runPhoneCommand(text, undefined, origin)).toBeNull();
  }
  expect(native.openInstalledApp).not.toHaveBeenCalled();
  expect(native.insertText).not.toHaveBeenCalled();
  expect(native.tap).not.toHaveBeenCalled();
  native.activeApp.mockRejectedValueOnce(new Error('Foreground service failed.'));
  expect(await runPhoneCommand('Click Camera', undefined, origin)).toMatch(/failed/);
});

test('a standalone note can fall through while another native action is in flight', async () => {
  let complete!: (text: string) => void;
  native.openApp.mockImplementationOnce(() => new Promise<string>(resolve => { complete = resolve; }));
  const inFlight = runPhoneCommand('Open WeChat');
  expect(await runPhoneCommand('A regular note')).toBeNull();
  complete('Opened.');
  expect(await inFlight).toBe('Opened.');
});
