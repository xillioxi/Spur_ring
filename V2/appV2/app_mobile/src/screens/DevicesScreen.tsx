import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useFocusEffect } from '@react-navigation/native';
import React, { useCallback, useState } from 'react';
import {
  Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Icon } from '../components/Icon';
import { DeviceConnections } from '../components/DeviceConnections';
import type { RootStackParamList } from '../navigation/types';
import {
  createDeviceGroup, platformLabels, readDeviceGroup, refreshDevices, setDeviceGroup,
  useNearbyDevices, type NearbyDevice,
} from '../services/nearbyDevices';

function Action({ title, onPress, disabled = false }: {
  title: string; onPress: () => void; disabled?: boolean;
}) {
  return <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress}
    style={({ pressed }) => [s.action, (pressed || disabled) && s.dim]}>
    <Text style={s.actionText}>{title}</Text>
  </Pressable>;
}

function Pairing({ paired }: { paired: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [joining, setJoining] = useState(false);
  const [code, setCode] = useState('');
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError('');
    try { await work(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not change pairing.'); }
    finally { setBusy(false); }
  };
  function close() {
    setExpanded(false); setJoining(false); setInput(''); setCode(''); setError('');
  }
  return <View style={s.group}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
      onPress={() => expanded ? close() : setExpanded(true)} style={s.groupTitle}>
      <Icon name="link" size={18} />
      <Text style={[s.itemTitle, s.grow]}>{paired ? 'Manage pairing' : 'Pair devices'}</Text>
      <Icon name="chevron" size={17} />
    </Pressable>
    {expanded && <View style={s.pairBody}>
      <Text style={s.hint}>Use the same pairing code on devices you want to find on this network.</Text>
      {code ? <View style={s.codeBox}>
        <Text style={s.caption}>Pairing code · press and hold to copy</Text>
        <Text selectable style={s.code}>{code}</Text>
      </View> : !joining && <Action disabled={busy}
        title={paired ? 'Show pairing code' : 'Create a group'}
        onPress={() => void run(async () => setCode(paired ? await readDeviceGroup() : await createDeviceGroup()))} />}
      {joining ? <>
        <TextInput accessibilityLabel="Pairing code" placeholder="64-character pairing code"
          autoCapitalize="none" autoCorrect={false} secureTextEntry style={s.input}
          value={input} onChangeText={setInput} editable={!busy} />
        <View style={s.actions}>
          <Action title="Join group" disabled={busy || !input.trim()}
            onPress={() => void run(async () => { await setDeviceGroup(input); close(); })} />
          <Action title="Cancel" disabled={busy} onPress={() => { setJoining(false); setInput(''); setError(''); }} />
        </View>
      </> : <Action title={paired ? 'Join a different group' : 'Enter a pairing code'}
        disabled={busy} onPress={() => { setJoining(true); setCode(''); }} />}
      {paired && !joining && <Action title="Leave group" disabled={busy} onPress={() => {
        Alert.alert('Leave this group?', 'This device will stop sharing its app and MCP lists with the group.', [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Leave', style: 'destructive', onPress: () => void run(async () => { await setDeviceGroup(''); close(); }) },
        ]);
      }} />}
      {!!error && <Text accessibilityRole="alert" style={s.error}>{error}</Text>}
    </View>}
  </View>;
}

function DeviceRow({ device, onPress }: { device: NearbyDevice; onPress: () => void }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={device.name + ', ' + platformLabels[device.platform]}
    onPress={onPress} style={({ pressed }) => [s.device, pressed && s.dim]}>
    <View style={s.deviceIcon}><Icon name="devices" size={22} /></View>
    <View style={s.grow}>
      <Text numberOfLines={2} style={s.itemTitle}>{device.name}</Text>
      <Text style={s.caption}>{platformLabels[device.platform]} · {device.apps.length} apps · {device.mcps.length} configured servers</Text>
    </View>
    <Icon name="chevron" size={17} />
  </Pressable>;
}

export function DevicesScreen({ navigation }: NativeStackScreenProps<RootStackParamList, 'Devices'>) {
  const { self, paired, peers, error, busy } = useNearbyDevices();
  useFocusEffect(useCallback(() => {
    void refreshDevices(true);
    // Read the native cache again after other devices have answered the first beacon.
    const firstReplies = setTimeout(() => { void refreshDevices(); }, 2000);
    return () => clearTimeout(firstReplies);
  }, []));
  const show = (id: string) => navigation.navigate('DeviceInventory', { id });
  return <SafeAreaView edges={['left', 'right', 'bottom']} style={s.page}>
    <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
      <View style={s.headingRow}><Text style={s.heading}>Local network</Text>
        <Action title="Refresh" disabled={busy} onPress={() => void refreshDevices(true)} /></View>
      {!!error && <Text style={s.error} accessibilityRole="alert">{error}</Text>}
      <Text style={s.section}>This device</Text>
      {self ? <DeviceRow device={self} onPress={() => show(self.id)} /> :
        <Text style={s.hint}>{busy ? 'Reading device information…' : 'Device information is unavailable.'}</Text>}
      <Text style={s.section}>Online devices{peers.length > 0 ? ' · ' + peers.length : ''}</Text>
      {peers.map(device => <DeviceRow key={device.id} device={device} onPress={() => show(device.id)} />)}
      {!peers.length && <Text style={s.hint}>{paired
        ? 'No other paired device has checked in. Open Spur on another device on the same Wi-Fi or Ethernet network.'
        : 'Pair another Spur device to see its apps and configured MCP servers here.'}</Text>}
      <Pairing paired={paired} />
    </ScrollView>
  </SafeAreaView>;
}

export function DeviceInventoryScreen({ route }: NativeStackScreenProps<RootStackParamList, 'DeviceInventory'>) {
  const device = useNearbyDevices(s => s.self?.id === route.params.id ? s.self : s.peers.find(p => p.id === route.params.id));
  const local = useNearbyDevices(s => s.self?.id === route.params.id);
  if (!device) return <View style={[s.page, s.content]}><Text style={s.heading}>Device is offline</Text></View>;
  return <SafeAreaView edges={['left', 'right', 'bottom']} style={{ flex: 1, backgroundColor: '#FFFFFF' }}>
    <DeviceConnections key={device.id} device={device} local={local} />
  </SafeAreaView>;
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: '#FAFBF8' },
  content: { padding: 20, gap: 10 },
  grow: { flex: 1, gap: 3 },
  headingRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  heading: { flexShrink: 1, color: '#253029', fontSize: 26, fontWeight: '700' },
  section: { color: '#586359', fontSize: 14, fontWeight: '700', marginTop: 14 },
  device: { flexDirection: 'row', alignItems: 'center', gap: 13, backgroundColor: 'white',
    borderRadius: 14, borderWidth: 1, borderColor: '#DDE4D9', padding: 14 },
  deviceIcon: { backgroundColor: '#EAF0E6', padding: 9, borderRadius: 11 },
  itemTitle: { color: '#27332B', fontSize: 16, fontWeight: '600' },
  caption: { color: '#5F6C60', fontSize: 13 },
  hint: { color: '#586359', fontSize: 15, lineHeight: 22 },
  group: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: '#C7CFC4', marginTop: 16 },
  groupTitle: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 9 },
  pairBody: { gap: 9, alignItems: 'stretch' },
  action: { minHeight: 42, paddingHorizontal: 8, justifyContent: 'center', alignSelf: 'flex-start' },
  actionText: { color: '#385E40', fontSize: 15, fontWeight: '600' }, dim: { opacity: 0.55 },
  actions: { flexDirection: 'row', gap: 10 }, codeBox: { padding: 12, gap: 8, backgroundColor: '#EDF2EA' },
  code: { color: '#28392E', fontSize: 15 }, input: { borderRadius: 10, borderWidth: 1,
    borderColor: '#C6D0C3', backgroundColor: 'white', padding: 10, color: '#27332B', fontSize: 16 },
  error: { color: '#97452F', fontSize: 14, lineHeight: 20 },
});
