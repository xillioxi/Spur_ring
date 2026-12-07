import { AppState, NativeModules } from 'react-native';
import { create } from 'zustand';
import { identityStore } from './identityStore';
import { loadMcpConnections, useMcpConnections } from './mcpConnections';
import { mcpProviders } from './mcpCatalog';
import { loadRegistryConnections, useRegistryConnections } from './mcpRegistry';

export type DevicePlatform = 'android' | 'ios' | 'windows' | 'macos' | 'linux';
export const platformLabels: Record<DevicePlatform, string> = {
  android: 'Android', ios: 'iOS', windows: 'Windows', macos: 'macOS', linux: 'Linux',
};
type Inventory = { name: string; platform: DevicePlatform; apps: string[]; mcps: string[];
  appPackages?: Record<string, string[]> };
export type NearbyDevice = Inventory & { id: string; lastSeen: number; registryMcps?: string[] };
type DevicesBridge = {
  inventory(): Promise<Inventory>;
  randomHex(bytes: number): Promise<string>;
  lanHeartbeat(code: string, deviceJson: string): Promise<string>;
  stopLan(): void;
};
const bridge = () => NativeModules.SpurDevices as DevicesBridge | undefined;
const GROUP_KEY = 'spur-lan-workspace-v1';
const ID_KEY = 'spur-lan-installation-v1';
const codePattern = /^[0-9a-f]{64}$/;
const idPattern = /^[0-9a-f]{32}$/;
const ttlMs = 90_000;

type State = {
  self: NearbyDevice | null;
  peers: NearbyDevice[];
  paired: boolean;
  busy: boolean;
  error: string;
};
export const useNearbyDevices = create<State>(() => ({
  self: null, peers: [], paired: false, busy: false, error: '',
}));
let epoch = 0;
let active = false;
let running: Promise<void> | null = null;
let installation: Promise<string> | null = null;
let cachedInventory: { time: number; value: Inventory } | undefined;

export async function readDeviceGroup() {
  const store = identityStore();
  const saved = await store.read(GROUP_KEY);
  const code = saved ?? (await store.deviceGroupTestCode?.()) ?? '';
  if (code && !codePattern.test(code)) throw new Error('Pair this device again to restore discovery.');
  return code;
}

function installId(native: DevicesBridge) {
  if (!installation) {
    installation = (async () => {
      const store = identityStore();
      const saved = await store.read(ID_KEY);
      if (saved && idPattern.test(saved)) return saved;
      const id = await native.randomHex(16);
      if (!idPattern.test(id) || !(await store.write(ID_KEY, id))) {
        throw new Error('Could not save this device’s identity.');
      }
      return id;
    })().catch(error => { installation = null; throw error; });
  }
  return installation;
}

function validInventory(value: unknown): value is Inventory {
  if (!value || typeof value !== 'object') return false;
  const device = value as Inventory;
  const validList = (list: unknown) => Array.isArray(list) && list.length <= 512 &&
    list.every(name => typeof name === 'string' && name.length > 0 && [...name].length <= 100);
  return typeof device.name === 'string' && !!device.name.trim() &&
    typeof device.platform === 'string' && Object.prototype.hasOwnProperty.call(platformLabels, device.platform) &&
    validList(device.apps) && validList(device.mcps);
}

