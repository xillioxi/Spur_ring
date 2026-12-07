import { paper } from '../creatorSpace/ui';
import { CreatorSpace } from '../creatorSpace/CreatorSpace';
import { useMailNotificationStore } from '../services/mailNotifications';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Pressable,
  FlatList,
  StyleSheet,
  Text,
  KeyboardAvoidingView,
  Platform,
  View,
} from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Icon } from '../components/Icon';
import { Sidebar, filterLabels } from '../components/Sidebar';
import type { ContentFilter } from '../components/Sidebar';
import { selectionHaptic } from '../services/haptics';
import type { RootStackParamList } from '../navigation/types';
import { useNotesStore, type Note } from '../notes/useNotesStore';
import { ringConnectionService } from '../ring/RingConnectionService';
import { useRingStore } from '../ring/store/useRingStore';
import { RingSyncStatus } from '../components/RingSyncStatus';
import { useRecordingStore } from '../ring/store/useRecordingStore';
import { colors } from '../theme/tokens';
import { recordingTitle, isAudioFilename } from '../ring/recordingTitle';
import { confirmDeleteEntry } from '../services/confirmDeleteEntry';
import { recordingKey } from '../ring/recordingIdentity';
import type { RingRecording } from '../ring/types';
import { AgentDashboard, type AgentEntry } from '../components/AgentDashboard';
import { ConversationHeader, ConversationView } from '../components/ConversationView';
import { RecordingPipelineNotice } from '../components/RecordingPipelineNotice';
import { PeopleMemory } from '../components/PeopleMemory';
import { MemoryNotes } from '../components/MemoryNotes';
import { loadPeopleCount, usePeopleStore } from '../memory/peopleStore';
import { recordingCardStatus } from '../services/recordingInsight';

export const connectionLabels = {
  idle: '未连接',
  disconnected: '已断开',
  scanning: '搜索中',
  connecting: '连接中',
  authenticating: '鉴权中',
  connected: '已连接',
  recording: '录音中',
  syncing: '同步中',
  failed: '连接异常',
};
type Props = NativeStackScreenProps<RootStackParamList, 'Home'>;
type ArchiveEntry = {
  id: string;
  time: number;
  uri?: string;
} & ({ note: Note; file?: RingRecording } | { note?: undefined; file: RingRecording });

const emptyNotes: Note[] = [];
const emptyFiles: RingRecording[] = [];

function buildArchive(notes: Note[], files: RingRecording[]) {
  const entries: ArchiveEntry[] = [];
  const indexedFiles = new Map<string, RingRecording>();
  for (const file of files) {
    const key = recordingKey(file.uri);
    if (!indexedFiles.has(key)) indexedFiles.set(key, file);
  }
  const linkedNotes = new Set<string>();
  for (const note of notes) {
    const key = note.recordingUri && recordingKey(note.recordingUri);
    if (key && linkedNotes.has(key)) continue;
    if (key) linkedNotes.add(key);
    entries.push({
      id: note.id,
      time: note.createdAt,
      uri: note.recordingUri,
      note,
      file: key ? indexedFiles.get(key) : undefined,
    });
  }
  for (const [key, file] of indexedFiles) {
    if (!linkedNotes.has(key)) entries.push({ id: file.uri, time: file.timestamp, uri: file.uri, file });
  }
  entries.sort((a, b) => b.time - a.time);
  const recordings = entries.filter(entry => !!entry.uri);
  return {
    entries,
    recordings,
    counts: {
      all: entries.length,
      recordings: recordings.length,
      notes: entries.length - recordings.length,
    },
  };
}

function cardDetails(entry: ArchiveEntry): AgentEntry {
  if (entry.note) {
    const { note, file } = entry;
    return {
      id: entry.id, time: entry.time, uri: entry.uri, file,
      title: file && (isAudioFilename(note.title) || !note.title) ? recordingTitle(file) : note.title,
      text: note.text.trim() || file?.transcript || '',
    };
  }
  const { file } = entry;
  return {
    id: entry.id, time: entry.time, uri: entry.uri, file, title: recordingTitle(file),
    text: file.transcript || `${file.source === 'phone' ? '手机录音已保存' : '戒指录音已同步'} · ${Platform.OS === 'android' ? 'ElevenLabs 转写' : '本机识别'}`,
  };
}

