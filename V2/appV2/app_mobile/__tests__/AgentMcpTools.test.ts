import { mcpAgentTools } from '../src/services/agentMcpTools';
import { connectMcp, disconnectMcp, loadMcpConnections, useMcpConnections } from '../src/services/mcpConnections';
import { getMcpProvider } from '../src/services/mcpCatalog';
import { connectRegistryServer, disconnectRegistryServer, useRegistryConnections, type RegistryListing } from '../src/services/mcpRegistry';
import { requestMcpHttp } from '../src/services/mcpHttp';
import { identityStore } from '../src/services/identityStore';
import { authorizeMcpProvider } from '../src/services/mcpOAuth';

jest.mock('../src/services/identityStore');
jest.mock('../src/services/mcpHttp');
jest.mock('../src/services/mcpOAuth');

const http = jest.mocked(requestMcpHttp);
const vault = new Map<string, string>();
const credential = 'fixture-credential-341';
const sessionId = 'fixture-session-id-441';
const schema = { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] };
const read = { name: 'find_record', description: 'Find a record', inputSchema: schema, annotations: { readOnlyHint: true } };
const change = { name: 'write_record', inputSchema: schema, annotations: { destructiveHint: true } };
const legacy = { name: 'maps_text_search', inputSchema: schema };
let advertised: object[];
let result: object;
let status: number;
const signal = () => new AbortController().signal;
const json = (data: unknown, code = 200, session = '') => ({
  status: code, body: JSON.stringify(data), contentType: 'application/json', sessionId: session,
});

function handlers(approve?: Parameters<typeof mcpAgentTools>[0]) {
  const tools = mcpAgentTools(approve);
  return (name: string, args: Record<string, unknown> = {}, active = signal()) => tools.find(tool => tool.name === name)!.run(args, active);
}
async function serverId() {
  const page = await handlers()('mcp_list_servers') as { servers: { id: string }[] };
  expect(page.servers).toHaveLength(1);
  return page.servers[0].id;
}
function calls() {
  return http.mock.calls.filter(call => call[3] && JSON.parse(call[3]).method === 'tools/call');
}
beforeEach(() => {
  jest.clearAllMocks();
  http.mockReset();
  vault.clear();
  advertised = [read, change, legacy];
  result = { content: [{ type: 'text', text: 'Local fixture response' }] };
  status = 200;
  jest.mocked(identityStore).mockReturnValue({
    read: async key => vault.get(key) ?? null,
    write: async (key, value) => { vault.set(key, value); return true; },
  });
  http.mockImplementation(async (_url, verb, _headers, body) => {
    if (verb === 'DELETE') return json({}, 202);
    const { id, method } = JSON.parse(body!);
    if (method === 'initialize') return json({ jsonrpc: '2.0', id,
      result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'QA' } } }, 200, sessionId);
    if (method === 'notifications/initialized') return json({}, 202);
    return json({ jsonrpc: '2.0', id, result: method === 'tools/list' ? { tools: advertised } : result }, status);
  });
});
afterEach(async () => {
  await Promise.all(Object.keys(useMcpConnections.getState().connections).map(disconnectMcp));
  await Promise.all(Object.keys(useRegistryConnections.getState().entries).map(disconnectRegistryServer));
  jest.useRealTimers();
});

test('only genuinely connected MCP endpoints enter the agent; discovery shares no account data', async () => {
  vault.set('spur.mcp.account.v1:' + getMcpProvider('github')!.endpoint, credential);
  await loadMcpConnections();
  expect(await handlers()('mcp_list_servers')).toEqual({ servers: [], nextOffset: null });
  expect(http).not.toHaveBeenCalled();
  await connectMcp('github');
  const server = await serverId();
  const information = await handlers()('mcp_list_tools', { serverId: server, query: 'find' });
  expect(information).toEqual({ tools: ['find_record'], nextOffset: null });
  const details = await handlers()('mcp_describe_tool', { serverId: server, toolName: read.name });
  expect(details).toMatchObject({ inputSchema: schema, requiresConfirmation: false });
  expect(JSON.stringify([server, details, information])).not.toContain(credential);
  expect(JSON.stringify([server, details, information])).not.toContain(sessionId);
  expect(calls()).toHaveLength(0);
  expect(jest.mocked(authorizeMcpProvider)).not.toHaveBeenCalled();
});

