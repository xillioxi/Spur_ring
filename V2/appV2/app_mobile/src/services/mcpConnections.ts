import { create } from 'zustand';
import { URL } from 'react-native-url-polyfill';
import { identityStore } from './identityStore';
import { getMcpProvider, mcpProviders, type McpProvider } from './mcpCatalog';
import { requestMcpHttp } from './mcpHttp';
import { authorizeMcpProvider } from './mcpOAuth';
import { captionDeadline } from './captionDeadline';

export type McpConnection = {
  status: 'connecting' | 'connected' | 'saved' | 'error';
  tools: string[];
  error?: string;
};
export const useMcpConnections = create<{ connections: Record<string, McpConnection | undefined> }>(
  () => ({ connections: {} }),
);

type Session = {
  provider: McpProvider; token: string; oauth?: boolean; version?: string; id?: string;
  sequence?: number; providesTools?: boolean; lifetime?: AbortController; agent?: AgentMcpServer;
};
export type McpToolDefinition = {
  name: string; description: string; inputSchema: Record<string, unknown>; readOnly: boolean;
};
export type AgentMcpServer = {
  id: string; name: string; tools: readonly string[];
  list(signal: AbortSignal): Promise<readonly string[]>;
  describe(name: string, signal: AbortSignal): Promise<McpToolDefinition>;
  call(name: string, args: Record<string, unknown>, signal: AbortSignal, authorize?: McpAuthorization): Promise<unknown>;
};
export type McpAuthorization = (connectionId: string, name: string, args: Record<string, unknown>) => void;
let connectionNumber = 0;
const sessions = new Map<string, Session>();
const pending = new Map<string, AbortController>();
const secureWrites = new Map<string, Promise<void>>();
const generations = new Map<string, number>();
const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const scope = (provider: McpProvider) => 'spur.mcp.account.v1:' + provider.endpoint;

function setConnection(id: string, entry?: McpConnection) {
  useMcpConnections.setState(({ connections }) => {
    const next = { ...connections };
    if (entry) next[id] = entry;
    else delete next[id];
    return { connections: next };
  });
}
function nextGeneration(id: string) {
  const value = (generations.get(id) ?? 0) + 1;
  generations.set(id, value);
  return value;
}

// Keep a late successful connect from restoring a credential after the user has disconnected.
function writeAccount(provider: McpProvider, value: string): Promise<void> {
  const previous = secureWrites.get(provider.id);
  const write = Promise.resolve(previous).catch(() => {}).then(async () => {
    if (!await identityStore().write(scope(provider), value)) throw new Error('Could not update the saved connection.');
  });
  secureWrites.set(provider.id, write);
  const cleanup = () => { if (secureWrites.get(provider.id) === write) secureWrites.delete(provider.id); };
  void write.then(cleanup, cleanup);
  return write;
}
export async function loadMcpConnections() {
  await Promise.all(mcpProviders.filter(p => p.auth !== 'setup').map(async provider => {
    const { id } = provider;
    if (useMcpConnections.getState().connections[id]) return;
    const generation = generations.get(id);
    try {
      await secureWrites.get(id);
      const saved = await identityStore().read(scope(provider));
      if (saved && generations.get(id) === generation && !useMcpConnections.getState().connections[id]) {
        setConnection(id, { status: 'saved', tools: [] });
      }
    } catch {
      // Connection attempts surface secure storage errors and can be retried.
    }
  }));
}

