import {createHmac} from 'node:crypto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {NativeModules, Platform} from 'react-native';
import {runChatTask} from '../src/services/chatApi';
import {confirmLastPhoneWorkflow, getLastPhoneRoutingResult, lookupPhoneWorkflow} from '../src/services/phoneWorkflowMemory';
import {saveSiliconFlowModel} from '../src/services/siliconFlowSettings';
import {setRingPhoneControlEnabled} from '../src/services/ringPhoneControlSettings';
import {RingAssistantTurn} from '../src/services/ringAssistant';
import {runSiliconFlowChat} from '../src/services/siliconFlowChat';

const hydrogen = 'gemini-4-hydrogen';
const atlas = 'org.example.atlas';
const alipay = 'com.eg.android.AlipayGphone';
const nativeNames = ['SpurIdentity', 'SpurPhoneActions', 'SpurDevices', 'SpurMcpHttp'];
const originals = Object.fromEntries(nativeNames.map(key => [key, NativeModules[key]]));
const send = jest.fn();
const act = jest.fn(async () => 'Android accepted the action.');
const read = jest.fn();
let turn: RingAssistantTurn | undefined;

function message(value: object) {
  return {status:200, body:JSON.stringify({choices:[{message:{role:'assistant', ...value}}]})};
}
function tool(name: string, args: object = {}) {
  send.mockResolvedValueOnce(message({tool_calls:[{type:'function', id:'call-' + (++callId),
    function:{name, arguments:JSON.stringify(args)}}]}));
}
let callId = 0;
function steps(id: string, {label='Atlas', handoff=false, finish='Opened Trails.'} = {}) {
  tool('phone_find_apps', {query:label});
  tool('phone_open_app', {id:'app-1-1'});
  tool('phone_read_screen');
  tool(handoff ? 'phone_handoff' : 'phone_tap', {element:id});
  if (!handoff) tool('phone_read_screen');
  send.mockResolvedValueOnce(message({content:finish}));
}
function screen(pkg: string, id: string, label: string, action?: string) {
  return {packageName:pkg, truncated:false, reviewOnly:false, elements:[{
    id, label, role:action ? 'Button' : 'TextView', actions:action ? [action] : [], heading:!action,
  }]};
}
function speak(text: string) {
  turn = new RingAssistantTurn(Date.now());
  return turn.run(text, new AbortController().signal);
}
function type(text: string) {
  return runChatTask([{role:'user',content:text}], '', new AbortController().signal, undefined, 'composer');
}
function requests() {
  return send.mock.calls.map(args => JSON.parse(args[4]) as {
    model:string; messages:{role:string; content:string}[]; tools:{function:{name:string}}[];
  });
}
beforeEach(async () => {
  jest.replaceProperty(Platform,'OS','android');
  await AsyncStorage.clear();
  await setRingPhoneControlEnabled(true);
  callId = 0;
  send.mockReset().mockRejectedValue(new Error('Unexpected request in offline fixture'));
  read.mockReset(); act.mockClear();
  NativeModules.SpurIdentity = {
    read:async () => 'test-key', write:async () => true,
    phoneWorkflowFingerprints:async (v:string[]) => v.map(s => createHmac('sha256','unit-key').update(s).digest('hex')),
  };
  NativeModules.SpurMcpHttp = {request:send, cancel:jest.fn()};
  NativeModules.SpurPhoneActions = {
    openInstalledApp:jest.fn(), showPaymentCode:jest.fn(), openAgentApp: async (pkg:string, label:string) =>
      ({session:'test-session',app:label,foregroundVerified:!!pkg}),
    readAgentApp:read, actInAgentApp:act, closeAgentApp:jest.fn(),
  };
  NativeModules.SpurDevices = {launchableAppPackages:async () => ({Atlas:[atlas], 支付宝:[alipay]})};
});
afterEach(() => { turn?.cancel(); Object.assign(NativeModules, originals); jest.restoreAllMocks(); });

test('Hydrogen learns from real tool receipts; Hydrogen receives the route and a fresh control ID on a repeat', async () => {
  const task = 'Open Atlas Trails';
  read.mockResolvedValueOnce(screen(atlas,'old-button','Explore','tap')).mockResolvedValueOnce(screen(atlas,'old-title','Trails'));
  steps('old-button');
  expect(await speak(task)).toBe('Opened Trails.');
  expect(new Set(requests().map(r=>r.model))).toEqual(new Set([hydrogen]));
  expect(await getLastPhoneRoutingResult()).toMatchObject({route:'new',outcome:'saved'});
  expect(await lookupPhoneWorkflow(task)).toMatchObject({packageName:atlas,steps:[{action:'tap'}]});

  send.mockClear();
  read.mockResolvedValueOnce(screen(atlas,'fresh-button','Explore','tap')).mockResolvedValueOnce(screen(atlas,'fresh-title','Trails'));
  steps('fresh-button');
  expect((await type(task)).response).toBe('Opened Trails.');
  const history = requests();
  expect(new Set(history.map(r=>r.model))).toEqual(new Set([hydrogen]));
  expect(JSON.stringify(history[0].messages)).toContain('savedPhoneWorkflow');
  expect(JSON.stringify(history)).not.toContain('old-button');
  const observed = history[3].messages.at(-1)!;
  expect(JSON.parse(observed.content).workflowNext).toEqual({action:'tap',element:'fresh-button'});
  expect(await getLastPhoneRoutingResult()).toMatchObject({route:'repeat',outcome:'verified'});

  // A network outage preserves the proven workflow.
  send.mockRejectedValueOnce(new Error('Simulated outage'));
  await expect(type(task)).rejects.toThrow(/network|reach/i);
  expect(await lookupPhoneWorkflow(task)).not.toBeNull();
  expect(await getLastPhoneRoutingResult()).toMatchObject({route:'repeat',outcome:'failed'});
  // The app changed. Record a mismatch without replaying a completed interaction.
  read.mockResolvedValueOnce(screen(atlas,'different','Other menu','tap'));
  tool('phone_find_apps',{query:'Atlas'}); tool('phone_open_app',{id:'app-1-1'}); tool('phone_read_screen');
  send.mockResolvedValueOnce(message({content:'The saved control is no longer on this screen.'}));
  await type(task);
  expect(act).toHaveBeenCalledTimes(2);
  expect(await lookupPhoneWorkflow(task)).toBeNull();
  expect(await getLastPhoneRoutingResult()).toMatchObject({route:'repeat',outcome:'invalidated'});
  send.mockResolvedValueOnce(message({content:'Done.'}));
  await type(task);
  expect(requests().at(-1)?.model).toBe(hydrogen);
  expect(await lookupPhoneWorkflow(task)).toBeNull();
});

