import { sameRecording } from '../ring/recordingIdentity';
import { useRecordingStore } from '../ring/store/useRecordingStore';
import type { RingRecording } from '../ring/types';
import { RingAssistantTurn } from './ringAssistant';
import { captionDeadline } from './captionDeadline';
import { reportRingCommandResult, ringPhoneControlEnabled } from './ringPhoneControlSettings';
import { transcribe } from './transcriptionApi';

const maxAgeMs = 2 * 60_000;
let pending = Promise.resolve();

// Called only by the successful live transfer, never by a store subscription or rehydration.
export function processLiveRingRecording(
  file: RingRecording, finishedAt: number, enabledAtStart: Promise<boolean>,
  sameConnection: () => boolean,
): Promise<void> {
  const stored = () => useRecordingStore.getState().files.find(f => sameRecording(f.uri, file.uri));
  const remaining = () => maxAgeMs - (Date.now() - finishedAt);
  async function process() {
    if (!(await enabledAtStart) || !sameConnection() || remaining() <= 0 ||
        !(await ringPhoneControlEnabled())) return;
    const original = stored();
    if (!original || original.transcript) return;
    const startedAt = original.commandRecordedAt ?? finishedAt;
    const overlayId = 'stored-' + startedAt;
    const turn = new RingAssistantTurn(finishedAt, sameConnection);
    const store = useRecordingStore.getState();
    const controller = new AbortController();
    const stopTimeout = captionDeadline(remaining(), () => {
      turn.cancel('The ring command timed out.', 'failed');
      controller.abort();
    });
    store.setRecognition(file.uri, { recognitionState: 'working', recognitionError: undefined, recognitionErrorCode: undefined });
    try {
      const transcript = await transcribe(file, controller.signal);
      const latest = stored();
      if (!latest || (latest.transcript && latest.transcript !== transcript)) return;
      store.setTranscript(file.uri, transcript);
      if (!sameConnection() || controller.signal.aborted || remaining() <= 0 ||
          !(await ringPhoneControlEnabled())) return;
      const result = await turn.run(transcript, controller.signal, {
        source:'ring', transcription:'saved', startedAt, releasedAt:finishedAt, overlayId,
      });
      if (result) reportRingCommandResult(result, overlayId);
    } catch (error) {
      const reason = controller.signal.aborted ? 'The ring command timed out.' :
        error instanceof Error ? error.message : 'The ring command could not finish.';
      if (!stored()) return;
      if (!stored()?.transcript) {
        store.setRecognition(file.uri, { recognitionState: 'failed', recognitionError: reason,
          recognitionErrorCode: (error as { code?: string } | null)?.code });
      }
      reportRingCommandResult(reason);
    } finally {
      stopTimeout();
    }
  }
  // Preserve spoken order across final transcripts, including multi-step commands.
  pending = pending.then(process).catch(() => {
    reportRingCommandResult('Spur could not check ring control settings.');
  });
  return pending;
}
