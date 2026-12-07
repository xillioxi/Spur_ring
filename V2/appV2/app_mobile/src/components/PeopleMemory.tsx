import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, FlatList, Keyboard, KeyboardAvoidingView, Modal,
  Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View,
} from 'react-native';
import { initialWindowMetrics, SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { loadPeople, removePerson, savePerson, usePeopleStore, type Person } from '../memory/peopleStore';
import { Icon } from './Icon';

type Draft = Omit<Person, 'id'> & { id?: string };
const emptyDraft: Draft = { name: '', phone: '', email: '', notes: '' };
const fields = ['name', 'phone', 'email', 'notes'] as const;
const fieldLabels = { name: 'Name', phone: 'Phone', email: 'Email', notes: 'Notes' };
const personKey = (person: Person) => person.id;

function PersonEditor({ initial, onCancel, onComplete }: {
  initial: Draft;
  onCancel: () => void;
  onComplete: (message: string) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const saving = useRef(false);
  const finish = async (deleting: boolean) => {
    if (saving.current) return;
    saving.current = true;
    setWorking(true);
    setError('');
    try {
      if (deleting && initial.id) {
        await removePerson(initial.id);
        onComplete(`${initial.name} deleted.`);
      } else {
        const person = await savePerson(draft);
        onComplete(`${person.name} saved.`);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not update this person. Try again.');
    } finally {
      saving.current = false;
      setWorking(false);
    }
  };
  function cancel() {
    if (!saving.current) onCancel();
  }
  function confirmDelete() {
    if (saving.current || !initial.id) return;
    Alert.alert(`Delete ${initial.name}?`, 'This removes their contact details and notes from Spur on this phone.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => void finish(true) },
    ]);
  }
  return (
    <Modal visible presentationStyle="fullScreen" animationType="slide" onRequestClose={cancel}>
      <SafeAreaProvider initialMetrics={initialWindowMetrics}>
        <SafeAreaView style={s.editor}>
          <KeyboardAvoidingView style={s.grow} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
            <View style={s.editorBar}>
              <Pressable accessibilityRole="button" accessibilityLabel="Cancel" disabled={working} onPress={cancel} style={s.barAction}>
                <Text style={s.secondaryText}>Cancel</Text>
              </Pressable>
              <Text accessibilityRole="header" style={s.editorTitle}>{initial.id ? 'Edit person' : 'New person'}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Save person" disabled={working || !draft.name.trim()}
                style={[s.barAction, (working || !draft.name.trim()) && s.dim]} onPress={() => void finish(false)}>
                <Text style={s.actionText}>{working ? 'Working…' : 'Save'}</Text>
              </Pressable>
            </View>
            {!!error && <Text accessibilityRole="alert" style={s.editorError}>{error}</Text>}
            <ScrollView style={s.grow} contentContainerStyle={s.form} keyboardShouldPersistTaps="handled">
              {fields.map(field => (
                <View key={field}>
                  <Text style={s.fieldLabel}>{fieldLabels[field]}{field === 'name' ? '' : ' (optional)'}</Text>
                  <TextInput accessibilityLabel={fieldLabels[field]} value={draft[field]} editable={!working}
                    onChangeText={value => setDraft(current => ({ ...current, [field]: value }))}
                    keyboardType={field === 'email' ? 'email-address' : field === 'phone' ? 'phone-pad' : 'default'}
                    autoCapitalize={field === 'name' ? 'words' : field === 'notes' ? 'sentences' : 'none'}
                    autoCorrect={field === 'notes'} multiline={field === 'notes'}
                    placeholder={field === 'notes' ? 'How you know them or what to remember' : undefined}
                    placeholderTextColor="#727C74" style={[s.field, field === 'notes' && s.notesField]} />
                </View>
              ))}
              {!!initial.id && <Pressable accessibilityRole="button" accessibilityLabel="Delete person"
                disabled={working} onPress={confirmDelete} style={s.delete}>
                <Icon name="trash" size={18} color="#A43E37" /><Text style={s.deleteText}>Delete person</Text>
              </Pressable>}
            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}

const PersonRow = memo(function PersonRow({ person, open }: { person: Person; open: (person: Person) => void }) {
  const contact = person.phone || person.email;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Open ${person.name}`} onPress={() => open(person)}
      style={({ pressed }) => [s.row, pressed && s.pressed]}>
      <View style={s.personIcon}><Icon name="users" size={20} color="#54705B" /></View>
      <View style={s.grow}>
        <Text numberOfLines={1} style={s.rowName}>{person.name}</Text>
        {!!contact && <Text numberOfLines={1} style={s.detail}>{contact}</Text>}
        {!contact && !!person.notes && <Text numberOfLines={1} style={s.detail}>{person.notes.slice(0, 180)}</Text>}
      </View>
      <Icon name="chevron" size={17} color="#727C74" />
    </Pressable>
  );
});

export function PeopleMemory({ notesView }: { notesView: React.ReactNode }) {
  const [tab, setTab] = useState<'People' | 'Notes'>('People');
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [feedback, setFeedback] = useState('');
  const { people, ready, error } = usePeopleStore();

  useEffect(() => { void loadPeople().catch(() => {}); }, []);
  const matches = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return people;
    return people.filter(person => fields.some(field => person[field].toLowerCase().includes(query)));
  }, [people, search]);
  const open = useCallback((person: Draft) => {
    Keyboard.dismiss();
    setFeedback('');
    setDraft(person);
  }, []);
  const renderPerson = useCallback(({ item }: { item: Person }) => <PersonRow person={item} open={open} />, [open]);
  return (
    <View style={s.page}>
      <View style={s.segments}>
        {(['People', 'Notes'] as const).map(label => (
          <Pressable key={label} accessibilityRole="tab" accessibilityLabel={label} accessibilityState={{ selected: tab === label }}
            onPress={() => { Keyboard.dismiss(); setTab(label); }} style={[s.segment, tab === label && s.selected]}>
            <Text style={[s.segmentText, tab === label && s.selectedText]}>{label}</Text>
          </Pressable>
        ))}
      </View>
      {tab === 'Notes' ? notesView : <>
        <View style={s.headingRow}>
          <Text accessibilityRole="header" style={s.title}>People</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="Add person" onPress={() => open(emptyDraft)}
            disabled={!ready} style={[s.add, !ready && s.dim]}>
            <Icon name="plus" color="#FFFFFF" size={17} /><Text style={s.addText}>Add person</Text>
          </Pressable>
        </View>
        <View style={s.searchBox}>
          <Icon name="search" size={18} color="#627266" />
          <TextInput accessibilityLabel="Search people" placeholder="Search people" placeholderTextColor="#667169"
            style={s.searchInput} value={search} onChangeText={setSearch} autoCapitalize="none" autoCorrect={false}
            returnKeyType="search" />
        </View>
        {!!feedback && <Text accessibilityLiveRegion="polite" style={s.feedback}>{feedback}</Text>}
        {!ready && error ? <View style={s.empty}>
          <Text accessibilityRole="alert" style={s.detail}>{error}</Text>
          <Pressable accessibilityRole="button" onPress={() => void loadPeople().catch(() => {})} style={s.barAction}>
            <Text style={s.actionText}>Try again</Text>
          </Pressable>
        </View> : !ready ? <ActivityIndicator accessibilityLabel="Loading people" color="#54705B" style={s.empty} /> :
          <FlatList testID="people-memory-list" data={matches} renderItem={renderPerson} keyExtractor={personKey}
            keyboardShouldPersistTaps="handled" style={s.grow} contentContainerStyle={s.list}
            initialNumToRender={10} maxToRenderPerBatch={8} windowSize={5}
            ListEmptyComponent={<View style={s.empty}>
              <Text style={s.emptyTitle}>{search.trim() ? 'No matching people' : 'No people saved yet'}</Text>
              <Text style={s.detail}>{search.trim() ? 'Try another name or contact detail.' : 'Add a person to keep their details and notes on this phone.'}</Text>
            </View>} />}
      </>}
      {draft && <PersonEditor initial={draft} onCancel={() => setDraft(null)} onComplete={message => {
        Keyboard.dismiss();
        setDraft(null);
        setFeedback(message);
      }} />}
    </View>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: '#FAFBF8' },
  grow: { flex: 1 },
  segments: { flexDirection: 'row', alignSelf: 'flex-start', marginHorizontal: 20, marginTop: 10, padding: 3,
    borderRadius: 13, backgroundColor: '#E8EDE5' },
  segment: { minHeight: 42, minWidth: 76, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center', borderRadius: 10 },
  selected: { backgroundColor: '#FFFFFF' }, segmentText: { fontWeight: '500', color: '#5C685F' },
  selectedText: { color: '#284631', fontWeight: '700' },
  headingRow: { paddingHorizontal: 20, marginTop: 20, marginBottom: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { fontSize: 30, fontWeight: '700', color: '#253029' },
  add: { minHeight: 44, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 6, borderRadius: 12, backgroundColor: '#385C42' },
  addText: { fontWeight: '600', color: 'white' }, dim: { opacity: 0.45 },
  searchBox: { flexDirection: 'row', alignItems: 'center', gap: 9, marginHorizontal: 20, marginBottom: 10, paddingHorizontal: 12,
    backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#D8DFD6', borderRadius: 12 },
  searchInput: { flex: 1, padding: 0, minHeight: 46, fontSize: 16, color: '#253029' },
  list: { paddingHorizontal: 20, paddingBottom: 16, flexGrow: 1 },
  row: { paddingVertical: 13, flexDirection: 'row', alignItems: 'center', gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth, borderColor: '#D2DAD0' },
  pressed: { backgroundColor: '#EDF1EA' },
  personIcon: { width: 38, height: 38, alignItems: 'center', justifyContent: 'center', backgroundColor: '#E8EFE5', borderRadius: 12 },
  rowName: { color: '#27332B', fontSize: 16, fontWeight: '600' },
  detail: { color: '#5F6C60', fontSize: 14, lineHeight: 20 },
  empty: { paddingHorizontal: 20, paddingTop: 28, alignItems: 'center', gap: 6 },
  emptyTitle: { fontSize: 17, fontWeight: '600', color: '#354238' },
  feedback: { marginHorizontal: 20, marginBottom: 8, color: '#385C42' },
  editor: { flex: 1, backgroundColor: '#FFFFFF' },
  editorBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 12,
    borderBottomWidth: StyleSheet.hairlineWidth, borderColor: '#D2DAD0' },
  editorTitle: { fontSize: 18, color: '#253029', fontWeight: '700' },
  barAction: { minHeight: 48, paddingHorizontal: 8, justifyContent: 'center' },
  actionText: { fontSize: 16, fontWeight: '700', color: '#385C42' },
  secondaryText: { fontSize: 16, color: '#5C685F' },
  editorError: { paddingHorizontal: 20, paddingTop: 12, color: '#A43E37' },
  form: { padding: 20, gap: 18, paddingBottom: 32 },
  fieldLabel: { fontSize: 14, fontWeight: '600', color: '#354238', marginBottom: 6 },
  field: { backgroundColor: '#FAFBF8', minHeight: 48, paddingHorizontal: 13, paddingVertical: 10,
    borderWidth: 1, borderColor: '#D8DFD6', borderRadius: 10, fontSize: 16, color: '#253029' },
  notesField: { minHeight: 105, textAlignVertical: 'top' },
  delete: { flexDirection: 'row', alignItems: 'center', gap: 7, minHeight: 46, alignSelf: 'flex-start' },
  deleteText: { color: '#A43E37', fontWeight: '600', fontSize: 15 },
});
