import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

export type Person = {
  id: string;
  name: string;
  phone: string;
  email: string;
  notes: string;
};

type PeopleState = { people: Person[]; count: number | undefined; ready: boolean; error: string };
export const usePeopleStore = create<PeopleState>(() => ({ people: [], count: undefined, ready: false, error: '' }));

const prefix = 'spur-memory-person-v1/';
const readBatch = 50;
let readingKeys: Promise<string[]> | undefined;
let loading: Promise<void> | undefined;
let writing: Promise<void> = Promise.resolve();
let sequence = 0;

function byName(a: Person, b: Person) {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

function storedPerson(key: string, raw: string): Person {
  const person = JSON.parse(raw);
  if (!person || typeof person.id !== 'string' || !person.id || key !== prefix + person.id ||
      typeof person.name !== 'string' || !person.name.trim() ||
      typeof person.phone !== 'string' || typeof person.email !== 'string' || typeof person.notes !== 'string') {
    throw new Error('Invalid saved contact.');
  }
  return person;
}

function personKeys(): Promise<string[]> {
  if (!readingKeys) {
    readingKeys = AsyncStorage.getAllKeys().then(keys => keys.filter(key => key.startsWith(prefix)))
      .finally(() => { readingKeys = undefined; });
  }
  return readingKeys;
}

export async function loadPeopleCount(): Promise<void> {
  if (usePeopleStore.getState().count !== undefined) return;
  const keys = await personKeys();
  if (usePeopleStore.getState().count === undefined) usePeopleStore.setState({ count: keys.length });
}

export function loadPeople(): Promise<void> {
  if (usePeopleStore.getState().ready) return Promise.resolve();
  if (loading) return loading;
  loading = (async () => {
    const keys = await personKeys();
    const people: Person[] = [];
    for (let offset = 0; offset < keys.length; offset += readBatch) {
      const entries = await AsyncStorage.multiGet(keys.slice(offset, offset + readBatch));
      for (const [key, raw] of entries) {
        if (raw !== null) people.push(storedPerson(key, raw));
      }
    }
    usePeopleStore.setState({ people: people.sort(byName), count: people.length, ready: true, error: '' });
  })().catch(() => {
    const message = 'Could not load your saved people. Try again.';
    usePeopleStore.setState({ error: message });
    throw new Error(message);
  }).finally(() => { loading = undefined; });
  return loading;
}

// Each mutation reads the latest committed list after hydration. Publish only after
// its single contact has been written, so a failed delete or save is safe to retry.
function editPeople<T>(edit: () => Promise<T>): Promise<T> {
  const result = writing.then(loadPeople).then(edit).catch((error: Error) => {
    usePeopleStore.setState({ error: error.message });
    throw error;
  });
  writing = result.then(() => undefined, () => undefined);
  return result;
}

export function savePerson(input: Omit<Person, 'id'> & { id?: string }): Promise<Person> {
  const draft = { ...input, name: input.name.trim(), email: input.email.trim(), phone: input.phone.trim() };
  return editPeople(async () => {
    if (!draft.name) throw new Error('Enter a name for this person.');
    const { people } = usePeopleStore.getState();
    let id = draft.id;
    if (id !== undefined) {
      if (!people.some(person => person.id === id)) throw new Error('This person has already been deleted.');
    } else {
      do {
        id = Date.now().toString(36) + '-' + (sequence++).toString(36);
      } while (people.some(person => person.id === id));
    }
    const person = { ...draft, id };
    try {
      await AsyncStorage.setItem(prefix + id, JSON.stringify(person));
    } catch {
      throw new Error('Could not save this person. Try again.');
    }
    const saved = [...people.filter(item => item.id !== id), person].sort(byName);
    usePeopleStore.setState({ people: saved, count: saved.length, error: '' });
    return person;
  });
}

export function removePerson(id: string): Promise<void> {
  return editPeople(async () => {
    const { people } = usePeopleStore.getState();
    try {
      await AsyncStorage.removeItem(prefix + id);
    } catch {
      throw new Error('Could not delete this person. Try again.');
    }
    const retained = people.filter(person => person.id !== id);
    usePeopleStore.setState({ people: retained, count: retained.length, error: '' });
  });
}
