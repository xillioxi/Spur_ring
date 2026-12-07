import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { identityStore } from './identityStore';

export const DEFAULT_SILICONFLOW_MODEL = 'gemini-4-hydrogen';
const KEY_SCOPE = 'spur-poe-chat-api-key-v1';
const MODEL_KEY = 'spur-poe-chat-model-v1';
const PHONE_ROUTING_KEY = 'spur-poe-phone-routing-v1';
export type PhoneModelRouting = 'adaptive' | 'fixed';
const MODELS_URL =
  'https://api.poe.com/v1/models';

function normalizeKey(input: string) {
  const key = input.trim();
  if (/[^!-~]/.test(key))
    throw new Error('The API key contains invalid characters.');
  return key;
}

export async function getSiliconFlowSettings(): Promise<{
  apiKey: string;
  model: string;
}> {
  const store = identityStore();
  const [savedKey, savedModel] = await Promise.all([
    store.read(KEY_SCOPE),
    AsyncStorage.getItem(MODEL_KEY),
  ]);
  // A stored empty string is the user's explicit opt-out from the bundled key.
  const apiKey =
    savedKey ??
    (Platform.OS === 'android' ? await store.poeTestKey?.() : '');
  return {
    apiKey: apiKey?.trim() || '',
    model: savedModel?.trim() || DEFAULT_SILICONFLOW_MODEL,
  };
}

export async function saveSiliconFlowKey(input: string): Promise<void> {
  const key = normalizeKey(input);
  if (!(await identityStore().write(KEY_SCOPE, key))) {
    throw new Error('Could not save the Poe API key on this device.');
  }
}

export async function saveSiliconFlowModel(input: string): Promise<void> {
  const model = input.trim();
  if (!model) throw new Error('Select a Poe chat model.');
  await AsyncStorage.multiSet([[MODEL_KEY, model], [PHONE_ROUTING_KEY, 'fixed']]);
}

export async function getPhoneModelRouting(): Promise<PhoneModelRouting> {
  const [[, routing], [, previousModel]] = await AsyncStorage.multiGet([PHONE_ROUTING_KEY, MODEL_KEY]);
  if (routing === 'adaptive' || routing === 'fixed') return routing;
  // Older versions had one model for chat and ring tasks. Preserve a previous custom choice.
  return previousModel?.trim() && previousModel.trim() !== DEFAULT_SILICONFLOW_MODEL ? 'fixed' : 'adaptive';
}

export async function savePhoneModelRouting(routing: PhoneModelRouting): Promise<void> {
  await AsyncStorage.setItem(PHONE_ROUTING_KEY, routing);
}

function cancelled() {
  return Object.assign(new Error('Model list request cancelled.'), {
    name: 'AbortError',
  });
}

export async function listSiliconFlowModels(
  input: string,
  signal?: AbortSignal,
): Promise<string[]> {
  if (signal?.aborted) throw cancelled();
  const key = normalizeKey(input);
  if (!key) throw new Error('Enter a Poe API key to load chat models.');

  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort);
  const timeout = setTimeout(abort, 20_000);
  try {
    const response = await fetch(MODELS_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}` },
      signal: controller.signal,
    }).catch(() => {
      throw new Error(
        'Could not reach Poe. Check your connection and try again.',
      );
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        `Poe rejected this key (HTTP ${response.status}). Check the key and its permissions.`,
      );
    }
    if (!response.ok) {
      throw new Error(
        `Could not load Poe chat models (HTTP ${response.status}).`,
      );
    }
    const body = await response.json().catch(() => null);
    if (!Array.isArray(body?.data))
      throw new Error('Poe returned an invalid model list.');
    const ids = new Set<string>();
    for (const item of body.data) {
      if (typeof item?.id !== 'string' || !item.id.trim()) {
        throw new Error('Poe returned an invalid model ID.');
      }
      ids.add(item.id.trim());
    }
    return [...ids];
  } catch (error) {
    if (signal?.aborted) throw cancelled();
    if (controller.signal.aborted)
      throw new Error(
        'Poe timed out while loading chat models. Try again.',
      );
    throw error;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}
