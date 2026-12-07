import { DeviceEventEmitter, NativeModules } from 'react-native';
import { useRingStore } from '../ring/store/useRingStore';
import { captionDeadline } from './captionDeadline';
import { runChatTask, type ChatMessage } from './chatApi';
import { runPhoneCommand } from './phoneCommands';
import { startVoiceCommandSession, appendVoiceCommandEvent, finishVoiceCommandSession,
  type VoiceCommandDebug, type VoiceCommandEventInput, type VoiceCommandStatus } from './voiceCommandSessions';
import { runWalletCode, walletChoiceQuestion } from './walletPaymentCode';
import { installedAppsForName, type LaunchableAppPackages } from './installedAppNames';
import { assistantOnEveryPress, ringPhoneControlEnabled, subscribeRingTranscriptionSettings } from './ringPhoneControlSettings';

// In the default recording mode, accept direct requests without treating every note as a request.
const addressed = /^(?:(?:hey\s+|hi\s+)?spur\b[\s,:，：]*|(?:请|請)?(?:帮我|幫我|帮忙|幫忙)|(?:麻烦|麻煩)(?:你|您|帮我|幫我)|(?:请|請)(?!假|客|帖|柬|愿|願|求)|(?:带我|帶我)|(?:please\s+|(?:can|could|would|will) you\s+|help me\s+|take me\s+))\S/i;
// These identify an imperative, never an app or a feature. The agent resolves the target.
const imperative = /^(?:(?:我想(?:要)?|给我|給我)?(?:打开|打開|启动|啟動|切换到|切換到|调出|調出|出示|显示|顯示|导航到|導航到|搜索|搜尋|查找|点击|點擊|输入|輸入)\s*\S|把.{1,48}(?:打开|打開|调出来|調出來)[吧。.!！]?$|(?:open|launch|show|find|search|tap|click|type|enter|switch to|bring up|pull up|navigate to|look up)\s+\S)/i;
const reported = /(?:是(?:他|她|别人|別人|我)[说說]的|(?:他|她|我)(?:刚才|剛才)?[说說]的[话話]|\b(?:is what (?:he|she|they|I) said|was (?:just )?an example)\b)/i;
const replyPrefix = /^(?:回答|我的回答是|我的选择是|我的選擇是|答案是|就选|就選|my answer is\b|answer\s*:|I choose\b)[\s,:，：]*/i;
const shortChoice = /^(?:是的?|好(?:的)?|可以|对|對|确认(?:下单|执行|提交)?|確認(?:下單|執行|提交)?|确定|確定|同意|不|否|不要|不用了|算了|取消|第?[一二三四五六七八九十\d]+[个個项項]?|yes(?: please)?|no|confirm(?:ed)?|cancel|stop|proceed|go ahead|the (?:first|second|third) one)[。.!！]?$/i;
const followUpMs = 45000;
type Question = { messages: ChatMessage[]; text: string; expires: number; overlayId?: string };
let latest: RingAssistantTurn | undefined;
DeviceEventEmitter.addListener('SpurCommandDismissed', (id: string) => latest?.dismissOverlay(id));
let sequence = 0;
type Capture = {source: 'ring' | 'phone'; transcription: 'realtime' | 'saved'; startedAt?: number; releasedAt?: number; overlayId?: string};
type Terminal = Exclude<VoiceCommandStatus, 'running' | 'interrupted'>;