test('a private transit handoff needs feedback before a later equivalent request can reuse the workflow', async () => {
  const first = '帮我打开支付宝 出行码';
  read.mockResolvedValueOnce(screen(alipay,'press1','出行码','handoff'));
  steps('press1',{label:'支付宝',handoff:true,finish:'已交还控制，请确认是否打开？'});
  expect(await speak(first)).toContain('Worked');
  expect(requests()[0].tools.map(t=>t.function.name)).not.toContain('phone_show_payment_code');
  expect(await lookupPhoneWorkflow(first)).toBeNull();
  const pending = (await getLastPhoneRoutingResult())!;
  expect(pending).toMatchObject({model:hydrogen,outcome:'needs_confirmation'});
  expect(await confirmLastPhoneWorkflow(pending.at,true)).toBe(true);

  read.mockResolvedValueOnce(screen(alipay,'press2','出行码','handoff'));
  steps('press2',{label:'支付宝',handoff:true,finish:'已交还控制。'});
  await speak('打开支付宝的乘车码');
  expect(requests().at(-1)?.model).toBe(hydrogen);
  const retry = (await getLastPhoneRoutingResult())!;
  expect(await confirmLastPhoneWorkflow(retry.at,false)).toBe(true);
  expect(await lookupPhoneWorkflow(first)).toBeNull();
});

test('ring debug sessions distinguish first-time and learned routes and observed private handoff', async () => {
  const task = '帮我打开支付宝 出行码';
  const debug = jest.fn();
  const run = () => runSiliconFlowChat({messages:[{role:'user',content:task}], apiKey:'test', model:hydrogen,
    notes:'', requestId:'test', actionOrigin:'ring', allowActions:true, phoneRouting:'adaptive',
    signal:new AbortController().signal, debug});
  read.mockResolvedValueOnce(screen(alipay, 'private-control-1', '出行', 'handoff'));
  steps('private-control-1', {label:'支付宝',handoff:true,finish:'已交还控制，请确认是否打开？'});
  await run();
  expect(debug).toHaveBeenCalledWith(expect.objectContaining({title:'Model selected', model:hydrogen, route:'new'}));
  expect(debug).toHaveBeenCalledWith(expect.objectContaining({title:'Selected control', detail:'Hand off at “出行”'}));
  expect(debug).toHaveBeenCalledWith(expect.objectContaining({title:'Workflow awaits confirmation'}));
  expect(debug.mock.calls.flat().filter(e => e.outcome).map(e => e.outcome)).toEqual(['handed_off']);
  await confirmLastPhoneWorkflow((await getLastPhoneRoutingResult())!.at, true);
  debug.mockClear();
  read.mockResolvedValueOnce(screen(alipay, 'private-control-2', '出行', 'handoff'));
  steps('private-control-2', {label:'支付宝',handoff:true,finish:'已交还控制。'});
  await run();
  expect(debug).toHaveBeenCalledWith(expect.objectContaining({title:'Model selected', model:hydrogen, route:'repeat'}));
  expect(debug).toHaveBeenCalledWith(expect.objectContaining({title:'Screen inspected', detail:expect.stringContaining('next saved step matched')}));
  expect(JSON.stringify(debug.mock.calls)).not.toContain('private-control');
});

test('text-only claims never teach a workflow and a manual choice takes precedence on phone tasks', async () => {
  for (const text of ['Open Atlas Trails','Open Atlas Trails']) {
    send.mockResolvedValueOnce(message({content:'I opened Trails.'}));
    await type(text);
  }
  expect(requests().map(r=>r.model)).toEqual([hydrogen,hydrogen]);
  expect(await getLastPhoneRoutingResult()).toMatchObject({outcome:'unverified'});
  await saveSiliconFlowModel('zai-org/GLM-5.3');
  send.mockResolvedValueOnce(message({content:'Done.'}));
  await type('Open Atlas Trails');
  expect(requests().at(-1)?.model).toBe('zai-org/GLM-5.3');
  expect(await getLastPhoneRoutingResult()).toMatchObject({route:'fixed'});
});
