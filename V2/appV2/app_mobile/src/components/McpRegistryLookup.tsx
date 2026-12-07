import React, { useEffect, useRef, useState } from 'react';
import { Linking, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { connectRegistryServer, disconnectRegistryServer, loadRegistryConnections, registryPage,
  searchMcpRegistry, useRegistryConnections, type RegistryListing } from '../services/mcpRegistry';

function Button({ label, onPress, disabled = false }: { label: string; onPress: () => void; disabled?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
    style={[s.button, disabled && s.disabled]}><Text style={s.action}>{label}</Text></Pressable>;
}

function RegistryDetail({ item }: { item: RegistryListing }) {
  const state = useRegistryConnections(snap => snap.entries[item.name]);
  const [error, setError] = useState('');
  const [token, setToken] = useState('');
  const connected = state?.status === 'connected';
  const connecting = state?.status === 'connecting';
  return <View style={s.stack}>
    <Text style={s.title}>{item.title}</Text>
    <Text selectable style={s.publisher}>{item.name}</Text>
    {!!item.description && <Text style={s.body}>{item.description}</Text>}
    {item.kind === 'public' || item.kind === 'bearer' ? <>
      <Text style={s.label}>Server address</Text>
      <Text selectable style={s.body}>{item.endpoint}</Text>
      <Text style={s.body}>{connected ? 'Connected on this phone' : connecting ? 'Checking the server…' :
        item.kind === 'bearer' ? 'Enter a token issued by this publisher for this server. You’ll enter it again when reconnecting.' :
        'Spur can try a public connection to this publisher. Some servers require a provider account.'}</Text>
      {!connected && !connecting && item.kind === 'bearer' && <TextInput secureTextEntry accessibilityLabel="Publisher access token"
        value={token} onChangeText={setToken} autoCorrect={false} autoComplete="off" autoCapitalize="none"
        placeholder="Publisher access token" style={s.credential} />}
      {!!state?.error && <Text accessibilityRole="alert" style={s.error}>{state.error}</Text>}
      {!connected && !connecting && <Button label={state?.status === 'saved' ? 'Reconnect' : 'Connect'} disabled={item.kind === 'bearer' && !token.trim()}
        onPress={() => { setError(''); setToken(''); void connectRegistryServer(item, token).catch(() => setError('Could not open the connection.')); }} />}
      {!!state && <Button label={connecting ? 'Cancel connection' : connected ? 'Disconnect' : 'Forget connection'}
        onPress={() => { void disconnectRegistryServer(item.name).catch(() => setError('Could not clear the connection.')); }} />}
      {connected && <><Text style={s.label}>Available tools ({state.tools.length})</Text>
        {state.tools.map(tool => <Text selectable key={tool} style={s.tool}>{tool}</Text>)}</>}
    </> : <Text style={s.body}>{item.kind === 'local' ? 'This listing requires a separate installation on a computer.' :
      'Follow the publisher’s setup instructions for this server.'}</Text>}
    <Button label={item.source ? 'Publisher’s project' : 'Registry record'}
      onPress={() => { void Linking.openURL(item.source || registryPage(item.name)).catch(() => setError('Could not open the listing.')); }} />
    {!!error && <Text accessibilityRole="alert" style={s.error}>{error}</Text>}
  </View>;
}

export function McpRegistryLookup({ appName, onClose, initialListing }: {
  appName: string; onClose: () => void; initialListing?: RegistryListing;
}) {
  const [term, setTerm] = useState(appName);
  const [selected, setSelected] = useState(initialListing);
  const [items, setItems] = useState<RegistryListing[]>([]);
  const [next, setNext] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [searched, setSearched] = useState('');
  const request = useRef<AbortController | undefined>(undefined);
  async function search(value: string, cursor?: string) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const query = value.trim();
    if (!cursor) { setItems([]); setNext(undefined); }
    setError(''); setBusy(true); setSearched(query);
    try {
      const page = await searchMcpRegistry(query, controller.signal, cursor);
      if (controller.signal.aborted) return;
      setItems(previous => cursor ? [...new Map([...previous, ...page.items].map(item => [item.name,item])).values()] : page.items);
      setNext(page.next === cursor ? undefined : page.next);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Registry search failed.');
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  useEffect(() => {
    if (!initialListing && [...appName.trim()].length >= 3) void search(appName);
    return () => request.current?.abort();
  }, [appName, initialListing]);
  return <Modal visible animationType="slide" onRequestClose={onClose} presentationStyle="pageSheet">
    <SafeAreaView style={s.page}>
      <View style={s.header}><Text style={s.label}>Public MCP Registry</Text><Button label="Close" onPress={onClose} /></View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={s.stack}>
        {selected ? <>
          {!initialListing && <Button label="Back to results" onPress={() => setSelected(undefined)} />}
          <RegistryDetail item={selected} />
        </> : <>
          <Text style={s.title}>Find MCP servers</Text>
          <Text style={s.body}>Search by app name. Results can include independent publishers and desktop tools.</Text>
          <View style={s.search}><TextInput accessibilityLabel="App or server name" value={term}
            onChangeText={setTerm} placeholder="App or server name" autoCapitalize="none" autoCorrect={false}
            maxLength={100} style={s.input} returnKeyType="search" onSubmitEditing={() => void search(term)} />
            <Button label="Search" onPress={() => void search(term)} disabled={[...term.trim()].length < 3} /></View>
          {!searched && <Text style={s.body}>Enter at least three characters. You can use the English app name.</Text>}
          {!!error && <Text accessibilityRole="alert" style={s.error}>{error}</Text>}
          {busy && <Text accessibilityLiveRegion="polite" style={s.body}>Searching…</Text>}
          {!busy && !error && searched && !items.length ? <Text style={s.body}>No registry listings matched “{searched}”. Try another spelling.</Text> : null}
          {items.map(item => <Pressable key={item.name} accessibilityRole="button" onPress={() => setSelected(item)} style={s.row}>
            <Text style={s.label}>{item.title}</Text><Text style={s.publisher}>{item.name}</Text>
            <Text style={s.body}>{item.kind === 'public' ? 'Hosted MCP · View connection' : item.kind === 'bearer' ? 'Hosted MCP · Publisher token' :
              item.kind === 'local' ? 'Desktop installation' : 'Publisher setup'}</Text>
          </Pressable>)}
          {!!next && <Button label="More results" disabled={busy} onPress={() => void search(searched, next)} />}
        </>}
      </ScrollView>
    </SafeAreaView>
  </Modal>;
}

export function RegistryConnections({ search }: { search: string }) {
  const entries = useRegistryConnections(state => state.entries);
  const [selected, setSelected] = useState<RegistryListing>();
  useEffect(() => { void loadRegistryConnections().catch(() => {}); }, []);
  const query = search.trim().toLowerCase();
  const visible = Object.values(entries).filter(entry => (entry.listing.name + ' ' + entry.listing.title).toLowerCase().includes(query));
  if (!visible.length && !selected) return null;
  return <View style={s.registryGroup}>
    <Text style={s.label}>Registry connections on this phone</Text>
    {visible.map(({ listing, status, tools }) => <Pressable key={listing.name} accessibilityRole="button" style={s.row} onPress={() => setSelected(listing)}>
      <Text style={s.label}>{listing.title}</Text><Text style={s.body}>{status === 'connected' ? 'Connected · ' + tools.length + ' tools' :
        status === 'saved' ? 'Saved · Reconnect' : status === 'connecting' ? 'Connecting…' : 'Review connection'}</Text>
    </Pressable>)}
    {selected && <McpRegistryLookup appName={selected.title} initialListing={selected} onClose={() => setSelected(undefined)} />}
  </View>;
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: '#fff' }, header: { paddingHorizontal: 20, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  stack: { padding: 18, gap: 12 }, title: { fontSize: 23, fontWeight: '700', color: '#172540' },
  body: { color: '#4F607A', fontSize: 14, lineHeight: 20 }, label: { color: '#1B2C49', fontWeight: '600', fontSize: 16 },
  publisher: { color: '#586A81', fontSize: 13 }, error: { color: '#9F3328' }, button: { alignSelf: 'flex-start', justifyContent: 'center', minHeight: 44, paddingHorizontal: 10 },
  action: { color: '#294F92', fontWeight: '600' }, disabled: { opacity: 0.45 }, search: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  input: { flex: 1, borderColor: '#CBD4DF', borderWidth: 1, borderRadius: 10, color: '#1B2C49', paddingHorizontal: 12, minHeight: 44 },
  credential: { borderColor: '#CBD4DF', borderWidth: 1, borderRadius: 10, color: '#1B2C49', paddingHorizontal: 12, minHeight: 44 },
  row: { backgroundColor: '#F5F7FA', borderRadius: 12, padding: 12, gap: 4 }, tool: { color: '#324662', paddingVertical: 5 },
  registryGroup: { gap: 7, marginVertical: 10 },
});
