import React, { useEffect, useRef } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Keyboard,
  Linking,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { ConfirmOptions } from '../adaptive/ConfirmOptions';
import { confirmGroups } from '../adaptive/confirmChoices';
import {
  conversationTitle,
  loadConversations,
  saveConversations,
  selectConversation,
  sendConversation,
  setConversationDraft,
  stopConversation,
  useConversations,
  type Conversation,
} from '../services/conversations';
import { AgentReplyMarkdown } from './AgentReplyMarkdown';
import { Icon } from './Icon';

export function ConversationHeader({
  open,
  back = false,
}: {
  open: () => void;
  back?: boolean;
}) {
  const title = useConversations(s =>
    s.active ? conversationTitle(s.threads[s.active]) : 'Spur',
  );
  const ready = useConversations(s => s.ready);
  return (
    <View style={styles.header}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={back ? 'Back' : 'Open sidebar'}
        style={styles.action}
        onPress={() => {
          Keyboard.dismiss();
          open();
        }}
      >
        <Icon name={back ? 'back' : 'sidebar'} size={23} />
      </Pressable>
      <Text numberOfLines={1} accessibilityRole="header" style={styles.title}>
        {title}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="New chat"
        disabled={!ready}
        style={styles.action}
        onPress={() => selectConversation(null)}
      >
        <Icon name="compose" size={23} />
      </Pressable>
    </View>
  );
}

