import AsyncStorage from '@react-native-async-storage/async-storage';
import {NativeModules} from 'react-native';

export type PhoneWorkflowStep = {
  action: 'tap' | 'handoff' | 'forward' | 'backward' | 'enter_text';
  selector: string;
  label?: string;
};
export type PhoneWorkflow = {packageName: string; steps: PhoneWorkflowStep[]; goal: string};
type SavedWorkflow = PhoneWorkflow & {revision: string};
export type PhoneRoutingResult = {
  model: string;
  route: 'new' | 'repeat' | 'fixed';
  outcome: 'saved' | 'verified' | 'needs_confirmation' | 'failed' | 'invalidated' | 'unverified';
  at: number;
};
type Binding = {task: string; workflow: PhoneWorkflow; expectedRevision: string | null};
type Reference = {key: string; revision: string | null; candidate?: PhoneWorkflow};
type Memory = {
  serial: number;
  entries: {key: string; value: SavedWorkflow}[];
  latest?: PhoneRoutingResult;
  feedback?: Reference;
};

const storageKey = 'spur-phone-workflows-v1';
const limit = 64;
const digest = /^[a-f0-9]{64}$/;
const revisionPattern = /^[1-9]\d{0,15}$/;
const actions = new Set(['tap', 'handoff', 'forward', 'backward', 'enter_text']);
const routes = new Set(['new', 'repeat', 'fixed']);
const outcomes = new Set(['saved', 'verified', 'needs_confirmation', 'failed', 'invalidated', 'unverified']);
const listeners = new Set<(value: PhoneRoutingResult) => void>();
let queue: Promise<unknown> = Promise.resolve();

// These public menu names can be helpful in a model hint. Other app controls still
// work: the trace matches their keyed selectors against the current screen at runtime.
const publicLabels = new Set([
  '出行', '出行码', '乘车码', '乘車碼', '公交', '地铁', '地鐵', '交通', '首页', '首頁', '服务', '服務',
  '设置', '設定', '設置', '搜索', '搜尋', '收藏', '发现', '發現', '更多', '我的', '卡包',
  'Transit', 'Transport', 'Travel', 'Bus', 'Metro', 'Home', 'Services', 'Settings', 'Search', 'More',
]);
export function safeWorkflowLabel(label: string): string | undefined {
  return publicLabels.has(label) ? label : undefined;
}

export async function phoneWorkflowFingerprints(values: string[]): Promise<string[]> {
  if (!values.length || values.length > 256 || values.some(value => typeof value !== 'string' || value.length > 4096)) return [];
  try {
    const result: unknown = await NativeModules.SpurIdentity?.phoneWorkflowFingerprints?.(values);
    return Array.isArray(result) && result.length === values.length && result.every(isDigest) ? result : [];
  } catch { return []; }
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && digest.test(value);
}

// Only normalize an unquoted, single navigation instruction. Keep names, amounts,
// search terms, input, negation and compound commands verbatim in the task fingerprint.
const openZh = /^(?:(?:请|請|麻烦|麻煩|帮我|幫我|替我)\s*)*(?:打开|打開|出示|展示|显示|顯示|调出|調出)\s*(.+)$/u;
const openEn = /^(?:(?:please|help me|(?:can|could|would) you)\s+)*(?:open|show(?: me)?|bring up|pull up)\s+(.+)$/i;
const parameterized = /(?:查找|搜[索尋寻]|搜一下|输入|輸入|键入|鍵入|导航|導航|地址|联系人|聯絡人|聊天|发消息|發消息|发送|發送|转[账帳賬]|轉[账帳賬]|汇款|匯款|下[单單]|付[钱錢]|订单|訂單|金额|金額|密码|密碼|不要|不能|别|別|除了|然后|然後|并且|並且|\b(?:search|find|look up|type|enter|texts?|messages?|send|contacts?|chats?|navigate|directions|address|transfer|pay|buy|orders?|passwords?|except|without|never|not|then|and)\b)/i;
function taskIdentity(task: string): string {
  const normalized = task.normalize('NFKC');
  // Reject multi-line or delimited args even when the first line looks like navigation.
  const text = normalized.replace(/[.!?。！？]+$/u, '').trim();
  const target = (openZh.exec(text) || openEn.exec(text))?.[1];
  if (!target || /[\r\n]/.test(task) || parameterized.test(target) ||
      !/^[a-zA-Z\u3400-\u9fff\u00c0-\u02af\s]+$/u.test(target)) return 'literal:' + task;
  let menu = target.toLowerCase().trim().replace(/\s+/g, ' ')
    .replace(/([\u3400-\u9fff]) +/gu, '$1').replace(/ +(?=[\u3400-\u9fff])/gu, '');
  if (/^支付宝(?:的|里的)?(?:出行码|乘车码)$/u.test(menu)) menu = '支付宝出行码';
  return 'open:' + menu;
}

