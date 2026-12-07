import { NativeModules } from 'react-native';
import type { RingRecording } from '../ring/types';
import { sameRecording } from '../ring/recordingIdentity';
import { useRecordingStore } from '../ring/store/useRecordingStore';
import { liveRingTranscriptionEnabled, ringPhoneControlEnabled, reportRingCommandResult } from './ringPhoneControlSettings';
import { RingAssistantTurn } from './ringAssistant';
import { transcribe } from './transcriptionApi';
import { RingScribe } from './ringScribe';
import { captionDeadline } from './captionDeadline';
import { startLiveDiagnostic, updateLiveDiagnostic } from './ringAudioDiagnostic';

let mostRecentTake: string | undefined;

export type RingAudioEvent = {
  phase: 'start' | 'pcm' | 'pcm_end' | 'end' | 'error';
  sessionId: string;
  startedAt: number;
  source?: 'ring' | 'phone';
  pcmBase64?: string;
  sampleRate?: number;
  pcmComplete?: boolean;
  file?: RingRecording;
  message?: string;
  reasonCode?: string;
};

/** One witnessed physical take owns both realtime and file fallback, including its single action. */
export class RingCaptionTake {
  readonly commands = ringPhoneControlEnabled().catch(() => false);
  private controller = new AbortController();
  private text = '';
  private scribe = new RingScribe(value => {
    if (!this.text && value) updateLiveDiagnostic(this.id, {provider:'transcribing'});
    this.text = value;
    if (value) this.show('partial', value);
  }, (reason?: string) => {
    if (this.controller.signal.aborted || this.noStream) return;
    const detail = reason || 'Connection to ElevenLabs was interrupted.';
    updateLiveDiagnostic(this.id, {provider:'failed', detail});
    if (this.source === 'phone') { this.fail(detail); return; }
    this.noStream = true;
    if (!this.task) this.show('transcribing', detail + ' Waiting for saved ring audio…');
  }, stage => updateLiveDiagnostic(this.id, {provider:stage}));
  private noStream = false;
  private hasAudio = false;
  private completeRingPcm = false;
  private releasedAt?: number;
  private lastPhase = '';
  private files: RingRecording[] = [];
  private task?: Promise<void>;
  private finalText?: string;
  private stopFallback?: () => void;
  private stopPhoneWatch?: () => void;
  private lastPhonePcmAt = 0;
  private expiredWait = false;
  private overlayId: string;
  private readonly assistant: RingAssistantTurn;

