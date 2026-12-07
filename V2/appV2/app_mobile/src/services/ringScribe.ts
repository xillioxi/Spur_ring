import { readTranscriptionKey } from './elevenLabsTranscription';
import { captionDeadline } from './captionDeadline';

const endpoint = 'wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v2_realtime&audio_format=pcm_16000&commit_strategy=manual';
const maxQueuedBytes = 320000; // Ten seconds of 16 kHz mono PCM during authentication.
const segmentBytes = 16000 * 2 * 30;
// Same flush as desktop: 100 ms of 16 kHz mono PCM16 silence (3,200 zero bytes).
const commitSilence = 'A'.repeat(4267) + '=';

function joinText(previous: string, next: string) {
  if (!previous || !next) return previous || next;
  const space = /[a-z\d.!?]$/i.test(previous) && /^[a-z\d]/i.test(next);
  return previous + (space ? ' ' : '') + next;
}

export class RingScribe {
  failureReason?: string;
  private socket?: WebSocket;
  private started = false;
  private ready = false;
  private ending = false;
  private closed = false;
  private queued: string[] = [];
  private queuedBytes = 0;
  private segment = 0;
  private outstanding = 0;
  private committed = '';
  private stopDeadline?: () => void;
  private resolve!: (value: string | null) => void;
  readonly result = new Promise<string | null>(resolve => { this.resolve = resolve; });

  constructor(private readonly show: (text: string) => void,
    private readonly unavailable: (reason?: string) => void,
    private readonly status?: (stage: 'connected' | 'sending') => void) {}
  private sentAudio = false;

  private fail(reason: string) {
    if (this.closed) return;
    this.failureReason = reason;
    this.close(null);
    this.unavailable(reason);
  }

  async start() {
    if (this.started || this.closed) return;
    this.started = true;
    this.stopDeadline = captionDeadline(9000, () => this.fail('ElevenLabs did not open a realtime session in time.'));
    try {
      const key = await readTranscriptionKey();
      if (this.closed) return;
      if (!key) { this.fail('Add an ElevenLabs speech-to-text key in Spur Settings.'); return; }
      const socket = this.socket = new WebSocket(endpoint, null, { headers: { 'xi-api-key': key } });
      socket.onclose = socket.onerror = () => this.fail('The ElevenLabs realtime connection closed. Check your connection and speech-to-text key.');
      socket.onmessage = event => {
        if (this.closed) return;
        try {
          const msg = JSON.parse(String(event.data));
          if (msg.message_type === 'session_started' && !this.ready) {
            this.stopDeadline?.();
            this.ready = true;
            this.status?.('connected');
            for (const chunk of this.queued) this.sendAudio(chunk);
            this.queued = [];
            if (this.ending) this.finishSegment();
          } else if (msg.message_type === 'partial_transcript' && typeof msg.text === 'string') {
            this.show(joinText(this.committed, msg.text.trim()));
          } else if (msg.message_type === 'committed_transcript' && typeof msg.text === 'string') {
            this.committed = joinText(this.committed, msg.text.trim());
            this.show(this.committed);
            if (this.outstanding > 0 && --this.outstanding === 0 && this.ending) {
              this.close(this.committed || null);
            }
          } else if (msg.error || /error|quota|rate_limited|unaccepted_terms|resource_exhausted/.test(msg.message_type || '')) {
            const kind = String(msg.message_type || '');
            const reason = /auth|permission/.test(kind) ? 'ElevenLabs rejected the speech-to-text key.' :
              /quota|resource_exhausted/.test(kind) ? 'ElevenLabs realtime quota is exhausted.' :
              /throttled|rate_limited/.test(kind) ? 'ElevenLabs is limiting realtime sessions. Try again shortly.' :
              /unaccepted_terms/.test(kind) ? 'Review the realtime terms in your ElevenLabs account.' :
              'ElevenLabs could not process this audio stream.';
            this.fail(reason);
          }
        } catch { this.fail('Spur could not process the ElevenLabs realtime response.'); }
      };
    } catch { this.fail('Spur could not open the ElevenLabs realtime connection.'); }
  }

  feed(pcm: string) {
    if (this.closed || this.ending || !pcm) return;
    if (!this.ready) {
      this.queuedBytes += pcm.length * 0.75;
      if (this.queuedBytes > maxQueuedBytes) { this.fail('ElevenLabs did not accept the audio in time.'); return; }
      this.queued.push(pcm);
    } else {
      try { this.sendAudio(pcm); } catch { this.fail('Spur could not send audio to ElevenLabs.'); }
    }
  }

  private sendAudio(pcm: string) {
    const bytes = pcm.length / 4 * 3 - (pcm.endsWith('==') ? 2 : pcm.endsWith('=') ? 1 : 0);
    this.segment += bytes;
    this.send(pcm, this.segment >= segmentBytes);
    if (!this.sentAudio) { this.sentAudio = true; this.status?.('sending'); }
  }
  private send(pcm: string, commit: boolean) {
    if (commit) {
      this.outstanding++;
      this.segment = 0;
    }
    this.socket!.send(JSON.stringify({
      message_type: 'input_audio_chunk', audio_base_64: pcm, sample_rate: 16000, commit,
    }));
  }
  private finishSegment() {
    if (this.segment) this.send(commitSilence, true);
    if (!this.outstanding) { this.close(this.committed || null); return; }
    this.stopDeadline?.();
    this.stopDeadline = captionDeadline(4000, () => this.fail('ElevenLabs did not return final words in time.'));
  }
  finish(): Promise<string | null> {
    if (this.closed || this.ending) return this.result;
    this.ending = true;
    if (this.ready) {
      try { this.finishSegment(); } catch { this.cancel(); }
    } else if (!this.queued.length) this.cancel();
    return this.result;
  }
  cancel() { this.close(null); }
  private close(text: string | null) {
    if (this.closed) return;
    this.closed = true;
    this.stopDeadline?.();
    this.queued = [];
    this.resolve(text);
    if (this.socket) {
      this.socket.onmessage = this.socket.onclose = this.socket.onerror = null;
      try { this.socket.close(); } catch { /* Already disconnected. */ }
    }
  }
}
