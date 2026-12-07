import React from 'react';
import { Alert, FlatList, Modal, Platform, Text, TextInput } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { PeopleMemory } from '../src/components/PeopleMemory';
import { usePeopleStore } from '../src/memory/peopleStore';

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: 'SafeAreaView', SafeAreaProvider: 'SafeAreaProvider',
}));
jest.setTimeout(20000);

let screen: TestRenderer.ReactTestRenderer;
async function mount() {
  await act(async () => {
    screen = TestRenderer.create(<PeopleMemory notesView={<Text>Saved text notes</Text>} />);
  });
}
function control(label: string, role = 'button'): ReactTestInstance {
  const node = screen.root.findAll(item => item.props.accessibilityLabel === label &&
    item.props.accessibilityRole === role && typeof item.props.onPress === 'function')[0];
  if (!node) throw new Error('Missing ' + label);
  return node;
}
const tap = async (label: string, role?: string) => {
  await act(async () => { control(label, role).props.onPress(); });
};
function input(label: string) {
  return screen.root.findAllByType(TextInput).find(item => item.props.accessibilityLabel === label)!;
}
async function type(label: string, value: string) {
  await act(() => { input(label).props.onChangeText(value); });
}
const peopleList = () => screen.root.findByType(FlatList);
const visible = () => screen.root.findAllByType(Text)
  .flatMap(node => React.Children.toArray(node.props.children))
  .filter(value => typeof value === 'string').join(' ');

beforeEach(async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  await AsyncStorage.clear();
  usePeopleStore.setState({ people: [], ready: false, error: '' });
});
afterEach(async () => {
  await act(() => screen?.unmount());
  jest.restoreAllMocks();
});

test('adds a local person, searches all contact fields, edits, and confirms deletion', async () => {
  await mount();
  expect(visible()).toContain('No people saved yet');
  await tap('Add person');
  expect(control('Save person').props.disabled).toBe(true);
  await type('Name', 'Morgan Chen');
  await type('Phone', '+852 5555 1010');
  await type('Email', 'morgan@example.org');
  await type('Notes', 'Met at the trailhead');
  await tap('Save person');
  expect(visible()).toContain('Morgan Chen saved.');
  for (const query of ['mOrGaN', '5555', 'EXAMPLE', 'TRAILHEAD']) {
    await type('Search people', query);
    expect(peopleList().props.data).toHaveLength(1);
  }
  await type('Search people', 'unrelated');
  expect(visible()).toContain('No matching people');
  await type('Search people', '');
  await tap('Open Morgan Chen');
  expect(input('Notes').props.value).toBe('Met at the trailhead');
  await type('Phone', '');
  await type('Email', '');
  await type('Notes', 'Planning a hike');
  await tap('Save person');
  await tap('Open Morgan Chen');
  expect(input('Notes').props.value).toBe('Planning a hike');
  expect(input('Phone').props.value).toBe('');
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  await tap('Delete person');
  expect(alert.mock.lastCall?.[0]).toBe('Delete Morgan Chen?');
  expect(usePeopleStore.getState().people).toHaveLength(1);
  await act(async () => { alert.mock.lastCall?.[2]?.find(button => button.text === 'Delete')?.onPress?.(); });
  expect(visible()).toContain('Morgan Chen deleted.');
  expect(peopleList().props.data).toHaveLength(0);
});

test('retains the draft after a write fails and allows retry and Android Back', async () => {
  await mount();
  await tap('Add person');
  await type('Name', 'Taylor');
  jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('Storage unavailable'));
  await tap('Save person');
  expect(visible()).toMatch(/Could not save this person/);
  expect(input('Name').props.value).toBe('Taylor');
  expect(usePeopleStore.getState().people).toHaveLength(0);
  await tap('Save person');
  expect(visible()).toContain('Taylor saved.');
  await tap('Open Taylor');
  await type('Name', 'Unsaved');
  await act(() => screen.root.findByType(Modal).props.onRequestClose());
  expect(control('Open Taylor')).toBeDefined();
  expect(usePeopleStore.getState().people[0].name).toBe('Taylor');
});

test('switches between People and the supplied Notes view without showing irrelevant rows', async () => {
  await mount();
  await tap('Notes', 'tab');
  expect(visible()).toContain('Saved text notes');
  expect(screen.root.findAllByType(FlatList)).toHaveLength(0);
  await tap('People', 'tab');
  expect(visible()).not.toContain('Saved text notes');
  expect(peopleList().props.testID).toBe('people-memory-list');
});

test('keeps a large list virtualized and makes load failure retryable', async () => {
  jest.spyOn(AsyncStorage, 'getAllKeys').mockRejectedValueOnce(new Error('Storage unavailable'));
  await mount();
  expect(visible()).toContain('Could not load your saved people');
  expect(control('Add person').props.disabled).toBe(true);
  const retry = screen.root.findAll(item => item.props.children?.props?.children === 'Try again' &&
    typeof item.props.onPress === 'function')[0];
  await act(async () => { retry.props.onPress(); });
  const people = Array.from({ length: 1000 }, (_, i) => ({
    id: String(i), name: 'Person ' + i, phone: '', email: '', notes: '',
  }));
  await act(() => usePeopleStore.setState({ people }));
  expect(peopleList().props.data).toHaveLength(1000);
  expect(control('Open Person 0')).toBeDefined();
  expect(screen.root.findAll(item => item.props.accessibilityLabel === 'Open Person 999')).toHaveLength(0);
  await type('Search people', 'Person 999');
  expect(control('Open Person 999')).toBeDefined();
});
