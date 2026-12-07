import type {NativeStackScreenProps} from '@react-navigation/native-stack';
import React, {useCallback, useEffect, useState} from 'react';
import {ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View} from 'react-native';
import {SafeAreaView} from 'react-native-safe-area-context';
import {Icon} from '../components/Icon';
import type {RootStackParamList} from '../navigation/types';
import {
  getVoiceCommandSession, listVoiceCommandSessions, subscribeVoiceCommandSessions,
  type VoiceCommandSession, type VoiceCommandSummary, type VoiceCommandEvent,
} from '../services/voiceCommandSessions';
import {presentVoiceCommandTrace, type TraceTool} from '../services/voiceCommandTrace';
import {colors, radius, spacing} from '../theme/tokens';

const statusLabels: Record<VoiceCommandSummary['status'], string> = {
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
  needs_input: 'Needs input',
  handed_off: 'Handed off',
};

function duration(ms: number) {
  const elapsed = Math.max(0, Math.round(ms));
  if (elapsed < 1000) return elapsed + ' ms';
  if (elapsed < 60000) return (elapsed / 1000).toFixed(1) + ' s';
  return Math.floor(elapsed / 60000) + ' min ' + Math.floor(elapsed % 60000 / 1000) + ' s';
}

function useSessionData<T>(read: () => Promise<T>, id?: string) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    let reading = false;
    let dirty = false;
    setData(undefined);
    setError(false);
    const refresh = async () => {
      dirty = true;
      if (reading) return;
      reading = true;
      while (active && dirty) {
        dirty = false;
        try {
          const next = await read();
          if (active) { setData(next); setError(false); }
        } catch {
          if (active) setError(true);
        }
      }
      reading = false;
    };
    const unsubscribe = subscribeVoiceCommandSessions(changedId => {
      if (!id || changedId === id) void refresh();
    });
    void refresh();
    return () => { active = false; unsubscribe(); };
  }, [read, id, attempt]);
  return {data, error, retry: () => setAttempt(value => value + 1)};
}

function LoadState({error, retry}: {error: boolean; retry: () => void}) {
  return <View style={styles.empty}>
    {error ? <>
      <Text style={styles.title}>Couldn’t read command history</Text>
      <Pressable accessibilityRole="button" onPress={retry} style={styles.retry}><Text style={styles.retryText}>Try again</Text></Pressable>
    </> : <ActivityIndicator accessibilityLabel="Loading command history" color={colors.primary} />}
  </View>;
}

function Status({value}: {value: VoiceCommandSummary['status']}) {
  return <Text style={[styles.status, value === 'running' && styles.running, value === 'failed' && styles.failed]}>
    {statusLabels[value]}
  </Text>;
}

export function VoiceCommandSessionsScreen({navigation}: NativeStackScreenProps<RootStackParamList, 'VoiceCommandSessions'>) {
  const {data, error, retry} = useSessionData(listVoiceCommandSessions);
  if (!data || error) return <LoadState error={error} retry={retry} />;
  return <SafeAreaView edges={['left','right','bottom']} style={styles.screen}>
    <FlatList data={data} keyExtractor={item => item.id} initialNumToRender={8} windowSize={5}
      contentContainerStyle={styles.list}
      ListEmptyComponent={<View style={styles.empty}>
        <Text style={styles.title}>No voice commands yet</Text>
        <Text style={styles.muted}>Give Spur a voice command to see its steps here.</Text>
      </View>}
      renderItem={({item}) => <Pressable accessibilityRole="button"
        onPress={() => navigation.navigate('VoiceCommandSession', {id:item.id})}
        style={({pressed}) => [styles.card, pressed && styles.pressed]}>
        <View style={styles.row}>
          <Text style={[styles.muted, styles.grow]}>{new Date(item.startedAt).toLocaleString()}</Text>
          <Status value={item.status} />
        </View>
        <Text style={styles.title} numberOfLines={2}>{item.transcript}</Text>
        <View style={styles.row}>
          <Text numberOfLines={2} style={[styles.muted, styles.grow]}>{[item.route, item.model, item.endedAt != null
            ? duration(item.endedAt - item.startedAt) : undefined].filter(Boolean).join(' · ')}</Text>
          <Icon name="chevron" size={16} color={colors.textMuted} />
        </View>
      </Pressable>}
    />
  </SafeAreaView>;
}