function deleteArchiveCard(card: AgentEntry) {
  selectionHaptic();
  confirmDeleteEntry({ file: card.file, noteId: card.id, title: card.title });
}

function archiveKey(entry: ArchiveEntry) {
  return entry.id;
}
export function HomeScreen({ navigation }: Props) {
  const isAndroid = Platform.OS === 'android';
  const mailUnread = useMailNotificationStore(state => state.unreadCount);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [filter, setFilter] = useState<ContentFilter>('all');
  const status = useRingStore(state => state.status);
  const syncError = useRingStore(state => state.syncError);
  const needsArchive = !isAndroid || sidebarOpen || filter === 'recordings';
  const notes = useNotesStore(state => needsArchive ? state.notes : emptyNotes);
  const files = useRecordingStore(state => needsArchive ? state.files : emptyFiles);
  const peopleCount = usePeopleStore(state => isAndroid && sidebarOpen ? state.count : undefined);
  useEffect(() => {
    if (isAndroid && sidebarOpen) void loadPeopleCount().catch(() => {});
  }, [isAndroid, sidebarOpen]);
  useEffect(() => {
    ringConnectionService
      .reconnectLast()
      .catch(error => useRingStore.getState().setError(error.message));
  }, []);
  useEffect(() => {
    if (!isAndroid || filter === 'all') return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!navigation.isFocused()) return false;
      setFilter('all');
      return true;
    });
    return () => subscription.remove();
  }, [filter, isAndroid, navigation]);
  const archive = useMemo(() => buildArchive(notes, files), [notes, files]);
  const visibleCards = archive.recordings;
  const dashboardEntries = useMemo(() => !isAndroid && filter === 'all'
    ? archive.entries.map(cardDetails) : [], [archive.entries, filter, isAndroid]);
  const openCard = useCallback((card: AgentEntry) => {
    navigation.navigate('Note', card.uri ? { recordingUri: card.uri } : { id: card.id });
  }, [navigation]);
  const renderCard = useCallback(({ item }: { item: ArchiveEntry }) =>
    <ArchiveCard {...item} onOpen={openCard} />, [openCard]);
  const online = ['connected', 'recording', 'syncing'].includes(status);
  const sidebar = (
    <Sidebar
      visible={sidebarOpen}
      onClose={() => setSidebarOpen(false)}
      filter={filter}
      counts={archive.counts}
      peopleCount={peopleCount}
      onFilter={setFilter}
      onNavigate={destination => navigation.navigate(destination)}
      deviceLabel={connectionLabels[status]}
      online={online}
    />
  );
  if (filter === 'notes') {
    return (
      <>
        <SafeAreaView
          style={[styles.root, { backgroundColor: paper }]}
          edges={['top', 'bottom']}
        >
          <CreatorSpace
            menu={() => setSidebarOpen(true)}
            device={() => navigation.navigate('Device')}
            deviceLabel={connectionLabels[status]}
            open={(detail, parent) =>
              navigation.navigate('CreatorDetail', { detail, parent })
            }
          />
        </SafeAreaView>
        {sidebar}
      </>
    );
  }
  return (
    <LinearGradient
      colors={
        filter === 'all'
          ? ['#FFFFFF', '#FFFFFF', '#FFFFFF']
          : ['#F3E9DE', '#F4F4F4', '#F4F4F4']
      }
      locations={[0, 0.55, 1]}
      style={styles.root}
    >
      <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
        {filter === 'all' && isAndroid ? (
          <ConversationHeader open={() => setSidebarOpen(true)} />
        ) : filter === 'all' ? (
          <View style={styles.todayToolbar}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open sidebar"
              onPress={() => setSidebarOpen(true)}
            >
              <Text style={styles.todayBrand}>
                spur<Text style={styles.brandDot}>.</Text>
              </Text>
            </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`邮件通知，${mailUnread}封未读`}
                onPress={() => navigation.navigate('AgentMailbox')}
                style={styles.bell}
              >
                <Icon name="bell" size={23} />
                {mailUnread > 0 && (
                  <Text style={styles.mailBadge}>
                    {mailUnread > 99 ? '99+' : mailUnread}
                  </Text>
                )}
              </Pressable>
          </View>
        ) : (
          <View style={styles.toolbar}>
            <Pressable
              accessibilityLabel="打开侧边栏"
              accessibilityRole="button"
              style={styles.circle}
              onPress={() => {
                selectionHaptic();
                setSidebarOpen(true);
              }}
            >
              <Icon name="menu" />
            </Pressable>
            {isAndroid ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="返回首页"
                onPress={() => setFilter('all')}
                style={styles.archiveBack}
              >
                <Icon name="back" size={16} />
                <Text style={styles.brand}>首页</Text>
              </Pressable>
            ) : (
              <Text style={styles.brand}>
                SPUR <Text style={styles.brandLight}>RING</Text>
              </Text>
            )}
            <Pressable
              accessibilityLabel={`戒指${connectionLabels[status]}`}
              style={styles.deviceButton}
              onPress={() => navigation.navigate('Device')}
            >
              <Icon name="ring" size={22} />
              <View style={[styles.dot, online && styles.online]} />
              <Text style={styles.deviceLabel}>{connectionLabels[status]}</Text>
            </Pressable>
          </View>
        )}
        {status === 'syncing' && (
          <View style={styles.syncHint} accessibilityLiveRegion="polite">
            <ActivityIndicator size="small" color="#7A896C" />
            <RingSyncStatus style={styles.syncText} />
          </View>
        )}
        {!!syncError && status !== 'syncing' && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              status === 'connected' ? '重试戒指录音同步' : '查看戒指同步问题'
            }
            style={styles.syncHint}
            onPress={() => {
              if (status !== 'connected') {
                navigation.navigate('Device');
                return;
              }
              ringConnectionService
                .syncRecordings()
                .catch(error => Alert.alert('同步未完成', error.message));
            }}
          >
            <Text style={styles.syncError}>
              {syncError} · {status === 'connected' ? '点击重试' : '查看设备'} ↗
            </Text>
          </Pressable>
        )}
        <KeyboardAvoidingView
          style={styles.root}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          {filter === 'all' && isAndroid ? (
            <ConversationView />
          ) : filter === 'memory' ? (
            <PeopleMemory notesView={<MemoryNotes
              onAdd={() => navigation.navigate('Note')}
              onOpen={id => navigation.navigate('Note', { id })}
            />} />
          ) : filter === 'all' ? (
            <AgentDashboard
              entries={dashboardEntries}
              onUseFramework={initialText =>
                navigation.navigate('Chat', { initialText, autoSend: false })
              }
              onOpen={openCard}
              onDelete={deleteArchiveCard}
              onRecord={
                isAndroid ? undefined : () => navigation.navigate('Recorder')
              }
              onDevice={() => navigation.navigate('Device')}
              onSettings={() => navigation.navigate('Settings')}
              onOpenMailbox={
                isAndroid
                  ? undefined
                  : messageId => navigation.navigate('AgentMailbox', { messageId })
              }
            />
          ) : (
            <>
              <FlatList
                testID="recordings-archive-list"
                data={visibleCards}
                numColumns={2}
                initialNumToRender={4}
                maxToRenderPerBatch={4}
                windowSize={5}
                keyExtractor={archiveKey}
                renderItem={renderCard}
                keyboardShouldPersistTaps="handled"
                columnWrapperStyle={styles.columns}
                contentContainerStyle={styles.scroll}
                ListHeaderComponent={
                  <>
                    <RecordingPipelineNotice onSettings={() => navigation.navigate('Settings')} />
                    <View style={styles.headingRow}>
                      <Text style={styles.heading}>{filterLabels[filter]}</Text>
                      <Text style={styles.count}>{visibleCards.length} 条记录</Text>
                    </View>
                    {visibleCards.length > 0 && (
                      <Text style={styles.manageHint}>留住值得的瞬间 · 长按卡片管理</Text>
                    )}
                  </>
                }
                ListEmptyComponent={
                  <View style={styles.empty}>
                    <View style={styles.emptyIcon}>
                      <Icon name="note" size={42} color="#90998A" />
                    </View>
                    <Text style={styles.emptyTitle}>
                      收藏每一个有声瞬间
                    </Text>
                    <Text style={styles.emptyText}>
                      {isAndroid
                        ? '连接戒指同步录音。录音和转写内容都会在这里汇集。'
                        : '连接戒指同步录音，或用手机开始录制。录音和转写内容都会在这里汇集。'}
                    </Text>
                    <Pressable
                      style={styles.connectLink}
                      onPress={() => navigation.navigate('Device')}
                    >
                      <Text style={styles.linkText}>连接我的录音戒指 ↗</Text>
                    </Pressable>
                  </View>
                }
              />
              <View style={styles.composer}>
                {!isAndroid && (
                  <Pressable
                    accessibilityLabel="新建笔记"
                    style={styles.circle}
                    onPress={() => navigation.navigate('Note')}
                  >
                    <Icon name="plus" />
                  </Pressable>
                )}
                <Pressable
                  style={styles.prompt}
                  onPress={() => isAndroid ? setFilter('all') : navigation.navigate('Chat')}
                >
                  <Text style={styles.placeholder}>你说，我做</Text>
                  <Text style={styles.spark}>✦</Text>
                </Pressable>
                {!isAndroid && (
                  <Pressable
                    accessibilityLabel="手机录音"
                    style={styles.circle}
                    onPress={() => navigation.navigate('Recorder')}
                  >
                    <Icon name="mic" color="#FD613F" />
                  </Pressable>
                )}
              </View>
            </>
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>
      {sidebar}
    </LinearGradient>
  );
}
const ArchiveCard = memo(function ArchiveCard({ onOpen, ...entry }: ArchiveEntry & {
  onOpen: (card: AgentEntry) => void;
}) {
  const card = cardDetails(entry);
  // numberOfLines limits layout; bound preview strings before sending them to native text views.
  const title = card.title.slice(0, 256);
  return (
    <View style={styles.column}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`查看 ${title}`}
        accessibilityHint="轻点查看，长按删除"
        style={({ pressed }) => [
          styles.card,
          pressed && styles.cardPressed,
        ]}
        delayLongPress={450}
        onLongPress={() => deleteArchiveCard(card)}
        onPress={() => onOpen(card)}
      >
        <View style={styles.cardTop}>
          <Text style={styles.time}>
            {new Date(card.time).toLocaleString(
              'zh-CN',
              {
                month: 'numeric',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
              },
            )}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`删除 ${title}`}
            hitSlop={10}
            onPress={event => {
              event.stopPropagation();
              deleteArchiveCard(card);
            }}
          >
            <Icon
              name="trash"
              size={17}
              color="#92978D"
            />
          </Pressable>
        </View>
        <Text
          numberOfLines={3}
          style={styles.cardTitle}
        >
          {title}
        </Text>
        <View style={styles.divider} />
        <Text numberOfLines={8} style={styles.cardText}>
          {card.text.slice(0, 1200) ||
            (card.uri
              ? '文字尚未就绪，点击查看录音与识别状态'
              : '暂无文字')}
        </Text>
        {card.file?.aiReply && (
          <View style={styles.replyPreview}>
            <Text style={styles.replyLabel}>
              ✦ SPUR AI
            </Text>
            <Text
              numberOfLines={3}
              style={styles.replyText}
            >
              {card.file.aiReply.slice(0, 768).replace(/[#*`]/g, '')}
            </Text>
          </View>
        )}
        {card.uri && (
          <View style={styles.audioFooter}>
            <Icon
              name="wave"
              size={17}
              color="#829570"
            />
            <Text style={styles.audioFooterText}>
              {recordingCardStatus(card.file)}
            </Text>
          </View>
        )}
      </Pressable>
    </View>
  );
});

const styles = StyleSheet.create({
  archiveBack: { flexDirection: 'row', alignItems: 'center', gap: 6, padding: 8 },
  mailBadge: {
    position: 'absolute',
    right: 0,
    top: 0,
    fontSize: 10,
    color: '#fff',
    backgroundColor: '#71845C',
    borderRadius: 9,
    minWidth: 16,
    textAlign: 'center',
  },
  todayToolbar: {
    height: 53,
    paddingHorizontal: 20,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  todayBrand: {
    fontSize: 30,
    fontWeight: '800',
    color: '#111111',
    letterSpacing: -1.6,
  },
  brandDot: { color: '#2563EB' },
  bell: { padding: 8 },
  todayScroll: { paddingHorizontal: 20, paddingTop: 0 },
  todayComposer: {
    marginHorizontal: 16,
    marginTop: 7,
    marginBottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 28,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E6E8ED',
    padding: 5,
    shadowColor: '#182235',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.06,
    shadowRadius: 10,
  },
  inputAction: { padding: 9 },
  agentInput: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    color: '#111827',
    paddingVertical: 10,
  },
  syncHint: {
    marginHorizontal: 24,
    marginBottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 12,
    borderRadius: 14,
    backgroundColor: '#EDF1E7',
  },
  syncText: { fontSize: 12, color: '#7A896C' },
  syncError: { fontSize: 12, color: '#A46F53' },
  root: { flex: 1 },
  toolbar: {
    height: 74,
    paddingHorizontal: 20,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  circle: {
    width: 49,
    height: 49,
    borderRadius: 25,
    borderWidth: 1,
    borderColor: '#D7D6D1',
    backgroundColor: '#FFFFFF99',
    alignItems: 'center',
    justifyContent: 'center',
  },
  brand: {
    fontSize: 13,
    fontWeight: '800',
    letterSpacing: 2.5,
    color: colors.text,
  },
  brandLight: { fontWeight: '400', color: '#81867B' },
  deviceButton: {
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 60,
    height: 54,
  },
  deviceLabel: { fontSize: 10, color: '#777C72', marginTop: 3 },
  dot: {
    position: 'absolute',
    top: 7,
    right: 13,
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: '#B9BCB7',
    borderColor: '#F5EFE7',
    borderWidth: 1,
  },
  online: { backgroundColor: '#4A9B6B' },
  scroll: { padding: 16, paddingTop: 13, paddingBottom: 24, flexGrow: 1 },
  headingRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    paddingHorizontal: 5,
    marginBottom: 22,
  },
  heading: {
    fontSize: 34,
    fontWeight: '800',
    letterSpacing: -1,
    color: colors.text,
  },
  count: { fontSize: 11, color: '#9A9D96' },
  columns: { marginHorizontal: -6, marginBottom: 12, alignItems: 'flex-start' },
  column: { width: '50%', paddingHorizontal: 6 },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 22,
    padding: 17,
    borderWidth: 1,
    borderColor: '#E9ECE3',
  },
  cardPressed: { backgroundColor: '#EDF0E7', transform: [{ scale: 0.98 }] },
  manageHint: {
    fontSize: 11,
    color: '#969F8A',
    marginTop: -10,
    marginBottom: 22,
    paddingHorizontal: 5,
  },
  audioFooter: {
    marginTop: 22,
    flexDirection: 'row',
    gap: 6,
    alignItems: 'center',
  },
  audioFooterText: { fontSize: 9, color: '#96A089', flexShrink: 1 },
  replyPreview: {
    padding: 10,
    marginTop: 16,
    borderRadius: 12,
    backgroundColor: '#F0F4E9',
  },
  replyLabel: {
    fontSize: 9,
    color: '#71865C',
    marginBottom: 7,
    fontWeight: '600',
  },
  replyText: { fontSize: 12, lineHeight: 19, color: '#7D8C6D' },
  cardTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  time: { fontSize: 10, color: '#B0B2AD' },
  cardTitle: {
    fontSize: 17,
    lineHeight: 25,
    fontWeight: '600',
    color: colors.text,
    marginTop: 12,
  },
  divider: { height: 1, backgroundColor: '#F1F1EF', marginVertical: 12 },
  cardText: { fontSize: 14, lineHeight: 23, color: '#92958F' },
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingBottom: 60,
  },
  emptyIcon: { padding: 28, borderRadius: 48, backgroundColor: '#ECEDE7' },
  emptyTitle: {
    fontSize: 22,
    fontWeight: '600',
    color: '#474D41',
    marginTop: 25,
  },
  emptyText: {
    fontSize: 14,
    lineHeight: 24,
    color: '#999D93',
    textAlign: 'center',
    marginTop: 12,
  },
  connectLink: { marginTop: 26, padding: 12 },
  linkText: { fontSize: 14, color: '#606D51' },
  composer: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 18,
    paddingTop: 10,
    paddingBottom: 12,
    alignItems: 'center',
  },
  prompt: {
    height: 50,
    borderRadius: 28,
    borderColor: '#D7D6D1',
    borderWidth: 1,
    backgroundColor: '#FFFFFFAA',
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
  },
  placeholder: { color: '#969F8A', fontSize: 13, flexShrink: 1 },
  spark: { color: '#8A9780', fontSize: 22 },
});
