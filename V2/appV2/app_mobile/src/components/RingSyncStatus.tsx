import React from 'react';
import { Platform, Text, type StyleProp, type TextStyle } from 'react-native';
import { useRingStore } from '../ring/store/useRingStore';

export function RingSyncStatus({ style, device }: { style: StyleProp<TextStyle>; device?: boolean }) {
  const stage = useRingStore(state => state.syncStage);
  const percent = useRingStore(state => state.syncProgress);
  const resuming = useRingStore(state => state.resumingRecording);
  const current = useRingStore(state => state.currentSyncFile);
  const total = useRingStore(state => state.totalSyncFiles);
  let text: string;
  if (Platform.OS !== 'android') {
    const label = resuming ? '正在续传戒指录音' : device ? '正在下载录音' : '正在同步戒指录音';
    text = `${label} · ${percent}%`;
  } else if (stage === 'waiting') {
    text = resuming ? 'Waiting for the ring to resume…' : 'Checking the ring for recordings…';
  } else if (stage === 'saving') {
    text = 'Finishing recording sync…';
  } else {
    const label = resuming ? 'Resuming recording' : 'Downloading recording';
    const number = current > 0 && current <= total && total > 1 ? ` ${current} of ${total}` : '';
    text = `${label}${number} · ${percent}%`;
  }
  return <Text style={style}>{text}</Text>;
}
