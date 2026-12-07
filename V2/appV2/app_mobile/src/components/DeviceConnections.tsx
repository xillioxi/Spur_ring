import React, { useEffect, useMemo, useState } from 'react';
import {
  KeyboardAvoidingView, Linking, Modal, Platform, Pressable, ScrollView, SectionList,
  StyleSheet, Text, TextInput, View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { platformLabels, type NearbyDevice } from '../services/nearbyDevices';
import { matchMcpProvider, mcpProviders, type McpProvider } from '../services/mcpCatalog';
import {
  connectMcp, disconnectMcp, loadMcpConnections, useMcpConnections,
} from '../services/mcpConnections';
import { Icon } from './Icon';
import { DeviceAppIcon } from './DeviceAppIcon';
import { McpRegistryLookup, RegistryConnections } from './McpRegistryLookup';

type Tab = 'connections' | 'installed';
type InstalledApp = { name: string; packageName?: string; provider?: McpProvider; wechat: boolean };
type Row =
  | { type: 'provider'; provider: McpProvider }
  | ({ type: 'installed' } & InstalledApp)
  | { type: 'configured' | 'message'; name: string };
type Group = { title: string; description?: string; data: Row[] };
const nameOrder = (a: string, b: string) => a.localeCompare(b);
const wechatNames = ['微信', '微信 WeChat', 'WeChat', 'Weixin'];
function isWechat(name: string) {
  return wechatNames.some(alias => alias.toLowerCase() === name.trim().toLowerCase());
}

function WechatInfo({ name, localPackageName, searchRegistry }: {
  name: string; localPackageName?: string; searchRegistry: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [guideError, setGuideError] = useState(false);
  return <View>
    <Pressable accessibilityRole="button" accessibilityLabel={name + ', MCP availability details'}
      accessibilityState={{ expanded }} onPress={() => setExpanded(value => !value)} style={s.providerRow}>
      <DeviceAppIcon wechat localPackageName={localPackageName} />
      <View style={s.copy}><Text style={s.appName}>{name}</Text><Text style={s.description}>No verified direct MCP for personal chats</Text></View>
      <Text style={s.link}>{expanded ? 'Hide' : 'Details'}</Text>
    </Pressable>
    {expanded && <View style={s.explainer}>
      <Text style={s.body}>Tencent offers a QR-linked bot for exchanging messages with an agent. Spur has not verified a direct MCP server for your existing personal chats.</Text>
      <Pressable accessibilityRole="link" onPress={() => {
        setGuideError(false);
        Linking.openURL('https://github.com/Tencent/openclaw-weixin').catch(() => setGuideError(true));
      }} style={s.guideLink}><Text style={s.link}>Tencent’s WeChat bot guide</Text></Pressable>
      {guideError && <Text accessibilityRole="alert" style={s.error}>Could not open Tencent’s guide.</Text>}
      <Pressable accessibilityRole="button" onPress={searchRegistry} style={s.secondary}>
        <Text style={s.secondaryText}>Search public MCP registry</Text>
      </Pressable>
    </View>}
  </View>;
}

function ProviderDetails({ provider, localPackageName, close }: {
  provider: McpProvider; localPackageName?: string; close: () => void;
}) {
  const connection = useMcpConnections(state => state.connections[provider.id]);
  const [token, setToken] = useState('');
  const [manualToken, setManualToken] = useState(false);
  const [actionError, setActionError] = useState('');
  const status = connection?.status;
  const connected = status === 'connected';
  const connecting = status === 'connecting';
  const saved = status === 'saved';
  const setup = provider.auth === 'setup';
  const usesCredential = provider.auth === 'token' || provider.auth === 'apiKey';
  const alternativeSignIn = !!provider.supportsBrowserSignIn;
  const browserSignIn = provider.auth === 'oauth' || (alternativeSignIn && !manualToken);
  const tokenEntry = usesCredential && !browserSignIn && !connected && !connecting;
  const credentialLabel = provider.id === 'amap' ? 'Amap Web Service API key' :
    provider.id === 'baidu-maps' ? 'Baidu Maps server API key (AK)' :
    provider.id === 'feishu' ? 'Feishu user access token (UAT)' : 'Personal access token';
  async function start() {
    setActionError('');
    try {
      if (setup) await Linking.openURL(provider.docs);
      else {
        const value = token.trim();
        setToken('');
        if (alternativeSignIn && !saved && !manualToken) await connectMcp(provider.id, undefined, 'oauth');
        else await connectMcp(provider.id, value || undefined);
      }
    } catch {
      setActionError(setup ? 'Could not open the setup guide.' : 'Could not start the connection.');
    }
  }
  async function disconnect() {
    setActionError('');
    setToken('');
    try { await disconnectMcp(provider.id); }
    catch { setActionError('Could not remove the saved connection. Try again.'); }
  }
  let action = 'Connect';
  if (setup) action = 'Open setup guide';
  else if (saved) action = 'Reconnect';
  else if (browserSignIn) action = 'Continue with ' + provider.name;
  else if (status === 'error') action = 'Try again';
  const disabled = tokenEntry && !token.trim() && !saved && status !== 'error';
  const statusText = connected ? 'Connected on this phone' : connecting ? 'Connecting…' :
    saved ? 'Saved on this phone · reconnect to verify' : setup ? 'Provider setup required' :
    status === 'error' ? 'Connection needs attention' : 'Ready to connect';
  return <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={close}>
    <SafeAreaView style={s.page}>
      <View style={s.detailHeader}>
        <Text style={s.detailHeaderTitle}>Connection details</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Close connection details" onPress={close} style={s.close}>
          <Icon name="close" size={20} color="#425069" />
        </Pressable>
      </View>
      <KeyboardAvoidingView style={s.page} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={s.detailBody} keyboardShouldPersistTaps="handled">
          <DeviceAppIcon provider={provider} localPackageName={localPackageName} />
          <Text style={s.title}>{provider.name}</Text>
          <Text style={s.body}>{provider.description}</Text>
          <View style={s.infoBox}>
            <Text accessibilityLiveRegion="polite" style={[s.sectionTitle, connected && s.green]}>{statusText}</Text>
            {!!provider.endpoint && <Text selectable style={s.endpoint}>{provider.endpoint}</Text>}
          </View>
          {browserSignIn && !connected && !saved &&
            <Text style={s.body}>{connecting ? 'Finish sign-in in your browser, then return to Spur.' :
              'Sign in with your provider to choose the account Spur can access.'}</Text>}
          {tokenEntry && <>
            <Text style={s.sectionTitle}>{credentialLabel}</Text>
            <TextInput secureTextEntry autoCapitalize="none" autoCorrect={false} autoComplete="off"
              importantForAutofill="no" textContentType="none" accessibilityLabel={credentialLabel}
              placeholder={saved ? 'Leave blank to use your saved credential' : 'Paste ' + credentialLabel}
              placeholderTextColor="#6C7585" value={token} onChangeText={setToken} style={s.tokenField} />
            {(provider.auth === 'apiKey' || provider.id === 'feishu') && <Pressable accessibilityRole="link"
              style={s.guideLink} onPress={() => {
                setActionError('');
                Linking.openURL(provider.docs).catch(() => setActionError('Could not open the provider’s setup guide.'));
              }}><Text style={s.link}>Open provider setup guide</Text></Pressable>}
          </>}
          {!!(connection?.error || actionError) && <Text accessibilityRole="alert" style={s.error}>{actionError || connection?.error}</Text>}
          {!connecting && !connected && <Pressable accessibilityRole="button" accessibilityLabel={action + ' · ' + provider.name}
            accessibilityState={{ disabled }} disabled={disabled}
            onPress={() => void start()} style={[s.primary, disabled && s.disabled]}>
            <Text style={s.primaryText}>{action}</Text>
          </Pressable>}
          {alternativeSignIn && !connected && !connecting && <Pressable accessibilityRole="button" style={s.secondary}
            onPress={() => { setToken(''); setActionError(''); setManualToken(!manualToken); }}>
            <Text style={s.secondaryText}>{manualToken ? (saved ? 'Use saved connection' : 'Use browser sign-in') :
              'Use a Feishu access token'}</Text>
          </Pressable>}
          {connection && <Pressable accessibilityRole="button" onPress={() => void disconnect()} style={s.secondary}>
            <Text style={s.secondaryText}>{connecting ? 'Cancel connection' : connected ? 'Disconnect' : 'Forget connection'}</Text>
          </Pressable>}
          {connection?.status === 'connected' && <View style={s.toolList}>
            <Text style={s.sectionTitle}>Available tools ({connection.tools.length})</Text>
            {connection.tools.length === 0 && <Text style={s.body}>The server reported no tools for this account.</Text>}
            {connection.tools.map(name => <Text key={name} selectable style={s.toolName}>{name}</Text>)}
          </View>}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  </Modal>;
}

export function DeviceConnections({ device, local = false }: { device: NearbyDevice; local?: boolean }) {
  const [tab, setTab] = useState<Tab>('connections');
  const [search, setSearch] = useState('');
  const [browse, setBrowse] = useState(false);
  const [selected, setSelected] = useState<{ provider: McpProvider; packageName?: string }>();
  const [registryApp, setRegistryApp] = useState<string>();
  const [loadError, setLoadError] = useState(false);
  const connections = useMcpConnections(state => state.connections);
  useEffect(() => {
    let mounted = true;
    void loadMcpConnections().catch(() => { if (mounted) setLoadError(true); });
    return () => { mounted = false; };
  }, []);
  const query = search.trim().toLocaleLowerCase();
  const includes = (value: string) => value.toLocaleLowerCase().includes(query);
  const apps = useMemo(() => [...new Set(device.apps)].sort(nameOrder).flatMap<InstalledApp>(name => {
    const packages = device.appPackages?.[name];
    if (!Array.isArray(packages) || !packages.length) {
      return [{ name, provider: matchMcpProvider(name), wechat: isWechat(name) }];
    }
    // Several packages can share the same localized launcher label.
    return [...new Set(packages)].map(packageName => ({
      name, packageName, provider: matchMcpProvider(name, [packageName]), wechat: packageName === 'com.tencent.mm',
    }));
  }),
  [device.apps, device.appPackages]);
  const localAndroid = local && device.platform === 'android';
  const matches = new Set(apps.map(app => app.provider?.id).filter(Boolean));
  const groups: Group[] = [];
  if (tab === 'installed') {
    groups.push({ title: 'Installed apps', data: apps.filter(app => includes(app.name) ||
      (app.provider && (includes(app.provider.name) || app.provider.aliases.some(includes))) ||
      (app.wechat && wechatNames.some(includes))).map(app => ({
      type: 'installed', ...app,
    })) });
  } else {
    const providers = mcpProviders.filter(p => includes(p.name) || p.aliases.some(includes) ||
      apps.some(app => app.provider?.id === p.id && includes(app.name)));
    function add(title: string, items: readonly McpProvider[]) {
      if (items.length) groups.push({ title, data: items.map(provider => ({ type: 'provider', provider })) });
    }
    const available = providers.filter(p => !connections[p.id]);
    add('Ready to connect · installed', available.filter(p => matches.has(p.id) && p.auth !== 'setup'));
    add('Connected on this phone', providers.filter(p => connections[p.id]?.status === 'connected'));
    add('Other connections on this phone', providers.filter(p => connections[p.id] && connections[p.id]?.status !== 'connected'));
    add('Installed · provider setup required', available.filter(p => matches.has(p.id) && p.auth === 'setup'));
    const otherApps = apps.filter(app => !app.provider && (app.wechat ?
      (includes(app.name) || wechatNames.some(includes)) : (query && includes(app.name))));
    if (otherApps.length) groups.push({ title: 'Check MCP availability', data: otherApps.map(app => ({ type: 'installed', ...app })) });
    else if (!matches.size && !query && !browse) groups.push({ title: 'Installed with MCP',
      data: [{ type: 'message', name: 'No installed apps matched a built-in connector. Open Installed apps to search the public MCP registry.' }] });
    if (browse || query) add('More connectors', available.filter(p => !matches.has(p.id)));
    // This phone also advertises its hosted connections to nearby devices.
    // They already have actionable provider rows above, including immediately after disconnect.
    const configured = [...new Set(device.mcps)].filter(name => includes(name) &&
      !(local && (device.registryMcps?.includes(name) ||
        mcpProviders.some(provider => provider.auth !== 'setup' && provider.name === name)))).sort(nameOrder);
    if (configured.length) groups.push({ title: 'Configured servers',
      description: 'This device shared server names only. Local command (stdio) servers run on their host.',
      data: configured.map(name => ({ type: 'configured', name })) });
  }
  const visible = groups.filter(g => g.data.length);
  function renderRow(item: Row) {
    if (item.type === 'message') return <Text style={s.empty}>{item.name}</Text>;
    if (item.type === 'installed' && !item.provider) {
      const localPackageName = localAndroid ? item.packageName : undefined;
      if (item.wechat) return <WechatInfo name={item.name} localPackageName={localPackageName}
        searchRegistry={() => setRegistryApp('WeChat')} />;
      return <Pressable accessibilityRole="button" accessibilityLabel={'Find MCP for ' + item.name}
        onPress={() => setRegistryApp(item.name)} style={({ pressed }) => [s.listRow, pressed && s.pressed]}>
        <DeviceAppIcon localPackageName={localPackageName} />
        <View style={s.copy}><Text style={s.appName}>{item.name}</Text>
          <Text style={s.description}>MCP availability unverified</Text></View>
        <Text style={s.link}>Find MCP</Text>
      </Pressable>;
    }
    if (item.type === 'configured') return <View style={s.listRow}>
      <View style={s.smallMark}><Icon name="link" size={17} color="#707C91" /></View>
      <View style={s.copy}><Text selectable style={s.appName}>{item.name}</Text>
        <Text style={s.description}>Configuration only</Text>
      </View>
    </View>;
    const p = item.type === 'provider' || item.type === 'installed' ? item.provider : undefined;
    if (!p) return null;
    const status = connections[p.id]?.status;
    const badge = status === 'connected' ? 'Connected' : status === 'connecting' ? 'Connecting…' :
      status === 'saved' ? 'Reconnect' : status === 'error' ? 'Review' : p.auth === 'setup' ? 'Setup guide' : 'Connect';
    const toolCount = connections[p.id]?.tools.length ?? 0;
    const description = status === 'connected' ? toolCount + (toolCount === 1 ? ' tool' : ' tools') + ' on this phone' :
      p.auth === 'setup' ? p.endpoint.split('/')[2] : p.description;
    const installed = item.type === 'installed' ? item : apps.find(app => app.provider?.id === p.id);
    const installedName = installed?.name;
    const localPackageName = localAndroid ? installed?.packageName : undefined;
    const title = installedName && installedName !== p.name ? installedName + ' · ' + p.name : p.name;
    return <Pressable accessibilityRole="button" accessibilityLabel={p.name + ', ' + badge + ', connection details'}
      onPress={() => setSelected({ provider: p, packageName: installed?.packageName })} style={({ pressed }) => [s.providerRow, pressed && s.pressed]}>
      <DeviceAppIcon provider={p} localPackageName={localPackageName} />
      <View style={s.copy}><Text style={s.appName}>{title}</Text>
        <Text numberOfLines={2} style={s.description}>{description}</Text>
      </View>
      <View style={[s.badge, status === 'connected' && s.connectedBadge]}>
        <Text style={[s.badgeText, status === 'connected' && s.green]}>{badge}</Text>
      </View>
    </Pressable>;
  }
  const placeholder = tab === 'installed' ? 'Search installed apps' : 'Search apps and servers';
  return <View style={s.page}>
    <View style={s.top}>
      <View style={s.deviceBar}>
        <View style={s.deviceMark}><Icon name="devices" size={23} color="#365B9D" /></View>
        <View style={s.copy}><Text style={s.title}>{device.name}</Text>
          <Text style={s.description}>{platformLabels[device.platform]} · {apps.length} visible apps</Text>
        </View>
      </View>
      <View style={s.tabs}>{(['connections', 'installed'] as const).map(key =>
        <Pressable accessibilityRole="tab" key={key} accessibilityState={{ selected: tab === key }}
          onPress={() => { setTab(key); setSearch(''); }} style={[s.tab, tab === key && s.selectedTab]}>
          <Text style={[s.tabText, tab === key && s.selectedTabText]}>{key === 'connections' ? 'Connected apps' : 'Installed apps'}</Text>
        </Pressable>)}</View>
      <View style={s.search}><Icon name="search" size={17} color="#6D798D" />
        <TextInput value={search} onChangeText={setSearch} autoCorrect={false} placeholder={placeholder}
          placeholderTextColor="#67748A" accessibilityLabel={placeholder} style={s.searchInput} />
        {!!search && <Pressable accessibilityRole="button" accessibilityLabel="Clear search" style={s.clear}
          onPress={() => setSearch('')}><Icon name="close" size={16} /></Pressable>}
      </View>
    </View>
    <SectionList sections={visible} stickySectionHeadersEnabled={false} keyboardShouldPersistTaps="handled"
      keyExtractor={item => item.type === 'provider' ? item.provider.id : item.type === 'installed' ?
        JSON.stringify([item.name, item.packageName]) : item.type + item.name}
      contentContainerStyle={s.list}
      ListHeaderComponent={<View>
        {loadError && <Text accessibilityRole="alert" style={s.error}>Could not load saved connections on this phone.</Text>}
        {tab === 'connections' && <View style={s.intro}>
          <Text style={[s.description, s.copy]}>Connect this phone to an app’s MCP server.</Text>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: browse }}
            onPress={() => setBrowse(!browse)} style={s.browse}>
            <Text style={s.link}>{browse ? 'Show matches' : 'Browse all'}</Text>
          </Pressable>
        </View>}
        {tab === 'connections' && <RegistryConnections search={search} />}
      </View>}
      renderSectionHeader={({ section }) => <View style={s.section}>
        <Text style={s.sectionTitle}>{section.title}</Text>
        {!!section.description && <Text style={s.description}>{section.description}</Text>}
      </View>}
      renderItem={({ item }) => renderRow(item)}
      ListEmptyComponent={<Text style={s.empty}>{query ? 'No matches for this search.' : 'No visible apps reported by this device.'}</Text>} />
    {!!selected && <ProviderDetails provider={selected.provider} localPackageName={localAndroid ? selected.packageName : undefined}
      close={() => setSelected(undefined)} />}
    {!!registryApp && <McpRegistryLookup key={registryApp} appName={registryApp} onClose={() => setRegistryApp(undefined)} />}
  </View>;
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: '#FFFFFF' }, top: { paddingHorizontal: 20, paddingTop: 12, gap: 14 },
  deviceBar: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  deviceMark: { width: 46, height: 46, backgroundColor: '#EEF3FC', borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
  title: { color: '#172237', fontSize: 24, fontWeight: '700' },
  tabs: { flexDirection: 'row', padding: 3, gap: 3, borderRadius: 12, backgroundColor: '#F0F2F6' },
  tab: { flex: 1, borderRadius: 9, minHeight: 40, padding: 6, justifyContent: 'center', alignItems: 'center' },
  selectedTab: { backgroundColor: 'white', borderWidth: 1, borderColor: '#DFE4EA' },
  tabText: { color: '#647085', fontSize: 14, fontWeight: '500' }, selectedTabText: { color: '#18253C', fontWeight: '700' },
  search: { flexDirection: 'row', alignItems: 'center', gap: 9, borderColor: '#DCE1E9', borderWidth: 1, borderRadius: 11, paddingHorizontal: 12 },
  searchInput: { flex: 1, minWidth: 0, paddingVertical: 9, minHeight: 42, fontSize: 14, color: '#1D293D' }, clear: { padding: 8 },
  list: { paddingHorizontal: 20, paddingBottom: 28 }, intro: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 4 },
  browse: { minHeight: 42, justifyContent: 'center' }, link: { color: '#305EA4', fontSize: 13, fontWeight: '600' },
  section: { paddingTop: 14, paddingBottom: 8, gap: 3 }, sectionTitle: { color: '#27354B', fontSize: 15, fontWeight: '700' },
  providerRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingVertical: 12,
    minHeight: 68, backgroundColor: '#F6F8FB', borderRadius: 13, marginBottom: 6 },
  pressed: { backgroundColor: '#E9EEF5' }, copy: { flex: 1, minWidth: 0 },
  appName: { fontSize: 15, lineHeight: 20, fontWeight: '600', color: '#202C40' },
  description: { fontSize: 12, lineHeight: 18, color: '#5B697D' },
  badge: { backgroundColor: '#E8EEF9', borderRadius: 8, paddingHorizontal: 9, paddingVertical: 6, maxWidth: '40%' },
  badgeText: { color: '#355E9B', fontWeight: '600', fontSize: 12 }, connectedBadge: { backgroundColor: '#DEF2E8' }, green: { color: '#236143' },
  listRow: { flexDirection: 'row', gap: 10, alignItems: 'center', paddingHorizontal: 12, paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth, borderColor: '#E4E8EF' },
  smallMark: { width: 33, height: 33, borderRadius: 9, alignItems: 'center', justifyContent: 'center', backgroundColor: '#F0F2F6' },
  empty: { color: '#647187', fontSize: 14, lineHeight: 20, paddingVertical: 12 },
  detailHeader: { minHeight: 54, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, justifyContent: 'space-between', borderBottomWidth: StyleSheet.hairlineWidth, borderColor: '#DBE2EB' },
  detailHeaderTitle: { color: '#2A374C', fontSize: 15, fontWeight: '600' }, close: { padding: 10 },
  detailBody: { padding: 22, gap: 14 }, body: { fontSize: 15, lineHeight: 22, color: '#526177' },
  infoBox: { backgroundColor: '#F3F6FB', borderRadius: 12, padding: 14, gap: 5 },
  endpoint: { color: '#4C5C73', fontSize: 13 }, tokenField: { borderWidth: 1, borderColor: '#C3CDDC', borderRadius: 11,
    paddingHorizontal: 12, paddingVertical: 11, color: '#172237', fontSize: 15 },
  primary: { minHeight: 46, borderRadius: 14, alignItems: 'center', justifyContent: 'center', padding: 10, backgroundColor: '#1B283E' },
  disabled: { opacity: 0.5 }, primaryText: { color: 'white', fontWeight: '700', fontSize: 15 },
  secondary: { borderRadius: 14, borderColor: '#D8DEE8', borderWidth: 1, alignItems: 'center', padding: 12 },
  secondaryText: { color: '#44536B', fontSize: 14, fontWeight: '600' }, error: { color: '#A03A37', fontSize: 14, lineHeight: 21 },
  explainer: { marginBottom: 12, gap: 5, paddingHorizontal: 12 }, guideLink: { minHeight: 42, justifyContent: 'center' },
  toolList: { gap: 7, marginTop: 10 }, toolName: { paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: '#DBE2EB', fontSize: 13, color: '#35455B' },
});
