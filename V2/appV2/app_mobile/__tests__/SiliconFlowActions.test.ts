import { NativeModules, Platform } from 'react-native';
import { runSiliconFlowChat } from '../src/services/siliconFlowChat';
import { mcpAgentTools } from '../src/services/agentMcpTools';
import type { ChatMessage } from '../src/services/chatApi';
import { resolveRingActionReview, useRingActionReview } from '../src/services/agentActionReview';
import { setRingPhoneControlEnabled } from '../src/services/ringPhoneControlSettings';
import type { VoiceCommandDebug } from '../src/services/voiceCommandSessions';

jest.mock('../src/services/agentMcpTools', () => ({ mcpAgentTools: jest.fn() }));

const user = (content: string): ChatMessage => ({role: 'user', content});
const assistant = (content: string): ChatMessage => ({role: 'assistant', content});
const call = (id: string, name: string, args: unknown) => ({
  id, type: 'function', function: {name, arguments: JSON.stringify(args)},
});
function provider(message: object): Response {
  return {ok: true, json: async () => ({choices: [{message: {role: 'assistant', ...message}}]})} as Response;
}
function turn(messages: ChatMessage[], origin: 'ring' | 'composer' = 'composer', debug?: VoiceCommandDebug) {
  return runSiliconFlowChat({apiKey: 'private-test-key', model: 'deepseek-ai/DeepSeek-V4-Pro', requestId: 'id', notes: '', messages,
    signal: new AbortController().signal, allowActions: true, actionOrigin: origin, debug});
}
const originalPhone = NativeModules.SpurPhoneActions;
const originalApps = NativeModules.SpurDevices;
const originalHttp = NativeModules.SpurMcpHttp;
beforeEach(() => {
  jest.replaceProperty(Platform, 'OS', 'android');
  jest.mocked(mcpAgentTools).mockReturnValue([]);
});
afterEach(() => {
  NativeModules.SpurPhoneActions = originalPhone;
  NativeModules.SpurDevices = originalApps;
  NativeModules.SpurMcpHttp = originalHttp;
  jest.restoreAllMocks();
});

test('phone turns finish on native network events with JS frame timers paused', async () => {
  jest.useFakeTimers();
  try {
    const reply = (message: object) => ({status: 200, body: JSON.stringify({choices:[{message:{role:'assistant', ...message}}]})});
    const request = jest.fn()
      .mockResolvedValueOnce(reply({tool_calls:[call('clock', 'current_time', {})]}))
      .mockResolvedValueOnce(reply({content:'Done'}));
    NativeModules.SpurMcpHttp = {request, cancel: jest.fn()};
    const fetch = jest.spyOn(globalThis, 'fetch');
    expect((await turn([user('Spur, check the time')], 'ring')).response).toBe('Done');
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0][1]).toBe('https://api.poe.com/v1/chat/completions');
    expect(fetch).not.toHaveBeenCalled();
  } finally { jest.useRealTimers(); }
});

test('an unfamiliar request drives discovery, opening, observation, editing and verification across model rounds', async () => {
  const phone = {
    openAgentApp: jest.fn(async () => ({session: 'scope', app: 'Testing Tea', foregroundVerified: true})),
    readAgentApp: jest.fn().mockResolvedValueOnce({elements: [{id: 'edit-1', label: '搜索', actions: ['enter_text']},
      {id:'secret-node', label:'Private screen text', actions:['tap']}]})
      .mockResolvedValueOnce({elements: [{label: 'Jasmine selected'}]}),
    actInAgentApp: jest.fn(async () => 'Text entered.'), closeAgentApp: jest.fn(),
  };
  NativeModules.SpurPhoneActions = phone;
  NativeModules.SpurDevices = {launchableAppPackages: async () => ({'Testing Tea': ['org.testing.tea']})};
  const steps = [call('find', 'phone_find_apps', {query: 'Tea'}), call('open', 'phone_open_app', {id:'app-1-1'}),
    call('screen', 'phone_read_screen', {}), call('edit', 'phone_enter_text', {element:'edit-1', text:'jasmine'}),
    call('edit', 'phone_enter_text', {element:'edit-1', text:'jasmine'}), call('verify', 'phone_read_screen', {})];
  const fetch = jest.spyOn(globalThis, 'fetch');
  for (const step of steps) fetch.mockResolvedValueOnce(provider({tool_calls:[step], reasoning_content:'Private provider deliberation'}));
  fetch.mockResolvedValueOnce(provider({content:'Jasmine selected.'}));
  const debug = jest.fn();
  const result = await turn([user('请帮我在测试应用选茉莉茶')], 'ring', debug);
  expect(result.response).toBe('Jasmine selected.');
  expect(phone.actInAgentApp).toHaveBeenCalledTimes(1);
  expect(phone.closeAgentApp).toHaveBeenCalledWith('scope');
  const last = JSON.parse(String(fetch.mock.calls.at(-1)![1]?.body)).messages.at(-1);
  expect(last.content).toContain('Jasmine selected');
  const events = debug.mock.calls.map(([entry]) => entry);
  expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({title:'Model selected', model:'deepseek-ai/DeepSeek-V4-Pro', route:'fixed'}),
    expect.objectContaining({title:'Selected installed app', detail:'org.testing.tea'}),
    expect.objectContaining({title:'Selected control', detail:'Enter text in “搜索”'}),
    expect.objectContaining({title:'phone_enter_text', detail:expect.stringContaining('No action repeated')}),
  ]));
  expect(events.filter(e => /^Model round/.test(e.title))).toHaveLength(7);
  expect(events.filter(e => /^Model round/.test(e.title)).every(e => typeof e.durationMs === 'number')).toBe(true);
  expect(JSON.stringify(events)).not.toMatch(/Testing Tea|private-test-key|private provider deliberation|jasmine|secret-node|private screen text|edit-1/i);
});

