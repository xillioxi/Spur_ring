import type { ChatMessage } from './chatApi';
import { create } from 'zustand';
import { captionDeadline } from './captionDeadline';
import { ringPhoneControlEnabled, subscribeRingTranscriptionSettings } from './ringPhoneControlSettings';

export type ActionOrigin = 'composer' | 'ring';
type Resume = (signal: AbortSignal) => Promise<unknown>;
type Pending = { origin: ActionOrigin; request: string; question: string; tool: string; expires: number; resume: Resume };
const pending = new Map<string, Pending>();
const ttl = 90_000;
let serial = 0;
export const useRingActionReview = create<{
  item: { id: string; question: string } | null; running: boolean; result: string;
}>(() => ({ item: null, running: false, result: '' }));
let clearRingTimer: (() => void) | undefined;

function removeReview(id: string) {
  pending.delete(id);
  if (useRingActionReview.getState().item?.id === id) {
    clearRingTimer?.();
    clearRingTimer = undefined;
    useRingActionReview.setState({ item: null });
  }
}

function resultText(result: unknown) {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object') {
    const content = (result as {content?: {type?: string; text?: string}[]}).content;
    if (Array.isArray(content)) {
      const texts = content.filter(entry => entry?.type === 'text' && typeof entry.text === 'string');
      if (texts.length) return texts.map(entry => entry.text).join('\n');
    }
  }
  return JSON.stringify(result ?? null);
}

export function reviewedResult(result: unknown, zh: boolean) {
  return (zh ? '服务返回' : 'Service response') + '\n' + resultText(result).slice(0, 8000);
}

export async function resolveRingActionReview(id: string, confirm: boolean): Promise<void> {
  const item = pending.get(id);
  if (!item || item.origin !== 'ring' || useRingActionReview.getState().item?.id !== id) return;
  removeReview(id);
  const zh = item.question.startsWith('待确认');
  if (!confirm || item.expires <= Date.now()) {
    useRingActionReview.setState({ result: zh ? '未执行。' : 'Action was not run.' });
    return;
  }
  useRingActionReview.setState({ running: true, result: '' });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timeout = captionDeadline(45_000, cancel);
  const unsubscribe = subscribeRingTranscriptionSettings(cancel);
  try {
    if (!(await ringPhoneControlEnabled()) || controller.signal.aborted) throw new Error('Ring phone commands are disabled.');
    const result = await item.resume(controller.signal);
    useRingActionReview.setState({ result: reviewedResult(result, zh) });
  } catch (error) {
    useRingActionReview.setState({ result: controller.signal.aborted ?
      (zh ? '操作已中断，请先查看对应服务的状态。' : 'Action interrupted. Check the service before trying again.') :
      error instanceof Error ? error.message : 'The provider could not complete the action.' });
  } finally {
    timeout();
    unsubscribe();
    controller.abort();
    useRingActionReview.setState({ running: false });
  }
}

/** A tool can request review after resolving the real provider, identity, operation and arguments. */
export class ActionNeedsReview extends Error {
  constructor(readonly connection: string, readonly tool: string, readonly args: Record<string, unknown>) {
    super('This connected action needs review.');
  }
  get signature() { return JSON.stringify([this.connection, this.tool, this.args]); }
}

export function requestReview(origin: ActionOrigin, request: string, review: ActionNeedsReview, resume: Resume): string {
  const zh = /[\u3400-\u9fff]/.test(request);
  const details = JSON.stringify(review.args, (key, value) =>
    /(?:password|access.?token|authorization|api.?key|secret)/i.test(key) ? '••••' : value);
  if (details.length > 1400) return zh ? '这项操作的参数过长，请在对应的应用中核对并提交。' :
    'Open the connected app to review this action. Its details exceed the review window.';
  for (const [id, item] of pending) if (item.expires <= Date.now()) removeReview(id);
  const ref = (++serial).toString(36).toUpperCase();
  const question = zh
    ? `待确认 #${ref} · ${review.connection} / ${review.tool}\n${details}\n是否执行这项操作？`
    : `Review #${ref} · ${review.connection} / ${review.tool}\n${details}\nExecute this action?`;
  if (origin === 'ring') {
    const previous = useRingActionReview.getState().item;
    if (previous) removeReview(previous.id);
    useRingActionReview.setState({ item: {id: ref, question}, result: '' });
    const expire = () => {
      if (useRingActionReview.getState().item?.id !== ref) return;
      removeReview(ref);
      useRingActionReview.setState({ result: zh ? '确认已失效，操作未执行。' : 'This review expired. The action was not run.' });
    };
    const stopTimeout = captionDeadline(ttl, expire);
    const stopSettings = subscribeRingTranscriptionSettings(expire);
    clearRingTimer = () => { stopTimeout(); stopSettings(); };
  }
  pending.set(ref, { origin, request, question, tool:review.tool, expires: Date.now() + ttl, resume });
  if (pending.size > 8) removeReview(pending.keys().next().value!);
  return question;
}

/** Only an explicit reply to the original review can consume that operation, exactly once. */
export function takeReviewedAction(origin: ActionOrigin, history: ChatMessage[]): { run?: Resume; tool?: string; message?: string } | undefined {
  const last = history[history.length - 1];
  const question = history[history.length - 2];
  const request = history[history.length - 3];
  if (last?.role !== 'user' || question?.role !== 'assistant' || request?.role !== 'user') return;
  const match = /^(?:待确认|Review) #([A-Z0-9]+) · /.exec(question.content);
  if (!match) return;
  const zh = question.content.startsWith('待确认');
  const reply = last.content.trim().replace(/^(?:回答[\s:：]*|my answer is\s+)/i, '');
  const yes = /^(?:确认(?:执行|下单|提交)?|確認(?:執行|下單|提交)?|是(?:的)?|同意|可以|好(?:的)?|yes(?: please)?|confirm(?:ed)?|go ahead|proceed)[\s.!。！]*$/i.test(reply);
  const item = pending.get(match[1]);
  if (item?.origin !== origin || item.request !== request.content || item.question !== question.content || item.expires <= Date.now()) {
    if (yes) return { message: zh ? '确认已失效，请重新发起请求。' : 'That review has expired. Please request the action again.' };
    return;
  }
  removeReview(match[1]);
  if (yes) return { run: item.resume, tool:item.tool };
  if (/^(?:no|cancel|stop|取消|否|不要|不用了|算了)[\s.!。！]*$/i.test(reply)) {
    return { message: zh ? '已取消。' : 'Cancelled.' };
  }
  // A correction starts a fresh decision with new arguments.
}
