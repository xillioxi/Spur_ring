import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeModules, Platform } from 'react-native';
import { RingAssistantTurn } from '../src/services/ringAssistant';
import { runChatTask } from '../src/services/chatApi';
import { setRingPhoneControlEnabled } from '../src/services/ringPhoneControlSettings';
import { getPhoneModelRouting, getSiliconFlowSettings } from '../src/services/siliconFlowSettings';
import { runSiliconFlowChat } from '../src/services/siliconFlowChat';
import { getVoiceCommandSession, listVoiceCommandSessions } from '../src/services/voiceCommandSessions';

jest.mock('../src/services/siliconFlowSettings');
jest.mock('../src/services/siliconFlowChat');

const model = jest.mocked(runSiliconFlowChat);
const response = (text: string) => ({response:text, requestId:'fixture', sources:[], artifacts:[]});
const nativeOpen = jest.fn(async () => 'Opened AllTrails.');
const originalDevices = NativeModules.SpurDevices;
const originalActions = NativeModules.SpurPhoneActions;
let turn: RingAssistantTurn;

function press() {
  turn = new RingAssistantTurn(Date.now());
}
function speak(text: string) {
  return turn.run(text, new AbortController().signal);
}
async function newestDetail() {
  const [latest] = await listVoiceCommandSessions();
  expect(latest).toBeDefined();
  return (await getVoiceCommandSession(latest.id))!;
}

beforeEach(async () => {
  await AsyncStorage.clear();
  jest.replaceProperty(Platform, 'OS', 'android');
  NativeModules.SpurDevices = {launchableAppPackages: async () => ({
    AllTrails:['com.alltrails.alltrails'], WeChat:['com.tencent.mm'], Alipay:['com.eg.android.AlipayGphone'],
  })};
  NativeModules.SpurPhoneActions = {openInstalledApp:nativeOpen};
  nativeOpen.mockClear();
  model.mockReset().mockResolvedValue(response('Done'));
  jest.mocked(getSiliconFlowSettings).mockResolvedValue({apiKey:'fixture', model:'fixture-model'});
  jest.mocked(getPhoneModelRouting).mockResolvedValue('fixed');
  await setRingPhoneControlEnabled(true);
  press();
});
afterEach(async () => {
  turn.cancel();
  await listVoiceCommandSessions();
  NativeModules.SpurDevices = originalDevices;
  NativeModules.SpurPhoneActions = originalActions;
  jest.restoreAllMocks();
});

test('ordinary notes, disabled voice control, and a typed composer action have no voice sessions', async () => {
  expect(await speak('今天在 AllTrails 上记录了我的徒步路线。')).toBeNull();
  press();
  expect(await speak('“打开微信”')).toBeNull();
  await setRingPhoneControlEnabled(false);
  press();
  expect(await speak('打开AllTrails')).toBeNull();
  const typed = await runChatTask([{role:'user',content:'打开AllTrails'}], '', new AbortController().signal, undefined, 'composer');
  expect(typed.response).toBe('Opened AllTrails.');
  expect(await listVoiceCommandSessions()).toEqual([]);
});

test('a bare app name creates a distinct session on each press, including same-millisecond presses', async () => {
  const now = Date.now();
  jest.spyOn(Date, 'now').mockReturnValue(now);
  const capture = {source:'ring' as const, transcription:'realtime' as const, startedAt:now-1400, releasedAt:now-100};
  for (let i=0; i<2; i++) {
    press();
    const run = turn.run('AllTrails', new AbortController().signal, capture);
    expect(await speak('AllTrails')).toBeNull();
    expect(await run).toBe('Opened AllTrails.');
  }
  const summaries = await listVoiceCommandSessions();
  expect(summaries).toHaveLength(2);
  expect(new Set(summaries.map(s => s.id)).size).toBe(2);
  for (const summary of summaries) {
    expect(summary).toMatchObject({transcript:'AllTrails',status:'completed',startedAt:now-1400,endedAt:now});
    const detail = await getVoiceCommandSession(summary.id);
    expect(detail?.events.slice(0,3)).toMatchObject([
      {title:'Ring microphone capture',at:now-1400}, {title:'Ring released',at:now-100},
      {title:'Final transcript received',at:now,detail:expect.stringMatching(/realtime/i)},
    ]);
  }
  expect(nativeOpen).toHaveBeenCalledTimes(2);
  expect(model).not.toHaveBeenCalled();
});