async function taskKey(task: string) {
  const text = task.trim();
  if (!text || text.length > 2048) return;
  const [key] = await phoneWorkflowFingerprints(['task-v1\u0000' + taskIdentity(text)]);
  return key;
}

function cleanWorkflow(value: unknown): PhoneWorkflow | undefined {
  const w = value as PhoneWorkflow | undefined;
  if (!w || typeof w.packageName !== 'string' || w.packageName.length > 220 ||
    !/^[a-zA-Z]\w*(?:\.[a-zA-Z]\w*)+$/.test(w.packageName) || !isDigest(w.goal) ||
    !Array.isArray(w.steps) || w.steps.length < 1 || w.steps.length > 18) return;
  const steps: PhoneWorkflowStep[] = [];
  for (const step of w.steps) {
    if (!step || !actions.has(step.action) || !isDigest(step.selector)) return;
    const label = step.label && safeWorkflowLabel(step.label);
    steps.push({action: step.action, selector: step.selector, ...(label && {label})});
  }
  return {packageName: w.packageName, steps, goal: w.goal};
}

function cleanResult(value: unknown): PhoneRoutingResult | undefined {
  const r = value as PhoneRoutingResult | undefined;
  if (r && typeof r.model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,143}$/.test(r.model) &&
      routes.has(r.route) && outcomes.has(r.outcome) && Number.isSafeInteger(r.at) && r.at >= 0) {
    return {model: r.model, route: r.route, outcome: r.outcome, at: r.at};
  }
}

async function read(): Promise<Memory> {
  const state: Memory = {serial: 0, entries: []};
  const raw = await AsyncStorage.getItem(storageKey);
  if (!raw || raw.length > 650_000) return state;
  let data: Memory;
  try { data = JSON.parse(raw); } catch { return state; }
  if (!data || !Array.isArray(data.entries) || !Number.isSafeInteger(data.serial) || data.serial < 0) return state;
  state.serial = data.serial;
  for (const entry of data.entries.slice(-limit)) {
    const value = cleanWorkflow(entry?.value);
    if (value && isDigest(entry.key) && typeof entry.value.revision === 'string' &&
        revisionPattern.test(entry.value.revision) && Number(entry.value.revision) <= state.serial) {
      state.entries.push({key: entry.key, value: {...value, revision: entry.value.revision}});
    }
  }
  state.latest = cleanResult(data.latest);
  const ref = data.feedback;
  if (state.latest && ref && isDigest(ref.key) && (ref.revision === null || revisionPattern.test(ref.revision))) {
    const candidate = cleanWorkflow(ref.candidate);
    if (!ref.candidate || candidate) state.feedback = {key: ref.key, revision: ref.revision, ...(candidate && {candidate})};
  }
  return state;
}

