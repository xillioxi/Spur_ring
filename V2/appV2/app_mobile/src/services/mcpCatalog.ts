export type McpProvider = {
  id: string;
  name: string;
  endpoint: string;
  /** How Spur can connect. Setup entries require a separate provider integration. */
  auth: 'oauth' | 'token' | 'apiKey' | 'none' | 'setup';
  credentialQuery?: 'key' | 'ak';
  credentialHeader?: 'X-Lark-MCP-UAT';
  allowedTools?: readonly string[];
  supportsBrowserSignIn?: boolean;
  description: string;
  docs: string;
  aliases: readonly string[];
  androidPackages?: readonly string[];
};

const workspaceDocs = 'https://developers.google.com/workspace/guides/configure-mcp-servers';

function googleWorkspace(
  id: string, name: string, endpoint: string, androidPackage: string,
): McpProvider {
  return {
    id, name, endpoint, auth: 'setup', aliases: [], androidPackages: [androidPackage],
    description: 'Requires a Google Cloud OAuth client registered for Spur.',
    docs: workspaceDocs,
  };
}

// Endpoints are provider-published constants. Inventory labels identify suggestions only.
export const mcpProviders: readonly McpProvider[] = [
  {
    id: 'amap', name: 'Amap', auth: 'apiKey', endpoint: 'https://mcp.amap.com/mcp', credentialQuery: 'key',
    description: 'Find places and plan routes with an Amap Web Service key.',
    docs: 'https://developer.amap.com/api/mcp-server/gettingstarted',
    aliases: ['高德地图', '高德地圖', 'Gaode Maps', 'AutoNavi Maps', 'Amap Maps'],
    androidPackages: ['com.autonavi.minimap'],
  },
  {
    id: 'baidu-maps', name: 'Baidu Maps', auth: 'apiKey', endpoint: 'https://mcp.map.baidu.com/mcp', credentialQuery: 'ak',
    description: 'Search places and routes with a Baidu Maps server-side API key (AK).',
    docs: 'https://lbs.baidu.com/docs/ai?title=mcpserver%2Fquickstart',
    aliases: ['百度地图', '百度地圖', 'Baidu Map'], androidPackages: ['com.baidu.BaiduMap'],
  },
  {
    id: 'feishu', name: 'Feishu', auth: 'token', endpoint: 'https://mcp.feishu.cn/mcp',
    supportsBrowserSignIn: true, credentialHeader: 'X-Lark-MCP-UAT', allowedTools: ['search-doc', 'fetch-doc'],
    description: 'Search and read documents available to your Feishu account.',
    docs: 'https://open.feishu.cn/document/mcp_open_tools/developers-call-remote-mcp-server',
    aliases: ['飞书', '飛書'], androidPackages: ['com.ss.android.lark'],
  },
  {
    id: 'notion', name: 'Notion', auth: 'oauth', endpoint: 'https://mcp.notion.com/mcp',
    description: 'Pages, databases and comments in your Notion workspace.',
    docs: 'https://developers.notion.com/guides/mcp/get-started-with-mcp',
    aliases: ['Notion: AI Workspace'], androidPackages: ['notion.id'],
  },
  {
    id: 'linear', name: 'Linear', auth: 'oauth', endpoint: 'https://mcp.linear.app/mcp',
    description: 'Issues, projects and teams in your Linear workspace.',
    docs: 'https://linear.app/docs/mcp', aliases: [], androidPackages: ['app.linear'],
  },
  {
    id: 'github', name: 'GitHub', auth: 'token', endpoint: 'https://api.githubcopilot.com/mcp/',
    description: 'Repositories, issues and pull requests your personal access token can access.',
    docs: 'https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md',
    aliases: ['GitHub Desktop', 'GitHub Mobile'], androidPackages: ['com.github.android'],
  },
  {
    id: 'microsoft-learn', name: 'Microsoft Learn', auth: 'none',
    endpoint: 'https://learn.microsoft.com/api/mcp',
    description: 'Search public Microsoft documentation and code samples.',
    docs: 'https://learn.microsoft.com/en-us/training/support/mcp', aliases: [],
  },
  {
    id: 'asana', name: 'Asana', auth: 'setup', endpoint: 'https://mcp.asana.com/v2/mcp',
    description: 'Asana requires Spur to register an OAuth app for workspace access.',
    docs: 'https://developers.asana.com/docs/integrating-with-asanas-mcp-server',
    aliases: ['Asana: Work Management'], androidPackages: ['com.asana.app'],
  },
  {
    id: 'canva', name: 'Canva', auth: 'setup', endpoint: 'https://api.canva.com/connect/v1/mcp',
    description: 'Canva requires Spur to register a client for access to designs.',
    docs: 'https://www.canva.dev/docs/apps/mcp/access/', aliases: ['Canva: AI Photo & Video Editor'],
    androidPackages: ['com.canva.editor'],
  },
  {
    id: 'figma', name: 'Figma', auth: 'setup', endpoint: 'https://mcp.figma.com/mcp',
    description: 'Spur needs Figma client approval to connect to design files.',
    docs: 'https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/',
    aliases: ['Figma: view. comment. mirror.'], androidPackages: ['com.figma.mirror'],
  },
  googleWorkspace('gmail', 'Gmail', 'https://gmailmcp.googleapis.com/mcp/v1', 'com.google.android.gm'),
  googleWorkspace('google-drive', 'Google Drive', 'https://drivemcp.googleapis.com/mcp/v1', 'com.google.android.apps.docs'),
  googleWorkspace('google-docs', 'Google Docs', 'https://docsmcp.googleapis.com/mcp/v1', 'com.google.android.apps.docs.editors.docs'),
  googleWorkspace('google-sheets', 'Google Sheets', 'https://sheetsmcp.googleapis.com/mcp/v1', 'com.google.android.apps.docs.editors.sheets'),
  googleWorkspace('google-slides', 'Google Slides', 'https://slidesmcp.googleapis.com/mcp/v1', 'com.google.android.apps.docs.editors.slides'),
  googleWorkspace('google-calendar', 'Google Calendar', 'https://calendarmcp.googleapis.com/mcp/v1', 'com.google.android.calendar'),
  googleWorkspace('google-chat', 'Google Chat', 'https://chatmcp.googleapis.com/mcp/v1', 'com.google.android.apps.dynamite'),
  googleWorkspace('google-tasks', 'Google Tasks', 'https://tasksmcp.googleapis.com/mcp/v1', 'com.google.android.apps.tasks'),
  googleWorkspace('google-contacts', 'Google Contacts', 'https://people.googleapis.com/mcp/v1', 'com.google.android.contacts'),
];

export function getMcpProvider(id: string): McpProvider | undefined {
  return mcpProviders.find(provider => provider.id === id);
}

export function matchMcpProvider(appName: string, androidPackageIds?: readonly string[]): McpProvider | undefined {
  if (androidPackageIds?.length) {
    const matches = mcpProviders.filter(provider =>
      provider.androidPackages?.some(id => androidPackageIds.includes(id)),
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
  const label = appName.trim().toLowerCase();
  return mcpProviders.find(provider =>
    [provider.name, ...provider.aliases].some(alias => alias.toLowerCase() === label),
  );
}