test.each([
  ['amap', legacy.name, 'query'],
  ['github', read.name, 'bearer'],
  ['notion', read.name, 'oauth'],
  ['feishu', 'search-doc', 'uat'],
])('%s executes its live schema with the connected credential only on its bound endpoint', async (id, name, kind) => {
  if (id === 'feishu') advertised = [{ ...legacy, name }, read];
  if (kind === 'oauth') jest.mocked(authorizeMcpProvider).mockResolvedValue(credential);
  await connectMcp(id, kind === 'oauth' ? undefined : credential);
  const server = await serverId();
  const args = { query: 'fixture near the museum' };
  const output = await handlers()('mcp_call_tool', { serverId: server, toolName: name, arguments: args });
  expect(output).toMatchObject({ isError: false, content: [{ text: 'Local fixture response' }] });
  expect(calls()).toHaveLength(1);
  const [url, , headers, body] = calls()[0];
  const endpoint = getMcpProvider(id)!.endpoint;
  expect(url).toBe(kind === 'query' ? endpoint + '?key=' + credential : endpoint);
  expect(headers).toMatchObject({ 'Mcp-Session-Id': sessionId, 'MCP-Protocol-Version': '2025-06-18' });
  if (kind === 'uat') {
    expect(headers['X-Lark-MCP-UAT']).toBe(credential);
    await expect(handlers()('mcp_call_tool', { serverId: server, toolName: read.name, arguments: args })).rejects.toThrow('advertised');
  } else if (kind !== 'query') expect(headers.Authorization).toBe('Bearer ' + credential);
  expect(JSON.parse(body!)).toMatchObject({ method: 'tools/call', params: { name, arguments: args } });
  expect(JSON.stringify([JSON.parse(body!), output])).not.toContain(credential);
  const ids = http.mock.calls.filter(call => call[3]).map(call => JSON.parse(call[3]!).id).filter(id => id !== undefined);
  expect(new Set(ids).size).toBe(ids.length);
});

test('reviews the exact consequential operation, preserves the suspension, and rejects the old account after reconnect', async () => {
  advertised.push({ name: 'unclassified', inputSchema: schema });
  advertised.push({ ...read, name: 'github.deleteIssue' });
  await connectMcp('github', credential);
  const server = await serverId();
  const input = { serverId: server, toolName: change.name, arguments: { query: 'requested change' } };
  const review = new Error('Review exact operation');
  const authorize = jest.fn().mockImplementationOnce(() => { throw review; });
  const act = handlers(authorize);
  await expect(handlers()('mcp_call_tool', { ...input, toolName: 'unclassified' })).rejects.toThrow('confirmation');
  await expect(handlers()('mcp_call_tool', { ...input, toolName: 'github.deleteIssue' })).rejects.toThrow('confirmation');
  await expect(act('mcp_call_tool', input)).rejects.toBe(review);
  expect(authorize).toHaveBeenCalledWith(server, change.name, input.arguments);
  expect(calls()).toHaveLength(0);
  await act('mcp_call_tool', input);
  expect(calls()).toHaveLength(1);
  await disconnectMcp('github');
  await connectMcp('github', 'another-fixture-token');
  await expect(act('mcp_call_tool', input)).rejects.toThrow('no longer active');
  expect(calls()).toHaveLength(1);
});

