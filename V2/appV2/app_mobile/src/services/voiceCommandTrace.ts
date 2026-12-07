import type {VoiceCommandEvent, VoiceCommandSession} from './voiceCommandSessions';

export type TraceState = 'done' | 'running' | 'failed' | 'unknown' | 'needs_input' | 'reused';
export type TraceTool = {
  name?: string;
  label: string;
  goal?: string;
  detail?: string;
  result?: string;
  durationMs?: number;
  state: TraceState;
};
export type TraceRound = {
  number: number;
  decision: string;
  intent?: string;
  durationMs?: number;
  state: TraceState;
  tools: TraceTool[];
};
export type TimingKind = 'recording' | 'transcription' | 'model' | 'tools' | 'other';
export type VoiceCommandTrace = {
  elapsedMs: number;
  timing: {kind: TimingKind; label: string; ms: number}[];
  rounds: TraceRound[];
  local: TraceTool[];
  routeReason?: string;
  current?: string;
  partial: boolean;
};

const toolLabels: Record<string, string> = {
  phone_find_apps: 'Find installed apps',
  phone_open_app: 'Open the selected app',
  phone_read_screen: 'Inspect the current screen',
  phone_tap: 'Tap a control',
  phone_enter_text: 'Enter text in a field',
  phone_scroll: 'Scroll the screen',
  phone_handoff: 'Hand control back to you',
  phone_show_payment_code: 'Open the requested payment code',
  mcp_list_servers: 'List connected servers',
  mcp_list_tools: 'List a server’s tools',
  mcp_describe_tool: 'Inspect a connected tool',
  mcp_call_tool: 'Call a connected tool',
  current_time: 'Read the phone’s time',
  read_attached_context: 'Read the attached context',
  'Unknown tool': 'Request an unrecognized tool',
};

const timingLabels: Record<TimingKind, string> = {
  recording: 'Recording', transcription: 'Finalizing transcript', model: 'Model', tools: 'Tools & actions', other: 'Other time',
};
type Span = {kind: TimingKind; start: number; end: number};

// Bound every span to the session clock. Android's coarse event timestamps can overlap a
// measured duration by a few ms. Allocate each millisecond once, leaving all gaps explicit.
function timeBreakdown(start: number, end: number, spans: Span[]): VoiceCommandTrace['timing'] {
  const totals: Record<TimingKind, number> = {recording:0, transcription:0, model:0, tools:0, other:0};
  let cursor = start;
  for (const span of spans.sort((a,b) => a.start - b.start)) {
    const until = Math.min(end, span.end);
    const from = Math.max(cursor, span.start);
    if (until <= from) continue;
    totals.other += from - cursor;
    totals[span.kind] += until - from;
    cursor = until;
  }
  totals.other += end - cursor;
  return (Object.keys(totals) as TimingKind[]).filter(kind => totals[kind] > 0)
    .map(kind => ({kind, label:timingLabels[kind], ms:totals[kind]}));
}

const localStarts = new Set(['Running phone shortcut', 'Requested payment-code navigation']);
const localReceipts = new Set(['Android accepted the request', 'Android returned an action receipt', 'Phone shortcut failed',
  'Android handed off to wallet', 'Payment-code screen already open', 'Wallet needs manual navigation', 'Android could not open the wallet entry']);
const localStops = new Set(['Wallet choice required', 'Neither wallet is installed', 'Android wallet controls are unavailable',
  'Installed-app launching unavailable', 'Could not list installed apps', 'Multiple apps matched', 'Another phone command is running',
  'Phone controls unavailable', 'Confirmed action returned', 'Previous confirmation expired', 'User declined the action']);

function localState(title: string): TraceState {
  if (/choice required|manual navigation|Multiple apps|confirmation expired/.test(title)) return 'needs_input';
  if (/failed|unavailable|could not|Could not|Neither wallet|Another phone command/.test(title)) return 'failed';
  return 'done';
}