export function ConversationView() {
  const { ready, active, threads, pending, drafts, storageError } =
    useConversations();
  const thread = active ? threads[active] : undefined;
  const progress = active && pending[active];
  const draft = drafts[active || ''] || '';
  const messages = thread?.messages || [];
  const unanswered =
    messages[messages.length - 1]?.role === 'user' && !progress;
  const list = useRef<FlatList<Conversation['messages'][number]>>(null);
  const nearEnd = useRef(true);
  useEffect(() => {
    void loadConversations();
  }, []);
  useEffect(() => {
    nearEnd.current = true;
  }, [active]);
  const send = (text: string) => {
    nearEnd.current = true;
    Keyboard.dismiss();
    void sendConversation(text, 'composer');
  };
  return (
    <View style={styles.body}>
      <FlatList<Conversation['messages'][number]>
        key={active || 'new'}
        ref={list}
        data={messages}
        keyExtractor={(_, index) => String(index)}
        contentContainerStyle={styles.history}
        keyboardShouldPersistTaps="handled"
        onScroll={event => {
          const { contentOffset, contentSize, layoutMeasurement } =
            event.nativeEvent;
          nearEnd.current =
            contentSize.height - layoutMeasurement.height - contentOffset.y <
            120;
        }}
        onContentSizeChange={() => {
          if (nearEnd.current && messages.length)
            list.current?.scrollToEnd({ animated: false });
        }}
        ListEmptyComponent={
          <View style={styles.empty}>
            {!ready && !storageError ? (
              <ActivityIndicator color="#758263" />
            ) : (
              ready && <Text style={styles.prompt}>What’s on your mind?</Text>
            )}
          </View>
        }
        renderItem={({ item, index }) =>
          item.role === 'user' ? (
            <View style={styles.bubble}>
              <Text selectable style={styles.message}>
                {item.content}
              </Text>
            </View>
          ) : (
            <View style={styles.reply}>
              <AgentReplyMarkdown>{item.content}</AgentReplyMarkdown>
              {item.links?.map((link, i) => (
                <Text
                  key={i}
                  accessibilityRole="link"
                  style={styles.link}
                  onPress={() => {
                    Linking.openURL(link.url).catch(() => {});
                  }}
                >
                  {link.title || link.url} ↗
                </Text>
              ))}
              {index === messages.length - 1 && (
                <ConfirmOptions
                  groups={confirmGroups(item.content)}
                  disabled={!!progress}
                  onSelect={send}
                />
              )}
            </View>
          )
        }
        ListFooterComponent={
          progress ? (
            <View style={styles.progress} accessibilityLiveRegion="polite">
              <ActivityIndicator size="small" color="#748165" />
              <Text style={styles.hint}>{progress}</Text>
            </View>
          ) : unanswered ? (
            <View style={styles.notice}>
              <Text accessibilityRole="alert" style={styles.hint}>
                {thread?.error || 'This message has no reply yet.'}
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  void sendConversation();
                }}
                style={styles.retry}
              >
                <Text style={styles.link}>Try again</Text>
              </Pressable>
            </View>
          ) : null
        }
      />
      {!!storageError && (
        <Pressable
          accessibilityRole="button"
          style={styles.storage}
          onPress={() => {
            void (ready ? saveConversations() : loadConversations());
          }}
        >
          <Text style={styles.hint}>{storageError} Tap to retry.</Text>
        </Pressable>
      )}
      <View style={styles.composer}>
        <TextInput
          multiline
          maxLength={8000}
          editable={ready}
          placeholder="Message Spur"
          accessibilityLabel="Message Spur"
          placeholderTextColor="#73776F"
          value={draft}
          onChangeText={setConversationDraft}
          style={styles.input}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={progress ? 'Stop reply' : 'Send message'}
          disabled={!ready || (!progress && !draft.trim())}
          onPress={() => {
            if (progress && active) stopConversation(active);
            else send(draft);
          }}
          style={[styles.send, !progress && !draft.trim() && styles.disabled]}
        >
          <Icon name={progress ? 'stop' : 'arrow'} color="#FFFFFF" size={21} />
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  header: {
    height: 58,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    backgroundColor: '#FFFFFF',
  },
  action: {
    width: 46,
    height: 46,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    flex: 1,
    textAlign: 'center',
    marginHorizontal: 12,
    color: '#232720',
    fontSize: 17,
    fontWeight: '600',
  },
  body: { flex: 1, backgroundColor: '#FFFFFF' },
  history: { flexGrow: 1, paddingHorizontal: 20, paddingVertical: 20 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  prompt: {
    fontSize: 26,
    letterSpacing: -0.8,
    color: '#252922',
    fontWeight: '500',
    textAlign: 'center',
  },
  bubble: {
    alignSelf: 'flex-end',
    backgroundColor: '#EFF1EC',
    borderRadius: 20,
    maxWidth: '88%',
    paddingHorizontal: 16,
    paddingVertical: 10,
    marginVertical: 8,
  },
  message: { fontSize: 16, lineHeight: 24, color: '#282C25' },
  reply: { marginVertical: 12 },
  link: {
    fontSize: 15,
    color: '#485E3C',
    fontWeight: '600',
    paddingVertical: 5,
  },
  progress: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginVertical: 14,
  },
  hint: { flexShrink: 1, fontSize: 14, lineHeight: 21, color: '#585F52' },
  notice: { alignItems: 'flex-start', marginTop: 10 },
  retry: { minHeight: 44, justifyContent: 'center' },
  storage: { paddingHorizontal: 20, paddingVertical: 8 },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    maxHeight: '90%',
    padding: 6,
    gap: 6,
    marginHorizontal: 12,
    marginTop: 4,
    marginBottom: 10,
    borderRadius: 27,
    borderWidth: 1,
    borderColor: '#D7DAD3',
    backgroundColor: '#FAFBF8',
  },
  input: {
    flex: 1,
    minHeight: 44,
    maxHeight: 140,
    paddingLeft: 12,
    paddingVertical: 10,
    color: '#242822',
    fontSize: 16,
    lineHeight: 24,
    textAlignVertical: 'top',
  },
  send: {
    height: 44,
    width: 44,
    borderRadius: 22,
    backgroundColor: '#35412F',
    alignItems: 'center',
    justifyContent: 'center',
  },
  disabled: { backgroundColor: '#B7BDB0' },
});
