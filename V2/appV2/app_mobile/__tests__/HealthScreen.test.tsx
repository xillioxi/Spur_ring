import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { HealthScreen } from '../src/screens/HealthScreen';
import { useRingStore } from '../src/ring/store/useRingStore';

import { Trend } from '../src/components/HealthVisuals';

let mockFocused = true;
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => mockFocused }));
const mockRead = jest.fn();
const mockGetGoals = jest.fn();
const mockSetGoals = jest.fn();
jest.mock('../src/ring/native', () => ({
  vendorModule: () => ({
    readRingHealth: mockRead,
    getActivityGoals: mockGetGoals,
    setActivityGoals: mockSetGoals,
  }),
}));
jest.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));

let view: TestRenderer.ReactTestRenderer;
const navigate = jest.fn();
const device = { id: 'AA:BB:CC:DD:EE:01', name: 'Ring' };
beforeEach(() => {
  jest.clearAllMocks();
  mockFocused = true;
  mockRead.mockReset().mockImplementation(async (_address, section) => section === 'activity' ? {} : []);
  useRingStore.setState({ selectedDevice: device, status: 'connected' });
});
afterEach(async () => { await act(() => view?.unmount()); });
async function render() {
  await act(async () => {
    view = TestRenderer.create(<HealthScreen navigation={{ navigate } as never}
      route={{ name: 'Health', key: 'health' }} />);
  });
}
async function press(label: string) {
  const item = view.root.findAll(p =>
    typeof p.props.onPress === 'function' && (p.props.title === label || p.props.label === label))[0];
  expect(item).toBeDefined();
  await act(async () => { await item!.props.onPress(); });
}
const snapshot = () => JSON.stringify(view.toJSON());

test('activity shows a reported zero and clears one ring’s readings on device switch', async () => {
  mockRead.mockResolvedValueOnce({ steps: 0, calories: 21.4 });
  await render();
  expect(mockRead).toHaveBeenCalledWith(device.id, 'activity', expect.any(Number));
  expect(snapshot()).toContain('0 步');
  expect(snapshot()).toContain('21.4 kcal');
  expect(snapshot()).toContain('—');
  await act(async () => { useRingStore.setState({ selectedDevice: { ...device, id: 'ring2' } }); });
  expect(snapshot()).not.toContain('21.4 kcal');
});

test('daily history uses local midnight and keeps a missing day separate', async () => {
  await render();
  mockRead.mockResolvedValueOnce([{ time: Date.now(), hrv: 44 }]).mockResolvedValueOnce([]);
  await press('健康记录');
  expect(snapshot()).toContain('44 ms');
  await press('前一天');
  expect(snapshot()).not.toContain('44 ms');
  const previous = new Date(mockRead.mock.calls[1][2]);
  previous.setDate(previous.getDate() - 1);
  expect(previous.getHours()).toBe(0);
  expect(mockRead).toHaveBeenLastCalledWith(device.id, 'vitals', previous.getTime());
  expect(snapshot()).toContain('readings for this day.');
});

test('sleep and live oxygen use different SDK requests and report failures', async () => {
  await render();
  mockRead.mockResolvedValueOnce([{ start: 10000, end: 100000, nap: true, minutes: 2 }])
    .mockRejectedValueOnce(new Error('戒指未响应'))
    .mockResolvedValueOnce({ time: Date.now(), oxygen: 98 });
  await press('睡眠');
  expect(snapshot()).toContain('小睡');
  await press('即时测量');
  await press('血氧');
  expect(mockRead).toHaveBeenCalledTimes(2);
  await press('开始测量');
  expect(snapshot()).toContain('戒指未响应');
  await press('开始测量');
  expect(mockRead).toHaveBeenLastCalledWith(device.id, 'oxygen', expect.any(Number));
  expect(snapshot()).toContain('98 %');
});

test('activity editor saves the updated goals through the SDK', async () => {
  mockGetGoals.mockResolvedValue({ steps: 8000, calories: 300, distance: 5000 });
  mockSetGoals.mockResolvedValue(true);
  await render();
  await press('编辑每日活动目标');
  const field = view.root.findAll(node => node.props.accessibilityLabel === '步数（步）')[0];
  await act(() => field.props.onChangeText('9000'));
  await press('保存每日目标');
  expect(mockSetGoals).toHaveBeenCalledWith(9000, 300, 5000);
});

