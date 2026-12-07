import AsyncStorage from '@react-native-async-storage/async-storage';
import { requestMcpHttp } from '../src/services/mcpHttp';
import { openRegistryMcp } from '../src/services/mcpConnections';
import { connectRegistryServer, disconnectRegistryServer, publisherEndpoint, readRegistryListings,
  searchMcpRegistry, useRegistryConnections } from '../src/services/mcpRegistry';

jest.mock('../src/services/mcpHttp', () => ({ requestMcpHttp: jest.fn() }));
jest.mock('../src/services/mcpConnections', () => ({ openRegistryMcp: jest.fn() }));
const remote = (url: string, extra = {}) => ({ type: 'streamable-http', url, ...extra });
const row = (name: string, remotes: unknown[] = [], status = 'active') => ({
  server: { name, title: name.split('/')[1], description: 'Example', remotes, packages: remotes.length ? [] : [{ registryType: 'npm' }] },
  _meta: { 'io.modelcontextprotocol.registry/official': { status } },
});
const rows = { servers: [row('com.example.mcp/Hosted', [remote('https://mcp.example.com/api')]),
  row('io.github.example/Desktop'), row('com.example/Third-party', [remote('https://other.example.org/api')]),
  row('com.example/Key', [remote('https://example.com/api', { headers: [{ name: 'Authorization' }] })]),
  row('com.example/Old', [], 'deprecated')] };

test('classifies active registry records and limits direct public requests to fixed publisher endpoints', () => {
  const result = readRegistryListings(rows);
  expect(result.map(s => [s.title,s.kind])).toEqual([['Hosted','public'],['Desktop','local'],['Key','setup'],['Third-party','setup']]);
  for (const url of ['http://mcp.example.com/api','https://mcp.example.com@other.com/api','https://mcp.example.com/api?token=private',
    'https://mcp.example.com:9443/api','https://mcp.example.com.evil.net/api','https://127.0.0.1/api','https://mcp.example.com/{user}']) {
    expect(publisherEndpoint('com.example.mcp/Hosted', url)).toBe('');
  }
  expect(publisherEndpoint('local.vivo/Private','https://vivo.local/')).toBe('');
});

test('sends only the selected search term to the registry and preserves cursors', async () => {
  const signal = new AbortController().signal;
  await expect(searchMcpRegistry('微信', signal)).rejects.toThrow('three characters');
  expect(requestMcpHttp).not.toHaveBeenCalled();
  (requestMcpHttp as jest.Mock).mockResolvedValueOnce({ status: 200, body: JSON.stringify({ ...rows, metadata: { nextCursor: 'next' } }) });
  expect((await searchMcpRegistry('WeChat',signal)).next).toBe('next');
  expect(requestMcpHttp).toHaveBeenCalledWith(
    'https://registry.modelcontextprotocol.io/v0.1/servers?version=latest&limit=20&search=WeChat','GET',{ Accept: 'application/json' },null,signal);
});

test('marks a public result connected only after its own handshake, then forgets it on disconnect', async () => {
  const listing = readRegistryListings(rows)[0];
  const disconnect = jest.fn();
  (openRegistryMcp as jest.Mock).mockResolvedValueOnce({ tools: ['read_example'], disconnect });
  await connectRegistryServer(listing);
  expect(openRegistryMcp).toHaveBeenCalledWith(expect.objectContaining({ endpoint: listing.endpoint, auth: 'none' }),
    expect.anything(),undefined,expect.any(Function));
  expect(useRegistryConnections.getState().entries[listing.name]).toMatchObject({status:'connected',tools:['read_example']});
  expect(await AsyncStorage.getItem('spur-public-mcp-connections-v1')).toContain(listing.name);
  await disconnectRegistryServer(listing.name);
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(useRegistryConnections.getState().entries[listing.name]).toBeUndefined();
  expect(await AsyncStorage.getItem('spur-public-mcp-connections-v1')).toBe('[]');
});

test('publisher-declared bearer input is scoped to its domain and stays out of saved listings', async () => {
  const headers = [{name:'Authorization',isSecret:true,isRequired:true,description:'Publisher-issued Bearer token'}];
  const listings = readRegistryListings({ servers:[
    row('com.example.mcp/wechat-publisher',[remote('https://mcp.example.com/mcp',{headers})]),
    row('com.other/wechat-copy',[remote('https://mcp.example.com/mcp',{headers})]),
  ] });
  expect(listings.map(item => item.kind)).toEqual(['bearer','setup']);
  (openRegistryMcp as jest.Mock).mockResolvedValueOnce({tools:['list_drafts'],disconnect:jest.fn()});
  await connectRegistryServer(listings[0], 'Bearer sample-publisher-key');
  expect(openRegistryMcp).toHaveBeenCalledWith(expect.objectContaining({auth:'token',endpoint:'https://mcp.example.com/mcp'}),
    expect.anything(),'sample-publisher-key',expect.any(Function));
  expect(await AsyncStorage.getItem('spur-public-mcp-connections-v1')).not.toContain('sample-publisher-key');
  await disconnectRegistryServer(listings[0].name);
});
