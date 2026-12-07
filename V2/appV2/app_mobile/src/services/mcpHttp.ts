import { NativeModules } from 'react-native';

export type McpHttpResponse = { status: number; body: string; contentType: string; sessionId: string };
let nextRequest = 0;

// RN's standard fetch follows redirects. MCP and OAuth requests carry origin-bound credentials.
export async function requestMcpHttp(
  url: string, method: 'POST' | 'GET' | 'DELETE', headers: Record<string, string>,
  body: string | null, signal: AbortSignal, rpcId?: number,
): Promise<McpHttpResponse> {
  const bridge = NativeModules.SpurMcpHttp;
  if (!bridge) throw new Error('Update Spur to connect to MCP servers.');
  if (signal.aborted) throw new Error('Connection cancelled.');
  const requestId = String(++nextRequest);
  const abort = () => bridge.cancel(requestId);
  signal.addEventListener('abort', abort);
  try {
    return await bridge.request(requestId, url, method, headers, body, rpcId ?? -1);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