type Trace = ReturnType<typeof presentVoiceCommandTrace>;
type Round = Trace['rounds'][number];
const timingColors = {recording:'#367390', transcription:'#AE6727', model:'#7860AE', tools:'#18765F', other:'#929894'};
const routeLabels: Record<string, string> = {new:'New workflow', repeat:'Saved workflow', fixed:'Configured model'};
const toolStatuses = {running:'Running', reused:'Reused', failed:'Failed', needs_input:'Needs input', unknown:'Outcome unknown', done:''};

function percent(ms: number, total: number) {
  const share = total > 0 ? ms / total * 100 : 0;
  return share > 0 && share < 1 ? '<1%' : Math.round(share) + '%';
}

function TimeBreakdown({trace}: {trace: Trace}) {
  return <View style={styles.card}>
    <View style={styles.row}>
      <Text accessibilityRole="header" style={[styles.sectionTitle, styles.grow]}>Time breakdown</Text>
      <Text style={styles.total}>{duration(trace.elapsedMs)}</Text>
    </View>
    {trace.timing.length > 0 && <>
      <View style={styles.stackedBar} accessible accessibilityRole="image"
        accessibilityLabel={'Session time breakdown. ' + trace.timing.map(item =>
          item.label + ', ' + duration(item.ms) + ', ' + percent(item.ms, trace.elapsedMs)).join('. ')}>
        {trace.timing.map(item => <View key={item.kind} style={{flex:item.ms / trace.elapsedMs, backgroundColor:timingColors[item.kind]}} />)}
      </View>
      {trace.timing.map(item => <View key={item.kind} style={styles.legendRow}>
        <View style={[styles.dot, {backgroundColor:timingColors[item.kind]}]} />
        <Text style={[styles.legendLabel, styles.grow]}>{item.label}</Text>
        <Text style={styles.metric}>{duration(item.ms)}</Text>
        <Text style={styles.percent}>{percent(item.ms, trace.elapsedMs)}</Text>
      </View>)}
    </>}
  </View>;
}

function StepBar({ms, scale, color}: {ms?: number; scale: number; color: string}) {
  if (ms == null || scale <= 0) return null;
  const proportion = Math.min(1, Math.max(0, ms / scale));
  return <View style={styles.stepTrack} accessible={false}>
    <View style={{width:`${proportion * 100}%`, height:'100%', backgroundColor:color}} />
  </View>;
}

function ToolStep({tool, scale, labelShown = false}: {tool: TraceTool; scale: number; labelShown?: boolean}) {
  const status = toolStatuses[tool.state];
  const headingIsName = labelShown && !!tool.name;
  return <View style={styles.toolStep}>
    <View style={styles.row}>
      <Text selectable style={[headingIsName ? styles.toolName : styles.toolLabel, styles.grow]}>{headingIsName ? tool.name : tool.label}</Text>
      {tool.durationMs != null && <Text style={styles.metric}>{duration(tool.durationMs)}</Text>}
    </View>
    {tool.name && !headingIsName && <Text selectable style={styles.toolName}>{tool.name}</Text>}
    {!!tool.goal && <Text selectable style={styles.observation}>{tool.goal}</Text>}
    <StepBar ms={tool.durationMs} scale={scale} color={timingColors.tools} />
    {!!status && <Text style={[styles.stepStatus, tool.state === 'failed' && styles.failureText]}>{status}</Text>}
    {!!tool.detail && <Text selectable style={styles.detail}>{tool.detail}</Text>}
    {!!tool.result && tool.result !== tool.detail && <Text selectable style={styles.observation}>{tool.result}</Text>}
  </View>;
}

