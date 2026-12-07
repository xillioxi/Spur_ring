import AsyncStorage from '@react-native-async-storage/async-storage';

export type VoiceCommandStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'needs_input' | 'handed_off';
type TerminalStatus = Exclude<VoiceCommandStatus, 'running' | 'interrupted'>;
type ToolRound = {round?: number; callIndex?: number; intent?: string};
export type VoiceCommandEventInput = ToolRound & {
  title: string;
  detail?: string;
  at?: number;
  durationMs?: number;
  model?: string;
  route?: string;
  outcome?: 'needs_input' | 'handed_off' | 'failed' | 'cancelled';
};
export type VoiceCommandDebug = (event: VoiceCommandEventInput) => void;
export type VoiceCommandEvent = ToolRound & {at: number; title: string; detail?: string; durationMs?: number};
export type VoiceCommandSummary = {
  id: string;
  transcript: string;
  startedAt: number;
  endedAt?: number;
  status: VoiceCommandStatus;
  model?: string;
  route?: string;
};
export type VoiceCommandSession = VoiceCommandSummary & {
  events: VoiceCommandEvent[];
  droppedEvents?: number;
  result?: string;
};

const indexKey = 'spur-voice-command-index-v1';
const slotKey = (slot: number) => 'spur-voice-command-detail-v1:' + slot;
const sessionLimit = 50;
const eventLimit = 120;
const eventCharLimit = 16000;
const runtimeId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
type IndexEntry = VoiceCommandSummary & {runtime: string; slot: number; lastEventAt: number};
type Detail = Pick<VoiceCommandSession, 'id' | 'transcript' | 'events' | 'droppedEvents' | 'result'>;
const listeners = new Set<(id: string) => void>();
let pending: Promise<void> = Promise.resolve();

