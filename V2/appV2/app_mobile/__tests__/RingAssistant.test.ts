import { DeviceEventEmitter, Platform } from 'react-native';
import { RingAssistantTurn } from '../src/services/ringAssistant';
import { runChatTask } from '../src/services/chatApi';
import { runPhoneCommand } from '../src/services/phoneCommands';
import { getPhoneModelRouting, getSiliconFlowSettings } from '../src/services/siliconFlowSettings';
import { runSiliconFlowChat } from '../src/services/siliconFlowChat';
import { runCreatorAgentTask } from '../src/services/creatorAgentApi';
import { setAssistantOnEveryPress, setRingPhoneControlEnabled } from '../src/services/ringPhoneControlSettings';
import { useRingStore } from '../src/ring/store/useRingStore';

jest.mock('../src/services/phoneCommands');
jest.mock('../src/services/siliconFlowSettings');
jest.mock('../src/services/siliconFlowChat');
jest.mock('../src/services/creatorAgentApi', () => ({
  newCreatorAgentRequestId: () => 'request', runCreatorAgentTask: jest.fn(),
}));

const model = jest.mocked(runSiliconFlowChat);
const result = (response: string) => ({response, requestId: 'request', sources: [], artifacts: []});
let turn: RingAssistantTurn;
const press = () => { turn = new RingAssistantTurn(Date.now()); };
const speak = (text: string) => turn.run(text, new AbortController().signal);
beforeEach(async () => {
  jest.useFakeTimers();
  jest.replaceProperty(Platform, 'OS', 'android');
  jest.mocked(runPhoneCommand).mockReset().mockResolvedValue(null);
  model.mockReset().mockResolvedValue(result('Done'));
  jest.mocked(getSiliconFlowSettings).mockResolvedValue({apiKey: 'test', model: 'selected'});
  jest.mocked(getPhoneModelRouting).mockResolvedValue('fixed');
  await setAssistantOnEveryPress(false);
  await setRingPhoneControlEnabled(true);
  press();
});
afterEach(() => { turn.cancel(); jest.useRealTimers(); jest.restoreAllMocks(); jest.clearAllMocks(); });

test('an overlay tap cancels only the command owning that window', async () => {
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  let active!: AbortSignal;
  jest.mocked(runPhoneCommand).mockImplementationOnce((_text, signal) => {
    active = signal!;
    entered();
    return new Promise(resolve => active.addEventListener('abort', () => resolve(null)));
  });
  const running = turn.run('帮我导航到太湖', new AbortController().signal,
    {source:'ring', transcription:'realtime', overlayId:'current'});
  await ready;
  DeviceEventEmitter.emit('SpurCommandDismissed', 'old');
  expect(active.aborted).toBe(false);
  DeviceEventEmitter.emit('SpurCommandDismissed', 'current');
  await expect(running).resolves.toBeNull();
  expect(active.aborted).toBe(true);
  expect(model).not.toHaveBeenCalled();
});

test.each(['帮我导航到苏州', '帮我叫一杯奶茶', 'Spur，明天要带什么？', 'Please find a train'])(
  'a direct request supplies only its final text to the selected model: %s', async text => {
    expect(await speak(text)).toBe('Done');
    expect(model).toHaveBeenCalledWith(expect.objectContaining({
      actionOrigin: 'ring', allowActions: true, notes: '', messages: [{role: 'user', content: text}],
    }));
    expect(await speak(text)).toBeNull();
    expect(model).toHaveBeenCalledTimes(1);
  });

test.each(['我打算去苏州。', '今天开会讨论奶茶', '他说：“帮我导航到苏州”。',
  '“帮我叫一杯奶茶”', '帮我叫一杯奶茶，是他说的', 'My note says please order a tea'])(
  'ordinary or quoted speech stays out of the model: %s', async text => {
    expect(await speak(text)).toBeNull();
    expect(model).not.toHaveBeenCalled();
  });

test('a direct local command runs once without sending it to a model', async () => {
  jest.mocked(runPhoneCommand).mockResolvedValue('Opened WeChat.');
  expect(await speak('打开微信')).toBe('Opened WeChat.');
  expect(await speak('打开微信')).toBeNull();
  expect(model).not.toHaveBeenCalled();
});

test.each(['帮我打开登机牌', '把离线地图打开吧', 'Show my boarding pass', 'Pull up my next meeting'])(
  'a request can name a feature without naming an app: %s', async text => {
    expect(await speak(text)).toBe('Done');
    expect(model.mock.lastCall?.[0].messages).toEqual([{role:'user', content:text}]);
  });

