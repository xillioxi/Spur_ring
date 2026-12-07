import { getMcpProvider, matchMcpProvider, mcpProviders } from '../src/services/mcpCatalog';

test('Android package IDs recognize localized labels while respecting OEM apps', () => {
  expect(matchMcpProvider('日历', ['com.google.android.calendar'])?.id).toBe('google-calendar');
  expect(matchMcpProvider('Google Calendar', ['com.vivo.calendar'])).toBeUndefined();
  expect(matchMcpProvider('GitHub', ['com.example.github'])).toBeUndefined();
  expect(matchMcpProvider('Calendar')).toBeUndefined();
  expect(matchMcpProvider('Contacts')).toBeUndefined();
  expect(matchMcpProvider('Mail')).toBeUndefined();
});

test('older inventories match provider names and explicit aliases only', () => {
  expect(matchMcpProvider(' github DESKTOP ')?.id).toBe('github');
  expect(matchMcpProvider('Notion Calendar')).toBeUndefined();
  expect(matchMcpProvider('Outlook')).toBeUndefined();
  expect(matchMcpProvider('https://mcp.notion.com/mcp')).toBeUndefined();
});

test.each([
  ['amap', 'com.autonavi.minimap', '高德地图', '高德地圖'],
  ['baidu-maps', 'com.baidu.BaiduMap', '百度地图', '百度地圖'],
  ['feishu', 'com.ss.android.lark', '飞书', '飛書'],
])('%s matches its Android package and both Chinese scripts in older inventories', (id, pkg, simplified, traditional) => {
  expect(matchMcpProvider('Localized launcher label', [pkg])?.id).toBe(id);
  expect(matchMcpProvider(simplified)?.id).toBe(id);
  expect(matchMcpProvider(traditional)?.id).toBe(id);
  expect(matchMcpProvider(simplified, ['com.example.unrelated'])).toBeUndefined();
});

test('mainland Feishu and Baidu Maps are distinct from other regional apps and services', () => {
  expect(matchMcpProvider('Lark', ['com.larksuite.suite'])).toBeUndefined();
  expect(matchMcpProvider('百度')).toBeUndefined();
  expect(matchMcpProvider('微信', ['com.tencent.mm'])).toBeUndefined();
  expect(getMcpProvider('amap')).toMatchObject({ endpoint: 'https://mcp.amap.com/mcp', credentialQuery: 'key' });
  expect(getMcpProvider('baidu-maps')).toMatchObject({ endpoint: 'https://mcp.map.baidu.com/mcp', credentialQuery: 'ak' });
  expect(getMcpProvider('feishu')).toMatchObject({ endpoint: 'https://mcp.feishu.cn/mcp', credentialHeader: 'X-Lark-MCP-UAT' });
});

test('only known provider IDs return endpoints and provider-specific connection methods', () => {
  expect(getMcpProvider('linear')?.auth).toBe('oauth');
  expect(getMcpProvider('notion')?.auth).toBe('oauth');
  expect(getMcpProvider('github')?.auth).toBe('token');
  expect(getMcpProvider('microsoft-learn')?.auth).toBe('none');
  expect(getMcpProvider('gmail')?.auth).toBe('setup');
  expect(getMcpProvider('__proto__')).toBeUndefined();
  expect(getMcpProvider('https://test.example')).toBeUndefined();
  expect(new Set(mcpProviders.map(p => p.id)).size).toBe(mcpProviders.length);
});