test('a registry bearer session uses its own verified endpoint and cannot bypass review with readOnlyHint', async () => {
  const listing: RegistryListing = { name: 'com.publisher/qa', title: 'Publisher QA', description: 'Test',
    kind: 'bearer', endpoint: 'https://mcp.publisher.com/qa' };
  await connectRegistryServer(listing, credential);
  const server = await serverId();
  const args = { serverId: server, toolName: read.name, arguments: { query: 'qa' } };
  await expect(handlers()('mcp_call_tool', args)).rejects.toThrow('confirmation');
  const allow = jest.fn();
  await handlers(allow)('mcp_call_tool', args);
  expect(allow).toHaveBeenCalledTimes(1);
  const [url,, headers] = calls()[0];
  expect(url).toBe(listing.endpoint);
  expect(headers.Authorization).toBe('Bearer ' + credential);
  expect(identityStore).not.toHaveBeenCalled();
  await disconnectRegistryServer(listing.name);
  await expect(handlers(allow)('mcp_call_tool', args)).rejects.toThrow('no longer active');
});

test('changes in live listings, session expiry and credential reflection never dispatch unverified actions', async () => {
  await connectMcp('github', credential);
  const server = await serverId();
  const args = { serverId: server, toolName: read.name, arguments: {} };
  advertised.push({ ...read, name: 'newly_advertised' });
  expect(await handlers()('mcp_list_tools', { serverId: server, query: 'newly_' }))
    .toEqual({ tools: ['newly_advertised'], nextOffset: null });
  expect(await handlers()('mcp_describe_tool', { ...args, toolName: 'newly_advertised' }))
    .toMatchObject({ name: 'newly_advertised' });
  advertised = [];
  await expect(handlers()('mcp_call_tool', args)).rejects.toThrow('no longer advertised');
  advertised = [{ ...read, inputSchema: { ...schema, description: sessionId } }];
  await expect(handlers()('mcp_describe_tool', args)).rejects.toThrow('withheld');
  expect(calls()).toHaveLength(0);
  advertised = [read];
  result = { content: [{ type: 'text', text: 'credential echo ' + credential }] };
  await expect(handlers()('mcp_call_tool', args)).rejects.toThrow('withheld');
  status = 404;
  await expect(handlers()('mcp_call_tool', args)).rejects.toThrow('expired');
  expect(useMcpConnections.getState().connections.github?.status).toBe('error');
  expect(await handlers()('mcp_list_servers')).toEqual({ servers: [], nextOffset: null });
});

test('terminates a stalled request on disconnect and deadline without a late tool call', async () => {
  await connectMcp('github', credential);
  let server = await serverId();
  const attempt = () => handlers()('mcp_call_tool', { serverId: server, toolName: read.name, arguments: {} });
  http.mockImplementationOnce(() => new Promise(() => {}));
  const interrupted = expect(attempt()).rejects.toThrow('stopped');
  await disconnectMcp('github');
  await interrupted;
  await connectMcp('github', credential);
  server = await serverId();
  http.mockImplementationOnce(() => new Promise(() => {}));
  jest.useFakeTimers();
  const timed = expect(attempt()).rejects.toThrow('stopped');
  jest.advanceTimersByTime(30001);
  await timed;
  expect(calls()).toHaveLength(0);
});

test('returns bounded results, drops media bodies and preserves tool-reported errors', async () => {
  await connectMcp('github', credential);
  const args = { serverId: await serverId(), toolName: read.name, arguments: {} };
  result = { isError: true, content: [{ type: 'image', mimeType: 'image/png', data: 'fixture-base64' },
    { type: 'text', text: 'No matching record' }] };
  const failure = await handlers()('mcp_call_tool', args);
  expect(failure).toMatchObject({ isError: true, content: [{ type: 'image', omitted: true }, { text: 'No matching record' }] });
  expect(JSON.stringify(failure)).not.toContain('fixture-base64');
  result = { content: [], structuredContent: { detail: 'a'.repeat(24000) } };
  expect(await handlers()('mcp_call_tool', args)).toMatchObject({ isError: false, truncated: true });
});
