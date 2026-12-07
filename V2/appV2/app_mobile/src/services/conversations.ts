import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { useNotesStore } from '../notes/useNotesStore';
import { sameRecording } from '../ring/recordingIdentity';
import { displayStatus } from '../ring/displayStatus';
import { useRecordingStore } from '../ring/store/useRecordingStore';
import { runChatTask, type ChatMessage } from './chatApi';
import {
  newCreatorAgentRequestId,
  type CreatorAgentSource,
} from './creatorAgentApi';

type Message = ChatMessage & { links?: CreatorAgentSource[] };
export type Conversation = {
  id: string;
  updated: number;
  messages: Message[];
  recordingUri?: string;
  error?: string;
};
type State = {
  ready: boolean;
  storageError: string;
  active: string | null;
  threads: Record<string, Conversation>;
  pending: Record<string, string | undefined>;
  drafts: Record<string, string>;
};
const prefix = 'spur-conversation-v1/';
const selectionKey = 'spur-selected-conversation-v1';
export const useConversations = create<State>(() => ({
  ready: false,
  storageError: '',
  active: null,
  threads: {},
  pending: {},
  drafts: {},
}));
const state = useConversations.getState;
const update = useConversations.setState;
const controllers = new Map<string, AbortController>();
const writes = new Map<string, string>();
let saving = Promise.resolve();
let loading: Promise<void> | undefined;

export function conversationTitle(thread?: Conversation) {
  return (
    thread?.messages
      .find(message => message.role === 'user')
      ?.content.replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'New chat'
  );
}

// Serialize snapshots so a slow write for an earlier reply cannot undo a switch.
export function saveConversations(): Promise<void> {
  saving = saving
    .then(async () => {
      if (writes.size) {
        const batch = Array.from(writes.entries());
        await AsyncStorage.multiSet(batch);
        for (const [key, value] of batch) {
          if (writes.get(key) === value) writes.delete(key);
        }
      }
      update({ storageError: '' });
    })
    .catch(() => {
      update({
        storageError:
          'Your latest chat changes could not be saved on this phone.',
      });
    });
  return saving;
}

function commit(thread: Conversation, select = false) {
  writes.set(prefix + thread.id, JSON.stringify(thread));
  if (select) writes.set(selectionKey, thread.id);
  update(s => ({
    threads: { ...s.threads, [thread.id]: thread },
    active: select ? thread.id : s.active,
  }));
  void saveConversations();
}

export function selectConversation(id: string | null) {
  if (!state().ready || (id && !state().threads[id])) return;
  writes.set(selectionKey, id || '');
  update({ active: id });
  if (!id) setConversationDraft('');
  void saveConversations();
}

export function setConversationDraft(text: string) {
  update(s => ({ drafts: { ...s.drafts, [s.active || '']: text } }));
}

function validMessages(value: unknown): value is Message[] {
  return (
    Array.isArray(value) &&
    value.every(
      m =>
        m &&
        (m.role === 'assistant' || m.role === 'user') &&
        typeof m.content === 'string',
    )
  );
}

export function loadConversations(): Promise<void> {
  if (state().ready) return Promise.resolve();
  if (loading) return loading;
  loading = (async () => {
    const keys = (await AsyncStorage.getAllKeys()).filter(key =>
      key.startsWith(prefix),
    );
    const entries = await AsyncStorage.multiGet([...keys, selectionKey]);
    const threads: State['threads'] = {};
    let selected: string | null = null;
    for (const [key, raw] of entries) {
      if (key === selectionKey) {
        selected = raw;
        continue;
      }
      if (!raw) continue;
      const thread = JSON.parse(raw);
      if (
        thread?.id !== key.slice(prefix.length) ||
        !validMessages(thread.messages)
      )
        throw new Error('Invalid conversation');
      threads[thread.id] = thread;
    }
    if (!keys.length && selected === null) {
      const legacy = await AsyncStorage.getItem('supr-chat-history');
      const messages: unknown = legacy && JSON.parse(legacy);
      if (validMessages(messages) && messages.length) {
        const thread = { id: 'previous-chat', updated: Date.now(), messages };
        await AsyncStorage.multiSet([
          [prefix + thread.id, JSON.stringify(thread)],
          [selectionKey, thread.id],
        ]);
        threads[thread.id] = thread;
        selected = thread.id;
      }
    }
    update({
      threads,
      active: selected && threads[selected] ? selected : null,
      ready: true,
      storageError: '',
    });
  })()
    .catch(() => {
      update({ storageError: 'Your saved conversations could not be opened.' });
    })
    .finally(() => {
      loading = undefined;
    });
  return loading;
}

