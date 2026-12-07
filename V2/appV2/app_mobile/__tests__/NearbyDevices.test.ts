import { AppState, NativeModules } from 'react-native';
import { createDeviceGroup, onlinePeers, readDeviceGroup, refreshDevices, setDeviceGroup,
  startDevicePresence, useNearbyDevices } from '../src/services/nearbyDevices';

const room = 'ab'.repeat(32);
const other = 'aa'.repeat(32);
const local = '01'.repeat(16);
const remote = '02'.repeat(16);
const now = 1_800_000_000_000;
const laptop = { id: remote, name: 'Laptop', platform: 'windows', apps: ['Editor'], mcps: ['notes'], lastSeen: now };

test('returns fresh peer inventories once and drops our identity and malformed records', () => {
  const rows = [{ ...laptop, appPackages: { Editor: ['untrusted.package'] } }, { ...laptop, lastSeen: now - 1, apps: [] }, { ...laptop, id: local },
    { ...laptop, id: '03'.repeat(16), lastSeen: now - 90_000 },
    { ...laptop, id: '04'.repeat(16), lastSeen: now + 60_000 },
    { ...laptop, id: '05'.repeat(16), mcps: [{ command: 'x' }] }];
  expect(onlinePeers(JSON.stringify(rows), local, now)).toEqual([laptop]);
});

test('private builds discover with the included pairing code, leaving opts out, and joining switches groups', async () => {
  const secrets = new Map<string,string>();
  const inventory = { name: 'Phone', platform: 'android', apps: ['Spur'], mcps: [] };
  const heartbeat = jest.fn(async () => JSON.stringify([{ ...laptop, lastSeen: Date.now() }]));
  const native = { randomHex: jest.fn(async (bytes: number) => bytes === 16 ? local : other),
    inventory: jest.fn(async () => ({ ...inventory, appPackages: { Spur: ['com.suprring'] } })), lanHeartbeat: heartbeat, stopLan: jest.fn() };
  const auth = { read: async (key: string) => secrets.get(key) ?? null,
    write: async (key: string,value: string) => { secrets.set(key,value); return true; }, deviceGroupTestCode: async () => room };
  const previousNative = NativeModules.SpurDevices;
  const previousAuth = NativeModules.SpurIdentity;
  NativeModules.SpurDevices = native;
  NativeModules.SpurIdentity = auth;
  const previousState = AppState.currentState;
  AppState.currentState = 'active';
  const subscription = jest.spyOn(AppState,'addEventListener').mockReturnValue({ remove: jest.fn() });
  const dispose = startDevicePresence();
  try {
    await refreshDevices();
    expect(heartbeat).toHaveBeenCalledWith(room, JSON.stringify({ ...inventory, id: local }));
    expect(useNearbyDevices.getState().self?.appPackages?.Spur).toEqual(['com.suprring']);
    expect(useNearbyDevices.getState().peers[0].mcps).toEqual(['notes']);
    expect(useNearbyDevices.getState().self?.name).toBe('Phone');
    await expect(setDeviceGroup('invalid')).rejects.toThrow('64-character');
    expect(await readDeviceGroup()).toBe(room);
    await setDeviceGroup('');
    expect(await readDeviceGroup()).toBe('');
    expect(useNearbyDevices.getState().peers).toEqual([]);
    expect(heartbeat).toHaveBeenCalledTimes(1);
    await expect(createDeviceGroup()).resolves.toBe(other);
    expect(heartbeat).toHaveBeenLastCalledWith(other, JSON.stringify({ ...inventory, id: local }));
    expect(native.stopLan).toHaveBeenCalled();
  } finally {
    dispose(); subscription.mockRestore(); AppState.currentState = previousState;
    NativeModules.SpurDevices = previousNative; NativeModules.SpurIdentity = previousAuth;
  }
});
