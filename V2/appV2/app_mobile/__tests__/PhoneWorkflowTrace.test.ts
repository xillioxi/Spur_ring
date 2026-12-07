import { PhoneWorkflowTrace } from '../src/services/phoneWorkflowTrace';
import { phoneWorkflowFingerprints } from '../src/services/phoneWorkflowMemory';
import { phoneAgentTools } from '../src/services/agentPhoneTools';
import { NativeModules, Platform } from 'react-native';

jest.mock('../src/services/phoneWorkflowMemory', () => ({
  phoneWorkflowFingerprints: jest.fn((values: string[]) => Promise.resolve(values.map(value =>
    require('crypto').createHmac('sha256', 'test-device').update(value).digest('hex')))),
  safeWorkflowLabel: (label: string) => label === '出行' ? label : undefined,
}));

const pkg = 'example.wallet';
const task = '帮我打开支付宝 出行码';
const row = (id: string, label: string, actions: string[] = ['tap'], heading = false) =>
  ({id, label, role: 'TextView', actions, heading});
const screen = (elements: ReturnType<typeof row>[], extra = {}) =>
  ({packageName: pkg, truncated: false, reviewOnly: false, elements, ...extra});
const actionMenu = (id = 'first:0') => screen([row(id, '出行'), row('first:1', 'Contact Alice')]);
const arrived = () => screen([row('next:0', '出行码', [], true)]);
const open = (saved?: ConstructorParameters<typeof PhoneWorkflowTrace>[1]) => {
  const trace = new PhoneWorkflowTrace(task, saved);
  trace.open(pkg, '支付宝', true);
  return trace;
};
async function completed() {
  const trace = open();
  await trace.screen(actionMenu());
  await trace.action('first:0', 'tap');
  await trace.screen(arrived());
  return (await trace.result())!;
}

test('learns a requested destination on a fresh heading and resolves the hint with the next run’s own IDs', async () => {
  const {workflow, verified} = await completed();
  expect(verified).toBe(true);
  expect(workflow).toEqual({packageName:pkg, steps:[{action:'tap', label:'出行', selector:expect.stringMatching(/^[a-f0-9]{64}$/)}],
    goal:expect.stringMatching(/^[a-f0-9]{64}$/)});
  expect(JSON.stringify(workflow)).not.toMatch(/Alice|first:|next:|出行码/);
  const replay = open(workflow);
  const current = actionMenu('fresh:8');
  expect(await replay.screen(current)).toEqual({...current, workflowNext:{action:'tap', element:'fresh:8'}});
  await replay.action('fresh:8', 'tap');
  await replay.screen(arrived());
  expect(await replay.result()).toEqual({workflow, verified:true});
  expect(replay.stale).toBe(false);
});

test('an accepted tap, an unchanged screen, and a pre-existing heading do not prove arrival', async () => {
  const trace = open();
  const menu = screen([row('a:0','出行'), row('a:1','出行码', [], true)]);
  await trace.screen(menu);
  await trace.action('a:0','tap');
  expect(await trace.result()).toBeUndefined();
  await trace.screen(menu);
  expect(await trace.result()).toBeUndefined();
  await trace.screen(screen([row('b:0','New options'), row('b:1','出行码', [], true)]));
  expect((await trace.result())?.verified).toBe(false);
});

test('a search result, advertisement or other matching text without a destination heading needs user confirmation', async () => {
  const trace = open();
  await trace.screen(actionMenu());
  await trace.action('first:0','tap');
  await trace.screen(screen([row('b:1','出行码', [])]));
  expect((await trace.result())?.verified).toBe(false);
});

test.each(['tap','handoff'])('private arrival via %s remains explicitly unverified', async action => {
  const trace = open();
  await trace.screen(screen([row('first:0', '出行', [action])]));
  await trace.action('first:0', action);
  if (action === 'tap') trace.privateScreen();
  expect(trace.handedOffPrivately).toBe(true);
  const receipt = await trace.result();
  expect(receipt?.verified).toBe(false);
  expect(receipt?.workflow.steps[0].action).toBe(action);
  const empty = open();
  empty.privateScreen();
  expect(empty.handedOffPrivately).toBe(false);
  expect(await empty.result()).toBeUndefined();
});

test('stale, ambiguous or unsupported actions invalidate the entire trace', async () => {
  const {workflow} = await completed();
  const ambiguous = open(workflow);
  const duplicates = screen([row('a:0','出行'),row('a:1','出行')]);
  expect(await ambiguous.screen(duplicates)).toEqual(duplicates);
  expect(ambiguous.stale).toBe(true);
  await ambiguous.action('a:0','tap');
  await ambiguous.screen(arrived());
  expect(await ambiguous.result()).toBeUndefined();
  const trace = open();
  await trace.screen(actionMenu());
  await trace.action('first:0','tap');
  await trace.screen(screen([row('b:0','Search',['tap','enter_text'])]));
  await trace.action('b:0','enter_text');
  await trace.screen(arrived());
  expect(await trace.result()).toBeUndefined();
});

