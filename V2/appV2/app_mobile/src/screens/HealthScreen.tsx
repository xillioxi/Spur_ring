import { useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import React, { useEffect, useRef, useState } from 'react';
import {
  AppState,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import LinearGradient from 'react-native-linear-gradient';
import { Icon } from '../components/Icon';
import {
  Cover,
  ProgressTrack,
  SleepComposition,
  Trend,
  sections,
  ink,
  paper,
  muted,
  type Section,
  type MetricKey,
} from '../components/HealthVisuals';
import type { RootStackParamList } from '../navigation/types';
import { deviceDisplayName } from '../ring/deviceDisplayName';
import {
  vendorModule,
  type ActivityTotals,
  type LiveMetric,
  type SleepSession,
  type VitalsReading,
} from '../ring/native';
import { useRingStore } from '../ring/store/useRingStore';

type Props = NativeStackScreenProps<RootStackParamList, 'Health'>;
type Result =
  | { kind: 'activity'; data: ActivityTotals }
  | { kind: 'vitals'; data: VitalsReading[] }
  | { kind: 'sleep'; data: SleepSession[] }
  | { kind: 'measure'; data: VitalsReading };

const metrics = {
  hr: ['心率', 'bpm'],
  oxygen: ['血氧', '%'],
  hrv: ['心率变异性', 'ms'],
  temp: ['戒指温度', '°C'],
  stress: ['压力指数', ''],
} as const;
const liveMetrics: LiveMetric[] = ['hr', 'oxygen', 'temp', 'stress'];
const clock = (ms: number) => {
  const t = new Date(ms);
  return (
    String(t.getHours()).padStart(2, '0') +
    ':' +
    String(t.getMinutes()).padStart(2, '0')
  );
};
function localDay(time = Date.now(), offset = 0) {
  const day = new Date(time);
  day.setDate(day.getDate() + offset);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}
function shortDate(time: number) {
  const day = new Date(time);
  return day.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
function format(value: number | undefined, unit: string) {
  return value == null
    ? '—'
    : Math.round(value * 10) / 10 + (unit ? ' ' + unit : '');
}

function HealthButton({
  title,
  onPress,
  disabled,
  variant,
}: {
  title: string;
  onPress: () => void;
  disabled?: boolean;
  variant?: 'secondary';
}) {
  const secondary = variant === 'secondary';
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        secondary && styles.secondaryButton,
        (pressed || disabled) && styles.disabled,
      ]}
    >
      <Text style={[styles.buttonText, secondary && { color: paper }]}>
        {title}
      </Text>
    </Pressable>
  );
}