async function answers(question: string, text: string): Promise<boolean> {
  if (text.length > 160 || /^["'“‘「『]/.test(text) || reported.test(text)) return false;
  if (shortChoice.test(text)) return true;
  if (replyPrefix.test(text)) return !!text.replace(replyPrefix, '').trim();
  // A short option named in the question can be repeated verbatim. Other free-text answers
  // need an answer prefix so an unrelated note does not continue a previous instruction.
  const option = text.replace(/[。.!！]$/, '').replace(/^(?:就用|用|选|選|use\s+|choose\s+)/i, '').replace(/[吧啊]$/, '').trim().toLowerCase();
  if (!option || /[。!?！？\n]/.test(option)) return false;
  if (option.length >= 2 && question.toLowerCase().includes(option)) return true;
  // A model can also ask “哪个钱包？” without listing the installed apps by name.
  if (!/(?:哪个|哪個|哪款|哪[一]?个|哪[一]?個|which|what).{0,36}(?:应用|應用|软件|軟體|钱包|錢包|app\b|wallet\b)/i.test(question)) return false;
  const directory = NativeModules.SpurDevices as {launchableAppPackages(): Promise<LaunchableAppPackages>} | undefined;
  if (!directory?.launchableAppPackages) return false;
  try {
    return installedAppsForName(option, await directory.launchableAppPackages()).length > 0;
  } catch { return false; }
}

/** One freshly witnessed recording; the recent clarification is never restored from storage. */
export class RingAssistantTurn {
  private controller = new AbortController();
  private claimed = false;
  private previous?: Question;
  private question?: Question;
  private stopExpiry?: () => void;
  private stopSettings?: () => void;
  private stopConnection?: () => void;
  private sessionId?: string;
  private overlayId?: string;
  private outcome?: VoiceCommandEventInput['outcome'];
  private outcomeDescription?: string;

  private showOverlay(phase: 'executing' | 'awaiting_reply' | 'result' | 'error', text: string) {
    if (this.overlayId) NativeModules.SpurTranscriptOverlay?.update(this.overlayId, phase, text.slice(-480));
  }

  private finishSession(status: Terminal, result: string) {
    if (this.sessionId) finishVoiceCommandSession(this.sessionId, status, result);
    this.sessionId = undefined;
    this.overlayId = undefined;
  }

  constructor(private startedAt: number, private sameConnection: () => boolean = () => true) {
    if (latest && latest.startedAt > startedAt) { this.controller.abort(); return; }
    if (latest?.question && latest.question.expires > Date.now() && latest.sameConnection()) this.previous = latest.question;
    latest?.cancel('A newer ring press started.');
    latest = this;
    this.stopSettings = subscribeRingTranscriptionSettings(() => this.cancel('Ring control settings changed.'));
    this.stopConnection = useRingStore.subscribe((state, before) => {
      if (state.selectedDevice?.id !== before.selectedDevice?.id ||
        (state.status !== before.status && (state.status === 'disconnected' || state.status === 'failed'))) this.cancel('The ring connection changed.');
    });
  }

  dismissOverlay(id: string) {
    if (id && (this.overlayId === id || this.question?.overlayId === id)) this.cancel('Cancelled by a tap on the screen.');
  }

  cancel(reason = 'The voice command was stopped.', status: 'failed' | 'cancelled' = 'cancelled') {
    if (status === 'failed') this.showOverlay('error', reason);
    else if (this.overlayId) NativeModules.SpurTranscriptOverlay?.hide(this.overlayId);
    this.finishSession(status, reason);
    if (latest === this) latest = undefined;
    this.controller.abort();
    this.previous = undefined;
    this.clearQuestion();
    this.stopSettings?.();
    this.stopConnection?.();
    this.stopExpiry?.();
  }

  private clearQuestion() {
    if (this.question?.overlayId) NativeModules.SpurTranscriptOverlay?.hide(this.question.overlayId);
    this.question = undefined;
  }

  private remember(messages: ChatMessage[], question: string) {
    this.question = { messages: [...messages, {role: 'assistant', content: question}],
      text: question, expires: Date.now() + followUpMs };
    this.stopExpiry = captionDeadline(followUpMs, () => this.clearQuestion());
  }

  async run(raw: string, takeSignal: AbortSignal, capture?: Capture): Promise<string | null> {
    const signal = this.controller.signal;
    const valid = () => !signal.aborted && !takeSignal.aborted && latest === this && this.sameConnection();
    if (this.claimed || !valid()) return null;
    this.claimed = true;
    let acceptingEvents = true;
    const cancel = () => this.cancel('The recording that submitted this command was cancelled.');
    takeSignal.addEventListener('abort', cancel);
    const prior = this.previous;
    this.previous = undefined;
    try {
      const text = raw.trim();
      if (!text || /^["'“‘「『]/.test(text)) return null;
      if (!await ringPhoneControlEnabled() || !valid()) return null;
      const everyPress = await assistantOnEveryPress();
      if (!valid()) return null;
      const recognizedAt = Date.now();
      const begin = () => {
        if (this.sessionId || !acceptingEvents || !valid()) return;
        const id = 'voice-' + recognizedAt.toString(36) + '-' + (++sequence).toString(36) + '-' + Math.random().toString(36).slice(2, 8);
        this.sessionId = id;
        const startedAt = capture?.startedAt ?? this.startedAt;
        startVoiceCommandSession({id, transcript:text, startedAt});
        this.overlayId = capture?.overlayId;
        this.showOverlay('executing', text);
        if (capture) {
          appendVoiceCommandEvent(id, {title:capture.source === 'phone' ? 'Phone microphone capture' : 'Ring microphone capture', at:startedAt});
          if (capture.releasedAt !== undefined) appendVoiceCommandEvent(id, {title:'Ring released', at:capture.releasedAt});
        }
        appendVoiceCommandEvent(id, {title:'Final transcript received', at:recognizedAt,
          detail:capture && (capture.transcription === 'saved' ? 'Transcribed the saved audio.' : 'Received the realtime transcript.')});
      };
      const debug: VoiceCommandDebug = event => {
        if (!acceptingEvents || !valid()) return;
        begin();
        if (event.outcome) {
          this.outcome = event.outcome;
          this.outcomeDescription = event.detail ? event.title + ' — ' + event.detail : event.title;
        }
        if (this.sessionId) appendVoiceCommandEvent(this.sessionId, event);
      };
      const finish = (response: string, status?: Terminal, result = this.outcomeDescription ?? response) => {
        begin();
        const outcome = status ?? this.outcome ?? 'completed';
        if (this.question && outcome === 'needs_input') {
          this.question.overlayId = this.overlayId;
          this.showOverlay('awaiting_reply', response);
        } else this.showOverlay('result', response);
        this.finishSession(outcome, result);
        return response;
      };
      const spokenRequest = !reported.test(text) && (everyPress || addressed.test(text) || imperative.test(text));
      if (spokenRequest) debug({title:'Voice command accepted', detail:everyPress ? 'Assistant mode is enabled for every ring press.' : 'The transcript contains a direct request.'});
      const user: ChatMessage = {role: 'user', content: text};
      const history = prior && prior.expires > Date.now() ? prior.messages : [];
      const wallet = await runWalletCode([...history, user], signal, debug);
      if (!valid()) return null;
      if (wallet !== null) {
        if (walletChoiceQuestion(wallet)) this.remember([user], wallet);
        return finish(wallet, walletChoiceQuestion(wallet) ? 'needs_input' : undefined);
      }
      const reply = prior && prior.expires > Date.now() && !reported.test(text) && (everyPress || await answers(prior.text, text));
      if (!valid()) return null;
      if (!reply) {
        const direct = await runPhoneCommand(text, signal, 'ring', debug);
        if (direct != null) return valid() ? finish(direct) : null;
        if (!valid() || !spokenRequest) return null;
      }
      const messages: ChatMessage[] = [...(reply ? prior.messages : []), user];
      debug({title:'Command sent to agent', route:'Agent', detail:reply ? 'Continued the previous clarification.' : 'No local shortcut handled this request.'});
      const result = await runChatTask(messages, '', signal, stage => {
        if (acceptingEvents && valid() && stage.progress) this.showOverlay('executing', text + '\n' + stage.progress);
      }, 'ring', debug);
      if (!valid()) return null;
      // Structured reviews need at least three lines; the floating bar can show just two.
      if (/^(?:待确认|Review) #[A-Z0-9]+ · /.test(result.response)) {
        return finish(result.response.startsWith('待确认')
          ? '打开 Spur 设置 → Ring phone commands，核对详情后确认或取消。'
          : 'Open Spur Settings → Ring phone commands to review, confirm, or cancel.', 'needs_input');
      }
      if (/[?？]\s*$/.test(result.response) && messages.length <= 5) {
        this.remember(messages, result.response);
        const hint = /[\u3400-\u9fff]/.test(result.response)
          ? '按戒指说选项，或说“回答”加上答案。' : 'Press the ring and say an option, or “my answer is” followed by your answer.';
        return finish(everyPress ? result.response : result.response + '\n' + hint, this.outcome ?? 'needs_input',
          this.outcomeDescription ?? 'Spur asked for clarification.');
      }
      return finish(result.response, undefined, this.outcomeDescription ?? 'Spur returned a response to the floating window.');
    } catch (error) {
      if (!valid()) return null;
      const message = error instanceof Error ? error.message : '';
      this.showOverlay('error', message || 'The voice command could not finish.');
      this.finishSession('failed', message === 'Configure Poe in Spur Settings to use the ring assistant.' ||
        ['Poe timed out. Try again.', 'Could not reach Poe. Check your network connection.',
         'Poe could not finish within the tool call limit.', 'Poe reached its rate limit. Try again later.'].includes(message) ||
        /^Poe could not complete the request \(HTTP \d{3}\)\.$/.test(message) ? message : 'The command stopped before Spur could finish. See the last recorded step.');
      throw error;
    } finally {
      acceptingEvents = false;
      if (!valid() && this.sessionId) this.cancel('The active ring recording or connection changed.');
      takeSignal.removeEventListener('abort', cancel);
    }
  }
}
