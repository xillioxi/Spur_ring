import AsyncStorage from '@react-native-async-storage/async-storage';
import { URL } from 'react-native-url-polyfill';
import { create } from 'zustand';
import { openRegistryMcp, type AgentMcpServer } from './mcpConnections';
import { requestMcpHttp } from './mcpHttp';

const registry = 'https://registry.modelcontextprotocol.io/v0.1/servers';
const savedKey = 'spur-public-mcp-connections-v1';
type Listing = { name: string; title: string; description: string; endpoint: string; kind: 'public' | 'bearer' | 'setup' | 'local'; source?: string };
export type RegistryListing = Readonly<Listing>;
type RegistryConnection = { listing: RegistryListing; status: 'saved' | 'connecting' | 'connected' | 'error'; tools: string[]; error?: string };
export const useRegistryConnections = create<{ entries: Record<string, RegistryConnection> }>(() => ({ entries: {} }));
const sessions = new Map<string, Awaited<ReturnType<typeof openRegistryMcp>>>();
const pending = new Map<string, AbortController>();
const bookmarks = new Map<string, RegistryListing>();
let loaded: Promise<void> | undefined;
let writing = Promise.resolve();
const record = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const textField = (x: unknown, max: number) => typeof x === 'string' ? x.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';

export function registryPage(name: string) {
  return registry + '/' + encodeURIComponent(name) + '/versions/latest';
}

// A public lookup never inherits an account token. Only offer a direct connection to a
// fixed HTTPS endpoint in the publisher's verified reverse-DNS namespace.
export function publisherEndpoint(name: string, raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 1500 || /[{}\\\s]/.test(raw)) return '';
  const segments = name.split('/');
  if (segments.length !== 2 || !segments[1]) return '';
  const namespace = segments[0].toLowerCase().split('.');
  if (namespace.length < 2 || namespace.some(part => !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(part))) return '';
  const domain = namespace[0] === 'io' && namespace[1] === 'github'
    ? (namespace.length === 3 ? namespace[2] + '.github.io' : '') : namespace.reverse().join('.');
  try {
    const url = new URL(raw);
    if (!domain || !/\.[a-z]{2,}$/.test(domain) || /\.(local|lan|internal|localhost|test|example|invalid|onion|arpa)$/.test(domain) ||
        url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash ||
        !(url.hostname === domain || url.hostname.endsWith('.' + domain))) return '';
    return url.href;
  } catch { return ''; }
}

export function readRegistryListings(body: unknown): RegistryListing[] {
  if (!record(body) || !Array.isArray(body.servers)) throw new Error('The MCP Registry returned an unreadable result.');
  const result = new Map<string, RegistryListing>();
  for (const row of body.servers) {
    if (!record(row) || !record(row.server) || !record(row._meta)) continue;
    const meta = row._meta['io.modelcontextprotocol.registry/official'];
    if (!record(meta) || meta.status !== 'active') continue;
    const server = row.server;
    const name = textField(server.name, 200);
    if (!/^[\w.-]+\/[\w.-]+$/.test(name)) continue;
    const remotes = Array.isArray(server.remotes) ? server.remotes.filter(record) : [];
    let endpoint = '';
    let bearer = false;
    for (const remote of remotes) {
      if (remote.type !== 'streamable-http') continue;
      const headers = remote.headers ?? [];
      if (!Array.isArray(headers)) continue;
      const h = headers[0];
      const providerToken = headers.length === 1 && record(h) && h.name === 'Authorization' && h.isSecret === true &&
        !h.value && /\bbearer\b/i.test([h.description, h.placeholder].filter(v => typeof v === 'string').join(' '));
      if (headers.length && !providerToken) continue;
      endpoint = publisherEndpoint(name, remote.url);
      if (endpoint) { bearer = providerToken; break; }
    }
    const repository = record(server.repository) ? server.repository.url : undefined;
    const source = typeof repository === 'string' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/?$/.test(repository) ? repository : undefined;
    const packagedOnly = !remotes.length && Array.isArray(server.packages) && server.packages.length > 0;
    result.set(name, { name, source, title: textField(server.title, 100) || name.split('/')[1],
      description: textField(server.description, 280), endpoint, kind: endpoint ? (bearer ? 'bearer' : 'public') : packagedOnly ? 'local' : 'setup' });
  }
  const connects = (item: RegistryListing) => item.kind === 'public' || item.kind === 'bearer';
  return [...result.values()].sort((a,b) => Number(connects(b)) - Number(connects(a)) || a.title.localeCompare(b.title));
}

