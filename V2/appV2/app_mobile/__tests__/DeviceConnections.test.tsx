import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { Image, NativeModules, Text, TextInput } from 'react-native';
import { DeviceConnections } from '../src/components/DeviceConnections';
import { DeviceAppIcon } from '../src/components/DeviceAppIcon';
import { getPublisherIcon } from '../src/components/publisherIcons';
import { connectMcp, disconnectMcp, useMcpConnections } from '../src/services/mcpConnections';
import type { NearbyDevice } from '../src/services/nearbyDevices';
import { McpRegistryLookup } from '../src/components/McpRegistryLookup';

jest.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
jest.mock('../src/components/McpRegistryLookup', () => ({
  McpRegistryLookup: jest.fn(() => null), RegistryConnections: () => null,
}), { virtual: true });
jest.mock('../src/services/mcpConnections', () => ({
  ...jest.requireActual('../src/services/mcpConnections'),
  loadMcpConnections: jest.fn().mockResolvedValue(undefined),
  connectMcp: jest.fn().mockResolvedValue(undefined),
  disconnectMcp: jest.fn().mockResolvedValue(undefined),
}));
const device: NearbyDevice = {
  id: 'phone', name: 'Test device', platform: 'android', lastSeen: 0,
  apps: ['GitHub', 'Calendar', 'Calculator'], mcps: ['filesystem'],
  appPackages: { Calendar: ['com.google.android.calendar'] },
};
let renderer: TestRenderer.ReactTestRenderer;
function content() {
  return renderer.root.findAllByType(Text).map(node => React.Children.toArray(node.props.children)
    .filter(child => typeof child === 'string' || typeof child === 'number').join('')).join('\n');
}
function button(label: string) {
  return renderer.root.findAll(n => n.props.accessibilityLabel === label && typeof n.props.onPress === 'function')[0];
}
function buttonText(label: string) {
  const text = renderer.root.findAllByType(Text).find(t => t.props.children === label)!;
  return renderer.root.findAll(n => n.props.accessibilityRole && typeof n.props.onPress === 'function').find(p => p.findAllByType(Text).includes(text))!;
}
beforeEach(async () => {
  jest.clearAllMocks();
  useMcpConnections.setState({ connections: {} });
  await act(() => { renderer = TestRenderer.create(<DeviceConnections device={device} />); });
});
afterEach(async () => { await act(() => renderer.unmount()); });

test('a hosted connection only appears once after this phone advertises it to its peers', async () => {
  await act(() => {
    useMcpConnections.setState({ connections: { 'microsoft-learn': { status: 'connected', tools: ['microsoft_docs_fetch'] } } });
    renderer.update(<DeviceConnections local device={{ ...device, mcps: ['Microsoft Learn'] }} />);
  });
  expect(button('Microsoft Learn, Connected, connection details')).toBeDefined();
  expect(content()).not.toContain('Configuration only');
});

test('separates direct connectors, providers requiring setup, and reported server names', async () => {
  expect(button('GitHub, Connect, connection details')).toBeDefined();
  expect(button('Google Calendar, Setup guide, connection details')).toBeDefined();
  expect(content()).toContain('Configuration only');
  expect(button('filesystem, Connect, connection details')).toBeUndefined();
  await act(() => buttonText('Installed apps').props.onPress());
  expect(content()).toContain('Calculator');
  expect(content()).toContain('MCP availability unverified');
  expect(renderer.root.findAllByType(McpRegistryLookup)).toHaveLength(0);
  await act(() => button('Find MCP for Calculator').props.onPress());
  const lookup = renderer.root.findByType(McpRegistryLookup);
  expect(lookup.props.appName).toBe('Calculator');
  await act(() => lookup.props.onClose());
  await act(() => renderer.root.findByType(TextInput).props.onChangeText('no matches'));
  expect(content()).toContain('No matches for this search.');
});

test('WeChat personal chat availability is scoped and opens registry search only on request', async () => {
  const phone = { ...device, apps: ['微信'], appPackages: { 微信: ['com.tencent.mm'] } };
  await act(() => renderer.update(<DeviceConnections local device={phone} />));
  expect(content()).toContain('No verified direct MCP for personal chats');
  expect(button('微信, Connect, connection details')).toBeUndefined();
  await act(() => button('微信, MCP availability details').props.onPress());
  expect(content()).toContain('QR-linked bot');
  expect(renderer.root.findAllByType(McpRegistryLookup)).toHaveLength(0);
  await act(() => buttonText('Search public MCP registry').props.onPress());
  expect(renderer.root.findByType(McpRegistryLookup).props.appName).toBe('WeChat');
  expect(connectMcp).not.toHaveBeenCalled();
});