function RoundCard({round, scale}: {round: Round; scale: number}) {
  return <View style={styles.card}>
    <View style={styles.row}>
      <Text accessibilityRole="header" style={[styles.roundLabel, styles.grow]}>
        {round.number > 0 ? 'Model round ' + round.number : 'Recorded tools'}
      </Text>
      {round.durationMs != null && <Text style={styles.metric}>{duration(round.durationMs) + ' model time'}</Text>}
    </View>
    <StepBar ms={round.durationMs} scale={scale} color={timingColors.model} />
    <Text selectable style={styles.decision}>{round.decision}</Text>
    {!!round.intent && <View style={styles.intentBox}>
      <Text style={styles.intentLabel}>Model’s stated goal</Text>
      <Text selectable style={styles.observation}>{round.intent}</Text>
    </View>}
    {round.tools.map((tool, index) => <ToolStep key={index} tool={tool} scale={scale} labelShown={round.decision === tool.label} />)}
  </View>;
}

type DetailRow = {kind:'round'; round:Round} | {kind:'local'; tool:TraceTool} | {kind:'event'; event:VoiceCommandEvent};

function CommandDetail({session}: {session:VoiceCommandSession}) {
  const [raw, setRaw] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (session.status !== 'running') return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [session.status]);
  const trace = presentVoiceCommandTrace(session, now);
  const requests = trace.rounds.flatMap(round => round.tools);
  const roundCount = trace.rounds.filter(round => round.number > 0).length;
  const names = [...new Set(requests.map(tool => tool.name).filter((name): name is string => !!name))];
  const scale = Math.max(0, ...trace.rounds.map(round => round.durationMs ?? 0),
    ...[...requests, ...trace.local].map(tool => tool.durationMs ?? 0));
  const stopped = ['cancelled','failed','interrupted'].includes(session.status);
  const terminalDetail = session.status === 'interrupted' ? 'Spur restarted before it saved a stop reason.' :
    session.result || 'No stop reason was saved.';
  const timeline = stopped ? [...session.events,{title:'Session ' + session.status,
    detail:terminalDetail,at:session.endedAt ?? session.startedAt}] : session.events;
  const rows: DetailRow[] = raw ? timeline.map(event => ({kind:'event',event})) : [
    ...trace.local.map(tool => ({kind:'local' as const,tool})), ...trace.rounds.map(round => ({kind:'round' as const,round})),
  ];
  return <SafeAreaView edges={['left','right','bottom']} style={styles.screen}>
    <FlatList data={rows} initialNumToRender={10} windowSize={5} contentContainerStyle={styles.list}
      keyExtractor={(item,index) => item.kind + '-' + index}
      ListHeaderComponent={<>
        <View style={styles.card}>
          <View style={styles.row}>
            <Text style={[styles.label, styles.grow]}>{new Date(session.startedAt).toLocaleString()}</Text>
            <Status value={session.status} />
          </View>
          <Text selectable style={styles.command}>{session.transcript}</Text>
          {session.model && <Text selectable style={styles.modelName}>{session.model}</Text>}
          {session.route && <Text style={styles.label}>{routeLabels[session.route] ?? session.route}</Text>}
          {!!trace.routeReason && <Text selectable style={styles.detail}>{trace.routeReason}</Text>}
          {names.length > 0 && <View style={styles.summaryGroup}>
            <Text style={styles.label}>{'Tools requested' + (roundCount ? ' · ' + roundCount + (roundCount === 1 ? ' model round' : ' model rounds') : '')}</Text>
            <View style={styles.names}>{names.map(name => <Text selectable key={name} style={styles.nameChip}>{name}</Text>)}</View>
          </View>}
          {session.status === 'running' && trace.current && <Text accessibilityLiveRegion="polite" style={styles.current}>{trace.current}</Text>}
          {session.result && <View style={styles.summaryGroup}>
            <Text style={styles.label}>{session.status === 'failed' ? 'Error' : 'Result'}</Text>
            <Text selectable style={styles.observation}>{session.result}</Text>
          </View>}
        </View>
        <TimeBreakdown trace={trace} />
        <View accessibilityRole="tablist" style={styles.tabs}>
          {[{label:'Decisions & tools', showRaw:false}, {label:'Event log', showRaw:true}].map(tab =>
            <Pressable key={tab.label} accessibilityRole="tab" accessibilityLabel={tab.label}
              accessibilityState={{selected:raw === tab.showRaw}} onPress={() => setRaw(tab.showRaw)}
              style={[styles.tab, raw === tab.showRaw && styles.selectedTab]}>
              <Text style={[styles.tabText, raw === tab.showRaw && styles.selectedTabText]}>{tab.label}</Text>
            </Pressable>)}
        </View>
        {trace.partial && <Text style={styles.traceNote}>{session.droppedEvents
          ? (session.droppedEvents === 1 ? '1 earlier event omitted.' : session.droppedEvents + ' earlier events omitted.')
          : 'Some trace details are unavailable.'}</Text>}
      </>}
      ListEmptyComponent={<Text style={styles.traceNote}>{raw
        ? session.status === 'running' ? 'Waiting for the first event…' : 'No events recorded.'
        : session.status === 'running' ? 'Waiting for a decision or tool call…' : 'No model rounds or tool calls were recorded.'}</Text>}
      renderItem={({item}) => {
        if (item.kind === 'round') return <RoundCard round={item.round} scale={scale} />;
        if (item.kind === 'local') return <View style={styles.localCard}><ToolStep tool={item.tool} scale={scale} /></View>;
        const event = item.event;
        return <View style={styles.event}>
          <Text style={styles.eventTime}>+{duration(event.at - session.startedAt)}</Text>
          <View style={styles.grow}>
            <Text selectable style={styles.eventTitle}>{event.title}</Text>
            {event.detail && <Text selectable style={styles.detail}>{event.detail}</Text>}
            {event.durationMs != null && <Text style={styles.muted}>Took {duration(event.durationMs)}</Text>}
          </View>
        </View>;
      }}
    />
  </SafeAreaView>;
}