function headers(session: Session): Record<string, string> {
  const value: Record<string, string> = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
  const { provider, token } = session;
  if (!session.oauth && provider.auth === 'token' && provider.credentialHeader === 'X-Lark-MCP-UAT') {
    value[provider.credentialHeader] = token;
    value['X-Lark-MCP-Allowed-Tools'] = provider.allowedTools?.join(',') ?? '';
  } else if (token && provider.auth !== 'apiKey') {
    value.Authorization = 'Bearer ' + token;
  }
  if (session.id) value['Mcp-Session-Id'] = session.id;
  if (session.version) value['MCP-Protocol-Version'] = session.version;
  return value;
}
class AuthorizationError extends Error {}
class ExpiredSessionError extends Error {}
function requestUrl(session: Session) {
  const { provider, token } = session;
  if (provider.auth !== 'apiKey') return provider.endpoint;
  if (!provider.credentialQuery) throw new Error('Missing API key configuration for this provider.');
  const url = new URL(provider.endpoint);
  url.searchParams.set(provider.credentialQuery, token);
  return url.toString();
}
function validBearer(value: string): string {
  if (!/^[\x21-\x7e]{1,16384}$/.test(value)) throw new Error('Enter a valid access token for this provider.');
  return value;
}
async function rpc(session: Session, method: string, params: unknown, id: number | undefined, signal: AbortSignal) {
  if (signal.aborted) throw new Error('MCP request cancelled.');
  const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const response = await requestMcpHttp(requestUrl(session), 'POST', headers(session), body, signal, id);
  if (signal.aborted && method !== 'initialize') throw new Error('MCP request cancelled.');
  if (response.status === 401 || response.status === 403) {
    throw new AuthorizationError(session.provider.auth === 'apiKey' ? 'Access was denied. Check your map API key and its restrictions.' :
      'Access was denied. Check your account or token and try again.');
  }
  if (response.status === 404 && session.id) throw new ExpiredSessionError('The MCP session expired. Reconnect in Connect Apps.');
  if (response.status < 200 || response.status >= 300) throw new Error('The MCP server returned HTTP ' + response.status + '.');
  if (id === undefined) return {};
  if (response.contentType.split(';')[0].trim().toLowerCase() !== 'application/json') throw new Error('Expected an MCP response.');
  let message: unknown;
  try { message = JSON.parse(response.body); } catch { throw new Error('The server returned unreadable MCP data.'); }
  if (session.provider.id === 'amap' && object(message) && message.infocode === '10001') {
    throw new AuthorizationError('Amap rejected the API key. Enter a valid Amap Web Service key.');
  }
  if (!object(message) || message.jsonrpc !== '2.0' || message.id !== id || !object(message.result) || 'error' in message) {
    throw new Error('The MCP server could not complete ' + method + '.');
  }
  if (method === 'initialize' && response.sessionId) {
    if (!/^[\x21-\x7e]{1,4096}$/.test(response.sessionId)) throw new Error('The server returned an invalid session identifier.');
    session.id = response.sessionId;
  }
  if (signal.aborted) throw new Error('MCP request cancelled.');
  return message.result;
}

async function handshake(session: Session, signal: AbortSignal) {
  session.sequence = 1;
  const feishu = session.provider.auth === 'token' && session.provider.credentialHeader === 'X-Lark-MCP-UAT';
  const init = await rpc(session, 'initialize', feishu && !session.oauth ? undefined : {
    protocolVersion: versions[0], capabilities: {}, clientInfo: { name: 'spur-mobile', version: '1.0' },
  }, session.sequence, signal);
  // Feishu's November 2024 response omits capabilities. Its published POST
  // lifecycle goes directly from initialize to tools/list.
  const feishuLegacy = feishu && init.protocolVersion === '2024-11-05';
  if (typeof init.protocolVersion !== 'string' || (!feishuLegacy && !versions.includes(init.protocolVersion)) ||
      !object(init.serverInfo) || typeof init.serverInfo.name !== 'string') {
    throw new Error('The server did not negotiate a supported MCP version.');
  }
  session.version = init.protocolVersion;
  if (!feishuLegacy) {
    if (!object(init.capabilities)) throw new Error('The server returned invalid MCP capabilities.');
    await rpc(session, 'notifications/initialized', undefined, undefined, signal);
    if (init.capabilities.tools === undefined) return [];
    if (!object(init.capabilities.tools)) throw new Error('The server returned invalid tool capabilities.');
  }
  session.providesTools = true;
  return readToolNames(session, signal);
}

async function readToolNames(session: Session, signal: AbortSignal) {
  const tools = new Set<string>();
  if (!session.providesTools) return [];
  for await (const page of toolPages(session, signal)) {
    for (const tool of page) tools.add(tool.name);
  }
  return [...tools];
}

