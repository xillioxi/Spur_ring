import type { ChatMessage } from './chatApi';
import { DEFAULT_SILICONFLOW_MODEL, type PhoneModelRouting } from './siliconFlowSettings';
import { lookupPhoneWorkflow, recordPhoneRoutingResult, type PhoneRoutingResult } from './phoneWorkflowMemory';
import { PhoneWorkflowTrace } from './phoneWorkflowTrace';
import type { VoiceCommandDebug } from './voiceCommandSessions';

const navigation = /^(?:(?:hey\s+)?spur[，,:：\s]*|please\s+|help me\s+|(?:can|could|would) you\s+|请|請|麻烦|麻煩|帮我|幫我|我想要?)*(?:open\b|launch\b|show\b|tap\b|navigate\b|go to\b|switch to\b|bring up\b|pull up\b|打开|打開|启动|啟動|出示|显示|顯示|调出|調出|导航|導航|切换到|切換到|点击|點擊|(?:在|进入|進入).{1,35}(?:打开|打開|查看|显示|顯示|点选|點選))/i;
const dependsOnEarlierTurn = /\b(?:again|previous|that|this|it|them|the same)\b|刚才|剛才|上次|之前的|那个|那個|这个|這個|同一个|同一個|再来一次|再來一次/i;

export function usesPhoneRouting(origin: 'composer' | 'ring' | undefined, text: string): boolean {
  return origin === 'ring' || (origin === 'composer' && navigation.test(text.trim()));
}

type Saved = NonNullable<Awaited<ReturnType<typeof lookupPhoneWorkflow>>>;
let lastStart = 0;

/** One model per command. A failed or changed route is never executed a second time in this turn. */
export class PhoneWorkflowTurn {
  readonly trace?: PhoneWorkflowTrace;
  readonly model: string;
  readonly route: PhoneRoutingResult['route'];
  private ended = false;

  private constructor(private task: string, mode: PhoneModelRouting, selected: string, private at: number,
      private saved: Saved | null, learnable: boolean, private debug?: VoiceCommandDebug) {
    this.route = mode === 'fixed' ? 'fixed' : saved ? 'repeat' : 'new';
    this.model = mode === 'fixed' ? selected : DEFAULT_SILICONFLOW_MODEL;
    if (learnable) this.trace = new PhoneWorkflowTrace(task, saved ?? undefined);
  }

  static async start(messages: ChatMessage[], notes: string, mode: PhoneModelRouting, selected: string, debug?: VoiceCommandDebug) {
    const task = messages[messages.length - 1].content.trim();
    const previous = messages[messages.length - 2];
    // A bare clarification, or instructions depending on an attachment, cannot key a standalone route.
    const independent = messages.length === 1 || (navigation.test(task) && !dependsOnEarlierTurn.test(task) &&
      !(previous?.role === 'assistant' && /[?？]\s*$/.test(previous.content)));
    const learnable = !notes && independent;
    const at = lastStart = Math.max(lastStart + 1, Date.now());
    const saved = learnable ? await lookupPhoneWorkflow(task) : null;
    return new PhoneWorkflowTurn(task, mode, selected, at, saved, learnable, debug);
  }

  guide(): string | undefined {
    if (!this.saved) return;
    // Do not send local selectors, screen contents or prior element IDs to the provider.
    return JSON.stringify({ savedPhoneWorkflow: {
      packageName: this.saved.packageName,
      steps: this.saved.steps.map(({action, label}) => label ? {action, label} : {action}),
    }});
  }

  private async invalidate(prior: Saved, signal?: AbortSignal) {
    const result = await recordPhoneRoutingResult({at:this.at, model:this.model, route:this.route, outcome:'invalidated'},
      {task:this.task, workflow:prior, expectedRevision:prior.revision}, signal);
    this.debug?.({title: 'Saved route diverged', detail: result === 'invalidated'
      ? 'The current screen or action differed. The saved route was invalidated.'
      : 'The current screen or action differed from the saved route.'});
  }

  async finish(response: string, signal: AbortSignal) {
    if (this.ended || signal.aborted) return;
    const observation = await this.trace?.result();
    if (signal.aborted) return;
    this.ended = true;
    const summary = {at: this.at, model: this.model, route: this.route};
    const prior = this.saved;
    if (prior && this.trace?.stale) {
      await this.invalidate(prior, signal);
      return;
    }
    // A model reply alone is never evidence. A clarification, manual step, or reported failure
    // also cannot turn a successful intermediate tap into a saved workflow.
    const asksIfOpened = this.trace?.handedOffPrivately &&
      /请确认是否|請確認是否|(?:看到|看見|看见|显示|顯示|打开|打開).{0,16}[吗嗎][？?]|did .{0,24}open|can you see|is .{0,32}(?:visible|showing|open)\b/i.test(response);
    const incomplete = (/[?？]\s*$/.test(response) && !asksIfOpened) ||
      /未能|失败|失敗|(?:无法|無法|尚未)(?:打开|打開|完成|找到)|未找到|没找到|沒找到|(?:请|請)手[动動](?:打开|打開|选择|選擇)|(?:couldn['’]t|cannot|can['’]t|unable to|failed to|could not) (?:open|find|complete|reach)|not found|manually (?:open|choose|select)/i.test(response);
    if (!observation || incomplete) {
      await recordPhoneRoutingResult({...summary, outcome:'unverified'});
      this.debug?.({title: 'Destination unverified', detail: incomplete
        ? 'The reply requested assistance or reported an incomplete task.'
        : 'The observed phone actions did not verify the requested destination.'});
      return;
    }
    const outcome = await recordPhoneRoutingResult({...summary, outcome:observation.verified ? (prior ? 'verified' : 'saved') : 'needs_confirmation'},
      {task: this.task, workflow: observation.workflow, expectedRevision: prior?.revision ?? null}, signal);
    if (outcome === 'saved' || outcome === 'verified') {
      this.debug?.({title: 'Destination verified', detail: outcome === 'saved'
        ? 'A new page heading matched the request. Saved the workflow.'
        : 'The page heading matched the destination of the saved workflow.'});
    } else {
      this.debug?.({title: outcome === 'needs_confirmation' ? 'Workflow awaits confirmation' : 'Workflow not saved',
        detail: outcome === 'needs_confirmation' ? 'The phone action ran. The user can confirm the destination in Settings.' : undefined});
    }
    if (outcome === 'needs_confirmation' && !prior) return /[\u3400-\u9fff]/.test(this.task)
      ? '如果打开了正确页面，可在 Spur 设置 → Chat · Poe 中点 Worked，保存这条流程。'
      : 'If the right screen opened, tap Worked in Spur Settings → Chat · Poe to save these steps.';
  }

  async failed() {
    if (this.ended) return;
    this.ended = true;
    if (this.saved && this.trace?.stale) {
      await this.invalidate(this.saved);
      return;
    }
    await recordPhoneRoutingResult({at: this.at, model: this.model, route: this.route, outcome:'failed'});
  }
}
