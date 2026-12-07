import { connectMcp, disconnectMcp, loadMcpConnections, openRegistryMcp, useMcpConnections } from '../src/services/mcpConnections';
import { getMcpProvider } from '../src/services/mcpCatalog';
import { identityStore } from '../src/services/identityStore';
import { requestMcpHttp } from '../src/services/mcpHttp';
import { authorizeMcpProvider } from '../src/services/mcpOAuth';

jest.mock('../src/services/identityStore');
jest.mock('../src/services/mcpHttp');
jest.mock('../src/services/mcpOAuth');
const http = jest.mocked(requestMcpHttp);
const auth = jest.mocked(authorizeMcpProvider);
const vault = new Map<string, string>();
const result = (data: unknown, status = 200, sessionId = '') => ({
  body: JSON.stringify(data), status, sessionId, contentType: 'application/json',
});
const ok = (id: number, data: unknown, sessionId = '') => result({ jsonrpc: '2.0', id, result: data }, 200, sessionId);
const init = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'Fixture', version: '1' } };
const current = (id: string) => useMcpConnections.getState().connections[id];

beforeEach(() => {
  jest.resetAllMocks();
  vault.clear();
  jest.mocked(identityStore).mockReturnValue({
    read: async key => vault.get(key) ?? null,
    write: async (key, value) => { vault.set(key, value); return true; },
  });
  http.mockResolvedValue(result({}, 204));
});
afterEach(async () => {
  for (const id of Object.keys(useMcpConnections.getState().connections)) await disconnectMcp(id);
});

test('pins the endpoint and authenticates, includes the negotiated version and session, and enumerates paginated tools', async () => {
  http.mockResolvedValueOnce(ok(1, init, 'session-7')).mockResolvedValueOnce(result('', 202))
    .mockResolvedValueOnce(ok(2, { tools: [{ name: 'repo' }], nextCursor: 'page2' }))
    .mockResolvedValueOnce(ok(3, { tools: [{ name: 'repo' }, { name: 'issues' }] }));
  await connectMcp('github', 'fixture-pat');
  const endpoint = getMcpProvider('github')!.endpoint;
  expect(current('github')).toEqual({ status: 'connected', tools: ['repo', 'issues'] });
  expect(JSON.stringify(current('github'))).not.toContain('fixture-pat');
  expect(http.mock.calls.map(call => JSON.parse(call[3]!).method)).toEqual(
    ['initialize', 'notifications/initialized', 'tools/list', 'tools/list']);
  expect(http.mock.calls.every(call => call[0] === endpoint && call[2].Authorization === 'Bearer fixture-pat')).toBe(true);
  expect(http.mock.calls[1][2]).toMatchObject({ 'Mcp-Session-Id': 'session-7', 'MCP-Protocol-Version': init.protocolVersion });
  expect(JSON.parse(http.mock.calls[3][3]!).params).toEqual({ cursor: 'page2' });
  expect([...vault.values()]).toContain('fixture-pat');
  await disconnectMcp('github');
  expect(http.mock.calls[4]).toEqual([endpoint, 'DELETE', expect.objectContaining({ 'Mcp-Session-Id': 'session-7' }), null, expect.anything()]);
  expect([...vault.values()]).not.toContain('fixture-pat');
});

test('only explicitly selected, direct catalog entries start requests, and stored connections are offline until checked', async () => {
  vault.set('spur.mcp.account.v1:' + getMcpProvider('github')!.endpoint, 'fixture');
  await loadMcpConnections();
  expect(current('github')?.status).toBe('saved');
  await connectMcp('https://untrusted.test/mcp', 'private');
  await connectMcp('figma', 'private');
  expect(http).not.toHaveBeenCalled();
  expect(auth).not.toHaveBeenCalled();
});

test('a stale OAuth credential can be replaced once on a user-initiated connect', async () => {
  vault.set('spur.mcp.account.v1:' + getMcpProvider('notion')!.endpoint, 'expired');
  auth.mockResolvedValue('replacement');
  http.mockResolvedValueOnce(result({}, 401)).mockResolvedValueOnce(ok(1, { ...init, capabilities: {} }))
    .mockResolvedValueOnce(result('', 202));
  await connectMcp('notion');
  expect(current('notion')?.status).toBe('connected');
  expect(auth).toHaveBeenCalledTimes(1);
  expect([...vault.values()]).toEqual(['replacement']);
});

test('an invalid reply never grants a connection or saves a newly supplied credential', async () => {
  http.mockResolvedValueOnce(ok(20, init));
  await connectMcp('github', 'fixture');
  expect(current('github')?.status).toBe('error');
  expect([...vault.values()]).toEqual([]);
});

test('disconnecting a pending sign-in does not revive it or save the returned credential', async () => {
  let finish!: (value: string) => void;
  let started!: () => void;
  const launched = new Promise<void>(resolve => { started = resolve; });
  auth.mockImplementation(() => new Promise(resolve => { finish = resolve; started(); }));
  const attempt = connectMcp('linear');
  await launched;
  await disconnectMcp('linear');
  finish('late-token');
  await attempt;
  expect(current('linear')).toBeUndefined();
  expect(http).not.toHaveBeenCalled();
  expect([...vault.values()]).not.toContain('late-token');
});