// User-visible transcripts, results and deliberately selected event descriptions only.
// Native HTTP bodies, screen trees, provider reasoning and tool arguments do not enter this API.
function safeText(raw: string | undefined, limit: number): string {
  if (typeof raw !== 'string') return '';
  const clean = raw.slice(0, 16000)
    .replace(/<(think|thinking|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '[redacted]')
    .replace(/\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-)[a-zA-Z0-9_-]{8,}/gi, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\b(Bearer|Authorization:\s*Basic)\s+[a-zA-Z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/((?:verification (?:code|pin)|one[- ]time (?:code|password)|\bpin\b|\botp\b|验证码|驗證碼)\s*(?:是|为|為|is\s+)?\s*)\d{3,10}\b/gi, '$1[redacted]')
    .replace(/([?&](?:token|secret|key|signature)=)[^\s&#]+/gi, '$1[redacted]')
    .replace(/((?:api[ _-]?key|access[ _-]?token|refresh[ _-]?token|client[ _-]?secret|password|passcode|pin|otp|验证码|驗證碼|密码|密碼|密钥|金鑰)["']?\s*(?:[=:：]|\bis\b|是|为|為)\s*)(?:"[^"]*"|'[^']*'|[^\s,，。;&}]+)/gi, '$1[redacted]')
    .replace(/((?:https?|wss?):\/\/)[^\s\/@]+:[^\s\/@]+@/gi, '$1[redacted]@')
    .trim();
  return clean.length > limit ? clean.slice(0, limit - 1) + '…' : clean;
}

const validTime = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const validId = (id: unknown): id is string => typeof id === 'string' && !!id.trim() && id.length <= 256;
const statuses: VoiceCommandStatus[] = ['running', 'completed', 'failed', 'cancelled', 'interrupted', 'needs_input', 'handed_off'];
function parse(raw: string | null): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function readIndex(): Promise<IndexEntry[]> {
  const rows = parse(await AsyncStorage.getItem(indexKey));
  if (!Array.isArray(rows)) return [];
  const ids = new Set<string>();
  const slots = new Set<number>();
  return rows.slice(0, sessionLimit).filter((r): r is IndexEntry => {
    if (!r || !validId(r.id) || typeof r.transcript !== 'string' || !validTime(r.startedAt) ||
        !validTime(r.lastEventAt) || (r.endedAt !== undefined && !validTime(r.endedAt)) ||
        (r.model !== undefined && typeof r.model !== 'string') || (r.route !== undefined && typeof r.route !== 'string') ||
        typeof r.runtime !== 'string' || !Number.isInteger(r.slot) || r.slot < 0 || r.slot >= sessionLimit ||
        !statuses.includes(r.status) || ids.has(r.id) || slots.has(r.slot)) return false;
    ids.add(r.id);
    slots.add(r.slot);
    return true;
  });
}

async function readDetail(entry: IndexEntry): Promise<Detail | null> {
  const d = parse(await AsyncStorage.getItem(slotKey(entry.slot))) as Detail | null;
  if (d?.id !== entry.id || typeof d.transcript !== 'string' || !Array.isArray(d.events) ||
      (d.result !== undefined && typeof d.result !== 'string')) return null;
  const events = d.events.slice(-eventLimit).filter(e => e && validTime(e.at) && typeof e.title === 'string' &&
    (e.detail === undefined || typeof e.detail === 'string') && (e.durationMs === undefined || validTime(e.durationMs)) &&
    (e.round === undefined || validOrdinal(e.round)) && (e.callIndex === undefined || validOrdinal(e.callIndex)) &&
    (e.intent === undefined || typeof e.intent === 'string'));
  return {id:d.id, transcript:d.transcript, result:d.result, events,
    droppedEvents:validTime(d.droppedEvents) ? d.droppedEvents : undefined};
}

function summary(entry: IndexEntry): VoiceCommandSummary {
  const {id, transcript, startedAt, endedAt, status, model, route} = entry;
  if (status === 'running' && entry.runtime !== runtimeId) {
    return {id, transcript, startedAt, endedAt:entry.lastEventAt, status:'interrupted', model, route};
  }
  return {id, transcript, startedAt, endedAt, status, model, route};
}

// Each slot and its index entry commit together using Android AsyncStorage's batched write.
// Reusing a bounded set of slots avoids leaving old transcripts behind on eviction.
function serial<T>(operation: () => Promise<T>): Promise<T> {
  const result = pending.then(operation);
  pending = result.then(() => undefined, () => undefined);
  return result;
}
function notify(id: string) {
  for (const fn of listeners) {
    try { fn(id); } catch { /* A screen subscriber cannot affect a recording or another subscriber. */ }
  }
}
async function persist(rows: IndexEntry[], entry: IndexEntry, detail: Detail) {
  await AsyncStorage.multiSet([[slotKey(entry.slot), JSON.stringify(detail)], [indexKey, JSON.stringify(rows)]]);
  notify(entry.id);
}

export function startVoiceCommandSession(input: {id: string; transcript: string; startedAt?: number}): void {
  const {id} = input;
  const transcript = safeText(input.transcript, 4000);
  if (!validId(id) || !transcript) return;
  const now = Date.now();
  const startedAt = validTime(input.startedAt) ? Math.min(input.startedAt, now) : now;
  void serial(async () => {
    const rows = await readIndex();
    if (rows.some(row => row.id === id)) return;
    const oldest = rows.length >= sessionLimit ? rows[rows.length - 1] : undefined;
    if (oldest && oldest.startedAt > startedAt) return;
    let slot = oldest?.slot ?? 0;
    if (oldest) rows.pop();
    else while (rows.some(row => row.slot === slot)) slot++;
    const entry: IndexEntry = {id, transcript:safeText(transcript, 180), startedAt, slot,
      lastEventAt:now, status:'running', runtime:runtimeId};
    rows.unshift(entry);
    rows.sort((a, b) => b.startedAt - a.startedAt);
    await persist(rows, entry, {id, transcript, events:[]});
    if (oldest) notify(oldest.id);
  });
}

function updateActive(id: string, change: (entry: IndexEntry, detail: Detail) => void) {
  void serial(async () => {
    const rows = await readIndex();
    const entry = rows.find(row => row.id === id);
    if (!entry || entry.runtime !== runtimeId || entry.status !== 'running') return;
    const detail = await readDetail(entry);
    if (!detail) return;
    change(entry, detail);
    await persist(rows, entry, detail);
  });
}

function validOrdinal(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= 100;
}

export function appendVoiceCommandEvent(id: string, input: VoiceCommandEventInput): void {
  if (!validId(id)) return;
  const title = safeText(input.title, 112);
  if (!title) return;
  const detail = safeText(input.detail, 512);
  const model = safeText(input.model, 144);
  const route = safeText(input.route, 100);
  const at = validTime(input.at) ? input.at : Date.now();
  const durationMs = validTime(input.durationMs) ? input.durationMs : undefined;
  const round = validOrdinal(input.round) ? input.round : undefined;
  const callIndex = round && validOrdinal(input.callIndex) ? input.callIndex : undefined;
  const intent = round && safeText(input.intent, 144);
  updateActive(id, (entry, data) => {
    entry.lastEventAt = Math.max(entry.lastEventAt, at);
    if (model) entry.model = model;
    if (route) entry.route = route;
    data.events.push({title, at, ...(detail && {detail}), ...(durationMs !== undefined && {durationMs}),
      ...(round && {round}), ...(callIndex && {callIndex}), ...(intent && {intent})});
    // Retain the newest events, with a size bound even when every tool returns a long description.
    let size = JSON.stringify(data.events).length;
    while (data.events.length > eventLimit || size > eventCharLimit) {
      size -= JSON.stringify(data.events.shift()).length + 1;
      data.droppedEvents = (data.droppedEvents || 0) + 1;
    }
  });
}

export function finishVoiceCommandSession(id: string, status: TerminalStatus, result?: string): void {
  if (!validId(id)) return;
  const final = safeText(result, 4000);
  const now = Date.now();
  updateActive(id, (entry, detail) => {
    entry.status = status;
    entry.endedAt = Math.max(entry.lastEventAt, now);
    if (final) detail.result = final;
  });
}

export function listVoiceCommandSessions(): Promise<VoiceCommandSummary[]> {
  return serial(async () => (await readIndex()).map(summary));
}
export function getVoiceCommandSession(id: string): Promise<VoiceCommandSession | null> {
  return serial(async () => {
    const entry = (await readIndex()).find(row => row.id === id);
    if (!entry) return null;
    const detail = await readDetail(entry);
    return detail ? {...summary(entry), ...detail} : null;
  });
}
export function subscribeVoiceCommandSessions(fn: (changedId: string) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
