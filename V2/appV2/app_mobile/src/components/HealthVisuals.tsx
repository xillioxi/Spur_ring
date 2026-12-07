import React from 'react';
import { ImageBackground, StyleSheet, Text, View } from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import Svg, { Circle, Path } from 'react-native-svg';
import { Icon } from './Icon';
import type { SleepSession, VitalsReading } from '../ring/native';

export const ink = '#101719';
export const paper = '#F0F4F2';
export const muted = '#B5C5C5';
export const sections = {
  activity: {
    label: '今日活动',
    icon: 'analytics',
    accent: '#ABE4CD',
    shade: '#203B36',
  },
  vitals: {
    label: '健康记录',
    icon: 'health',
    accent: '#AACFEB',
    shade: '#223845',
  },
  sleep: { label: '睡眠', icon: 'clock', accent: '#D0C1EA', shade: '#343144' },
  measure: {
    label: '即时测量',
    icon: 'wave',
    accent: '#EAC9AB',
    shade: '#40352E',
  },
};
export type Section = keyof typeof sections;

export function Cover({
  section,
  date,
  value,
  caption,
  progress,
  device,
}: {
  section: Section;
  date: string;
  value: string;
  caption: string;
  progress?: number;
  device: string;
}) {
  const { accent, icon } = sections[section];
  const arc = 'M 18 76 A 116 116 0 0 1 210 76';
  // A circle through these endpoints has a central angle of 2 * asin(96 / 116).
  const length = 232 * Math.asin(96 / 116);
  return (
    <ImageBackground
      source={require('../assets/health/alpine.jpg')}
      resizeMode="cover"
      style={s.cover}
    >
      <LinearGradient
        colors={['#051C2945', '#0A1A2412', '#0A151CD9', ink]}
        locations={[0, 0.3, 0.86, 1]}
        style={StyleSheet.absoluteFill}
      />
      <View style={s.coverMeta}>
        <Text style={s.metaText}>{date}</Text>
        <View style={s.device}>
          <Icon name="ring" size={14} color={paper} />
          <Text numberOfLines={1} style={s.deviceText}>
            {device}
          </Text>
        </View>
      </View>
      <View style={s.gauge}>
        {section === 'activity' && (
          <Svg width={228} height={84} viewBox="0 0 228 84" style={s.arc}>
            <Path
              d={arc}
              stroke="#D4E9E655"
              fill="none"
              strokeWidth={3}
              strokeLinecap="round"
            />
            {progress != null && progress > 0 && (
              <Path
                d={arc}
                stroke={accent}
                fill="none"
                strokeWidth={3}
                strokeLinecap="round"
                strokeDasharray={[length, length]}
                strokeDashoffset={length * (1 - Math.min(progress, 1))}
              />
            )}
          </Svg>
        )}
        <Icon name={icon} size={20} color={accent} />
        <Text style={s.heroValue}>{value}</Text>
        <Text style={s.caption}>{caption}</Text>
      </View>
    </ImageBackground>
  );
}

export function ProgressTrack({
  value,
  goal,
  color,
}: {
  value?: number;
  goal?: number;
  color: string;
}) {
  const ratio =
    value != null && goal != null && goal > 0
      ? Math.min(1, Math.max(0, value / goal))
      : 0;
  return (
    <View style={s.track}>
      <View
        style={{
          height: 5,
          borderRadius: 3,
          backgroundColor: color,
          width: `${ratio * 100}%`,
        }}
      />
    </View>
  );
}

const stages = [
  ['deep', '深睡', '#9C91DB'],
  ['light', '浅睡', '#AECEE8'],
  ['rem', '快速眼动睡眠', '#E3B4D4'],
  ['awake', '清醒', '#DEC6A0'],
] as const;
export function SleepComposition({ session }: { session: SleepSession }) {
  if (session.nap || !stages.some(([key]) => session[key] > 0)) return null;
  return (
    <View style={s.sleep}>
      <View style={s.stageBar}>
        {stages.map(
          ([key, , color]) =>
            session[key] > 0 && (
              <View
                key={key}
                style={{ flex: session[key], backgroundColor: color }}
              />
            ),
        )}
      </View>
      {stages.map(
        ([key, label, color]) =>
          session[key] != null && (
            <View style={s.legend} key={key}>
              <View style={[s.dot, { backgroundColor: color }]} />
              <Text style={s.legendLabel}>{label}</Text>
              <Text style={s.legendValue}>{session[key]} 分钟</Text>
            </View>
          ),
      )}
    </View>
  );
}

export type MetricKey = Exclude<keyof VitalsReading, 'time'>;
export function Trend({
  samples,
  metric,
  color,
}: {
  samples: VitalsReading[];
  metric: MetricKey;
  color: string;
}) {
  // The caller supplies ordered samples with a value for this metric.
  const values = samples.map(r => r[metric]!);
  const min = values.reduce((a, b) => Math.min(a, b), values[0]);
  const max = values.reduce((a, b) => Math.max(a, b), values[0]);
  const start = samples[0].time;
  const span = samples[samples.length - 1].time - start;
  const pts = samples.map((r, i) => ({
    x: span ? 8 + (304 * (r.time - start)) / span : 160,
    y: max === min ? 21 : 35 - (28 * (values[i] - min)) / (max - min),
  }));
  const last = pts[pts.length - 1];
  return (
    <Svg
      height={44}
      width="100%"
      viewBox="0 0 320 44"
      preserveAspectRatio="none"
      accessible={false}
    >
      <Path d="M8 37 H312" stroke="#9AB6BC32" strokeDasharray="2 5" />
      <Path
        d={pts.map(({ x, y }, i) => (i ? 'L' : 'M') + x + ' ' + y).join(' ')}
        fill="none"
        stroke={color}
        strokeWidth={2.2}
        strokeLinejoin="round"
      />
      <Circle cx={last.x} cy={last.y} r={3.5} fill={color} />
    </Svg>
  );
}
const s = StyleSheet.create({
  cover: {
    backgroundColor: '#244552',
    paddingHorizontal: 20,
    paddingTop: 12,
    paddingBottom: 26,
  },
  coverMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  metaText: { color: paper, fontSize: 14, fontWeight: '600' },
  device: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    maxWidth: '57%',
    paddingHorizontal: 10,
    paddingVertical: 5,
    backgroundColor: '#102B35A8',
    borderRadius: 18,
  },
  deviceText: { color: paper, fontSize: 12, flexShrink: 1 },
  gauge: {
    alignItems: 'center',
    alignSelf: 'center',
    minWidth: 228,
    marginTop: 16,
    paddingTop: 45,
    paddingHorizontal: 12,
  },
  arc: { position: 'absolute', top: 0, alignSelf: 'center' },
  heroValue: {
    color: '#fff',
    fontFamily: 'serif',
    fontSize: 49,
    lineHeight: 65,
    textAlign: 'center',
    fontVariant: ['tabular-nums'],
  },
  caption: {
    color: paper,
    fontSize: 14,
    fontWeight: '500',
    textAlign: 'center',
  },
  track: {
    height: 5,
    borderRadius: 3,
    backgroundColor: '#ABC5BC36',
    overflow: 'hidden',
  },
  sleep: { gap: 8 },
  stageBar: {
    height: 13,
    overflow: 'hidden',
    borderRadius: 8,
    flexDirection: 'row',
    marginVertical: 5,
  },
  legend: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  legendLabel: { flex: 1, color: muted, fontSize: 14 },
  legendValue: { color: paper, fontSize: 14 },
});