export function VoiceCommandSessionScreen({route}: NativeStackScreenProps<RootStackParamList, 'VoiceCommandSession'>) {
  const {id} = route.params;
  const read = useCallback(() => getVoiceCommandSession(id), [id]);
  const {data, error, retry} = useSessionData(read, id);
  if (data === undefined || error) return <LoadState error={error} retry={retry} />;
  if (data === null) return <View style={styles.empty}><Text style={styles.title}>Session unavailable</Text></View>;
  return <CommandDetail key={id} session={data} />;
}

const styles = StyleSheet.create({
  screen: {flex:1, backgroundColor:colors.background},
  list: {padding:spacing.md, paddingBottom:spacing.xl},
  card: {backgroundColor:colors.surface, borderRadius:radius.md, padding:spacing.md, marginBottom:10, gap:8},
  pressed: {backgroundColor:colors.surfaceStrong},
  row: {flexDirection:'row', alignItems:'center', gap:spacing.sm},
  grow: {flex:1, minWidth:0},
  title: {fontSize:17, color:colors.text, fontWeight:'600'},
  command: {fontSize:21, fontWeight:'600', color:colors.text},
  label: {fontSize:13, fontWeight:'600', color:'#525A56'},
  muted: {fontSize:13, lineHeight:19, color:'#555F5B'},
  status: {color:'#303936', backgroundColor:'#EDF0ED', paddingHorizontal:8, paddingVertical:4,
    borderRadius:8, overflow:'hidden', fontSize:12, fontWeight:'600'},
  running: {color:'#125B44', backgroundColor:'#DAF2E7'},
  failed: {color:'#8D2925', backgroundColor:'#FFE9E6'},
  sectionTitle: {fontSize:17, fontWeight:'600', color:colors.text},
  total: {fontSize:20, color:colors.text, fontWeight:'700', fontVariant:['tabular-nums']},
  stackedBar: {height:15, flexDirection:'row', overflow:'hidden', borderRadius:6, backgroundColor:'#E6E8E5', marginVertical:4},
  legendRow: {flexDirection:'row', alignItems:'center', gap:8},
  dot: {height:9, width:9, borderRadius:3},
  legendLabel: {fontSize:14, color:'#343A36'},
  metric: {fontSize:14, fontWeight:'600', color:colors.text, fontVariant:['tabular-nums']},
  percent: {fontSize:13, color:'#525A56', minWidth:40, textAlign:'right', fontVariant:['tabular-nums']},
  modelName: {fontSize:15, fontWeight:'600', color:'#55407A'},
  current: {color:'#14624F', fontSize:15, fontWeight:'600'},
  summaryGroup: {gap:5},
  names: {flexDirection:'row', flexWrap:'wrap', gap:5},
  nameChip: {fontFamily:'monospace', fontSize:12, color:'#155744', backgroundColor:'#E6F2EC', borderRadius:4,
    maxWidth:'100%', paddingHorizontal:7, paddingVertical:3},
  tabs: {flexDirection:'row', borderBottomWidth:1, borderColor:colors.border, marginBottom:12},
  tab: {minHeight:44, justifyContent:'center', paddingHorizontal:10, paddingVertical:6, borderBottomWidth:2, borderColor:'transparent'},
  selectedTab: {borderColor:'#23674F'},
  tabText: {fontSize:15, fontWeight:'500', color:'#5C625D'},
  selectedTabText: {fontWeight:'700', color:'#174C3A'},
  traceNote: {fontSize:14, lineHeight:20, color:'#535C55', paddingHorizontal:4, paddingBottom:10},
  stepTrack: {height:4, backgroundColor:'#EEF0EF', borderRadius:2, overflow:'hidden'},
  roundLabel: {fontSize:14, color:'#5F4789', fontWeight:'700'},
  decision: {fontSize:16, lineHeight:22, fontWeight:'600', color:colors.text},
  intentBox: {gap:3, backgroundColor:'#F4F1F8', borderRadius:radius.sm, padding:10},
  intentLabel: {fontSize:12, fontWeight:'600', color:'#584179'},
  toolStep: {gap:5, borderTopWidth:StyleSheet.hairlineWidth, borderColor:colors.border, paddingTop:10, marginTop:2},
  toolLabel: {fontSize:16, color:'#144B3B', fontWeight:'600'},
  toolName: {fontFamily:'monospace', fontSize:13, color:'#255C4B'},
  stepStatus: {fontSize:14, fontWeight:'600', color:'#505752'},
  failureText: {color:'#922B29'},
  observation: {fontSize:15, lineHeight:21, color:colors.text},
  localCard: {paddingHorizontal:spacing.md, paddingBottom:spacing.md, paddingTop:4, borderRadius:radius.md, backgroundColor:colors.surface, marginBottom:10},
  event: {flexDirection:'row', alignItems:'flex-start', gap:12, borderBottomWidth:StyleSheet.hairlineWidth,
    borderColor:colors.border, paddingVertical:12},
  eventTime: {width:76, color:'#555F5B', fontSize:13, lineHeight:21, fontVariant:['tabular-nums']},
  eventTitle: {fontSize:15, lineHeight:21, fontWeight:'600', color:colors.text},
  detail: {fontSize:14, lineHeight:20, color:'#414A46', marginVertical:2},
  empty: {padding:spacing.xl, alignItems:'center', gap:spacing.sm},
  retry: {padding:12, backgroundColor:colors.primary, borderRadius:radius.sm},
  retryText: {color:colors.white, fontWeight:'600'},
});
