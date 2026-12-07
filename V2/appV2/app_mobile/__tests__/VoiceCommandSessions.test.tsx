import React from 'react';
import {Text} from 'react-native';
import TestRenderer, {act} from 'react-test-renderer';
import {VoiceCommandSessionScreen, VoiceCommandSessionsScreen} from '../src/screens/VoiceCommandSessionsScreen';
import {
  getVoiceCommandSession, listVoiceCommandSessions, subscribeVoiceCommandSessions,
  type VoiceCommandSession,
} from '../src/services/voiceCommandSessions';

jest.mock('react-native-safe-area-context', () => ({SafeAreaView: 'SafeAreaView'}));
jest.mock('../src/services/voiceCommandSessions', () => ({
  getVoiceCommandSession: jest.fn(),
  listVoiceCommandSessions: jest.fn(),
  subscribeVoiceCommandSessions: jest.fn(),
}));

const startedAt = 1_700_000_000_000;
const running: VoiceCommandSession = {
  id: 'session-1',
  transcript: '帮我打开支付宝出行码',
  startedAt,
  status: 'running',
  route: 'Saved workflow',
  model: 'V4 Flash',
  events: [{title: 'Selected workflow', detail: 'Alipay transit', at: startedAt + 50}],
};
let renderer: TestRenderer.ReactTestRenderer;
let notify: (id: string) => void;
const unsubscribe = jest.fn();
const navigate = jest.fn();

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(subscribeVoiceCommandSessions).mockImplementation(listener => {
    notify = listener;
    return unsubscribe;
  });
});
afterEach(async () => {
  await act(() => renderer?.unmount());
});
function textOnScreen() {
  return renderer.root.findAllByType(Text).map(node => React.Children.toArray(node.props.children)
    .filter(child => typeof child === 'string' || typeof child === 'number').join('')).join('\n');
}
function pressButton() {
  const button = renderer.root.findAll(node => node.props.accessibilityRole === 'button'
    && typeof node.props.onPress === 'function')[0];
  button.props.onPress();
}
function openTab(label: string) {
  renderer.root.findAll(node => node.props.accessibilityRole === 'tab' && node.props.accessibilityLabel === label &&
    typeof node.props.onPress === 'function')[0].props.onPress();
}
async function openList() {
  await act(async () => {
    renderer = TestRenderer.create(<VoiceCommandSessionsScreen navigation={{navigate} as never}
      route={{key:'sessions', name:'VoiceCommandSessions'}} />);
  });
}
async function openDetails() {
  await act(async () => {
    renderer = TestRenderer.create(<VoiceCommandSessionScreen navigation={{navigate} as never}
      route={{key:'detail', name:'VoiceCommandSession', params:{id:running.id}}} />);
  });
}

test('list reads summaries, shows new commands and opens the selected session', async () => {
  jest.mocked(listVoiceCommandSessions).mockResolvedValueOnce([]).mockResolvedValueOnce([running]);
  await openList();
  expect(textOnScreen()).toContain('No voice commands yet');
  await act(async () => { notify(running.id); });
  expect(textOnScreen()).toContain(running.transcript);
  expect(textOnScreen()).toContain('Running');
  expect(getVoiceCommandSession).not.toHaveBeenCalled();
  await act(pressButton);
  expect(navigate).toHaveBeenCalledWith('VoiceCommandSession', {id:running.id});
});

test('summary groups real tool selections and timings and the event log stays available during updates', async () => {
  const events = [
    {title:'Model selected', detail:'No verified workflow was available for this command.', at:startedAt},
    {title:'Waiting for model', detail:'Round 1', at:startedAt},
    {title:'Model round 1', detail:'Requested 1 tool call.', at:startedAt + 2600, durationMs:2600},
    {title:'Tool requested', detail:'phone_find_apps', at:startedAt + 2600},
    {title:'Installed apps matched', detail:'3', at:startedAt + 2638},
    {title:'phone_find_apps', detail:'Tool returned a receipt.', at:startedAt + 2638, durationMs:38},
  ];
  jest.mocked(getVoiceCommandSession).mockResolvedValueOnce({...running,events:events.slice(0,2)}).mockResolvedValueOnce({
    ...running, status:'completed', endedAt:startedAt + 2638, result:'Transit screen opened', events,
  });
  await openDetails();
  expect(textOnScreen()).toContain('Running');
  expect(textOnScreen()).toContain('Saved workflow');
  expect(textOnScreen()).toContain('V4 Flash');
  expect(textOnScreen()).toMatch(/Waiting for the model/i);
  expect(textOnScreen()).toContain('No verified workflow was available for this command.');
  await act(async () => { notify('another-command'); });
  expect(getVoiceCommandSession).toHaveBeenCalledTimes(1);
  await act(async () => { notify(running.id); });
  const text = textOnScreen();
  expect(text).toContain('Completed');
  expect(text).toContain('Transit screen opened');
  expect(text).toContain('Time breakdown');
  expect(text).toContain('2.6 s model time');
  expect(text).toContain('Find installed apps');
  expect(text).toContain('phone_find_apps');
  expect(text).toContain('3 apps matched.');
  expect(text).toContain('38 ms');
  expect(text).not.toContain('Tool returned a receipt.');
  const chart = renderer.root.findAll(node => node.props.accessibilityRole === 'image' &&
    String(node.props.accessibilityLabel).startsWith('Session time breakdown.'))[0];
  expect(chart.props.accessibilityLabel).toMatch(/Model, 2.6 s, 99%/);
  expect(chart.props.accessibilityLabel).toMatch(/Tools & actions, 38 ms, 1%/);
  expect(text).not.toContain('Running');
  await act(() => openTab('Event log'));
  expect(textOnScreen()).toContain('Took 38 ms');
  expect(textOnScreen()).toContain('Tool returned a receipt.');
  await act(() => openTab('Decisions & tools'));
  expect(textOnScreen()).toContain('3 apps matched.');
  expect(textOnScreen()).not.toContain('Tool returned a receipt.');
});

test('shows the public goal when provided and distinguishes missing history', async () => {
  const goal = 'Locate the installed navigation app.';
  jest.mocked(getVoiceCommandSession).mockResolvedValueOnce({
    ...running, status:'interrupted', endedAt:startedAt + 1100, droppedEvents:4, events:[
      {title:'Model round 2', at:startedAt + 1000, durationMs:500, detail:'Requested 1 tool call.', round:2, intent:goal},
      {title:'Tool requested', detail:'phone_find_apps', round:2, callIndex:1, at:startedAt + 1000},
    ],
  });
  await openDetails();
  const text = textOnScreen();
  expect(text).toContain('Model’s stated goal');
  expect(text).toContain(goal);
  expect(text).toContain('4 earlier events omitted.');
  expect(text).toContain('Interrupted');
  expect(text).toContain('Outcome unknown');
});

test('read error can be retried and shows a missing session explicitly', async () => {
  jest.mocked(getVoiceCommandSession).mockRejectedValueOnce(new Error('read failed')).mockResolvedValueOnce(null);
  await openDetails();
  expect(textOnScreen()).toContain('Couldn’t read command history');
  await act(async () => { pressButton(); });
  expect(textOnScreen()).toContain('Session unavailable');
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});
