import { NativeModules, Platform } from 'react-native';
import { chat, runChatTask, type ChatMessage } from '../src/services/chatApi';
import { runCreatorAgentTask } from '../src/services/creatorAgentApi';
import { getSiliconFlowSettings } from '../src/services/siliconFlowSettings';

jest.mock('../src/services/creatorAgentApi', () => ({
  newCreatorAgentRequestId: () => 'request-id',
  runCreatorAgentTask: jest.fn(),
}));
jest.mock('../src/services/siliconFlowSettings', () => ({
  getSiliconFlowSettings: jest.fn(),
}));

const key = 'unit-test-credential';
const model = 'selected/model';
const history: ChatMessage[] = [
  { role: 'user', content: 'Here is my first question' },
  { role: 'assistant', content: 'Here is my first answer' },
  { role: 'user', content: 'Summarize this attachment' },
];
const platform = Platform as { OS: string };
const originalOS = platform.OS;
const settings = jest.mocked(getSiliconFlowSettings);
const hosted = jest.mocked(runCreatorAgentTask);
let fetchMock: jest.SpiedFunction<typeof fetch>;

function response(body: unknown, status = 200) {
  return { status, ok: status === 200, json: async () => body } as Response;
}
function completion(message: Record<string, unknown>) {
  return response({
    choices: [{ message: { role: 'assistant', ...message } }],
  });
}
function toolCall(name: string, id: string, args = '{}') {
  return { id, type: 'function', function: { name, arguments: args } };
}
function request(index: number) {
  return JSON.parse(String(fetchMock.mock.calls[index][1]?.body));
}
beforeEach(() => {
  jest.clearAllMocks();
  platform.OS = 'android';
  settings.mockResolvedValue({ apiKey: key, model });
  fetchMock = jest.spyOn(globalThis, 'fetch');
});
afterEach(() => {
  platform.OS = originalOS;
  jest.restoreAllMocks();
});

test('only explicit composer commands control apps; notes and automatic chat calls cannot trigger actions', async () => {
  const original = NativeModules.SpurPhoneActions;
  const openApp = jest.fn().mockResolvedValue('Opened WeChat.');
  NativeModules.SpurPhoneActions = { openApp };
  try {
    const messages: ChatMessage[] = [{ role: 'user', content: 'Open WeChat' }];
    const signal = new AbortController().signal;
    const reply = await runChatTask(messages, 'Open Amap', signal, undefined, 'composer');
    expect(reply.response).toBe('Opened WeChat.');
    expect(openApp).toHaveBeenCalledWith('wechat');
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(completion({ content: 'Reply' }));
    await runChatTask(messages, '', signal);
    await runChatTask([{ role: 'user', content: 'Summarize the note' }], 'Open Amap', signal, undefined, 'composer');
    expect(openApp).toHaveBeenCalledTimes(1);
  } finally {
    NativeModules.SpurPhoneActions = original;
  }
});

test('Android chat uses the configured model, conversation and correlated, read-only tool results', async () => {
  const calls = [
    toolCall('read_attached_context', 'note'),
    toolCall('current_time', 'clock'),
  ];
  fetchMock.mockResolvedValueOnce(
    completion({
      content: null,
      tool_calls: calls,
      reasoning_content: 'private inference',
    }),
  );
  fetchMock.mockResolvedValueOnce(
    completion({ content: 'Summary', reasoning_content: 'private conclusion' }),
  );
  const progress = jest.fn();
  const result = await runChatTask(
    history,
    'selected text',
    new AbortController().signal,
    progress,
  );
  expect(result).toEqual({
    requestId: 'request-id',
    response: 'Summary',
    sources: [],
    artifacts: [],
  });
  expect(hosted).not.toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  for (const [url, init] of fetchMock.mock.calls) {
    expect(url).toBe('https://api.poe.com/v1/chat/completions');
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer ' + key });
    expect(init?.body).not.toContain(key);
  }
  const initial = request(0);
  expect(initial.model).toBe(model);
  expect(initial.messages[0].role).toBe('system');
  expect(initial.messages.slice(1)).toEqual(history);
  expect(initial.tools.map((t: any) => t.function.name)).toEqual([
    'current_time',
    'read_attached_context',
  ]);
  const followup = request(1).messages;
  expect(followup.slice(0, initial.messages.length)).toEqual(initial.messages);
  expect(followup.slice(-3, -1)).toEqual([
    {
      role: 'assistant',
      content: null,
      reasoning_content: 'private inference',
      tool_calls: calls,
    },
    {
      role: 'tool',
      tool_call_id: 'note',
      content: JSON.stringify({ text: 'selected text' }),
    },
  ]);
  expect(followup.at(-1)).toMatchObject({
    role: 'tool',
    tool_call_id: 'clock',
  });
  expect(
    Date.parse(JSON.parse(followup.at(-1).content).utcTime),
  ).toBeGreaterThan(0);
  expect(progress).toHaveBeenCalledWith({
    progress: 'Reading the attached text…',
  });
});

