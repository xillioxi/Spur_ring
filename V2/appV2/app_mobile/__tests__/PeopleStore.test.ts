import AsyncStorage from '@react-native-async-storage/async-storage';
import { loadPeople, loadPeopleCount, removePerson, savePerson, usePeopleStore } from '../src/memory/peopleStore';

const draft = (name: string) => ({ name, phone: '', email: '', notes: '' });
const reset = () => usePeopleStore.setState(usePeopleStore.getInitialState(), true);

beforeEach(async () => {
  await AsyncStorage.clear();
  reset();
});

test('saves contact fields, edits by identity, sorts by name and deletes durably', async () => {
  const one = await savePerson({ name: ' Zoe ', phone: ' +852 1234 ', email: ' z@example.com ', notes: 'Met\nat lunch' });
  const other = await savePerson(draft('Alice'));
  expect(usePeopleStore.getState().people.map(item => item.id)).toEqual([other.id, one.id]);
  await savePerson({ ...one, name: 'Aaron' });
  await removePerson(other.id);
  reset();
  await loadPeople();
  expect(usePeopleStore.getState().people).toEqual([
    { id: one.id, name: 'Aaron', phone: '+852 1234', email: 'z@example.com', notes: 'Met\nat lunch' },
  ]);
  await expect(savePerson({ ...other, name: 'Late edit' })).rejects.toThrow(/deleted/);
  await expect(savePerson(draft(' '))).rejects.toThrow(/name/);
});

test('adding while loading retains saved contacts and never treats notes or recordings as people', async () => {
  const older = await savePerson(draft('Existing'));
  await AsyncStorage.setItem('supr-notes-v1', '{"notes":[{"name":"A note"}]}');
  await AsyncStorage.setItem('supr-recordings-v1', '{"files":[{"name":"A recording"}]}');
  const keys = await AsyncStorage.getAllKeys();
  reset();
  let finish!: (keys: readonly string[]) => void;
  jest.mocked(AsyncStorage.getAllKeys).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const hydration = loadPeople();
  const badge = loadPeopleCount();
  const pending = savePerson(draft('New person'));
  expect(loadPeople()).toBe(hydration);
  finish(keys);
  const added = await pending;
  await badge;
  expect(usePeopleStore.getState().count).toBe(2);
  expect(usePeopleStore.getState().people).toEqual([older, added]);
  reset();
  await loadPeople();
  expect(usePeopleStore.getState().people).toEqual([older, added]);
});

test('sidebar counts keys once, while opening Memory fetches contact data in bounded batches', async () => {
  const entries: [string, string][] = Array.from({ length: 123 }, (_, i) => [
    'spur-memory-person-v1/' + i, JSON.stringify({ ...draft('Person ' + i), id: String(i) }),
  ]);
  await AsyncStorage.multiSet([...entries, ['supr-notes-v1', '{}']]);
  const keys = jest.mocked(AsyncStorage.getAllKeys);
  const reads = jest.mocked(AsyncStorage.multiGet);
  keys.mockClear();
  reads.mockClear();
  await Promise.all([loadPeopleCount(), loadPeopleCount()]);
  await loadPeopleCount();
  expect(keys).toHaveBeenCalledTimes(1);
  expect(reads).not.toHaveBeenCalled();
  expect(usePeopleStore.getState()).toMatchObject({ count: 123, ready: false, people: [] });
  await loadPeople();
  expect(reads.mock.calls.map(([batch]) => batch.length)).toEqual([50, 50, 23]);
  expect(usePeopleStore.getState()).toMatchObject({ count: 123, ready: true });
  await removePerson('0');
  await loadPeopleCount();
  expect(usePeopleStore.getState().count).toBe(122);
  expect(keys).toHaveBeenCalledTimes(2);
});

test('a failed count lookup can retry without loading any contact details', async () => {
  jest.mocked(AsyncStorage.getAllKeys).mockRejectedValueOnce(new Error('storage busy'));
  await expect(loadPeopleCount()).rejects.toThrow();
  expect(usePeopleStore.getState().count).toBeUndefined();
  await loadPeopleCount();
  expect(usePeopleStore.getState()).toMatchObject({ count: 0, ready: false });
});

test('concurrent edits use the latest committed list and failed writes leave it intact for retry', async () => {
  const [first, second] = await Promise.all([savePerson(draft('One')), savePerson(draft('Two'))]);
  const before = usePeopleStore.getState().people;
  jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('storage full'));
  await expect(savePerson({ ...first, notes: 'Changed' })).rejects.toThrow(/save/);
  expect(usePeopleStore.getState().people).toBe(before);
  expect(usePeopleStore.getState().error).toMatch(/save/);
  jest.mocked(AsyncStorage.removeItem).mockRejectedValueOnce(new Error('storage busy'));
  await expect(removePerson(second.id)).rejects.toThrow(/delete/);
  expect(usePeopleStore.getState().people).toBe(before);
  await Promise.all([savePerson({ ...first, notes: 'Retried' }), removePerson(second.id)]);
  reset();
  await loadPeople();
  expect(usePeopleStore.getState()).toMatchObject({ people: [{ ...first, notes: 'Retried' }], error: '' });
});

test('failed hydration reports the problem and preserves the existing contact for retry', async () => {
  const one = await savePerson(draft('Initial'));
  reset();
  jest.mocked(AsyncStorage.multiGet).mockRejectedValueOnce(new Error('storage busy'));
  await expect(savePerson(draft('Later'))).rejects.toThrow(/load/);
  expect(usePeopleStore.getState()).toMatchObject({ ready: false, people: [] });
  await loadPeople();
  expect(usePeopleStore.getState()).toMatchObject({ ready: true, people: [one], error: '' });
});