test('only an observed mismatch invalidates a previous recipe; review and fingerprint failures produce no success', async () => {
  const {workflow} = await completed();
  const unavailable = open(workflow);
  await unavailable.screen(screen([row('a:0','Something else')], {truncated:true}));
  expect(unavailable.stale).toBe(false);
  unavailable.invalidate();
  expect(unavailable.stale).toBe(false);
  const wrong = open(workflow);
  await wrong.screen(screen([row('a:0','Something else')]));
  expect(wrong.stale).toBe(true);
  const review = open();
  await review.screen(actionMenu());
  await review.action('first:0','tap');
  await review.screen(screen([row('b:0','User review')], {reviewOnly:true}));
  expect(await review.result()).toBeUndefined();
  const offline = open();
  await offline.screen(actionMenu());
  (phoneWorkflowFingerprints as jest.Mock).mockRejectedValueOnce(new Error('Unavailable'));
  await expect(offline.action('first:0','tap')).resolves.toBeUndefined();
  await offline.screen(arrived());
  expect(await offline.result()).toBeUndefined();
});

test('unknown labels are reusable only by a local fingerprint and unique observed scrollers retain direction', async () => {
  const trace = open();
  await trace.screen(screen([row('a:1','A private name',['forward'])]));
  await trace.action('a:1','forward');
  await trace.screen(actionMenu());
  await trace.action('first:0','tap');
  await trace.screen(arrived());
  const result = await trace.result();
  expect(result?.workflow.steps.map(step => step.action)).toEqual(['forward','tap']);
  expect(JSON.stringify(result)).not.toContain('A private name');
});

const field = (id: string, label = 'Search') =>
  ({...row(id, label, ['tap','enter_text']), role:'EditText'});

test('a uniquely observed search field can reuse the current command’s exact query without saving its value', async () => {
  const trace = open();
  await trace.screen(screen([field('search:0')]));
  await trace.action('search:0','enter_text','出行码');
  await trace.screen(screen([row('hit:0','出行码', [], true)]));
  expect((await trace.result())?.verified).toBe(false); // Search title could just echo our input.
  await trace.screen(screen([row('hit:1','出行码',['handoff'])]));
  await trace.action('hit:1','handoff');
  const {workflow} = (await trace.result())!;
  expect(workflow.steps.map(step => step.action)).toEqual(['enter_text','handoff']);
  expect(JSON.stringify(workflow)).not.toContain('出行码');
  const replay = open(workflow);
  expect(await replay.screen(screen([field('brand-new:0')]))).toMatchObject({
    workflowNext:{element:'brand-new:0', action:'enter_text', valueFrom:'current user request'},
  });
});

test.each([
  ['search for jasmine tea','Search','oolong'],
  ['search for jasmine tea','Search','mine'],
  ['search for alice','Search contacts','alice'],
  ['send a message to alice','Search','alice'],
  ['search for alice','Compose message','alice'],
  ['search for 9999 8888','Search','9999 8888'],
])('unrelated or private input is never learned (%s, %s, %s)', async (request, hint, typed) => {
  const trace = new PhoneWorkflowTrace(request);
  trace.open(pkg, 'Tea', true);
  await trace.screen(screen([field('s:0', hint)]));
  await trace.action('s:0','enter_text', typed);
  await trace.screen(arrived());
  trace.privateScreen();
  expect(await trace.result()).toBeUndefined();
});

test('production phone tools attach evidence after the bridge accepts a tap and returns a destination', async () => {
  const oldPhone = NativeModules.SpurPhoneActions, oldDirectory = NativeModules.SpurDevices;
  const os = Platform as {OS:string}, oldOs = os.OS;
  const {signal} = new AbortController();
  try {
    os.OS = 'android';
    NativeModules.SpurDevices = {launchableAppPackages: async () => ({支付宝:[pkg]})};
    NativeModules.SpurPhoneActions = {
      openAgentApp: async () => ({session:'test-native-session', app:'支付宝', foregroundVerified:true}),
      readAgentApp: jest.fn().mockResolvedValueOnce(actionMenu()).mockResolvedValueOnce(arrived()),
      actInAgentApp: jest.fn().mockResolvedValue('Accepted'), closeAgentApp: jest.fn(),
    };
    const trace = new PhoneWorkflowTrace(task);
    const tools = Object.fromEntries(phoneAgentTools(trace).map(tool => [tool.name, tool.run]));
    await tools.phone_find_apps({query:'支付宝'},signal);
    await tools.phone_open_app({id:'app-1-1'},signal);
    await tools.phone_read_screen({},signal);
    await tools.phone_tap({element:'first:0'},signal);
    expect(await trace.result()).toBeUndefined();
    await tools.phone_read_screen({},signal);
    expect((await trace.result())?.verified).toBe(true);
  } finally {
    os.OS = oldOs;
    NativeModules.SpurDevices = oldDirectory;
    NativeModules.SpurPhoneActions = oldPhone;
  }
});