test.each([
  ['amap', '高德地图', 'com.autonavi.minimap', 'Amap', 'Amap Web Service API key'],
  ['baidu-maps', '百度地图', 'com.baidu.BaiduMap', 'Baidu Maps', 'Baidu Maps server API key (AK)'],
  ['feishu', '飞书', 'com.ss.android.lark', 'Feishu', 'Feishu user access token (UAT)'],
])('offers %s directly for an installed Android package and accepts its provider credential', async (id, name, pkg, provider, label) => {
  await act(() => renderer.update(<DeviceConnections local device={{
    ...device, apps: [name], appPackages: { [name]: [pkg] },
  }} />));
  expect(content()).toContain('Ready to connect · installed');
  expect(content()).toContain(name);
  await act(() => button(provider + ', Connect, connection details').props.onPress());
  if (id === 'feishu') {
    await act(() => button('Continue with Feishu · Feishu').props.onPress());
    expect(connectMcp).toHaveBeenCalledWith('feishu', undefined, 'oauth');
    await act(() => buttonText('Use a Feishu access token').props.onPress());
  }
  const field = renderer.root.findAllByType(TextInput).find(node => node.props.accessibilityLabel === label);
  expect(field?.props.secureTextEntry).toBe(true);
  expect(button('Connect · ' + provider).props.disabled).toBe(true);
  await act(() => field!.props.onChangeText('  example-credential  '));
  await act(() => button('Connect · ' + provider).props.onPress());
  expect(connectMcp).toHaveBeenCalledWith(id, 'example-credential');
  expect(content()).not.toContain('example-credential');
});

test('opens token entry and shows tools only once the connection is verified', async () => {
  await act(() => button('GitHub, Connect, connection details').props.onPress());
  const field = renderer.root.findAllByType(TextInput).find(t => t.props.accessibilityLabel === 'Personal access token')!;
  await act(() => field.props.onChangeText('unit-test-input'));
  await act(() => button('Connect · GitHub').props.onPress());
  expect(connectMcp).toHaveBeenCalledWith('github', 'unit-test-input');
  await act(() => useMcpConnections.setState({ connections: { github: { status: 'connected', tools: ['list_issues'] } } }));
  expect(content()).toContain('list_issues');
  await act(() => buttonText('Disconnect').props.onPress());
  expect(disconnectMcp).toHaveBeenCalledWith('github');
});

test('can browse an uninstalled provider, cancel sign-in, and reconnect a saved provider', async () => {
  const field = renderer.root.findByType(TextInput);
  await act(() => field.props.onChangeText('Notion'));
  await act(() => button('Notion, Connect, connection details').props.onPress());
  await act(() => buttonText('Continue with Notion').props.onPress());
  expect(connectMcp).toHaveBeenCalledWith('notion', undefined);
  await act(() => useMcpConnections.setState({ connections: { notion: { status: 'connecting', tools: [] } } }));
  await act(() => buttonText('Cancel connection').props.onPress());
  expect(disconnectMcp).toHaveBeenCalledWith('notion');
  await act(() => useMcpConnections.setState({ connections: { notion: { status: 'saved', tools: [] } } }));
  expect(content()).toContain('reconnect to verify');
  await act(() => button('Reconnect · Notion').props.onPress());
  expect(connectMcp).toHaveBeenCalledTimes(2);
});

