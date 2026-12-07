import { create } from 'zustand';
import type { LiveAudioSource } from './ringPhoneControlSettings';

type LiveDiagnostic = {
  id: string;
  source: LiveAudioSource;
  audio: boolean;
  provider: 'connecting' | 'connected' | 'sending' | 'transcribing' | 'failed';
  detail?: string;
};

// Keep only connection state for the latest press, without words, audio, or credentials.
export const useLastLiveAudio = create<{last?: LiveDiagnostic}>(() => ({}));

export function startLiveDiagnostic(id: string, source: LiveAudioSource) {
  useLastLiveAudio.setState({last:{id, source, audio:false, provider:'connecting'}});
}

export function updateLiveDiagnostic(id: string, update: Partial<Pick<LiveDiagnostic, 'audio'|'provider'|'detail'>>) {
  const {last} = useLastLiveAudio.getState();
  if (last?.id === id) useLastLiveAudio.setState({last:{...last, ...update}});
}