  constructor(readonly id: string, readonly startedAt: number, readonly source: 'ring' | 'phone' = 'ring') {
    this.assistant = new RingAssistantTurn(startedAt);
    mostRecentTake = this.overlayId = id;
    startLiveDiagnostic(id, source);
    this.show('listening', this.source === 'phone' ? 'Starting phone microphone…' : 'Waiting for ring audio…');
    if (this.source === 'phone') { this.lastPhonePcmAt = Date.now(); this.watchPhoneAudio(); }
    // The authenticated recording press starts the handshake while the ring starts its stream.
    void this.scribe.start();
  }
  useNativeSession(id: string) {
    if (id === this.overlayId) return;
    // Both identifiers refer to this witnessed press; carry any tap dismissal to the native ID.
    NativeModules.SpurTranscriptOverlay?.linkSession?.(this.overlayId, id);
    this.overlayId = id;
    this.show('listening', this.source === 'phone' ? 'Starting phone microphone…' : 'Waiting for ring audio…');
  }
  private show(phase: string, text: string) {
    if (this.controller.signal.aborted || mostRecentTake !== this.id) return;
    this.lastPhase = phase;
    NativeModules.SpurTranscriptOverlay?.update(this.overlayId, phase, text.slice(-480));
  }
  audio(event: RingAudioEvent) {
    if ((event.source ?? 'ring') !== this.source || this.controller.signal.aborted) return;
    if (event.phase === 'pcm_end' && this.hasAudio && !this.noStream) {
      // The native decoder only issues this after validating all packets and draining the codec.
      void this.scribe.finish();
      if (this.source === 'ring') {
        this.completeRingPcm = true;
        if (this.releasedAt !== undefined) this.finishReleasedRing();
      }
    } else if (event.phase === 'end' && this.source === 'phone') {
      if (this.task) return;
      this.releasedAt ??= Date.now();
      this.stopPhoneWatch?.();
      if (event.pcmComplete !== true || !this.hasAudio) {
        this.fail('No complete audio from the phone microphone. Press the ring to try again.');
      } else this.startFinal();
    } else if (event.phase === 'end' && this.source === 'ring') {
      this.releasedAt ??= Date.now();
      if (event.reasonCode && event.message) updateLiveDiagnostic(this.id, {detail:event.message});
      if (event.pcmComplete === true && this.hasAudio) this.completeRingPcm = true;
      if (event.pcmComplete === false) {
        this.completeRingPcm = false;
        this.noStream = true;
        this.scribe.cancel();
      }
      if (event.file) {
        useRecordingStore.getState().merge([event.file]);
        this.acceptFile(event.file);
      }
      this.finishReleasedRing();
    } else if (event.phase === 'pcm' && event.pcmBase64 && !this.task && event.sampleRate === 16000) {
      if (!this.hasAudio) updateLiveDiagnostic(this.id, {audio:true});
      if (this.source === 'phone') this.lastPhonePcmAt = Date.now();
      this.hasAudio = true;
      if (this.noStream) return;
      if (this.lastPhase === 'listening') this.show('transcribing', this.source === 'phone' ? 'Listening on the phone microphone…' : 'Listening to the ring…');
      this.scribe.feed(event.pcmBase64);
    } else if (event.phase === 'error' && !this.task) {
      if (event.message) updateLiveDiagnostic(this.id, {detail:event.message});
      if (this.source === 'phone') {
        this.fail(event.message || 'Phone microphone stopped. Check microphone access and try again.');
        return;
      }
      if (this.completeRingPcm) {
        // Older bridges report an Ogg/save failure as an error after validated pcm_end.
        if (this.releasedAt !== undefined) this.finishReleasedRing();
        return;
      }
      this.noStream = true;
      this.scribe.cancel();
      this.show('waiting', event.message || 'Waiting for the saved ring recording…');
      this.waitForFile();
      if (this.files[0]) this.startFinal(this.files[0]);
    }
  }
  stopped() {
    if (this.releasedAt !== undefined) return;
    this.releasedAt = Date.now();
    if (!this.task && !this.controller.signal.aborted) {
      if (this.source === 'phone') {
        this.stopPhoneWatch?.();
        this.show('transcribing', this.text || 'Finishing live transcription…');
        this.stopPhoneWatch = captionDeadline(5000, () => this.fail('Phone audio did not finish. Press the ring to try again.'));
        return;
      }
      this.finishReleasedRing();
    }
  }
  private finishReleasedRing() {
    if (this.task || this.controller.signal.aborted) return;
    if (this.completeRingPcm && !this.noStream) {
      // A matching file arriving first must not time out the provider's final commit.
      this.stopFallback?.();
      this.stopFallback = undefined;
      if (this.files[0]) { this.startFinal(this.files[0]); return; }
      this.show('transcribing', this.text || 'Finishing live transcription…');
      void this.scribe.finish().then(text => {
        if (this.task || this.controller.signal.aborted) return;
        if (text && !this.noStream) this.startFinal();
        else {
          this.noStream = true;
          this.finishReleasedRing();
        }
      });
    } else if (this.files[0] && (this.noStream || !this.hasAudio)) {
      this.startFinal(this.files[0]);
    } else {
      if (this.hasAudio && !this.noStream) this.show('transcribing', this.text || 'Finishing live transcription…');
      else if (this.lastPhase !== 'waiting') this.show('waiting', this.text || 'Waiting for the saved ring recording…');
      this.waitForFile();
    }
  }
  private watchPhoneAudio() {
    const timeout = 12_000;
    // The native microphone emits PCM even during silence. Check once per interval.
    this.stopPhoneWatch = captionDeadline(timeout, () => {
      if (Date.now() - this.lastPhonePcmAt >= timeout) {
        this.fail('Phone microphone audio is unavailable. Check microphone access and press the ring again.');
      } else this.watchPhoneAudio();
    });
  }
  private waitForFile() {
    if (this.stopFallback) return;
    this.stopFallback = captionDeadline(45000, () => {
      this.expiredWait = this.noStream = true;
      this.scribe.cancel();
      this.show('error', 'Ring audio has not arrived. Check recording sync in My ring.');
    });
  }
  acceptFile(file: RingRecording) {
    if (this.source !== 'ring') return;
    if (!this.files.some(other => sameRecording(other.uri, file.uri))) this.files.push(file);
    if (this.finalText) this.save(file, this.finalText);
    if (this.task || this.controller.signal.aborted) return;
    if ((this.completeRingPcm && this.releasedAt !== undefined) || this.noStream || !this.hasAudio) this.startFinal(file);
    else {
      // A complete BLE file can race the realtime end notification.
      this.stopFallback?.();
      this.stopFallback = captionDeadline(5500, () => {
        this.noStream = true;
        this.scribe.cancel();
        this.startFinal(file);
      });
    }
  }
  private save(file: RingRecording, text: string) {
    const state = useRecordingStore.getState();
    const saved = state.files.find(item => sameRecording(item.uri, file.uri));
    if (saved && !saved.transcript) state.setTranscript(file.uri, text);
  }
  private startFinal(file?: RingRecording) {
    if (this.task) return;
    this.stopFallback?.();
    if (this.expiredWait && mostRecentTake === this.id) {
      // The wait message may already have dismissed its native window.
      this.overlayId += '-saved';
      this.show('listening', 'Transcribing saved ring audio…');
    }
    this.task = this.finish(file);
  }
  private fail(detail: string) {
    this.show('error', detail);
    this.abort(detail);
  }
  private abort(failure?: string, reason?: string) {
    if (this.controller.signal.aborted) return;
    this.stopFallback?.();
    this.stopPhoneWatch?.();
    this.assistant.cancel(failure ?? reason, failure ? 'failed' : 'cancelled');
    this.controller.abort();
    this.scribe.cancel();
    if (this.source === 'phone') NativeModules.YanqiangVoiceModule?.stopPhoneMicTake?.(this.overlayId);
  }
  private async finish(file?: RingRecording) {
    const signal = this.controller.signal;
    const stopDeadline = captionDeadline(120000, () => this.fail(this.lastPhase === 'processing' ?
      'The command timed out. Check the app before trying again.' :
      file ? 'Transcription timed out. Check your connection and retry this recording in Recordings.' :
        'Live transcription timed out. Check your connection and try again.'));
    try {
      if (!await liveRingTranscriptionEnabled()) { this.cancel('Live transcription was turned off.'); return; }
      if (signal.aborted) return;
      let text = this.noStream ? null : await this.scribe.finish();
      const transcription = text ? 'realtime' : 'saved';
      if (signal.aborted) return;
      if (!text) {
        if (!file) {
          this.fail(this.scribe.failureReason || 'ElevenLabs did not recognize speech. Press the ring to try again.');
          return;
        }
        this.show('uploading', 'Transcribing saved ring audio…');
        text = await transcribe(file, signal);
      }
      if (signal.aborted) return;
      if (!text.trim()) { this.fail('No speech was recognized in this recording.'); return; }
      this.finalText = text.trim();
      this.files.forEach(item => this.save(item, this.finalText!));
      if (!await this.commands || !(await ringPhoneControlEnabled()) || signal.aborted ||
        mostRecentTake !== this.id ||
        Date.now() - (this.releasedAt ?? this.startedAt) >= 120000) {
        this.show('final', this.finalText);
        return;
      }
      this.show('processing', this.finalText);
      const result = await this.assistant.run(this.finalText, signal, {
        source:this.source, transcription, releasedAt:this.releasedAt, overlayId:this.overlayId,
      });
      if (signal.aborted) return;
      if (result) reportRingCommandResult(result, this.overlayId);
      else this.show('final', this.finalText);
    } catch (error) {
      if (!signal.aborted) this.show('error', error instanceof Error ? error.message : 'Could not transcribe this recording.');
    } finally {
      stopDeadline();
      this.scribe.cancel();
    }
  }
  cancel(reason = 'The recording coordinator stopped this take.') {
    this.abort(undefined, reason);
    if (mostRecentTake === this.id) mostRecentTake = undefined;
    NativeModules.SpurTranscriptOverlay?.hide(this.overlayId);
  }
}