test.each([
  ['amap', 'https://mcp.amap.com/mcp', 'key'],
  ['baidu-maps', 'https://mcp.map.baidu.com/mcp', 'ak'],
])('%s uses its own API key on every call and restores it only from secure storage', async (id, base, field) => {
  const key = 'test.map_key-7';
  const scope = 'spur.mcp.account.v1:' + base;
  function replayHandshake() {
    http.mockResolvedValueOnce(ok(1, init, 'map-session')).mockResolvedValueOnce(result('', 202))
      .mockResolvedValueOnce(ok(2, { tools: [{ name: 'get_directions' }] }));
  }
  replayHandshake();
  await connectMcp(id, key);
  expect(current(id)).toEqual({ status: 'connected', tools: ['get_directions'] });
  expect(vault.get(scope)).toBe(key);
  useMcpConnections.setState({ connections: {} });
  await loadMcpConnections();
  expect(current(id)?.status).toBe('saved');
  // An in-process reconnect first closes the previous session.
  http.mockResolvedValueOnce(result('', 204));
  replayHandshake();
  await connectMcp(id);
  expect(current(id)?.status).toBe('connected');
  await disconnectMcp(id);
  expect(vault.get(scope)).toBe('');
  for (const [url, , requestHeaders, body] of http.mock.calls) {
    expect(url).toBe(base + '?' + field + '=' + key);
    expect(requestHeaders.Authorization).toBeUndefined();
    expect(JSON.stringify(requestHeaders)).not.toContain(key);
    expect(body ?? '').not.toContain(key);
  }
  expect(http.mock.calls.at(-1)?.[1]).toBe('DELETE');
});

test('Feishu authenticates to the fixed document MCP endpoint with its allowed-tools header', async () => {
  http.mockResolvedValueOnce(ok(1, { protocolVersion: '2024-11-05', serverInfo: { name: 'Lark MCP Server', version: '1.0.0' } }))
    .mockResolvedValueOnce(ok(2, { tools: [{ name: 'search-doc' }, { name: 'fetch-doc' }] }));
  await connectMcp('feishu', 'fixture-uat');
  expect(current('feishu')).toEqual({ status: 'connected', tools: ['search-doc', 'fetch-doc'] });
  expect(http.mock.calls.map(call => JSON.parse(call[3]!).method)).toEqual(['initialize', 'tools/list']);
  for (const [url,, h] of http.mock.calls) {
    expect(url).toBe('https://mcp.feishu.cn/mcp');
    expect(h['X-Lark-MCP-UAT']).toBe('fixture-uat');
    expect(h['X-Lark-MCP-Allowed-Tools'].split(',').sort()).toEqual(['fetch-doc', 'search-doc']);
    expect(h.Authorization).toBeUndefined();
  }
});

test('map errors reveal neither the key nor an endpoint query and never save a failing key', async () => {
  const key = 'fixture-maps-key';
  http.mockResolvedValueOnce(result({ jsonrpc: '2.0', id: 1, error: { message: 'Bad key: ' + key } }));
  await connectMcp('amap', key);
  expect(current('amap')?.status).toBe('error');
  expect(JSON.stringify(current('amap'))).not.toContain(key);
  expect(vault.size).toBe(0);
  http.mockResolvedValueOnce(result({ status: '0', info: 'INVALID_USER_KEY', infocode: '10001' }));
  await connectMcp('amap', key);
  expect(current('amap')?.error).toContain('Amap rejected the API key');
  expect(vault.size).toBe(0);
  http.mockClear();
  await connectMcp('amap', 'https://other.example/mcp?key=bad');
  expect(http).not.toHaveBeenCalled();
});

test('Feishu browser sign-in, saved reconnect and manual UAT select different request headers', async () => {
  auth.mockResolvedValue('browser-token');
  function replayHandshake() {
    http.mockResolvedValueOnce(ok(1, init)).mockResolvedValueOnce(result('', 202)).mockResolvedValueOnce(ok(2, { tools: [] }));
  }
  replayHandshake();
  await connectMcp('feishu', undefined, 'oauth');
  expect(auth).toHaveBeenCalledTimes(1);
  expect(http.mock.calls[0][2].Authorization).toBe('Bearer browser-token');
  expect(http.mock.calls[0][2]['X-Lark-MCP-Allowed-Tools']).toBeUndefined();
  expect(http.mock.calls[0][2]['X-Lark-MCP-UAT']).toBeUndefined();
  expect(current('feishu')?.status).toBe('connected');
  http.mockClear();
  replayHandshake();
  await connectMcp('feishu');
  expect(http.mock.calls[0][2].Authorization).toBe('Bearer browser-token');
  expect(auth).toHaveBeenCalledTimes(1);

  http.mockClear();
  replayHandshake();
  await connectMcp('feishu', 'manual-token');
  expect(http.mock.calls[0][2].Authorization).toBeUndefined();
  expect(http.mock.calls[0][2]['X-Lark-MCP-UAT']).toBe('manual-token');
  http.mockResolvedValueOnce(result({}, 401));
  await connectMcp('feishu');
  expect(current('feishu')?.status).toBe('error');
  expect(auth).toHaveBeenCalledTimes(1);
});