async function* toolPages(session: Session, signal: AbortSignal) {
  let cursor: string | undefined;
  let total = 0;
  const seen = new Set<string>();
  do {
    const id = session.sequence = (session.sequence ?? 0) + 1;
    const page = await rpc(session, 'tools/list', cursor ? { cursor } : {}, id, signal);
    if (!Array.isArray(page.tools)) throw new Error('The server returned an invalid tool list.');
    const tools: (Record<string, unknown> & { name: string })[] = [];
    total += page.tools.length;
    if (total > 4096) throw new Error('The server tool list exceeded the discovery limit.');
    for (const tool of page.tools) {
      if (!object(tool) || typeof tool.name !== 'string' || !tool.name.length || tool.name.length > 256 ||
          /[\x00-\x1f\x7f]/.test(tool.name) || containsCredential(tool.name, session)) {
        throw new Error('The server returned an invalid tool name.');
      }
      if (!session.oauth && session.provider.credentialHeader === 'X-Lark-MCP-UAT' &&
          !session.provider.allowedTools?.includes(tool.name)) continue;
      tools.push({ ...tool, name: tool.name });
    }
    if (page.nextCursor !== undefined && typeof page.nextCursor !== 'string') throw new Error('Invalid tool list cursor.');
    cursor = page.nextCursor;
    if (cursor && (seen.size >= 31 || seen.has(cursor) || cursor.length > 4096)) {
      throw new Error('The server tool list exceeded the discovery limit.');
    }
    if (cursor) seen.add(cursor);
    yield tools;
  } while (cursor);
}
function closeSession(session?: Session) {
  session?.lifetime?.abort();
  if (session?.id) {
    void requestMcpHttp(requestUrl(session), 'DELETE', headers(session), null, new AbortController().signal)
      .catch(() => {}); // Stateless servers and servers that disallow explicit teardown need no local cleanup.
    session.id = undefined;
  }
  if (session) session.token = '';
}

// Some servers reflect request URLs, headers or session details in ordinary tool output.
function containsCredential(text: string, session: Session) {
  return [session.token, session.id].some(secret => secret && (
    text.includes(secret) || text.includes(encodeURIComponent(secret)) ||
    text.includes(JSON.stringify(secret).slice(1, -1))
  ));
}

const publishedReadTools: Record<string, readonly string[]> = {
  amap: ['maps_geo', 'maps_regeocode', 'maps_text_search', 'maps_around_search', 'maps_search_detail',
    'maps_direction_walking', 'maps_direction_bicycling', 'maps_direction_driving', 'maps_direction_transit_integrated',
    'maps_distance', 'maps_weather', 'maps_ip_location'],
  'baidu-maps': ['map_geocode', 'map_reverse_geocode', 'map_search_places', 'map_place_details', 'map_directions_matrix',
    'map_directions', 'map_weather', 'map_ip_location', 'map_road_traffic', 'map_poi_extract'],
  feishu: ['search-doc', 'fetch-doc'],
  'microsoft-learn': ['microsoft_docs_search', 'microsoft_docs_fetch', 'microsoft_code_sample_search'],
};

function toolResult(result: Record<string, unknown>, session: Session) {
  if (!Array.isArray(result.content) && !object(result.structuredContent)) throw new Error('The tool returned an invalid MCP result.');
  if (result.isError !== undefined && typeof result.isError !== 'boolean') throw new Error('The tool returned an invalid status.');
  const content = (Array.isArray(result.content) ? result.content : []).slice(0, 24).map(item => {
    if (!object(item)) return { type: 'unsupported' };
    if (item.type === 'text' && typeof item.text === 'string') return { type: 'text', text: item.text };
    if (item.type === 'resource' && object(item.resource) && typeof item.resource.text === 'string') {
      return { type: 'text', text: item.resource.text };
    }
    if (item.type === 'resource_link' && typeof item.uri === 'string') {
      return { type: item.type, uri: item.uri, name: typeof item.name === 'string' ? item.name : undefined };
    }
    return { type: typeof item.type === 'string' ? item.type : 'unsupported', omitted: true };
  });
  const output = { isError: result.isError === true, content, structuredContent: result.structuredContent,
    ...(Array.isArray(result.content) && result.content.length > content.length ? { truncated: true } : {}) };
  const serialized = JSON.stringify(output);
  if (containsCredential(serialized, session)) throw new Error('The MCP response contained connection credentials and was withheld.');
  if (serialized.length > 14000) return { isError: output.isError, truncated: true, preview: serialized.slice(0, 12000) };
  return output;
}