function Choice({
  label,
  active,
  disabled,
  onPress,
}: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.choice,
        active && styles.selected,
        disabled && styles.disabled,
      ]}
    >
      <Text style={[styles.label, active && styles.selectedLabel]}>
        {label}
      </Text>
    </Pressable>
  );
}
function Row({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.row}>
      <Text style={styles.label}>{label}</Text>
      <Text style={styles.value}>{value}</Text>
    </View>
  );
}
function Reading({ reading }: { reading: VitalsReading }) {
  return (
    <>
      {(Object.keys(metrics) as (keyof typeof metrics)[]).map(
        key =>
          reading[key] != null && (
            <Row
              key={key}
              label={metrics[key][0]}
              value={format(reading[key], metrics[key][1])}
            />
          ),
      )}
    </>
  );
}
const goalLabels = {
  steps: '步数（步）',
  calories: '活动消耗（kcal）',
  distance: '距离（米）',
} as const;
function ActivityGoalsEditor({
  onSave,
}: {
  onSave: (g: ActivityTotals) => void;
}) {
  const [fields, setFields] = useState<Record<
    keyof ActivityTotals,
    string
  > | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function edit() {
    setBusy(true);
    setMessage('');
    try {
      const sdk = vendorModule();
      if (fields) {
        const { steps, calories, distance } = fields;
        if (
          ![steps, calories, distance].every(
            s => /^\d+$/.test(s) && +s > 0 && +s <= 2147483647,
          )
        ) {
          setMessage('每项目标都需要填写有效的正整数。');
          return;
        }
        await sdk.setActivityGoals(+steps, +calories, +distance);
        onSave({ steps: +steps, calories: +calories, distance: +distance });
        setMessage('每日活动目标已保存。');
        setFields(null);
      } else {
        const g = await sdk.getActivityGoals();
        setFields({
          steps: String(g.steps),
          calories: String(g.calories),
          distance: String(Math.round(g.distance)),
        });
      }
    } catch (e) {
      setMessage(e instanceof Error ? e.message : '无法更新目标，请重试。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={styles.card}>
      {fields &&
        (Object.keys(goalLabels) as (keyof ActivityTotals)[]).map(k => (
          <View key={k} style={styles.row}>
            <Text style={styles.label}>{goalLabels[k]}</Text>
            <TextInput
              accessibilityLabel={goalLabels[k]}
              keyboardType="number-pad"
              editable={!busy}
              style={styles.input}
              value={fields[k]}
              onChangeText={v => setFields(prev => prev && { ...prev, [k]: v })}
            />
          </View>
        ))}
      <HealthButton
        title={fields ? '保存每日目标' : '编辑每日活动目标'}
        disabled={busy}
        variant="secondary"
        onPress={edit}
      />
      {fields && (
        <Choice
          label="取消"
          disabled={busy}
          onPress={() => {
            setFields(null);
            setMessage('');
          }}
        />
      )}
      {!!message && (
        <Text accessibilityLiveRegion="polite" style={styles.note}>
          {message}
        </Text>
      )}
    </View>
  );
}
const activityFields = [
  ['steps', '步数', '步', '#ABE4CD'],
  ['distance', '距离', 'm', '#ABCEE7'],
  ['calories', '活动消耗', 'kcal', '#EDC29F'],
] as const;

function ActivityCards({
  totals,
  goals,
}: {
  totals?: ActivityTotals;
  goals?: ActivityTotals;
}) {
  const shades = {
    steps: sections.activity.shade,
    distance: sections.vitals.shade,
    calories: sections.measure.shade,
  };
  return (
    <View style={styles.activityStack}>
      {activityFields.map(([key, label, unit, color]) => (
        <LinearGradient
          key={key}
          colors={[shades[key], '#1B262A']}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={styles.card}
        >
          <Text style={[styles.label, { color }]}>{label}</Text>
          <View style={styles.activitySummary}>
            <Text style={styles.amount}>{format(totals?.[key], unit)}</Text>
            <View style={styles.progressColumn}>
              <ProgressTrack
                value={totals?.[key]}
                goal={goals?.[key]}
                color={color}
              />
              {goals?.[key] != null && (
                <Text style={styles.small}>
                  目标 {format(goals[key], unit)}
                </Text>
              )}
            </View>
          </View>
        </LinearGradient>
      ))}
    </View>
  );
}

function Results({
  result,
  limit,
}: {
  result: Exclude<Result, { kind: 'activity' }>;
  limit: number;
}) {
  if (result.kind === 'measure') {
    return (
      <View style={styles.card}>
        <Text style={styles.subhead}>
          最近一次成功测量 · {clock(result.data.time)}
        </Text>
        <Reading reading={result.data} />
      </View>
    );
  }
  if (!result.data.length)
    return (
      <Text style={styles.note}>
        No {sections[result.kind].label.toLowerCase()} readings for this day.
      </Text>
    );
  if (result.kind === 'vitals') {
    const sorted = [...result.data].sort((a, b) => a.time - b.time);
    return (
      <>
        {(Object.keys(metrics) as MetricKey[]).map(key => {
          const samples = sorted.filter(r => r[key] != null);
          if (!samples.length) return null;
          const last = samples[samples.length - 1];
          return (
            <LinearGradient
              key={key}
              colors={[sections.vitals.shade, '#1C282E']}
              style={styles.card}
            >
              <Row
                label={metrics[key][0]}
                value={format(last[key], metrics[key][1])}
              />
              <Trend
                samples={samples}
                metric={key}
                color={sections.vitals.accent}
              />
              <View style={styles.row}>
                <Text style={styles.small}>{clock(samples[0].time)}</Text>
                <Text style={styles.small}>
                  {samples.length} 次记录 · {clock(last.time)}
                </Text>
              </View>
            </LinearGradient>
          );
        })}
        <Text style={styles.subhead}>测量明细</Text>
        {sorted
          .reverse()
          .slice(0, limit)
          .map((r, i) => (
            <View style={styles.card} key={r.time + '-' + i}>
              <Text style={styles.small}>{clock(r.time)}</Text>
              <Reading reading={r} />
            </View>
          ))}
      </>
    );
  }
  return (
    <>
      {result.data.map((r, i) => (
        <LinearGradient
          colors={[sections.sleep.shade, '#242532']}
          style={styles.card}
          key={r.start + '-' + i}
        >
          <Row
            label={r.nap ? '小睡' : '夜间睡眠'}
            value={format(r.minutes, '分钟')}
          />
          <Text style={styles.small}>
            {shortDate(r.start)} {clock(r.start)} – {shortDate(r.end)}{' '}
            {clock(r.end)}
          </Text>
          <SleepComposition session={r} />
        </LinearGradient>
      ))}
    </>
  );
}

// Native Health has one pending callback across all screen instances.
let healthQueue = Promise.resolve();

async function fetchResult(
  address: string,
  section: Section,
  date: number,
  metric: LiveMetric,
): Promise<Result> {
  const sdk = vendorModule();
  switch (section) {
    case 'activity':
      return {
        kind: section,
        data: await sdk.readRingHealth(address, section, date),
      };
    case 'sleep':
      return {
        kind: section,
        data: await sdk.readRingHealth(address, section, date),
      };
    case 'vitals':
      return {
        kind: section,
        data: await sdk.readRingHealth(address, section, date),
      };
    case 'measure':
      return {
        kind: section,
        data: await sdk.readRingHealth(address, metric, date),
      };
  }
}

function Dashboard({
  address,
  ready,
  device,
  openDevice,
}: {
  address?: string;
  ready: boolean;
  device: string;
  openDevice: () => void;
}) {
  const [goals, setGoals] = useState<ActivityTotals>();
  useEffect(() => {
    if (!address) return;
    let active = true;
    async function load() {
      try {
        const saved = await vendorModule().getActivityGoals();
        if (active) setGoals(saved);
      } catch {
        /* Progress stays empty until a goal is available. */
      }
    }
    load();
    return () => {
      active = false;
    };
  }, [address]);
  const [section, setSection] = useState<Section>('activity');
  const [day, setDay] = useState(() => localDay());
  const [metric, setMetric] = useState<LiveMetric>('hr');
  const [cache, setCache] = useState<Record<string, Result>>({});
  const [busy, setBusy] = useState(false);
  const focused = useIsFocused();
  const [foreground, setForeground] = useState(
    AppState.currentState !== 'background' &&
      AppState.currentState !== 'inactive',
  );
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state =>
      setForeground(state === 'active'),
    );
    return () => subscription.remove();
  }, []);
  const [refresh, setRefresh] = useState(0);
  const measureRequested = useRef(false);
  const [error, setError] = useState('');
  const [limit, setLimit] = useState(12);
  const historical = section === 'sleep' || section === 'vitals';
  const today = localDay();
  const date = historical ? day : today;
  const key = section + '/' + date + (section === 'measure' ? metric : '');
  const result = cache[key];
  function choose(action: () => void) {
    setError('');
    setLimit(12);
    action();
  }
  function requestRead() {
    if (busy || !ready) return;
    measureRequested.current = section === 'measure';
    setRefresh(value => value + 1);
  }

  useEffect(() => {
    const startMeasurement = measureRequested.current;
    measureRequested.current = false;
    setError('');
    if (
      !address ||
      !ready ||
      !focused ||
      !foreground ||
      (section === 'measure' && !startMeasurement)
    ) {
      setBusy(false);
      return;
    }
    let current = true;
    setBusy(true);
    healthQueue = healthQueue.then(async () => {
      if (!current) return;
      try {
        const next = await fetchResult(address, section, date, metric);
        if (current) setCache(previous => ({ ...previous, [key]: next }));
      } catch (e) {
        if (current)
          setError(e instanceof Error ? e.message : '读取失败，请重试。');
      } finally {
        if (current) setBusy(false);
      }
    });
    return () => {
      current = false;
    };
  }, [
    address,
    ready,
    focused,
    foreground,
    section,
    date,
    metric,
    key,
    refresh,
  ]);
  const steps = result?.kind === 'activity' ? result.data.steps : undefined;
  const fraction =
    steps != null && goals?.steps && goals.steps > 0
      ? steps / goals.steps
      : undefined;
  let value = '—';
  let caption = '';
  switch (section) {
    case 'activity':
      value = steps == null ? '—' : steps.toLocaleString();
      caption =
        fraction == null
          ? '今日步数'
          : '步 · 已完成每日目标的 ' + Math.round(fraction * 100) + '%';
      break;
    case 'sleep':
      if (result?.kind === 'sleep' && result.data.length) {
        const minutes = result.data.reduce((sum, r) => sum + r.minutes, 0);
        value = Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm';
      }
      caption = '睡眠记录总时长';
      break;
    case 'vitals':
      if (result?.kind === 'vitals') value = String(result.data.length);
      caption = '当日健康记录';
      break;
    case 'measure':
      if (result?.kind === 'measure')
        value = format(result.data[metric], metrics[metric][1]);
      caption = metrics[metric][0] + ' · 最近一次测量';
      break;
  }
  const current = sections[section];
  return (
    <>
      <Cover
        section={section}
        date={shortDate(historical ? day : today)}
        device={device}
        value={value}
        caption={caption}
        progress={fraction}
      />
      <View style={styles.body}>
        <View style={styles.tabs}>
          {(Object.keys(sections) as Section[]).map(id => {
            const entry = sections[id];
            return (
              <SectionTab
                key={id}
                label={entry.label}
                icon={entry.icon}
                accent={entry.accent}
                active={section === id}
                disabled={busy && section === 'measure'}
                onPress={() => choose(() => setSection(id))}
              />
            );
          })}
        </View>
        <View style={styles.heading}>
          <Icon name={current.icon} color={current.accent} size={22} />
          <Text accessibilityRole="header" style={styles.title}>
            {current.label}
          </Text>
        </View>
        {historical && (
          <View style={styles.dates}>
            <Choice
              label="前一天"
              onPress={() => choose(() => setDay(localDay(day, -1)))}
            />
            <Text style={styles.value}>
              {shortDate(day)}, {new Date(day).getFullYear()}
            </Text>
            <Choice
              label="后一天"
              disabled={day >= today}
              onPress={() => choose(() => setDay(localDay(day, 1)))}
            />
          </View>
        )}
        {section === 'measure' && (
          <>
            <View style={styles.choices}>
              {liveMetrics.map(id => (
                <Choice
                  key={id}
                  label={metrics[id][0]}
                  active={id === metric}
                  disabled={busy}
                  onPress={() => choose(() => setMetric(id))}
                />
              ))}
            </View>
            <Text style={styles.note}>请戴好戒指，测量时保持手指静止。</Text>
          </>
        )}
        {!address ? (
          <View style={styles.card}>
            <Text style={styles.subhead}>连接戒指以查看健康数据</Text>
            <HealthButton title="我的戒指" onPress={openDevice} />
          </View>
        ) : (
          <>
            {!ready && (
              <Text style={styles.note}>
                录音或同步结束后即可读取健康数据。
              </Text>
            )}
            {section === 'measure' ? (
              <HealthButton
                disabled={busy || !ready}
                title={busy ? '测量中…' : '开始测量'}
                onPress={requestRead}
              />
            ) : (
              ready &&
              (busy ? (
                <Text style={styles.note} accessibilityLiveRegion="polite">
                  正在从戒指同步…
                </Text>
              ) : (
                <Choice label={error ? '重试' : '刷新'} onPress={requestRead} />
              ))
            )}
          </>
        )}
        {!!error && (
          <Text accessibilityLiveRegion="polite" style={styles.error}>
            {error}
          </Text>
        )}
        {section === 'activity' && (
          <ActivityCards
            totals={result?.kind === 'activity' ? result.data : undefined}
            goals={goals}
          />
        )}
        {!!result && result.kind !== 'activity' && (
          <Results result={result} limit={limit} />
        )}
        {section === 'activity' && !!address && (
          <ActivityGoalsEditor onSave={setGoals} />
        )}
        {result?.kind === 'vitals' && result.data.length > limit && (
          <Choice label="显示更多记录" onPress={() => setLimit(limit + 12)} />
        )}
      </View>
    </>
  );
}