test('assistant on every press accepts an unprefixed goal and a free-form answer', async () => {
  await setAssistantOnEveryPress(true);
  press();
  model.mockResolvedValueOnce(result('从哪里出发？'));
  expect(await speak('苏州最快的路线')).toBe('从哪里出发？');
  press();
  expect(await speak('上海虹桥')).toBe('Done');
  expect(model.mock.lastCall?.[0].messages.map(m => m.content)).toEqual(['苏州最快的路线', '从哪里出发？', '上海虹桥']);
  await setRingPhoneControlEnabled(false);
  press();
  expect(await speak('AllTrails')).toBeNull();
  expect(runPhoneCommand).toHaveBeenCalledTimes(1);
});

test('a composer reply naming an app goes back to the pending question', async () => {
  const messages: Parameters<typeof runChatTask>[0] = [
    {role:'user', content:'打开付款码'}, {role:'assistant', content:'用微信还是支付宝？'}, {role:'user', content:'微信'},
  ];
  await runChatTask(messages, '', new AbortController().signal, undefined, 'composer');
  expect(runPhoneCommand).not.toHaveBeenCalled();
  expect(model.mock.lastCall?.[0].messages).toEqual(messages);
});

test('a clarification or confirmation retains verbatim messages only for the next matching reply', async () => {
  const request = '帮我叫一杯奶茶';
  const question = '你想要乌龙还是茉莉？';
  const confirm = '茉莉奶茶一杯，18 元。确认下单？';
  model.mockResolvedValueOnce(result(question)).mockResolvedValueOnce(result(confirm));
  expect(await speak(request)).toContain(question);
  press();
  expect(await speak('茉莉')).toContain(confirm);
  press();
  expect(await speak('确认下单')).toBe('Done');
  expect(model.mock.lastCall?.[0].messages).toEqual([
    {role:'user', content:request}, {role:'assistant', content:question},
    {role:'user', content:'茉莉'}, {role:'assistant', content:confirm}, {role:'user', content:'确认下单'},
  ]);
  press();
  expect(await speak('确认下单')).toBeNull();
});

test('open-ended answers need an intentional reply, and unrelated or expired speech does not continue', async () => {
  model.mockResolvedValue(result('目的地是哪里？'));
  await speak('帮我导航到苏州');
  press(); await speak('回答：苏州火车站');
  expect(model.mock.lastCall?.[0].messages).toHaveLength(3);
  press(); expect(await speak('下午要开会')).toBeNull();
  press(); expect(await speak('回答：公司')).toBeNull();
  press(); await speak('带我去苏州');
  jest.advanceTimersByTime(46000);
  press(); expect(await speak('回答：苏州站')).toBeNull();
});

test.each([
  ['帮我叫一杯奶茶', '待确认 #A · Tea Shop / order\n{"total":18}\n是否执行这项操作？', '打开 Spur 设置 → Ring phone commands，核对详情后确认或取消。'],
  ['Please order tea', 'Review #A · Tea Shop / order\n{"total":18}\nExecute this action?', 'Open Spur Settings → Ring phone commands to review, confirm, or cancel.'],
])('a structured review for %s directs the user to confirm or cancel in settings', async (request, review, instruction) => {
  model.mockResolvedValueOnce(result(review));
  expect(await speak(request)).toBe(instruction);
  press();
  expect(await speak('确认下单')).toBeNull();
  expect(model).toHaveBeenCalledTimes(1);
});

test.each(['disable', 'disconnect', 'new press'] as const)('an in-flight request is aborted on %s', async change => {
  let started!: () => void;
  const awaiting = new Promise<void>(resolve => { started = resolve; });
  model.mockImplementationOnce(async input => {
    started();
    await new Promise<void>(resolve => input.signal.addEventListener('abort', () => resolve(), {once:true}));
    return result('Wrong old result');
  });
  const running = speak('帮我导航到苏州');
  await awaiting;
  if (change === 'disable') await setRingPhoneControlEnabled(false);
  if (change === 'disconnect') useRingStore.setState({status:'disconnected'});
  if (change === 'new press') press();
  expect(await running).toBeNull();
});

test('ring model requests require Poe; typed and automatic messages have separate action permissions', async () => {
  const messages = [{role:'user' as const, content:'帮我叫一杯奶茶'}];
  const signal = new AbortController().signal;
  await runChatTask(messages, '', signal, undefined, 'composer');
  expect(model.mock.lastCall?.[0]).toMatchObject({allowActions:true, actionOrigin:'composer'});
  await runChatTask(messages, '', signal);
  expect(model.mock.lastCall?.[0].allowActions).toBe(false);
  jest.mocked(getSiliconFlowSettings).mockResolvedValue({apiKey:'', model:'selected'});
  await expect(speak(messages[0].content)).rejects.toThrow(/Poe/);
  expect(runCreatorAgentTask).not.toHaveBeenCalled();
});