function recordedOutcome(tool: TraceTool, event: VoiceCommandEvent) {
  const {title,detail} = event;
  switch (title) {
    case 'Step goal': tool.goal = detail; break;
    case 'Installed apps matched':
      if (detail && /^\d+$/.test(detail)) tool.result = detail + (detail === '1' ? ' app matched.' : ' apps matched.');
      break;
    case 'Selected installed app':
    case 'Selected control':
    case 'Connected tool':
    case 'Available public controls':
    case 'Matching app packages':
      tool.detail = detail;
      break;
    case 'Requested payment-code navigation':
      tool.detail = detail;
      break;
    case 'App verified in foreground':
    case 'Tap accepted':
    case 'Text entry accepted':
    case 'Amap window captured':
    case 'Visual tap delivered':
    case 'App launch requested':
    case 'Screen inspected':
    case 'Private screen opened':
    case 'Android accepted handoff':
      tool.result = detail || title;
      break;
    default:
      if (localReceipts.has(title) || localStops.has(title)) {
        tool.result = detail ? title + ' · ' + detail : title;
        tool.state = localState(title);
      }
  }
}

export function presentVoiceCommandTrace(session: VoiceCommandSession, now = Date.now()): VoiceCommandTrace {
  const {events, startedAt} = session;
  const lastEventAt = events.reduce((latest, event) => Math.max(latest, event.at), startedAt);
  const live = session.status === 'running';
  const end = Math.max(startedAt, session.endedAt ?? (live ? Math.max(now, lastEventAt) : lastEventAt));
  const spans: Span[] = [];
  const rounds: TraceRound[] = [];
  const local: TraceTool[] = [];
  let round: TraceRound | undefined;
  let modelStarted: number | undefined;
  let pending: TraceTool | undefined;
  const toolStarts = new Map<TraceTool, number>();
  const indexedTools = new Map<string, TraceTool>();
  let recording: number | undefined;
  let release: number | undefined;
  let routeReason: string | undefined;
  let current: string | undefined;
  const partial = !!session.droppedEvents;

  function elapsed(kind: TimingKind, event: VoiceCommandEvent, start?: number) {
    const ms = event.durationMs ?? (start === undefined ? undefined : Math.max(0, event.at - start));
    if (ms !== undefined) spans.push({kind, start:event.at - ms, end:event.at});
    return ms;
  }

  function modelRound(n: number) {
    if (round?.number !== n) round = rounds.find(item => item.number === n);
    if (!round) {
      round = {number:n, decision:'Model decision unavailable', state:'unknown', tools:[]};
      rounds.push(round);
    }
    return round;
  }

  function startTool(name: string, event: VoiceCommandEvent, key?: string) {
    const target = modelRound(event.round ?? round?.number ?? 0);
    pending = {name, label:Object.prototype.hasOwnProperty.call(toolLabels, name) ? toolLabels[name] : name, state:'unknown'};
    target.tools.push(pending);
    if (key) indexedTools.set(key, pending);
    return pending;
  }

  for (const event of events) {
    const {title, detail, at} = event;
    const callKey = event.round && event.callIndex ? event.round + '/' + event.callIndex : undefined;
    if (title === 'Ring microphone capture' || title === 'Phone microphone capture') {
      recording = at;
    } else if (title === 'Ring released') {
      release = at;
      if (recording !== undefined) spans.push({kind:'recording', start:recording, end:at});
    } else if (title === 'Final transcript received') {
      if (release !== undefined) spans.push({kind:'transcription', start:release, end:at});
    } else if (title === 'Matched a payment-code request' || title === 'Answered the previous wallet choice') {
      routeReason = title;
    } else if (title === 'Model selected' || title === 'Command sent to agent') {
      routeReason = detail || routeReason;
    } else if (title === 'Waiting for model') {
      const number = event.round ?? Number(/^Round (\d+)$/.exec(detail ?? '')?.[1]);
      if (!number) continue;
      modelRound(number);
      modelStarted = at;
      pending = undefined;
    } else if (/^Model round \d+$/.test(title)) {
      const target = modelRound(event.round ?? Number(title.slice('Model round '.length)));
      target.durationMs = elapsed('model', event, modelStarted);
      target.intent = event.intent;
      target.state = detail === 'Final reply received.' || /^Requested \d+ tool call/.test(detail ?? '') ? 'done' : 'failed';
      target.decision = detail === 'Final reply received.' ? 'Return a reply' : detail ?? 'Model decision unavailable';
      modelStarted = undefined;
    } else if (title === 'Tool requested' && detail) {
      const tool = (callKey && indexedTools.get(callKey)) || startTool(detail, event, callKey);
      toolStarts.set(tool, at);
      pending = tool;
    } else if ((pending?.name === title || Object.prototype.hasOwnProperty.call(toolLabels, title)) && event.durationMs !== undefined) {
      const tool = (callKey ? indexedTools.get(callKey) : pending?.name === title ? pending : undefined) ?? startTool(title, event, callKey);
      tool.durationMs = elapsed('tools', event, toolStarts.get(tool));
      if (detail === 'Reused the previous receipt. No action repeated.') tool.state = 'reused';
      else if (detail === 'Tool returned a receipt.' || detail === 'Wallet navigation returned.') {
        if (tool.state === 'unknown') tool.state = 'done';
      }
      else tool.state = detail ? 'failed' : 'unknown';
      if (!tool.result || (detail !== 'Tool returned a receipt.' && detail !== 'Wallet navigation returned.')) tool.result = detail;
      if (pending === tool) pending = undefined;
    } else if (title === 'User review required' && pending) {
      pending.state = 'needs_input';
      pending.result = detail || title;
      pending.durationMs = elapsed('tools', event, toolStarts.get(pending));
      pending = undefined;
    } else if (pending?.name) {
      recordedOutcome(pending, event);
    } else if (localStarts.has(title)) {
      pending = {label:title === 'Running phone shortcut' ? detail || 'Run phone shortcut' : 'Open the requested payment code',
        detail:title === 'Requested payment-code navigation' ? detail : undefined, state:'unknown'};
      local.push(pending);
      toolStarts.set(pending, at);
    } else if (localReceipts.has(title) || localStops.has(title)) {
      const action = pending ?? {label:title, state:'unknown' as TraceState};
      if (!pending) local.push(action);
      action.state = title === 'Confirmed action returned' && detail !== 'Received a service receipt.' ? 'failed' : localState(title);
      action.durationMs = elapsed('tools', event, toolStarts.get(action));
      action.result = pending ? (detail ? title + ' · ' + detail : title) : detail;
      pending = undefined;
    } else if (round && /^(Assistant asked a question|Assistant reported it could not finish|Assistant requested a manual step|Continues on the phone)$/.test(title)) {
      round.decision = title;
      if (title === 'Assistant reported it could not finish') round.state = 'failed';
      else if (title !== 'Continues on the phone') round.state = 'needs_input';
    }
  }

  if (live && modelStarted !== undefined && round) {
    round.durationMs = elapsed('model', {at:end,title:''}, modelStarted);
    round.state = 'running';
    round.decision = current = 'Waiting for the model';
  } else if (live && pending) {
    pending.durationMs = elapsed('tools', {at:end,title:''}, toolStarts.get(pending));
    pending.state = 'running';
    current = pending.label;
  } else if (live) current = events[events.length - 1]?.title;
  else if (round && modelStarted !== undefined) {
    round.decision = 'Session ended before a model response was recorded';
    if (session.status === 'interrupted') round.decision += '. Spur restarted before it saved a stop reason.';
    else if (session.result) round.decision += '. ' + session.result;
  }

  for (const item of rounds) {
    if (item.tools.length && /^(Requested \d+ tool call|Model decision unavailable)/.test(item.decision)) {
      item.decision = [...new Set(item.tools.map(t => t.label))].join(' → ');
    }
  }
  return {elapsedMs:end - startedAt, timing:timeBreakdown(startedAt, end, spans), rounds, local, routeReason, current, partial};
}