test('a model that explicitly rejects tools receives the same turn with the attached reference', async () => {
  fetchMock.mockResolvedValueOnce(
    response({ message: 'This model does not support tool calling.' }, 400),
  );
  fetchMock.mockResolvedValueOnce(completion({ content: '{"reply":"done"}' }));
  const publish = jest.fn();
  const controller = new AbortController();
  await expect(
    chat(history, 'selected text', controller.signal, publish),
  ).resolves.toBe('{"reply":"done"}');
  const fallback = request(1);
  expect(fallback.tools).toBeUndefined();
  expect(fallback.messages.slice(1, -1)).toEqual(history.slice(0, -1));
  expect(JSON.parse(fallback.messages.at(-1).content)).toEqual({
    userMessage: history[2].content,
    attachedReference: 'selected text',
  });
  expect(publish).toHaveBeenCalledTimes(1);
  expect(hosted).not.toHaveBeenCalled();
});

test.each([
  [401, 'tools are not supported', 'API key'],
  [429, key, 'rate limit'],
  [400, 'bad tools schema', 'HTTP 400'],
  [500, key, 'HTTP 500'],
])(
  'HTTP %i failure does not replay the request or expose the provider body',
  async (status, message, expected) => {
    fetchMock.mockResolvedValueOnce(response({ message }, Number(status)));
    await expect(
      chat(history, '', new AbortController().signal),
    ).rejects.toThrow(String(expected));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(hosted).not.toHaveBeenCalled();
  },
);

test('an unknown transport failure never replays the prompt', async () => {
  fetchMock.mockRejectedValueOnce(new Error('network failure'));
  await expect(chat(history, '', new AbortController().signal)).rejects.toThrow(
    'network',
  );
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(hosted).not.toHaveBeenCalled();
});

test('the turn deadline aborts a slow provider request once', async () => {
  jest.useFakeTimers();
  try {
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    );
    const pending = expect(
      chat(history, '', new AbortController().signal),
    ).rejects.toThrow('timed out');
    await jest.advanceTimersByTimeAsync(180000);
    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(hosted).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

test('unknown tools, invalid arguments and absent attachments cannot retrieve other data', async () => {
  const calls = [
    toolCall('web_fetch', 'web'),
    toolCall('current_time', 'badarg', '{"file":"other"}'),
    toolCall('read_attached_context', 'note'),
  ];
  fetchMock.mockResolvedValueOnce(completion({ tool_calls: calls }));
  fetchMock.mockResolvedValueOnce(
    completion({ content: 'I could not read that.' }),
  );
  await chat(history, '', new AbortController().signal);
  expect(request(0).tools).toHaveLength(1);
  for (const message of request(1).messages.slice(-3)) {
    expect(JSON.parse(message.content)).toHaveProperty('error');
  }
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test('repeated tools terminate within the budget and duplicate IDs fail closed', async () => {
  const call = toolCall('current_time', 'clock-id');
  fetchMock.mockResolvedValue(completion({ tool_calls: [call] }));
  await expect(chat(history, '', new AbortController().signal)).rejects.toThrow(
    'tool call limit',
  );
  expect(fetchMock).toHaveBeenCalledTimes(4);
  fetchMock
    .mockClear()
    .mockResolvedValue(completion({ tool_calls: [call, call] }));
  await expect(chat(history, '', new AbortController().signal)).rejects.toThrow(
    'Invalid Poe tool request',
  );
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test('stopping a reply blocks late content and any subsequent requests', async () => {
  const controller = new AbortController();
  fetchMock.mockImplementationOnce(async (_url, init) => {
    controller.abort();
    expect(init?.signal?.aborted).toBe(true);
    return completion({ content: 'too late' });
  });
  const publish = jest.fn();
  await expect(
    chat(history, '', controller.signal, publish),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(publish).not.toHaveBeenCalled();
  await expect(
    chat(history, '', controller.signal, publish),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test('Android with no key retains the hosted route and iOS does not load direct-mode settings', async () => {
  settings.mockResolvedValue({ apiKey: '', model });
  hosted.mockResolvedValue({
    requestId: 'hosted',
    response: 'hosted answer',
    sources: [],
    artifacts: [],
  });
  await expect(chat(history, '', new AbortController().signal)).resolves.toBe(
    'hosted answer',
  );
  platform.OS = 'ios';
  await expect(chat(history, '', new AbortController().signal)).resolves.toBe(
    'hosted answer',
  );
  expect(hosted).toHaveBeenCalledTimes(2);
  expect(settings).toHaveBeenCalledTimes(1);
  expect(fetchMock).not.toHaveBeenCalled();
});