export async function searchMcpRegistry(term: string, signal: AbortSignal, cursor?: string) {
  const search = term.trim();
  if ([...search].length < 3 || search.length > 100) throw new Error('Enter a name with at least three characters. An English app name also works.');
  const url = new URL(registry);
  url.searchParams.set('version', 'latest');
  url.searchParams.set('limit', '20');
  url.searchParams.set('search', search);
  if (cursor) url.searchParams.set('cursor', cursor);
  const response = await requestMcpHttp(url.href, 'GET', { Accept: 'application/json' }, null, signal);
  if (response.status !== 200) throw new Error('The public MCP Registry is unavailable. Please try again.');
  const body = JSON.parse(response.body);
  const next = body?.metadata?.nextCursor;
  return { items: readRegistryListings(body), next: typeof next === 'string' && next.length <= 2000 ? next : undefined };
}

function update(name: string, item?: RegistryConnection) {
  useRegistryConnections.setState(({ entries }) => {
    const next = { ...entries };
    if (item) next[name] = item;
    else delete next[name];
    return { entries: next };
  });
}
export function loadRegistryConnections() {
  if (!loaded) loaded = AsyncStorage.getItem(savedKey).then(raw => {
    const items: unknown = JSON.parse(raw ?? '[]');
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!record(item) || typeof item.name !== 'string' || !publisherEndpoint(item.name, item.endpoint)) continue;
      const listing: RegistryListing = { name: item.name, title: textField(item.title,100), description: textField(item.description,280),
        endpoint: item.endpoint as string, kind: item.kind === 'bearer' ? 'bearer' : 'public' };
      bookmarks.set(listing.name, listing);
      update(listing.name, { listing, status: 'saved', tools: [] });
    }
  }).catch(() => { loaded = undefined; throw new Error('Could not read saved registry connections.'); });
  return loaded;
}
function persist() {
  const data = JSON.stringify([...bookmarks.values()]);
  writing = writing.catch(() => {}).then(() => AsyncStorage.setItem(savedKey,data));
  return writing;
}
export async function connectRegistryServer(listing: RegistryListing, personalToken?: string) {
  const { name, endpoint } = listing;
  if (!(listing.kind === 'public' || listing.kind === 'bearer') || !publisherEndpoint(name, endpoint)) return;
  await loadRegistryConnections();
  if (pending.has(name) || sessions.has(name)) return;
  const controller = new AbortController();
  pending.set(name, controller);
  update(name, { listing, status: 'connecting', tools: [] });
  try {
    const bearer = listing.kind === 'bearer';
    const session = await openRegistryMcp({ id: name, name: listing.title, endpoint, auth: bearer ? 'token' : 'none',
      description: listing.description, docs: registryPage(name), aliases: [] }, controller.signal,
      bearer ? personalToken?.trim().replace(/^Bearer\s+/i, '') : undefined, () => {
        if (sessions.get(name) !== session) return;
        sessions.delete(name);
        update(name, { listing, status: 'error', tools: [], error: 'This MCP session ended. Reconnect to use this server.' });
      });
    if (controller.signal.aborted) { session.disconnect(); return; }
    sessions.set(name, session);
    bookmarks.set(name, listing);
    await persist();
    if (!controller.signal.aborted) update(name, { listing, status: 'connected', tools: session.tools });
  } catch (err) {
    if (!controller.signal.aborted) {
      sessions.get(name)?.disconnect();
      sessions.delete(name);
      update(name, { listing, status: 'error', tools: [], error: err instanceof Error ? err.message : 'Connection failed.' });
    }
  } finally { if (pending.get(name) === controller) pending.delete(name); }
}

export function connectedRegistryMcpServers(): AgentMcpServer[] {
  const { entries } = useRegistryConnections.getState();
  return [...sessions].flatMap(([name, session]) => entries[name]?.status === 'connected' ? [session.agent] : []);
}
export async function disconnectRegistryServer(name: string) {
  await loadRegistryConnections();
  pending.get(name)?.abort();
  pending.delete(name);
  sessions.get(name)?.disconnect();
  sessions.delete(name);
  const listing = useRegistryConnections.getState().entries[name]?.listing;
  bookmarks.delete(name);
  update(name);
  try { await persist(); }
  catch { if (listing && !useRegistryConnections.getState().entries[name]) update(name, { listing, status: 'error', tools: [],
    error: 'Could not remove the saved connection. Try disconnecting again.' }); }
}