test('disconnected users go to device management without issuing a health request', async () => {
  useRingStore.setState({ status: 'disconnected' });
  await render();
  await press('我的戒指');
  expect(navigate).toHaveBeenCalledWith('Device');
  expect(mockRead).not.toHaveBeenCalled();
});

test('activity arc uses the saved daily goal and recalculates after editing', async () => {
  mockGetGoals.mockResolvedValue({ steps: 8000, calories: 300, distance: 5000 });
  mockRead.mockResolvedValue({ steps: 2000 });
  await render();
  expect(snapshot()).toContain('25%');
  await press('编辑每日活动目标');
  const input = view.root.findAll(node => node.props.accessibilityLabel === '步数（步）')[0];
  await act(() => input.props.onChangeText('4000'));
  await press('保存每日目标');
  expect(snapshot()).toContain('50%');
});

test('vital charts order real samples by time and keep each metric independent', async () => {
  await render();
  mockRead.mockResolvedValue([{time: 3000, hr: 90}, {time: 2000, oxygen: 98}, {time: 1000, hr: 65}]);
  await press('健康记录');
  const charts = view.root.findAllByType(Trend);
  expect(charts.map(c => [c.props.metric, c.props.samples.map((r: {time: number}) => r.time)]))
    .toEqual([['hr',[1000,3000]], ['oxygen',[2000]]]);
});

test('sleep summary counts naps and shows stages only for a reported night', async () => {
  await render();
  mockRead.mockResolvedValue([
    {start: 1000, end: 2000, minutes: 360, nap: false, deep: 65, light: 210, rem: 80, awake: 5},
    {start: 4000, end: 5000, minutes: 15, nap: true},
  ]);
  await press('睡眠');
  expect(snapshot()).toContain('6h 15m');
  expect(snapshot()).toContain('快速眼动睡眠');
});

test('waits for the ring to finish recording and automatically resumes after sync', async () => {
  useRingStore.setState({status:'recording'});
  await render();
  expect(mockRead).not.toHaveBeenCalled();
  await act(async () => {useRingStore.setState({status:'connected'});});
  expect(mockRead).toHaveBeenCalledTimes(1);
  await act(async () => {useRingStore.setState({status:'syncing'});});
  await press('睡眠');
  expect(mockRead).toHaveBeenCalledTimes(1);
  await act(async () => {useRingStore.setState({status:'connected'});});
  expect(mockRead).toHaveBeenLastCalledWith(device.id,'sleep', expect.any(Number));
});

test('serializes reads and skips superseded sections while the SDK is busy', async () => {
  let finish!: (value: unknown) => void;
  mockRead.mockImplementationOnce(() => new Promise(resolve => {finish=resolve;}));
  await render();
  await press('睡眠');
  await press('健康记录');
  expect(mockRead).toHaveBeenCalledTimes(1);
  await act(async () => {finish({steps:7000});});
  expect(mockRead.mock.calls.map(call => call[1])).toEqual(['activity','vitals']);
  expect(snapshot()).not.toContain('7000 步');
});

test('automatic failure exposes retry and a successful read can be refreshed', async () => {
  mockRead.mockRejectedValueOnce(new Error('戒指未响应')).mockResolvedValueOnce({steps:4}).mockResolvedValueOnce({steps:5});
  await render();
  expect(snapshot()).toContain('戒指未响应');
  expect(mockRead).toHaveBeenCalledTimes(1);
  await press('重试');
  expect(snapshot()).toContain('4 步');
  await press('刷新');
  expect(snapshot()).toContain('5 步');
});

test('loads on returning to Health after the screen was hidden', async () => {
  mockFocused=false;
  await render();
  expect(mockRead).not.toHaveBeenCalled();
  mockFocused=true;
  await act(async () => {useRingStore.setState({syncProgress:0.5});});
  expect(mockRead).toHaveBeenCalledTimes(1);
});