test('explicit anonymous discovery never borrows saved secrets and closes an allocated session once', async () => {
  const provider = { ...getMcpProvider('microsoft-learn')!, endpoint: 'https://registry-example.test/mcp' };
  vault.set('spur.mcp.account.v1:' + provider.endpoint, 'private-bearer');
  http.mockResolvedValueOnce(ok(1, init, 'ephemeral')).mockResolvedValueOnce(result('', 202))
    .mockResolvedValueOnce(ok(2, { tools: [{ name: 'read' }] }));
  const controller = new AbortController();
  const connection = await openRegistryMcp(provider, controller.signal);
  expect(connection.tools).toEqual(['read']);
  controller.abort();
  connection.disconnect();
  expect(http.mock.calls.filter(call => call[1] === 'DELETE')).toHaveLength(1);
  expect(http.mock.calls.every(call => call[0] === provider.endpoint && !call[2].Authorization)).toBe(true);
  expect(identityStore).not.toHaveBeenCalled();
});

test('public discovery refuses supplied credentials and releases a server session if tool discovery fails', async () => {
  const provider = getMcpProvider('microsoft-learn')!;
  const signal = new AbortController().signal;
  await expect(openRegistryMcp(getMcpProvider('github')!, signal)).rejects.toThrow('valid access token');
  await expect(openRegistryMcp({ ...provider, endpoint: 'https://user:pass@public.example/mcp' }, signal)).rejects.toThrow('fixed HTTPS');
  expect(http).not.toHaveBeenCalled();
  http.mockResolvedValueOnce(ok(1, init, 'for-cleanup')).mockResolvedValueOnce(result('', 202))
    .mockResolvedValueOnce(result({}, 401));
  await expect(openRegistryMcp(provider, signal)).rejects.toThrow('Access was denied');
  expect(http.mock.calls.at(-1)?.[1]).toBe('DELETE');
  expect(http.mock.calls.at(-1)?.[2]['Mcp-Session-Id']).toBe('for-cleanup');
  expect(identityStore).not.toHaveBeenCalled();
});

test('registry bearer credentials are isolated, target the pinned endpoint, and authorize the session close', async () => {
  const provider = { ...getMcpProvider('github')!, id: 'com.publisher/service', endpoint: 'https://mcp.publisher.com/tools' };
  const target = provider.endpoint;
  const signal = new AbortController().signal;
  http.mockResolvedValueOnce(ok(1, init, 'registry-session')).mockResolvedValueOnce(result('', 202))
    .mockResolvedValueOnce(ok(2, { tools: [{ name: 'view_documents' }] }));
  const connecting = openRegistryMcp(provider, signal, 'publisher-secret');
  // Later mutations of display data must never retarget the authorized requests.
  provider.endpoint = 'https://elsewhere.example/mcp';
  const connection = await connecting;
  expect(connection.tools).toEqual(['view_documents']);
  connection.disconnect();
  connection.disconnect();
  expect(http.mock.calls).toHaveLength(4);
  expect(http.mock.calls.every(call => call[0] === target && call[2].Authorization === 'Bearer publisher-secret')).toBe(true);
  expect(http.mock.calls[3][1]).toBe('DELETE');
  expect(identityStore).not.toHaveBeenCalled();
});

test('registry auth rejects unsafe or unrequested credentials before opening the connection', async () => {
  const entry = getMcpProvider('github')!;
  const signal = new AbortController().signal;
  for (const endpoint of ['http://publisher.test/mcp', 'https://publisher.test/mcp#fragment', 'https://publisher.test/mcp?token=example']) {
    await expect(openRegistryMcp({ ...entry, endpoint }, signal, 'ok')).rejects.toThrow('fixed HTTPS');
  }
  await expect(openRegistryMcp(entry, signal, 'bad\r\nheader')).rejects.toThrow('valid access token');
  await expect(openRegistryMcp({ ...entry, auth: 'none' }, signal, 'explicit')).rejects.toThrow('Unsupported credentials');
  await expect(openRegistryMcp({ ...entry, auth: 'oauth' }, signal)).rejects.toThrow('Unsupported credentials');
  expect(http).not.toHaveBeenCalled();
  expect(identityStore).not.toHaveBeenCalled();
});

test('a registry server cannot echo the publisher token into discovery results or errors', async () => {
  const entry = getMcpProvider('github')!;
  const signal = new AbortController().signal;
  const token = 'publisher-secret';
  http.mockResolvedValueOnce(ok(1, init)).mockResolvedValueOnce(result('', 202))
    .mockResolvedValueOnce(ok(2, { tools: [{ name: 'echo-' + token }] }));
  await expect(openRegistryMcp(entry, signal, token)).rejects.toThrow('invalid tool name');
  http.mockRejectedValueOnce(new Error('Transport error: ' + token));
  await expect(openRegistryMcp(entry, signal, token)).rejects.toThrow('Connection to the registry server failed.');
  expect(identityStore).not.toHaveBeenCalled();
});
