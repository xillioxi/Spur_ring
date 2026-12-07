import { Linking, NativeModules } from 'react-native';
import { URL, URLSearchParams } from 'react-native-url-polyfill';
import { identityStore } from './identityStore';
import { requestMcpHttp } from './mcpHttp';

// These providers advertise public-client registration and S256 on their own
// authorization-server metadata. A device announcement never supplies OAuth URLs.
const providers: Record<string, { host: string; scope: string; issuer?: string; registrationEndpoint?: string }> = {
  notion: { host: 'https://mcp.notion.com', scope: 'default' },
  linear: { host: 'https://mcp.linear.app', scope: 'read' },
  feishu: {
    host: 'https://mcp.feishu.cn', scope: 'mcp-tool:docs:search-doc mcp-tool:docs:fetch-doc',
    issuer: 'https://accounts.feishu.cn/mcp', registrationEndpoint: 'https://open.feishu.cn/open-apis/app/v1/dcr',
  },
};
const redirectUri = 'com.suprring://mcp/callback';
const cancelled = () => new Error('Sign-in was cancelled.');

async function requestJson(url: string, signal: AbortSignal, body?: string, contentType = 'application/json') {
  if (signal.aborted) throw cancelled();
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body) headers['Content-Type'] = contentType;
  const response = await requestMcpHttp(url, body ? 'POST' : 'GET', headers, body ?? null, signal);
  if (response.status < 200 || response.status >= 300) throw new Error('The provider declined this sign-in request. Check your account access and try again.');
  return JSON.parse(response.body);
}

function waitForBrowser(url: string, state: string, issuer: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(cancelled()); return; }
    function finish(error?: Error, code?: string) {
      clearTimeout(timer);
      subscription.remove();
      signal?.removeEventListener('abort', cancel);
      if (code) resolve(code);
      else reject(error);
    }
    const cancel = () => finish(cancelled());
    const timer = setTimeout(() => finish(new Error('Sign-in timed out. Tap Connect to try again.')), 180000);
    const subscription = Linking.addEventListener('url', event => {
      if (!event.url.startsWith(redirectUri + '?')) return;
      const params = new URL(event.url).searchParams;
      if (params.get('state') !== state) return;
      if (params.has('iss') && params.get('iss') !== issuer) {
        finish(new Error('The sign-in response came from a different provider.'));
        return;
      }
      if (params.has('error') || !params.get('code')) { cancel(); return; }
      finish(undefined, params.get('code')!);
    });
    signal?.addEventListener('abort', cancel);
    Linking.openURL(url).catch(() => finish(new Error('Could not open your browser for sign-in.')));
  });
}

export async function authorizeMcpProvider(id: string, signal = new AbortController().signal): Promise<string> {
  if (!Object.prototype.hasOwnProperty.call(providers, id)) throw new Error('Browser sign-in is unavailable for this provider.');
  const { host, scope, issuer = host, registrationEndpoint } = providers[id];
  const resource = host + '/mcp';
  const server = new URL(issuer);
  const metadataUrl = server.origin + '/.well-known/oauth-authorization-server' + (server.pathname === '/' ? '' : server.pathname);
  const metadata = await requestJson(metadataUrl, signal);
  if (metadata?.issuer !== issuer || !Array.isArray(metadata.code_challenge_methods_supported) ||
      !metadata.code_challenge_methods_supported.includes('S256') ||
      !Array.isArray(metadata.token_endpoint_auth_methods_supported) ||
      !metadata.token_endpoint_auth_methods_supported.includes('none')) {
    throw new Error('This provider does not currently offer mobile sign-in for Spur.');
  }
  function endpoint(field: string): string {
    const value = metadata[field];
    if (typeof value !== 'string') throw new Error('The provider sign-in settings have changed.');
    const url = new URL(value);
    const trusted = field === 'registration_endpoint' && registrationEndpoint
      ? value === registrationEndpoint : url.origin === server.origin;
    if (!trusted || url.username || url.password) throw new Error('The provider sign-in settings have changed.');
    return value;
  }
  const authorize = endpoint('authorization_endpoint');
  const tokenEndpoint = endpoint('token_endpoint');
  const registration = endpoint('registration_endpoint');
  const store = identityStore();
  const key = 'spur-mcp-oauth-client-v1-' + id;
  let clientId = await store.read(key);
  if (!clientId) {
    const info = await requestJson(registration, signal, JSON.stringify({
      client_name: 'Spur', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none',
      response_types: ['code'], grant_types: ['authorization_code'], application_type: 'native',
    }));
    if (typeof info?.client_id !== 'string' || !info.client_id || info.client_secret) {
      throw new Error('The provider could not register Spur as a mobile client.');
    }
    clientId = info.client_id as string;
    if (!await store.write(key, clientId)) throw new Error('Could not save the sign-in configuration on this phone.');
  }
  const devices = NativeModules.SpurDevices;
  const [verifier, state] = await Promise.all([devices.randomHex(32), devices.randomHex(16)]);
  if (!/^[a-f0-9]{64}$/.test(verifier) || !/^[a-f0-9]{32}$/.test(state)) throw new Error('Could not start secure sign-in.');
  const challenge = await devices.mcpPkceChallenge(verifier);
  const page = new URL(authorize);
  const fields = { response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
    resource, scope, state, code_challenge: challenge, code_challenge_method: 'S256' };
  Object.entries(fields).forEach(([name, value]) => page.searchParams.set(name, value));
  const code = await waitForBrowser(page.toString(), state, issuer, signal);
  const body = new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId,
    redirect_uri: redirectUri, resource, code, code_verifier: verifier });
  const result = await requestJson(tokenEndpoint, signal, body.toString(), 'application/x-www-form-urlencoded');
  if (typeof result?.access_token !== 'string' || !result.access_token || result.token_type?.toLowerCase() !== 'bearer') {
    throw new Error('The provider did not return a usable access token.');
  }
  return result.access_token;
}