export function HealthScreen({ navigation }: Props) {
  const { selectedDevice, status } = useRingStore();
  const online =
    selectedDevice && ['connected', 'recording', 'syncing'].includes(status);
  return (
    <SafeAreaView style={styles.root} edges={['bottom']}>
      <ScrollView contentContainerStyle={styles.content}>
        <Dashboard
          key={online ? selectedDevice.id : 'offline'}
          address={online ? selectedDevice.id : undefined}
          ready={!!online && status === 'connected'}
          device={online ? deviceDisplayName(selectedDevice) : '戒指未连接'}
          openDevice={() => navigation.navigate('Device')}
        />
      </ScrollView>
    </SafeAreaView>
  );
}

function SectionTab({
  label,
  icon,
  accent,
  active,
  disabled,
  onPress,
}: {
  label: string;
  icon: string;
  accent: string;
  active: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityState={{ selected: active, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.tab, active && styles.tabActive]}
    >
      <Icon name={icon} color={active ? accent : muted} size={20} />
      <Text style={[styles.tabText, active && { color: accent }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: ink },
  content: { paddingBottom: 32 },
  body: { paddingHorizontal: 16, gap: 12 },
  tabs: {
    flexDirection: 'row',
    gap: 3,
    padding: 4,
    borderRadius: 22,
    backgroundColor: '#192326',
  },
  tab: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingVertical: 10,
    borderRadius: 18,
  },
  tabActive: { backgroundColor: '#304144' },
  tabText: { color: muted, fontSize: 12, textAlign: 'center' },
  heading: { flexDirection: 'row', gap: 9, alignItems: 'center', marginTop: 9 },
  title: { fontSize: 23, color: paper, fontWeight: '600' },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  dates: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 4,
  },
  choice: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 13,
    borderRadius: 20,
    backgroundColor: '#243034',
  },
  selected: { backgroundColor: '#38534D' },
  selectedLabel: { color: '#CEEFDF' },
  disabled: { opacity: 0.48 },
  card: {
    borderRadius: 20,
    backgroundColor: '#1C292B',
    padding: 16,
    gap: 9,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#B3D9D01D',
  },
  activityStack: { gap: 8 },
  activitySummary: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 16,
  },
  amount: { color: paper, fontFamily: 'serif', fontSize: 27, flexGrow: 1 },
  progressColumn: { minWidth: 96, flexGrow: 1, flexBasis: '40%', gap: 6 },
  small: { fontSize: 12, color: muted },
  subhead: { fontSize: 17, color: paper, fontWeight: '600' },
  label: { color: muted, fontSize: 15 },
  value: { color: paper, fontSize: 18, fontVariant: ['tabular-nums'] },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingVertical: 3,
    flexWrap: 'wrap',
  },
  note: { fontSize: 14, color: muted, lineHeight: 22 },
  error: { fontSize: 15, color: '#FFB4A5' },
  input: {
    minWidth: 96,
    minHeight: 44,
    borderBottomWidth: 1,
    borderColor: muted,
    color: paper,
    textAlign: 'right',
  },
  button: {
    backgroundColor: '#B9E2D3',
    borderRadius: 26,
    minHeight: 48,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  buttonText: { color: '#17332D', fontSize: 15, fontWeight: '600' },
  secondaryButton: { backgroundColor: '#304143' },
});