test('records the reason for a text-only retry and a terminal request for input', async () => {
  const debug = jest.fn();
  jest.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce({ok:false, status:400, json:async () => ({error:{message:'tools are not supported: private provider message'}})} as Response)
    .mockResolvedValueOnce(provider({content:'Which location?'}));
  await turn([user('Open the route')], 'ring', debug);
  expect(debug).toHaveBeenCalledWith(expect.objectContaining({title:'Model round 1', detail:expect.stringContaining('Retrying as a text-only request')}));
  expect(debug).toHaveBeenCalledWith(expect.objectContaining({title:'Assistant asked a question', outcome:'needs_input'}));
  expect(JSON.stringify(debug.mock.calls)).not.toMatch(/private provider message|Which location/);
});

test('untrusted tool names and private provider errors cannot enter the timeline', async () => {
  const debug = jest.fn();
  jest.mocked(mcpAgentTools).mockReturnValue([{name:'mcp_call_tool', description:'', parameters:{}, run:async () => {
    throw new Error('Private connector URL and secret');
  }}]);
  jest.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(provider({tool_calls:[call('a','private-invented-tool',{})]}))
    .mockResolvedValueOnce(provider({tool_calls:[call('b','mcp_call_tool',{query:'personal search'})]}))
    .mockResolvedValueOnce(provider({content:'I could not finish this action.'}));
  await turn([user('Open the route')], 'ring', debug);
  expect(debug).toHaveBeenCalledWith(expect.objectContaining({title:'mcp_call_tool', detail:'The tool reported an error.'}));
  expect(debug).toHaveBeenCalledWith(expect.objectContaining({outcome:'failed'}));
  expect(JSON.stringify(debug.mock.calls)).not.toMatch(/private-invented-tool|private connector|personal search/i);
});

test.each([
  ['未能找到出行码。', 'failed'],
  ["I couldn't find the transit code.", 'failed'],
  ['已搜索支付宝首页，但未能在首页找到出行码。', 'failed'],
  ['未能找到出行码。请手动打开出行。', 'needs_input'],
  ['Please select the Transit menu manually.', 'needs_input'],
  ['请在支付宝首页点击出行。', 'needs_input'],
  ['Please tap the transit icon to continue.', 'needs_input'],
  ['如果无法找到出行码，可以在首页搜索。', undefined],
  ["If I couldn't find the code, I'd try the menu.", undefined],
  ['The message says “I could not open the card.”', undefined],
  ['I did not say I failed to open it.', undefined],
  ['Opened the requested screen.', undefined],
])('records the report after a successful intermediate search: %s', async (content, outcome) => {
  const debug = jest.fn();
  jest.mocked(mcpAgentTools).mockReturnValue([{name:'mcp_list_tools', description:'', parameters:{},
    run:async () => ({tools:[]})}]);
  jest.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(provider({tool_calls:[call('search','mcp_list_tools',{})]}))
    .mockResolvedValueOnce(provider({content}));
  await turn([user('帮我打开支付宝出行码')], 'ring', debug);
  const outcomes = debug.mock.calls.map(([event]) => event.outcome).filter(Boolean);
  expect(outcomes).toEqual(outcome ? [outcome] : []);
});

