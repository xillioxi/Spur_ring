import AsyncStorage from '@react-native-async-storage/async-storage';
import * as sessions from '../src/services/voiceCommandSessions';

const {startVoiceCommandSession:start, appendVoiceCommandEvent:add, finishVoiceCommandSession:finish,
  listVoiceCommandSessions:list, getVoiceCommandSession:get} = sessions;
beforeEach(async () => { await AsyncStorage.clear(); });
afterEach(() => { jest.restoreAllMocks(); });

test('interleaved takes get distinct ordered timelines and terminal commands ignore late callbacks', async () => {
  const changed = jest.fn();
  const unsubscribe = sessions.subscribeVoiceCommandSessions(changed);
  try {
    start({id:'ring-a', transcript:'打开支付宝出行码', startedAt:5});
    start({id:'ring-b', transcript:'Show trails', startedAt:20});
    start({id:'ring-a', transcript:'a duplicate callback cannot rename the command'});
    add('ring-b', {title:'Model selected', route:'Saved workflow', model:'deepseek-ai/DeepSeek-V4-Flash'});
    add('ring-a', {title:'Opened Alipay', durationMs:320});
    finish('ring-b', 'needs_input', 'Which trail?');
    finish('ring-a', 'handed_off', 'Continue on your phone.');
    add('ring-a', {title:'Late event'});
    finish('ring-a', 'failed', 'Late error');
    expect((await list()).map(s => [s.id,s.status])).toEqual([['ring-b','needs_input'],['ring-a','handed_off']]);
    expect(await get('ring-b')).toMatchObject({model:'deepseek-ai/DeepSeek-V4-Flash', route:'Saved workflow',
      events:[{title:'Model selected'}],result:'Which trail?'});
    expect(await get('ring-a')).toMatchObject({transcript:'打开支付宝出行码',events:[{title:'Opened Alipay',durationMs:320}],
      result:'Continue on your phone.'});
    expect(changed.mock.calls.map(args => args[0])).toEqual(['ring-a','ring-b','ring-b','ring-a','ring-b','ring-a']);
  } finally { unsubscribe(); }
});

test('secrets and reasoning are removed from recognized text, timeline and final result before storage', async () => {
  start({id:'redacted',transcript:'Open Settings with API key: sk-syntheticEXAMPLEabcde'});
  add('redacted',{title:'Read response', detail:'Bearer synthetic.token.example <think>hidden inference</think> 终点。'});
  finish('redacted','failed','Error. 密码是supersecret。验证码123456。');
  const saved = await get('redacted');
  expect(saved?.transcript).toContain('Open Settings');
  expect(saved?.events[0].detail).toContain('终点');
  expect(saved?.result).toContain('[redacted]');
  const disk = JSON.stringify(await AsyncStorage.multiGet(await AsyncStorage.getAllKeys()));
  expect(disk).not.toMatch(/syntheticEXAMPLE|synthetic\.token|hidden inference|supersecret|验证码123456/);
});

test('a new JS process shows a stopped process as interrupted without changing finished sessions', async () => {
  const now = jest.spyOn(Date,'now').mockReturnValue(1000);
  start({id:'unfinished',transcript:'Open a route',startedAt:900});
  start({id:'done',transcript:'Open my calendar'});
  now.mockReturnValue(1100);
  add('unfinished',{title:'Opened map'});
  finish('done','completed','Opened calendar');
  const before = await list();
  expect(before.find(s=>s.id === 'unfinished')?.status).toBe('running');
  const items = await AsyncStorage.multiGet(await AsyncStorage.getAllKeys());
  let restart!: typeof sessions;
  let afterRestart!: typeof AsyncStorage;
  jest.isolateModules(() => {
    restart = require('../src/services/voiceCommandSessions');
    const storage = require('@react-native-async-storage/async-storage');
    afterRestart = storage.default ?? storage;
  });
  await afterRestart.multiSet(items.map(([k,v])=>[k,v!]));
  restart.appendVoiceCommandEvent('unfinished',{title:'A stale callback'});
  expect(await restart.getVoiceCommandSession('unfinished')).toMatchObject({status:'interrupted',startedAt:900,
    endedAt:1100,events:[{title:'Opened map'}]});
  expect(await restart.getVoiceCommandSession('done')).toMatchObject({status:'completed',result:'Opened calendar'});
});

test('reading the summary index does not read session histories, and reused slots remove old commands', async () => {
  for (let i=0; i<54; i++) start({id:'command-'+i,transcript:'Open menu '+i,startedAt:i});
  await list();
  const reader = jest.mocked(AsyncStorage.getItem);
  reader.mockClear();
  const values = await list();
  expect(reader).toHaveBeenCalledTimes(1);
  expect(values).toHaveLength(50);
  expect(values[0].id).toBe('command-53');
  expect(values[49].id).toBe('command-4');
  expect(values[0]).not.toHaveProperty('events');
  expect(await get('command-3')).toBeNull();
  const keys = await AsyncStorage.getAllKeys();
  expect(keys).toHaveLength(51);
  const persisted = await AsyncStorage.multiGet(keys);
  expect(persisted.some(([,v]) => JSON.parse(v!).id === 'command-3')).toBe(false);
});

test('oversized text and long timelines stay bounded, with the newest action and terminal result available', async () => {
  start({id:'big',transcript:'a'.repeat(15000)});
  for (let i=0; i<130; i++) add('big',{title:'Step '+i,detail:'x'.repeat(900)});
  finish('big','cancelled','b'.repeat(12000));
  const [index] = await list();
  expect(index.transcript.length).toBeLessThanOrEqual(180);
  const detail = (await get('big'))!;
  expect(detail.transcript.length).toBe(4000);
  expect(detail.result?.length).toBe(4000);
  expect(detail.events.length).toBeLessThan(120);
  expect(detail.events.length + (detail.droppedEvents || 0)).toBe(130);
  expect(detail.events.at(-1)?.title).toBe('Step 129');
});

test('a failed diagnostic write does not reject callers or break future sessions', async () => {
  jest.mocked(AsyncStorage.multiSet).mockRejectedValueOnce(new Error('disk unavailable'));
  expect(start({id:'lost',transcript:'Open settings'})).toBeUndefined();
  add('lost',{title:'Late'});
  start({id:'next',transcript:'Open another app'});
  finish('next','completed','Done');
  expect((await list()).map(s=>s.id)).toEqual(['next']);
  expect(await get('next')).toMatchObject({status:'completed'});
});
