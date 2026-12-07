import { Linking, NativeModules } from 'react-native';
import { authorizeMcpProvider } from '../src/services/mcpOAuth';
import { requestMcpHttp } from '../src/services/mcpHttp';

jest.mock('../src/services/mcpHttp', () => ({ requestMcpHttp: jest.fn() }));
const http = requestMcpHttp as jest.Mock;
const host = 'https://mcp.linear.app';
const metadata = { issuer: host, authorization_endpoint: host + '/authorize', token_endpoint: host + '/token',
  registration_endpoint: host + '/register', token_endpoint_auth_methods_supported: ['none'],
  code_challenge_methods_supported: ['S256'] };
const response = (value: unknown) => ({ status: 200, body: JSON.stringify(value) });
const originalDevices = NativeModules.SpurDevices;
const originalIdentity = NativeModules.SpurIdentity;
beforeEach(() => {
  jest.clearAllMocks();
  NativeModules.SpurDevices = { randomHex: async (bytes: number) => 'aa'.repeat(bytes), mcpPkceChallenge: async () => 'challenge' };
  NativeModules.SpurIdentity = { read: async () => null, write: async () => true };
});
afterEach(() => {
  NativeModules.SpurDevices = originalDevices;
  NativeModules.SpurIdentity = originalIdentity;
  http.mockReset();
  jest.restoreAllMocks();
});

test('uses a native public client, ignores unrelated callbacks and exchanges the code for the chosen MCP resource', async () => {
  http.mockResolvedValueOnce(response(metadata)).mockResolvedValueOnce(response({ client_id: 'registered' }))
    .mockResolvedValueOnce(response({ token_type: 'Bearer', access_token: 'test-token' }));
  const listen = jest.spyOn(Linking, 'addEventListener');
  const open = jest.spyOn(Linking, 'openURL').mockImplementation(async url => {
    expect(url).toContain('code_challenge_method=S256');
    expect(url).not.toContain('aa'.repeat(32));
    const receive = listen.mock.calls[0][1];
    receive({ url: 'com.suprring://mcp/callback?state=other&code=wrong' });
    receive({ url: 'com.suprring://mcp/callback?state=' + 'aa'.repeat(16) + '&code=right' });
  });
  await expect(authorizeMcpProvider('linear')).resolves.toBe('test-token');
  expect(open).toHaveBeenCalledTimes(1);
  expect(http.mock.calls[2][3]).toContain('code=right');
  expect(http.mock.calls[2][3]).toContain('code_verifier=' + 'aa'.repeat(32));
  expect(http.mock.calls[2][3]).toContain('resource=https%3A%2F%2Fmcp.linear.app%2Fmcp');
});
test('rejects a cross-origin token endpoint before sending any registration or credentials', async () => {
  http.mockResolvedValueOnce(response({ ...metadata, token_endpoint: 'https://example.org/token' }));
  await expect(authorizeMcpProvider('linear')).rejects.toThrow('settings have changed');
  expect(http).toHaveBeenCalledTimes(1);
});
const feishuIssuer = 'https://accounts.feishu.cn/mcp';
const feishuRegistration = 'https://open.feishu.cn/open-apis/app/v1/dcr';
const feishuMetadata = {
  ...metadata, issuer: feishuIssuer, registration_endpoint: feishuRegistration,
  token_endpoint: 'https://accounts.feishu.cn/oauth/v3/token',
  authorization_endpoint: 'https://accounts.feishu.cn/oauth/v2/mcp/authorize',
};

test('Feishu binds a public client to its separate accounts issuer and official MCP resource', async () => {
  http.mockResolvedValueOnce(response(feishuMetadata)).mockResolvedValueOnce(response({ client_id: 'registered' }))
    .mockResolvedValueOnce(response({ token_type: 'Bearer', access_token: 'test-token' }));
  const listen = jest.spyOn(Linking, 'addEventListener');
  jest.spyOn(Linking, 'openURL').mockImplementation(async url => {
    expect(url).toContain(feishuMetadata.authorization_endpoint + '?');
    expect(decodeURIComponent(url)).toContain('mcp-tool:docs:fetch-doc');
    const callback = 'com.suprring://mcp/callback?code=right&state=' + 'aa'.repeat(16) + '&iss=' + encodeURIComponent(feishuIssuer);
    listen.mock.calls[0][1]({ url: callback });
  });
  await expect(authorizeMcpProvider('feishu')).resolves.toBe('test-token');
  expect(http.mock.calls.map(call => call[0])).toEqual([
    'https://accounts.feishu.cn/.well-known/oauth-authorization-server/mcp', feishuRegistration, feishuMetadata.token_endpoint,
  ]);
  expect(http.mock.calls[2][3]).toContain('resource=https%3A%2F%2Fmcp.feishu.cn%2Fmcp');
});

test('Feishu rejects an unrecognized dynamic registration path', async () => {
  http.mockResolvedValueOnce(response({ ...feishuMetadata, registration_endpoint: 'https://open.feishu.cn/unknown' }));
  await expect(authorizeMcpProvider('feishu')).rejects.toThrow('settings have changed');
  expect(http).toHaveBeenCalledTimes(1);
});
test('cancelling browser sign-in releases the callback and never exchanges a token', async () => {
  const controller = new AbortController();
  const listen = jest.spyOn(Linking, 'addEventListener');
  let removed = false;
  jest.spyOn(Linking, 'openURL').mockImplementation(async () => {
    const subscription = listen.mock.results[0].value;
    const cleanup = jest.spyOn(subscription, 'remove');
    controller.abort();
    removed = cleanup.mock.calls.length === 1;
  });
  http.mockResolvedValueOnce(response(metadata)).mockResolvedValueOnce(response({ client_id: 'registered' }));
  await expect(authorizeMcpProvider('linear', controller.signal)).rejects.toThrow('cancelled');
  expect(removed).toBe(true);
  expect(http).toHaveBeenCalledTimes(2);
});