function agentServer(session: Session, names: string[], catalog: boolean, expired: () => void): AgentMcpServer {
  // A confirmation or tool held by a previous account cannot survive reconnection.
  const id = (catalog ? 'catalog:' : 'registry:') + session.provider.id + '#' + ++connectionNumber;
  const lifetime = session.lifetime = new AbortController();
  async function run<T>(signal: AbortSignal, work: (active: AbortSignal) => Promise<T>): Promise<T> {
    if (signal.aborted || lifetime.signal.aborted) throw new Error('This MCP connection is no longer active.');
    const controller = new AbortController();
    let stop!: (error: Error) => void;
    const interrupted = new Promise<never>((_, reject) => { stop = reject; });
    function abort() {
      controller.abort();
      stop(new Error('MCP request stopped. Check the provider before repeating a change.'));
    }
    const cancelTimeout = captionDeadline(30000, abort);
    signal.addEventListener('abort', abort);
    lifetime.signal.addEventListener('abort', abort);
    try {
      return await Promise.race([work(controller.signal), interrupted]);
    } catch (error) {
      if (error instanceof AuthorizationError || error instanceof ExpiredSessionError) expired();
      throw error;
    } finally {
      cancelTimeout();
      signal.removeEventListener('abort', abort);
      lifetime.signal.removeEventListener('abort', abort);
    }
  }
  async function definition(name: string, signal: AbortSignal): Promise<McpToolDefinition> {
    if (!session.providesTools) throw new Error('There are no tools advertised by this connection.');
    for await (const page of toolPages(session, signal)) {
      const tool = page.find(entry => entry.name === name);
      if (!tool) continue;
      if (!object(tool.inputSchema) || tool.inputSchema.type !== 'object') throw new Error('The tool has no usable object input schema.');
      const annotations = object(tool.annotations) ? tool.annotations : {};
      // Registry publishers control their own annotations. Only the fixed catalog providers
      // can identify a read-only operation without the host's exact-operation review.
      const operation = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
      const commitsChange = /(?:^|[^a-z0-9])(?:send|publish|submit|delete|remove|create|update|write|merge|purchase|transfer|refund|charge|pay|book|cancel|execute)(?:$|[^a-z0-9])/.test(operation);
      const readOnly = catalog && !commitsChange && annotations.destructiveHint !== true && annotations.readOnlyHint !== false &&
        (annotations.readOnlyHint === true || publishedReadTools[session.provider.id]?.includes(name) === true);
      const data = { name, description: typeof tool.description === 'string' ? tool.description.slice(0, 1000) : '',
        inputSchema: tool.inputSchema, readOnly };
      if (containsCredential(JSON.stringify(data), session)) throw new Error('The MCP schema contained connection credentials and was withheld.');
      return data;
    }
    throw new Error('This tool is no longer advertised. Reconnect in Connect Apps for the current tools.');
  }
  return {
    id, name: session.provider.name,
    get tools() { return names; },
    list: signal => run(signal, async active => {
      names = await readToolNames(session, active);
      return names;
    }),
    describe: (name, signal) => run(signal, active => definition(name, active)),
    call: (name, args, signal, authorize) => run(signal, async active => {
      const tool = await definition(name, active);
      if (active.aborted) throw new Error('MCP request cancelled.');
      if (!tool.readOnly) {
        if (!authorize) throw new Error('This operation needs your confirmation before Spur can call the tool.');
        authorize(id, name, args);
      }
      const requestId = session.sequence = (session.sequence ?? 0) + 1;
      const result = await rpc(session, 'tools/call', { name, arguments: args }, requestId, active);
      return toolResult(result, session);
    }),
  };
}

export function connectedCatalogMcpServers(): AgentMcpServer[] {
  return [...sessions.values()].flatMap(session => session.agent && !session.lifetime?.signal.aborted ? [session.agent] : []);
}

// Registry callers verify the publisher's origin before offering Connect. This
// path accepts a credential specifically supplied for that listing, with no vault lookup.
export async function openRegistryMcp(provider: McpProvider, signal: AbortSignal, bearer?: string, onExpired?: () => void) {
  const url = new URL(provider.endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) {
    throw new Error('Choose a fixed HTTPS MCP endpoint.');
  }
  if ((provider.auth !== 'token' && provider.auth !== 'none') || (provider.auth === 'none' && bearer !== undefined)
      || provider.credentialHeader || provider.credentialQuery) {
    throw new Error('Unsupported credentials for this registry endpoint.');
  }
  const token = provider.auth === 'token' ? validBearer(bearer ?? '') : '';
  const session: Session = { provider: { ...provider, endpoint: url.href }, token };
  function disconnect() {
    signal.removeEventListener('abort', disconnect);
    closeSession(session);
    session.token = '';
  }
  if (signal.aborted) throw new Error('Connection cancelled.');
  try {
    const tools = await handshake(session, signal);
    if (signal.aborted) throw new Error('Connection cancelled.');
    if (token && tools.some(name => name.includes(token))) throw new Error('The server returned an invalid tool name.');
    signal.addEventListener('abort', disconnect);
    const agent = agentServer(session, tools, false, () => { disconnect(); onExpired?.(); });
    return { tools, disconnect, agent };
  } catch (error) {
    disconnect();
    if (token && (!(error instanceof Error) || error.message.includes(token))) {
      throw new Error('Connection to the registry server failed.');
    }
    throw error;
  }
}