function makeConversation(): Conversation {
  return { id: newCreatorAgentRequestId(), updated: Date.now(), messages: [] };
}

export function openRecordingConversation(uri: string) {
  const existing = Object.values(state().threads).find(t =>
    sameRecording(t.recordingUri, uri),
  );
  if (existing) {
    selectConversation(existing.id);
    return;
  }
  const file = useRecordingStore
    .getState()
    .files.find(f => sameRecording(f.uri, uri));
  const thread = makeConversation();
  thread.recordingUri = uri;
  if (file?.transcript && file.aiReplyState === 'done' && file.aiReply) {
    thread.messages = [
      { role: 'user', content: file.transcript },
      { role: 'assistant', content: file.aiReply },
    ];
  }
  commit(thread, true);
}

function recordingContext(uri?: string) {
  if (!uri) return '';
  const note = useNotesStore
    .getState()
    .notes.find(n => sameRecording(n.recordingUri, uri));
  const file = useRecordingStore
    .getState()
    .files.find(f => sameRecording(f.uri, uri));
  return note
    ? [note.title, note.text || file?.transcript].filter(Boolean).join('\n')
    : file?.transcript || '';
}

function setProgress(id: string, progress?: string) {
  update(s => ({ pending: { ...s.pending, [id]: progress } }));
}

export function stopConversation(id: string) {
  const controller = controllers.get(id);
  if (!controller) return;
  controllers.delete(id);
  controller.abort();
  setProgress(id);
  commit({ ...state().threads[id], error: 'Reply stopped.' });
}

// Without text, retry the unanswered last message. Never replay a turn on launch.
export async function sendConversation(text?: string, origin?: 'composer') {
  const { active, threads, ready } = state();
  const content = text?.trim();
  if (
    !ready ||
    (text !== undefined && !content) ||
    (active && controllers.has(active))
  )
    return;
  const thread = active ? threads[active] : makeConversation();
  const messages: Message[] = content
    ? [...thread.messages, { role: 'user', content }]
    : thread.messages;
  if (messages[messages.length - 1]?.role !== 'user') return;
  const id = thread.id;
  const controller = new AbortController();
  controllers.set(id, controller);
  if (content) setConversationDraft('');
  commit({ ...thread, messages, updated: Date.now(), error: undefined }, true);
  setProgress(id, 'Thinking…');
  try {
    const result = await runChatTask(
      messages.map(({ role, content: body }) => ({ role, content: body })),
      recordingContext(thread.recordingUri),
      controller.signal,
      progress => {
        if (controllers.get(id) === controller)
          setProgress(id, displayStatus(progress.progress, 'Thinking…'));
      },
      content ? origin : undefined,
    );
    if (controllers.get(id) !== controller) return;
    const links = [...result.artifacts, ...result.sources].filter(link =>
      /^https?:\/\//i.test(link.url),
    );
    commit({
      ...state().threads[id],
      updated: Date.now(),
      messages: [
        ...messages,
        { role: 'assistant', content: result.response, links },
      ],
    });
  } catch (error) {
    if (controllers.get(id) !== controller) return;
    commit({
      ...state().threads[id],
      error: displayStatus(
        error instanceof Error ? error.message : undefined,
        'Spur could not finish this reply.',
      ),
    });
  } finally {
    if (controllers.get(id) === controller) {
      controllers.delete(id);
      setProgress(id);
    }
  }
}