export function onlinePeers(raw: string, selfId: string, now: number): NearbyDevice[] {
  const values: unknown = JSON.parse(raw);
  if (!Array.isArray(values)) throw new Error('The local device list could not be read.');
  const peers = new Map<string, NearbyDevice>();
  for (const candidate of values) {
    if (!validInventory(candidate)) continue;
    const device = candidate as NearbyDevice;
    if (typeof device.id !== 'string' || !idPattern.test(device.id) || device.id === selfId ||
        !Number.isFinite(device.lastSeen) || device.lastSeen <= now - ttlMs || device.lastSeen > now + 15_000) continue;
    if ((peers.get(device.id)?.lastSeen ?? 0) < device.lastSeen) {
      const { id, name, platform, apps, mcps, lastSeen } = device;
      peers.set(id, { id, name, platform, apps, mcps, lastSeen });
    }
  }
  return [...peers.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function refreshDevices(forceInventory = false): Promise<void> {
  if (!active) return Promise.resolve();
  if (running) return running;
  const started = epoch;
  const current = () => active && started === epoch;
  useNearbyDevices.setState(s => ({ busy: true, peers: s.peers.filter(p => p.lastSeen > Date.now() - ttlMs) }));
  running = Promise.resolve().then(async () => {
    try {
      const native = bridge();
      if (!native) throw new Error('Install a Spur build that supports local device discovery.');
      const [id, code] = await Promise.all([installId(native), readDeviceGroup()]);
      if (!current()) return;
      useNearbyDevices.setState({ paired: !!code });
      if (!cachedInventory || forceInventory || Date.now() - cachedInventory.time >= 90_000) {
        const value = await native.inventory();
        if (!current()) return;
        if (!validInventory(value)) throw new Error('Could not read installed apps on this device.');
        cachedInventory = { value, time: Date.now() };
      }
      const connections = useMcpConnections.getState().connections;
      const configured = mcpProviders.filter(p => {
        const status = connections[p.id]?.status;
        return status === 'connected' || status === 'saved';
      }).map(p => p.name);
      const registryMcps = Object.values(useRegistryConnections.getState().entries)
        .filter(entry => entry.status === 'connected' || entry.status === 'saved').map(entry => entry.listing.title);
      const device = { ...cachedInventory.value, id, registryMcps,
        mcps: [...new Set([...cachedInventory.value.mcps, ...configured, ...registryMcps])].slice(0,512) };
      useNearbyDevices.setState({ self: { ...device, lastSeen: Date.now() } });
      const { name, platform, apps, mcps } = device;
      const list = code ? await native.lanHeartbeat(code, JSON.stringify({ name, platform, apps, mcps, id })) : '[]';
      if (current()) useNearbyDevices.setState({ peers: onlinePeers(list, id, Date.now()), error: '' });
    } catch (error) {
      if (current()) useNearbyDevices.setState({
        error: error instanceof Error ? error.message : 'Local discovery is unavailable. Check your Wi-Fi connection.',
      });
    } finally {
      if (current()) {
        running = null;
        useNearbyDevices.setState({ busy: false });
      }
    }
  });
  return running;
}

function stopDiscovery() {
  epoch++;
  running = null;
  bridge()?.stopLan();
  useNearbyDevices.setState({ peers: [], busy: false });
}

export async function setDeviceGroup(input: string) {
  const code = input.trim().toLowerCase();
  if (code && !codePattern.test(code)) throw new Error('Enter the 64-character pairing code from another device.');
  if (!(await identityStore().write(GROUP_KEY, code))) throw new Error('Could not save the pairing code.');
  stopDiscovery();
  useNearbyDevices.setState({ paired: !!code, error: '' });
  await refreshDevices();
}

export async function createDeviceGroup() {
  const code = await bridge()?.randomHex(32);
  if (!code || !codePattern.test(code)) throw new Error('Could not create a pairing code.');
  await setDeviceGroup(code);
  return code;
}

export function startDevicePresence() {
  let timer: ReturnType<typeof setInterval> | undefined;
  function change(foreground: boolean) {
    if (foreground === active) return;
    active = foreground;
    if (timer) clearInterval(timer);
    if (!foreground) { stopDiscovery(); return; }
    void Promise.allSettled([loadMcpConnections(), loadRegistryConnections()]).then(() => { if (active) void refreshDevices(); });
    timer = setInterval(() => { void refreshDevices(); }, 25_000);
  }
  change(AppState.currentState === 'active' || AppState.currentState === null);
  const subscription = AppState.addEventListener('change', state => change(state === 'active'));
  return () => { subscription.remove(); change(false); };
}
