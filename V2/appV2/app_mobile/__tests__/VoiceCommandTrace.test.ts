import {presentVoiceCommandTrace} from '../src/services/voiceCommandTrace';
import type {VoiceCommandEvent, VoiceCommandSession} from '../src/services/voiceCommandSessions';

test('a tool goal and the stop reason survive into the decision cards', () => {
  const trace = presentVoiceCommandTrace(session([
    event(0,'Waiting for model','Round 4'),
    event(10,'Model round 4','Requested 1 tool call.',10),
    event(10,'Tool requested','phone_tap'),
    event(10,'Step goal','Activate the field before entering the destination.'),
    event(11,'Tap accepted','Android accepted the tap. Its effect requires a new screen observation.'),
    event(12,'phone_tap','Tool returned a receipt.',2),
    event(13,'Waiting for model','Round 5'),
  ],{status:'cancelled',result:'The ring connection changed.'}));
  expect(trace.rounds[0].tools[0]).toMatchObject({goal:'Activate the field before entering the destination.',
    result:'Android accepted the tap. Its effect requires a new screen observation.'});
  expect(trace.rounds[1].decision).toContain('The ring connection changed.');
});

const session = (events: VoiceCommandEvent[], overrides?: Partial<VoiceCommandSession>): VoiceCommandSession => ({
  id:'test', startedAt:0, endedAt:18000, transcript:'打开支付宝出行码', status:'completed', events, ...overrides,
});
const event = (at:number, title:string, detail?:string, durationMs?:number): VoiceCommandEvent => ({at, title, detail, durationMs});

test('the old trace displays each actual round and tool, including the pictured 38 ms app lookup', () => {
  const trace = presentVoiceCommandTrace(session([
    event(0,'Ring microphone capture'), event(7000,'Ring released'), event(10800,'Final transcript received'),
    event(10800,'Command sent to agent','No local shortcut handled this request.'),
    event(10800,'Model selected','No verified workflow was available for this command.'),
    event(10800,'Waiting for model','Round 1'), event(13400,'Model round 1','Requested 1 tool call.',2600),
    event(13462,'Tool requested','phone_find_apps'), event(13498,'Installed apps matched','3'),
    event(13500,'phone_find_apps','Tool returned a receipt.',38), event(13500,'Waiting for model','Round 2'),
    event(17300,'Model round 2','Requested 1 tool call.',3800), event(17300,'Tool requested','phone_open_app'),
    event(17301,'Selected installed app','com.eg.android.AlipayGphone'), event(17600,'App verified in foreground'),
    event(17600,'phone_open_app','Tool returned a receipt.',300),
  ]));
  expect(trace.routeReason).toMatch(/No verified workflow/);
  expect(trace.rounds[0]).toMatchObject({number:1, state:'done', decision:'Find installed apps',durationMs:2600,
    tools:[{name:'phone_find_apps', label:'Find installed apps',result:'3 apps matched.',state:'done',durationMs:38}]});
  expect(trace.rounds[0].intent).toBeUndefined();
  expect(trace.rounds[1].tools[0]).toMatchObject({name:'phone_open_app', detail:'com.eg.android.AlipayGphone',result:'App verified in foreground'});
  expect(trace.timing.map(({kind,ms})=>[kind,ms])).toEqual([
    ['recording',7000], ['transcription',3800], ['model',6400], ['tools',338], ['other',462],
  ]);
});

test('new traces show the reported intent, menu candidates and the underlying connected tool for a review', () => {
  const trace = presentVoiceCommandTrace(session([
    {...event(300,'Model round 1','Requested 2 tool calls.',100), round:1,intent:'Inspect the current screen.'},
    {...event(301,'Tool requested','phone_read_screen'),round:1,callIndex:1},
    event(305,'Screen inspected','3 visible elements.'),event(306,'Available public controls','出行 · 搜索'),
    {...event(310,'phone_read_screen','Tool returned a receipt.',9),round:1,callIndex:1},
    {...event(320,'Tool requested','mcp_call_tool'),round:1,callIndex:2},
    event(324,'Connected tool','create_reminder'),event(330,'User review required','The connected action did not execute.'),
  ],{status:'needs_input'}));
  expect(trace.rounds).toHaveLength(1);
  expect(trace.rounds[0]).toMatchObject({intent:'Inspect the current screen.',tools:[
    {name:'phone_read_screen', detail:'出行 · 搜索',result:'3 visible elements.'},
    {name:'mcp_call_tool', detail:'create_reminder',state:'needs_input',result:'The connected action did not execute.'},
  ]});
});

