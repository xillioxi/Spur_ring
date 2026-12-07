import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import React, { useEffect, useRef } from 'react';
import { StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  ConversationHeader,
  ConversationView,
} from '../components/ConversationView';
import type { RootStackParamList } from '../navigation/types';
import {
  openRecordingConversation,
  selectConversation,
  sendConversation,
  setConversationDraft,
  useConversations,
} from '../services/conversations';

// A note or recording opens in the same history as chats started on Home.
export function RecordingChatScreen({
  navigation,
  route,
}: NativeStackScreenProps<RootStackParamList, 'Chat'>) {
  const ready = useConversations(s => s.ready);
  const handled = useRef(new Set<string>());
  useEffect(() => {
    const params = route.params;
    if (!ready || !params) return;
    const key = params.requestId || JSON.stringify(params);
    if (handled.current.has(key)) return;
    handled.current.add(key);
    if (params.recordingUri) openRecordingConversation(params.recordingUri);
    else if (params.initialText) selectConversation(null);
    if (params.initialText) {
      if (params.autoSend) void sendConversation(params.initialText);
      else setConversationDraft(params.initialText);
    }
  }, [ready, route.params]);
  return (
    <SafeAreaView style={styles.screen}>
      <ConversationHeader back open={() => navigation.goBack()} />
      <ConversationView />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#FFFFFF' },
});