function serial<T>(fallback: T, operation: () => Promise<T>): Promise<T> {
  const result = queue.then(operation).catch(() => fallback);
  queue = result;
  return result;
}
const write = (state: Memory) => AsyncStorage.setItem(storageKey, JSON.stringify(state));
const find = (state: Memory, key: string) => state.entries.find(entry => entry.key === key)?.value;
function replace(state: Memory, key: string, workflow?: PhoneWorkflow) {
  state.entries = state.entries.filter(entry => entry.key !== key);
  if (!workflow) return null;
  const revision = String(++state.serial);
  state.entries.push({key, value: {...workflow, revision}});
  if (state.entries.length > limit) state.entries.shift();
  return revision;
}
function notify(result: PhoneRoutingResult) {
  for (const callback of listeners) {
    try { callback({...result}); } catch { /* A detached settings view cannot undo a completed write. */ }
  }
}
export function subscribePhoneRoutingResult(callback: (result: PhoneRoutingResult) => void) {
  listeners.add(callback);
  return () => { listeners.delete(callback); };
}
export function getLastPhoneRoutingResult(): Promise<PhoneRoutingResult | null> {
  return serial(null, async () => (await read()).latest || null);
}
export function lookupPhoneWorkflow(task: string): Promise<SavedWorkflow | null> {
  return serial(null, async () => {
    const key = await taskKey(task);
    return key ? find(await read(), key) || null : null;
  });
}
export function savePhoneWorkflow(task: string, workflow: PhoneWorkflow, expectedRevision: string | null = null): Promise<boolean> {
  return serial(false, async () => {
    const key = await taskKey(task);
    const safe = cleanWorkflow(workflow);
    if (!key || !safe) return false;
    const state = await read();
    if ((find(state, key)?.revision ?? null) !== expectedRevision) return false;
    replace(state, key, safe);
    await write(state);
    return true;
  });
}
export function forgetPhoneWorkflow(task: string, revision: string): Promise<boolean> {
  return serial(false, async () => {
    const key = await taskKey(task);
    if (!key) return false;
    const state = await read();
    if (find(state, key)?.revision !== revision) return false;
    replace(state, key);
    await write(state);
    return true;
  });
}

/** Commit evidence and its UI receipt in one write. A late result cannot replace a newer status. */
export function recordPhoneRoutingResult(result: PhoneRoutingResult, binding?: Binding, signal?: AbortSignal): Promise<PhoneRoutingResult['outcome'] | undefined> {
  return serial(undefined, async () => {
    const latest = cleanResult(result);
    if (!latest || signal?.aborted) return;
    const state = await read();
    const key = binding && await taskKey(binding.task);
    const workflow = cleanWorkflow(binding?.workflow);
    let feedback: Reference | undefined;
    if (binding && workflow && key && (find(state, key)?.revision ?? null) === binding.expectedRevision) {
      if (latest.outcome === 'saved' || latest.outcome === 'verified') {
        feedback = {key, revision: replace(state, key, workflow)};
      } else if (latest.outcome === 'needs_confirmation') {
        feedback = {key, revision: binding.expectedRevision, candidate: workflow};
      } else if (latest.outcome === 'invalidated' && binding.expectedRevision !== null) {
        replace(state, key);
      }
    } else if (['saved', 'verified', 'needs_confirmation', 'invalidated'].includes(latest.outcome)) {
      latest.outcome = 'unverified';
    }
    const current = !state.latest || latest.at > state.latest.at;
    if (current) {
      state.latest = latest;
      state.feedback = feedback;
    }
    if (signal?.aborted) return;
    await write(state);
    if (current) notify(latest);
    return current ? latest.outcome : undefined;
  });
}

export function confirmLastPhoneWorkflow(at: number, worked: boolean): Promise<boolean> {
  return serial(false, async () => {
    const state = await read();
    const {latest, feedback} = state;
    if (!latest || latest.at !== at || !feedback ||
        (find(state, feedback.key)?.revision ?? null) !== feedback.revision) return false;
    if (worked) {
      if (latest.outcome !== 'needs_confirmation' || !feedback.candidate) return false;
      latest.outcome = feedback.revision === null ? 'saved' : 'verified';
      state.feedback = {key: feedback.key, revision: replace(state, feedback.key, feedback.candidate)};
    } else {
      latest.outcome = feedback.revision === null ? 'unverified' : 'invalidated';
      if (feedback.revision !== null) replace(state, feedback.key);
      delete state.feedback;
    }
    await write(state);
    notify(latest);
    return true;
  });
}
