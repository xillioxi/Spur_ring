import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  loadConversations,
  openRecordingConversation,
  saveConversations,
  selectConversation,
  sendConversation,
  stopConversation,
  useConversations,
} from '../src/services/conversations';
import { runChatTask } from '../src/services/chatApi';
import { useRecordingStore } from '../src/ring/store/useRecordingStore';

jest.mock('../src/services/chatApi', () => ({ runChatTask: jest.fn() }));
const run = runChatTask as jest.Mock;
const state = useConversations.getState;
const answer = (response: string) => ({ response, sources: [], artifacts: [] });
beforeEach(async () => {
  await saveConversations();
  await AsyncStorage.clear();
  useConversations.setState(useConversations.getInitialState(), true);
  run.mockReset().mockResolvedValue(answer('Done'));
});

test('upgrading imports the last chat once, restores the selection and preserves separate histories', async () => {
  const legacy = [
    { role: 'user', content: 'Old question' },
    { role: 'assistant', content: 'Old answer' },
  ];
  await AsyncStorage.setItem('supr-chat-history', JSON.stringify(legacy));
  await loadConversations();
  const old = state().active!;
  selectConversation(null);
  await sendConversation('Another question');
  const newer = state().active!;
  await saveConversations();
  useConversations.setState(useConversations.getInitialState(), true);
  await loadConversations();
  expect(state().active).toBe(newer);
  expect(Object.keys(state().threads)).toHaveLength(2);
  expect(state().threads[old].messages).toEqual(legacy);
  expect(state().threads[newer].messages[0].content).toBe('Another question');
  expect(run).toHaveBeenCalledTimes(1);
});

test('a delayed reply belongs to its originating thread after the user starts another', async () => {
  await loadConversations();
  let finish!: (reply: ReturnType<typeof answer>) => void;
  run.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve;
      }),
  );
  const pending = sendConversation('First question');
  const first = state().active!;
  selectConversation(null);
  await sendConversation('Second question');
  const second = state().active!;
  finish(answer('First answer'));
  await pending;
  expect(state().active).toBe(second);
  expect(state().threads[second].messages.map(m => m.content)).toEqual([
    'Second question',
    'Done',
  ]);
  expect(state().threads[first].messages.map(m => m.content)).toEqual([
    'First question',
    'First answer',
  ]);
});

test('stopping then retrying ignores the stale reply and sends the question once in history', async () => {
  await loadConversations();
  let finish!: (reply: ReturnType<typeof answer>) => void;
  run.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve;
      }),
  );
  const pending = sendConversation('Retry me');
  const id = state().active!;
  stopConversation(id);
  expect(run.mock.calls[0][2].aborted).toBe(true);
  await sendConversation();
  finish(answer('Late result'));
  await pending;
  expect(run.mock.calls[1][0]).toEqual([{ role: 'user', content: 'Retry me' }]);
  expect(state().threads[id].messages.map(m => m.content)).toEqual([
    'Retry me',
    'Done',
  ]);
});

test('continuing a ring recording reopens its thread and includes only its transcript', async () => {
  await loadConversations();
  const file = {
    uri: 'file:///a.ogg',
    name: 'a.ogg',
    size: 4,
    timestamp: 1,
    transcript: 'Recording A',
    aiReply: 'Earlier answer',
    aiReplyState: 'done' as const,
  };
  useRecordingStore.setState({
    files: [file, { ...file, uri: 'file:///b.ogg', transcript: 'Private B' }],
  });
  openRecordingConversation(file.uri);
  const id = state().active!;
  await sendConversation('Continue');
  expect(run.mock.calls[0][1]).toBe('Recording A');
  expect(
    run.mock.calls[0][0].map((m: { content: string }) => m.content),
  ).toEqual(['Recording A', 'Earlier answer', 'Continue']);
  selectConversation(null);
  openRecordingConversation(file.uri);
  expect(state().active).toBe(id);
  expect(Object.keys(state().threads)).toHaveLength(1);
});
