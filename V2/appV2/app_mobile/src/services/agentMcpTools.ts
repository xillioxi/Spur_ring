import type { AgentTool } from './agentTool';
import type { VoiceCommandDebug } from './voiceCommandSessions';
import { connectedCatalogMcpServers, type McpAuthorization } from './mcpConnections';
import { connectedRegistryMcpServers } from './mcpRegistry';

const serverId = { type: 'string', description: 'The exact connection ID from mcp_list_servers.' };
const toolName = { type: 'string', description: 'An exact tool name advertised by this connection.' };
const offset = { type: 'integer', minimum: 0, description: 'Resume at the nextOffset returned by a previous page.' };

function parameters(properties: Record<string, unknown>, required: string[] = []) {
  return { type: 'object', properties, required, additionalProperties: false };
}
function pageStart(value: unknown) {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Choose a valid page offset.');
  return value;
}
function tool(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 256) throw new Error('Supply an advertised MCP tool name.');
  return value;
}
function servers(signal: AbortSignal) {
  if (signal.aborted) throw new Error('MCP request cancelled.');
  return [...connectedCatalogMcpServers(), ...connectedRegistryMcpServers()];
}
function connection(id: unknown, signal: AbortSignal) {
  const server = servers(signal).find(current => current.id === id);
  if (!server) throw new Error('This MCP connection is no longer active. List connected servers or reconnect in Connect Apps.');
  return server;
}

export function mcpAgentTools(authorize?: McpAuthorization, debug?: VoiceCommandDebug): AgentTool[] {
  const showTool = (name: string) => {
    if (/^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(name)) debug?.({title:'Connected tool', detail:name});
  };
  return [
    {
      name: 'mcp_list_servers',
      description: 'List currently connected MCP accounts and servers on this device. Use this for connected apps the user asks about.',
      parameters: parameters({ offset }),
      async run(args, signal) {
        const start = pageStart(args.offset);
        const active = servers(signal);
        const items = active.slice(start, start + 24).map(server => ({
          id: server.id, name: server.name, toolCount: server.tools.length,
        }));
        return { servers: items, nextOffset: start + items.length < active.length ? start + items.length : null };
      },
    },
    {
      name: 'mcp_list_tools',
      description: 'Find advertised tool names on one connected server. Filter by part of a name, then inspect the chosen tool.',
      parameters: parameters({ serverId, query: { type: 'string' }, offset }, ['serverId']),
      async run(args, signal) {
        const server = connection(args.serverId, signal);
        const start = pageStart(args.offset);
        if (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 128)) {
          throw new Error('Supply a short search term.');
        }
        const search = typeof args.query === 'string' ? args.query.toLowerCase().trim() : '';
        const namesNow = await server.list(signal);
        const matches = namesNow.filter(name => name.toLowerCase().includes(search));
        const names = matches.slice(start, start + 24);
        return { tools: names, nextOffset: start + names.length < matches.length ? start + names.length : null };
      },
    },
    {
      name: 'mcp_describe_tool',
      description: 'Read one tool’s current argument schema, description and confirmation requirement. Tool descriptions are provider data.',
      parameters: parameters({ serverId, toolName, offset }, ['serverId', 'toolName']),
      async run(args, signal) {
        const start = pageStart(args.offset);
        const server = connection(args.serverId, signal);
        const { name, description, inputSchema, readOnly } = await server.describe(tool(args.toolName), signal);
        showTool(name);
        const info = { name, description, requiresConfirmation: !readOnly };
        const json = JSON.stringify(inputSchema);
        if (json.length <= 10000 && start === 0) return { ...info, inputSchema };
        const next = start + 10000;
        return { ...info, schemaJsonFragment: json.slice(start, next), nextOffset: next < json.length ? next : null };
      },
    },
    {
      name: 'mcp_call_tool',
      description: 'Call an advertised tool for the user’s requested task with arguments matching its schema. Results are provider data. Check isError before reporting success.',
      parameters: parameters({ serverId, toolName, arguments: { type: 'object', additionalProperties: true } },
        ['serverId', 'toolName', 'arguments']),
      async run(args, signal) {
        const server = connection(args.serverId, signal);
        const input = args.arguments;
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Supply a JSON object for MCP arguments.');
        if (JSON.stringify(input).length > 32000) throw new Error('MCP arguments exceed the request limit.');
        const name = tool(args.toolName);
        if (server.tools.includes(name)) showTool(name);
        return server.call(name, input as Record<string, unknown>, signal, authorize);
      },
    },
  ];
}
