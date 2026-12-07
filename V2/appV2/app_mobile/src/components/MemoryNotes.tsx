import React, { useMemo } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { useNotesStore, type Note } from '../notes/useNotesStore';
import { confirmDeleteEntry } from '../services/confirmDeleteEntry';
import { Icon } from './Icon';

type Props = { onAdd: () => void; onOpen: (id: string) => void };
const noteKey = (note: Note) => note.id;

export function MemoryNotes({ onAdd, onOpen }: Props) {
  const notes = useNotesStore(state => state.notes);
  const standalone = useMemo(
    () => notes.filter(note => !note.recordingUri).sort((a, b) => b.createdAt - a.createdAt),
    [notes],
  );
  return (
    <View style={styles.root}>
      <Pressable accessibilityRole="button" onPress={onAdd} style={styles.add}>
        <Icon name="plus" size={18} />
        <Text style={styles.action}>Add note</Text>
      </Pressable>
      <FlatList
        data={standalone}
        testID="memory-notes-list"
        keyExtractor={noteKey}
        initialNumToRender={8}
        maxToRenderPerBatch={8}
        windowSize={5}
        contentContainerStyle={styles.list}
        ListEmptyComponent={<Text style={styles.empty}>No notes yet.</Text>}
        renderItem={({ item }) => {
          const title = item.title || 'Untitled note';
          return (
            <View style={styles.row}>
              <Pressable accessibilityRole="button" accessibilityLabel={'Open note ' + title}
                onPress={() => onOpen(item.id)} style={styles.open}>
                <Text numberOfLines={1} style={styles.title}>{title.slice(0, 180)}</Text>
                {!!item.text && <Text numberOfLines={2} style={styles.preview}>{item.text.slice(0, 360)}</Text>}
              </Pressable>
              <Pressable accessibilityRole="button" accessibilityLabel={'Delete note ' + title}
                onPress={() => confirmDeleteEntry({ noteId: item.id, title })} style={styles.remove}>
                <Icon name="trash" size={18} color="#65705F" />
              </Pressable>
            </View>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  add: { alignSelf: 'flex-start', flexDirection: 'row', gap: 8, alignItems: 'center', minHeight: 48, paddingHorizontal: 20 },
  action: { color: '#273025', fontWeight: '600', fontSize: 15 },
  list: { paddingHorizontal: 20, paddingBottom: 28 },
  row: { flexDirection: 'row', alignItems: 'center', borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#CDD2C8' },
  open: { flex: 1, minHeight: 56, paddingVertical: 13 },
  title: { color: '#222722', fontWeight: '600', fontSize: 16 },
  preview: { color: '#596157', fontSize: 14, marginTop: 4, lineHeight: 20 },
  remove: { width: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  empty: { marginVertical: 24, color: '#596157', fontSize: 15 },
});