test('a live model wait progresses and transfers to the current tool; interrupted waits report missing evidence', () => {
  const stages = [event(3,'Waiting for model','Round 1')];
  const run = session(stages,{status:'running',endedAt:undefined});
  expect(presentVoiceCommandTrace(run,303)).toMatchObject({current:'Waiting for the model',rounds:[{durationMs:300,state:'running'}]});
  expect(presentVoiceCommandTrace({...run,status:'interrupted',endedAt:200}).rounds[0]).toMatchObject({
    state:'unknown',decision:'Session ended before a model response was recorded. Spur restarted before it saved a stop reason.',
  });
  stages.push(event(303,'Model round 1','Requested 1 tool call.',300),event(310,'Tool requested','phone_find_apps'));
  const pending = presentVoiceCommandTrace(run,850);
  expect(pending.current).toBe('Find installed apps');
  expect(pending.rounds[0].tools[0]).toMatchObject({durationMs:540,state:'running'});
  expect(pending.timing.reduce((sum,item)=>sum+item.ms,0)).toBe(850);
});

test('truncated, overlapping, and duplicated receipts never fabricate a second action or negative time', () => {
  const input = session([
    {...event(130,'phone_find_apps','Tool returned a receipt.',200),round:2,callIndex:1},
    event(130,'Waiting for model','Round 3'),event(147,'Model round 3','Requested 1 tool call.',80),
    event(147,'phone_find_apps','Reused the previous receipt. No action repeated.',0),
  ],{startedAt:100,endedAt:150,droppedEvents:45});
  const trace = presentVoiceCommandTrace(input);
  expect(trace.partial).toBe(true);
  expect(trace.rounds.map(r => [r.number,r.tools[0].state])).toEqual([[2,'done'],[3,'reused']]);
  expect(trace.timing.every(t=>t.ms>=0)).toBe(true);
  expect(trace.timing.reduce((sum,t)=>sum+t.ms,0)).toBe(50);
});

test('phone shortcuts show Android outcomes with no inferred model round', () => {
  const trace = presentVoiceCommandTrace(session([
    event(30,'Running phone shortcut','Open wechat'),event(100,'Android accepted the request',undefined,70),
    event(102,'Running phone shortcut','Tap a visible control'),event(181,'Phone shortcut failed','Could not match the requested control on screen.'),
  ],{status:'failed',endedAt:200}));
  expect(trace.rounds).toHaveLength(0);
  expect(trace.local).toMatchObject([
    {label:'Open wechat',state:'done',durationMs:70},
    {label:'Tap a visible control',state:'failed',durationMs:79,result:expect.stringContaining('Could not match')},
  ]);
});

test('retries and tool errors retain their reason; a recovered tool error does not relabel another round', () => {
  const trace = presentVoiceCommandTrace(session([
    event(5,'Model round 1','Network request failed.',5),
    event(6,'Waiting for model','Round 2'), event(9,'Model round 2','Requested 1 tool call.',3),
    event(9,'Tool requested','phone_tap'),event(10,'Selected control','Tap “搜索”'),
    event(20,'phone_tap','The app declined this action.',11),
    event(40,'Model round 3','Final reply received.',20),event(40,'Assistant asked a question'),
  ]));
  expect(trace.rounds[0]).toMatchObject({state:'failed',decision:'Network request failed.'});
  expect(trace.rounds[1].tools[0]).toMatchObject({detail:'Tap “搜索”',result:'The app declined this action.',state:'failed'});
  expect(trace.rounds[2]).toMatchObject({state:'needs_input'});
});