describe('device app artwork', () => {
  const originalModule = NativeModules.SpurDevices;
  const getLauncherIcon = jest.fn<Promise<string | null>, [string]>();
  const uri = (value: string) => 'data:image/png;base64,' + value;
  beforeEach(() => {
    getLauncherIcon.mockReset().mockResolvedValue(null);
    NativeModules.SpurDevices = { getLauncherIcon };
  });
  afterEach(() => { NativeModules.SpurDevices = originalModule; });

  test('resolves identically named apps by package and keeps the chosen icon in connection details', async () => {
    const installed = { ...device, apps: ['地图'], appPackages: {
      地图: ['com.autonavi.minimap', 'com.baidu.BaiduMap', 'example.offline.maps'],
    } };
    const artwork: Record<string, string> = {
      'com.autonavi.minimap': uri('QQ=='), 'com.baidu.BaiduMap': uri('Qg=='), 'example.offline.maps': uri('Qw=='),
    };
    getLauncherIcon.mockImplementation(async pkg => artwork[pkg]);
    await act(() => renderer.update(<DeviceConnections local device={installed} />));
    await act(() => buttonText('Installed apps').props.onPress());
    const amap = button('Amap, Connect, connection details');
    const baidu = button('Baidu Maps, Connect, connection details');
    const unknown = button('Find MCP for 地图');
    expect(amap.findByType(Image).props.source).toEqual({ uri: artwork['com.autonavi.minimap'] });
    expect(baidu.findByType(Image).props.source).toEqual({ uri: artwork['com.baidu.BaiduMap'] });
    expect(unknown.findByType(Image).props.source).toEqual({ uri: artwork['example.offline.maps'] });
    await act(() => baidu.props.onPress());
    expect(renderer.root.findAllByType(Image).filter(img => img.props.source.uri === artwork['com.baidu.BaiduMap'])).toHaveLength(2);
  });

  test('uses the installed WeChat package even with an unfamiliar display label', async () => {
    getLauncherIcon.mockResolvedValue(uri('Vw=='));
    await act(() => renderer.update(<DeviceConnections local device={{
      ...device, apps: ['微信测试版'], appPackages: { 微信测试版: ['com.tencent.mm'] },
    }} />));
    expect(button('微信测试版, MCP availability details').findByType(Image).props.source).toEqual({ uri: uri('Vw==') });
    expect(getLauncherIcon).toHaveBeenCalledWith('com.tencent.mm');
  });

  test('uses bundled artwork for peers, including WeChat, and never looks up their packages locally', async () => {
    const phone = { ...device, apps: ['微信', '高德地图', '百度地图', '飞书'], appPackages: {
      微信: ['com.tencent.mm'], 高德地图: ['com.autonavi.minimap'], 百度地图: ['com.baidu.BaiduMap'], 飞书: ['com.ss.android.lark'],
    } };
    await act(() => renderer.update(<DeviceConnections device={phone} />));
    const labels = [
      ['wechat', '微信, MCP availability details'], ['amap', 'Amap, Connect, connection details'],
      ['baidu-maps', 'Baidu Maps, Connect, connection details'], ['feishu', 'Feishu, Connect, connection details'],
    ];
    for (const [id, label] of labels) {
      expect(button(label).findByType(Image).props.source).toEqual(getPublisherIcon(id));
    }
    await act(() => button('Feishu, Connect, connection details').props.onPress());
    expect(renderer.root.findAllByType(DeviceAppIcon).pop()?.findByType(Image).props.source).toEqual(getPublisherIcon('feishu'));
    expect(getLauncherIcon).not.toHaveBeenCalled();
  });

  test('browsing a provider uses its bundled icon without requesting an uninstalled package', async () => {
    await act(() => renderer.update(<DeviceConnections local device={{ ...device, apps: [], appPackages: {} }} />));
    await act(() => renderer.root.findByType(TextInput).props.onChangeText('高德地图'));
    expect(button('Amap, Connect, connection details').findByType(Image).props.source).toEqual(getPublisherIcon('amap'));
    expect(getLauncherIcon).not.toHaveBeenCalled();
  });

  test('falls back on a missing or failing native lookup and ignores a late icon for an old package', async () => {
    let finish!: (uri: string) => void;
    getLauncherIcon.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    getLauncherIcon.mockRejectedValueOnce(new Error('Package disappeared'));
    await act(() => renderer.update(<DeviceAppIcon wechat localPackageName="old.package" />));
    await act(() => renderer.update(<DeviceAppIcon wechat localPackageName="new.package" />));
    await act(() => finish(uri('WA==')));
    expect(renderer.root.findByType(Image).props.source).toEqual(getPublisherIcon('wechat'));
    getLauncherIcon.mockResolvedValueOnce(uri('Vw=='));
    await act(() => renderer.update(<DeviceAppIcon wechat localPackageName="reinstalled.package" />));
    expect(renderer.root.findByType(Image).props.source).toEqual({ uri: uri('Vw==') });
    await act(() => renderer.update(<DeviceAppIcon wechat />));
    await act(() => renderer.update(<DeviceAppIcon wechat localPackageName="reinstalled.package" />));
    expect(renderer.root.findByType(Image).props.source).toEqual(getPublisherIcon('wechat'));
  });
});