test('an unfamiliar agent request, a clarification answer, and a structured review each have the correct outcome', async () => {
  model.mockResolvedValueOnce(response('Which color, blue or green?'));
  expect(await speak('Please find a striped notebook')).toContain('Which color');
  expect(await newestDetail()).toMatchObject({status:'needs_input',transcript:'Please find a striped notebook'});
  press();
  expect(await speak('blue')).toBe('Done');
  expect(await newestDetail()).toMatchObject({status:'completed',transcript:'blue'});
  press();
  model.mockResolvedValueOnce(response('Review #A · Notebook / order\nPrivate test receipt\nConfirm this action?'));
  expect(await speak('Please order the notebook')).toMatch(/review, confirm, or cancel/i);
  const review = await newestDetail();
  expect(review.status).toBe('needs_input');
  expect(JSON.stringify(review)).not.toContain('Private test receipt');
  expect(await listVoiceCommandSessions()).toHaveLength(3);
});

test('a spoken cancellation finishes the wallet follow-up session', async () => {
  expect(await speak('打开付款码')).toContain('微信还是支付宝');
  expect((await newestDetail()).status).toBe('needs_input');
  press();
  expect(await speak('取消')).toBe('已取消。');
  expect(await newestDetail()).toMatchObject({status:'cancelled',transcript:'取消'});
  expect(await listVoiceCommandSessions()).toHaveLength(2);
});

test('a running command is visible and a late provider error cannot overwrite the next press', async () => {
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let failOld!: (error: Error) => void;
  model.mockImplementationOnce(() => new Promise((_resolve,reject) => { failOld = reject; markStarted(); }));
  const first = speak('Please find a striped notebook');
  await started;
  const running = await newestDetail();
  expect(running.status).toBe('running');
  expect(running.events.map(e => e.title)).toContain('Command sent to agent');
  press();
  expect(await speak('AllTrails')).toBe('Opened AllTrails.');
  failOld(new Error('stale provider failure'));
  expect(await first).toBeNull();
  expect(await getVoiceCommandSession(running.id)).toMatchObject({status:'cancelled'});
  expect(await newestDetail()).toMatchObject({status:'completed',transcript:'AllTrails'});
  expect(await listVoiceCommandSessions()).toHaveLength(2);
});

test('a failed active command keeps its session and terminal status', async () => {
  model.mockRejectedValueOnce(new Error('Offline fixture failure'));
  await expect(speak('Please find my bus stop')).rejects.toThrow('Offline fixture failure');
  expect(await newestDetail()).toMatchObject({status:'failed',transcript:'Please find my bus stop'});
});

test('a new press releases the active overlay and late work cannot overwrite the new take', async () => {
  const oldOverlay = NativeModules.SpurTranscriptOverlay;
  const overlay = {update:jest.fn(), hide:jest.fn()};
  NativeModules.SpurTranscriptOverlay = overlay;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let complete!: () => void;
  model.mockImplementationOnce(() => new Promise(resolve => { entered(); complete = () => resolve(response('Old result')); }));
  const capture = {source:'phone' as const, transcription:'realtime' as const, overlayId:'old-take'};
  try {
    const running = turn.run('Please find a notebook', new AbortController().signal, capture);
    await started;
    const progress = model.mock.lastCall![0].onProgress!;
    expect(overlay.update.mock.lastCall).toEqual(['old-take','executing','Please find a notebook']);
    press();
    expect(overlay.hide).toHaveBeenCalledWith('old-take');
    await turn.run('AllTrails', new AbortController().signal, {...capture, overlayId:'new-take'});
    progress({progress:'Late tool call…'});
    complete(); await running;
    expect(overlay.update.mock.lastCall).toEqual(['new-take','result','Opened AllTrails.']);
    expect(overlay.update.mock.calls.filter(call => call[0] === 'old-take')).toHaveLength(1);
  } finally { NativeModules.SpurTranscriptOverlay = oldOverlay; }
});