test('an exact reviewed MCP operation survives a later reply and cannot run twice', async () => {
  const write = jest.fn(async () => ({content:[{type:'text', text:'Synthetic receipt 321'}]}));
  jest.mocked(mcpAgentTools).mockImplementation(authorize => [{
    name:'mcp_call_tool', description:'test', parameters:{}, async run(args) {
      authorize!('example#1', 'create_order', args);
      return write();
    },
  }]);
  const request = user('帮我预订一杯测试奶茶');
  const fetch = jest.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(provider({tool_calls:[call('order','mcp_call_tool',{drink:'jasmine', total:12})]}));
  const question = await turn([request]);
  expect(question.response).toMatch(/create_order/);
  expect(write).not.toHaveBeenCalled();
  const confirmed = [request, assistant(question.response), user('确认')];
  expect((await turn(confirmed, 'ring')).response).toContain('失效');
  expect((await turn(confirmed)).response).toContain('Synthetic receipt 321');
  expect((await turn(confirmed)).response).toContain('失效');
  expect(write).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('a ring review can be completed in Settings without replaying the recording or model request', async () => {
  await setRingPhoneControlEnabled(true);
  const write = jest.fn(async () => ({content:[{type:'text',text:'Receipt'}]}));
  jest.mocked(mcpAgentTools).mockImplementation(authorize => [{
    name:'mcp_call_tool', description:'test', parameters:{}, async run(args) {
      authorize!('demo#1','post',args);
      return write();
    },
  }]);
  jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(provider({tool_calls:[call('send','mcp_call_tool',{quantity:1})]}));
  await turn([user('Spur, prepare a test order')], 'ring');
  const item = useRingActionReview.getState().item!;
  expect(item.question).toContain('quantity');
  await Promise.all([resolveRingActionReview(item.id, true), resolveRingActionReview(item.id, true)]);
  expect(write).toHaveBeenCalledTimes(1);
  expect(useRingActionReview.getState().result).toContain('Receipt');
});

test.each([['Amap','com.autonavi.minimap'],['WeChat','com.tencent.mm'],['AllTrails','com.alltrails.alltrails']])('%s gives the deciding model a fresh image per round and taps only the frame it saw', async (label,pkg) => {
  const old = Object.getOwnPropertyDescriptor(Platform,'Version');
  Object.defineProperty(Platform,'Version',{configurable:true,value:34});
  try {
    let sequence = 0;
    const phone = {
      openAgentApp: async () => ({session:'scope',app:label,foregroundVerified:true}),
      captureAppWindow: jest.fn(async () => ({frame:'frame'+(++sequence), image:'image'+sequence})),
      tapAppImage: jest.fn(async () => 'Tapped'), closeAgentApp: jest.fn(), readAgentApp: jest.fn(),
    };
    NativeModules.SpurPhoneActions = phone;
    NativeModules.SpurDevices = {launchableAppPackages: async () => ({[label]:[pkg]})};
    const fetch = jest.spyOn(globalThis,'fetch');
    for (const step of [call('find','phone_find_apps',{query:label}),call('open','phone_open_app',{id:'app-1-1'}),
        call('tap','phone_visual_tap',{x:500,y:320})]) fetch.mockResolvedValueOnce(provider({tool_calls:[step]}));
    fetch.mockResolvedValueOnce(provider({content:'Done'}));
    await turn([user('Open '+label)],'ring');
    const bodies = fetch.mock.calls.map(([,options]) => JSON.parse(String(options?.body)));
    expect(bodies[2].messages.at(-1).content[1].image_url.url).toBe('data:image/jpeg;base64,image1');
    expect(bodies[2].tools.map((t:any)=>t.function.name)).not.toContain('phone_read_screen');
    expect(bodies[3].messages.at(-1).content[1].image_url.url).toBe('data:image/jpeg;base64,image2');
    expect(JSON.stringify(bodies[3])).not.toContain('base64,image1');
    expect(phone.tapAppImage).toHaveBeenCalledWith('scope','frame1',500,320);
    expect(phone.readAgentApp).not.toHaveBeenCalled();
  } finally {
    if(old) Object.defineProperty(Platform,'Version',old);
    else Reflect.deleteProperty(Platform,'Version');
  }
});