function savedCredential(provider: McpProvider, raw: string | null) {
  if (raw && provider.supportsBrowserSignIn && raw.startsWith('{')) {
    try {
      const record: unknown = JSON.parse(raw);
      if (object(record) && typeof record.token === 'string' && typeof record.oauth === 'boolean') {
        return { value: record.token, oauth: record.oauth };
      }
    } catch { /* Unversioned credentials came from manual entry. */ }
  }
  return { value: raw ?? '', oauth: provider.auth === 'oauth' };
}

export async function connectMcp(id: string, credential?: string, method?: 'oauth') {
  const provider = getMcpProvider(id);
  if (!provider || provider.auth === 'setup' || pending.has(id)) return;
  const generation = nextGeneration(id);
  const controller = new AbortController();
  const { signal } = controller;
  pending.set(id, controller);
  closeSession(sessions.get(id));
  sessions.delete(id);
  setConnection(id, { status: 'connecting', tools: [] });
  const session: Session = { provider: { ...provider }, token: '' };
  try {
    await secureWrites.get(id);
    const saved = savedCredential(provider, await identityStore().read(scope(provider)));
    if (signal.aborted) return;
    session.oauth = provider.auth === 'oauth' ||
      (provider.supportsBrowserSignIn && (method === 'oauth' || (!credential?.trim() && saved.oauth)));
    const reuseOAuth = session.oauth && saved.oauth && !!saved.value && !method;
    if (session.oauth) {
      session.token = validBearer(reuseOAuth ? saved.value : await authorizeMcpProvider(id, signal));
    } else if (provider.auth === 'token' || provider.auth === 'apiKey') {
      const value = credential?.trim() || saved.value.trim();
      if (provider.auth === 'apiKey' && !/^[A-Za-z0-9._~-]{1,512}$/.test(value)) {
        throw new Error('Enter a valid API key for this map provider.');
      }
      session.token = validBearer(value);
    }
    if (signal.aborted) return;
    let tools: string[];
    try {
      tools = await handshake(session, signal);
    } catch (error) {
      if (!(error instanceof AuthorizationError) || !reuseOAuth || signal.aborted) throw error;
      closeSession(session);
      session.id = undefined;
      session.version = undefined;
      session.token = validBearer(await authorizeMcpProvider(id, signal));
      if (signal.aborted) return;
      tools = await handshake(session, signal);
    }
    if (signal.aborted) return;
    const stored = provider.supportsBrowserSignIn
      ? JSON.stringify({ oauth: !!session.oauth, token: session.token }) : session.token || 'public';
    await writeAccount(provider, stored);
    if (signal.aborted) return;
    session.agent = agentServer(session, tools, true, () => {
      if (sessions.get(id) !== session) return;
      closeSession(session);
      sessions.delete(id);
      setConnection(id, { status: 'error', tools: [], error: 'This MCP session ended. Reconnect to use this account.' });
    });
    sessions.set(id, session);
    setConnection(id, { status: 'connected', tools });
  } catch (error) {
    if (generations.get(id) === generation) {
      setConnection(id, { status: 'error', tools: [], error: error instanceof Error ? error.message : 'Connection failed. Try again.' });
    }
  } finally {
    if (sessions.get(id) !== session) closeSession(session);
    if (pending.get(id) === controller) pending.delete(id);
  }
}

export async function disconnectMcp(id: string) {
  const provider = getMcpProvider(id);
  if (!provider || provider.auth === 'setup') return;
  const generation = nextGeneration(id);
  pending.get(id)?.abort();
  pending.delete(id);
  closeSession(sessions.get(id));
  sessions.delete(id);
  setConnection(id);
  try { await writeAccount(provider, ''); }
  catch {
    if (generations.get(id) === generation) setConnection(id, { status: 'error', tools: [],
      error: 'Could not remove the saved connection. Try disconnecting again.' });
  }
}