test('a late trace callback cannot create a second session for a finished command', async () => {
  await speak('Please find my bus stop');
  const original = await newestDetail();
  model.mock.lastCall![0].debug!({title:'Late provider callback'});
  expect(await listVoiceCommandSessions()).toHaveLength(1);
  expect(await getVoiceCommandSession(original.id)).toEqual(original);
});

test('the actual wallet question stays visible for its full reply window, then expires once', async () => {
  jest.useFakeTimers();
  const oldOverlay = NativeModules.SpurTranscriptOverlay;
  const overlay = {update:jest.fn(), hide:jest.fn()};
  NativeModules.SpurTranscriptOverlay = overlay;
  try {
    const capture = {source:'ring' as const, transcription:'saved' as const, overlayId:'wallet-question'};
    const question = await turn.run('打开付款码', new AbortController().signal, capture);
    expect(question).toContain('微信还是支付宝');
    expect(overlay.update.mock.lastCall).toEqual(['wallet-question','awaiting_reply',question]);
    expect(overlay.update.mock.calls.filter(call => call[1] === 'result')).toHaveLength(0);
    jest.advanceTimersByTime(44999);
    expect(overlay.hide).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(overlay.hide.mock.calls).toEqual([['wallet-question']]);
    press();
    expect(await speak('取消')).toBeNull();
    expect(overlay.hide).toHaveBeenCalledTimes(1);
  } finally {
    NativeModules.SpurTranscriptOverlay = oldOverlay;
    jest.useRealTimers();
  }
});

test('answering an agent clarification replaces the old bar and preserves the new reply deadline', async () => {
  jest.useFakeTimers();
  const oldOverlay = NativeModules.SpurTranscriptOverlay;
  const overlay = {update:jest.fn(), hide:jest.fn()};
  NativeModules.SpurTranscriptOverlay = overlay;
  const run = (text: string, id: string) => turn.run(text, new AbortController().signal,
    {source:'ring', transcription:'realtime', overlayId:id});
  try {
    model.mockResolvedValueOnce(response('Blue or green?')).mockResolvedValueOnce(response('Large or small?'));
    const first = await run('Please find a notebook', 'first');
    expect(overlay.update.mock.lastCall).toEqual(['first','awaiting_reply',first]);
    jest.advanceTimersByTime(30000);
    press();
    const second = await run('blue','second');
    expect(overlay.hide.mock.calls).toEqual([['first']]);
    expect(overlay.update.mock.lastCall).toEqual(['second','awaiting_reply',second]);
    jest.advanceTimersByTime(15000);
    expect(overlay.hide.mock.calls).toEqual([['first']]);
    press();
    await run('large','third');
    expect(overlay.update.mock.lastCall).toEqual(['third','result','Done']);
    jest.advanceTimersByTime(45000);
    expect(overlay.hide.mock.calls).toEqual([['first'],['second']]);
  } finally {
    NativeModules.SpurTranscriptOverlay = oldOverlay;
    jest.useRealTimers();
  }
});

test('a private handoff ending in a question and a settings review use the normal result bar', async () => {
  const oldOverlay = NativeModules.SpurTranscriptOverlay;
  const overlay = {update:jest.fn(), hide:jest.fn()};
  NativeModules.SpurTranscriptOverlay = overlay;
  try {
    const capture = {source:'phone' as const, transcription:'realtime' as const, overlayId:'handoff'};
    model.mockImplementationOnce(async input => {
      input.debug?.({title:'Continues on the phone', outcome:'handed_off'});
      return response('Did the private page open?');
    });
    const result = await turn.run('Please open the private page', new AbortController().signal, capture);
    expect(overlay.update.mock.lastCall).toEqual(['handoff','result',result]);
    press();
    model.mockResolvedValueOnce(response('Review #A · Notebook / order\nPrivate receipt\nConfirm this action?'));
    const review = await turn.run('Please order the notebook', new AbortController().signal, {...capture, overlayId:'review'});
    expect(review).toContain('Settings');
    expect(overlay.update.mock.lastCall).toEqual(['review','result',review]);
    expect(overlay.update.mock.calls.some(call => call[1] === 'awaiting_reply')).toBe(false);
  } finally { NativeModules.SpurTranscriptOverlay = oldOverlay; }
});
