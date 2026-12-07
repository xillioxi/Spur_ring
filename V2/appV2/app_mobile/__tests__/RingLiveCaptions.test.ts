import { NativeModules, Platform } from 'react-native';
import { ringConnectionService } from '../src/ring/RingConnectionService';
import { vendorEvents, vendorModule } from '../src/ring/native';
import { useRingStore } from '../src/ring/store/useRingStore';
import { RingCaptionTake, type RingAudioEvent } from '../src/services/ringLiveCaptions';
import { useRecordingStore } from '../src/ring/store/useRecordingStore';
import { readTranscriptionKey } from '../src/services/elevenLabsTranscription';
import { runPhoneCommand } from '../src/services/phoneCommands';
import * as chatApi from '../src/services/chatApi';
import { transcribe } from '../src/services/transcriptionApi';
import { listVoiceCommandSessions, getVoiceCommandSession } from '../src/services/voiceCommandSessions';
import { liveRingTranscriptionEnabled, reportRingCommandResult, ringPhoneControlEnabled, subscribeRingTranscriptionSettings } from '../src/services/ringPhoneControlSettings';

jest.mock('../src/services/elevenLabsTranscription');
jest.mock('../src/services/phoneCommands');
jest.mock('../src/services/ringPhoneControlSettings');
jest.mock('../src/services/transcriptionApi');
jest.mock('../src/ring/native');

class Socket {
  static last: Socket;
  sent: {audio_base_64: string; commit: boolean}[] = [];
  onmessage?: (e: { data: string }) => void;
  onerror?: () => void;
  close = jest.fn();
  constructor() { Socket.last = this; }
  send(s: string) { this.sent.push(JSON.parse(s)); }
  emit(type: string, text?: string) { this.onmessage?.({data: JSON.stringify({message_type: type, text})}); }
}
const overlay = {update: jest.fn(), hide: jest.fn(), linkSession: jest.fn()};
const oldOverlay = NativeModules.SpurTranscriptOverlay;
const originalWS = global.WebSocket;
const file = { uri: 'file:///voice-recordings/stream.ogg', name: 'stream.ogg', size: 4800, timestamp: 1000 };
const alias = { ...file, uri: 'file:///voice-recordings/synced.ogg' };
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
async function checkNewSession(previous: string[], source: string, transcription: string) {
  const fresh = (await listVoiceCommandSessions()).filter(s => !previous.includes(s.id));
  expect(fresh).toHaveLength(1);
  const session = await getVoiceCommandSession(fresh[0].id);
  expect(session).toMatchObject({transcript:'Open WeChat', status:'completed'});
  expect(session!.events).toEqual(expect.arrayContaining([
    expect.objectContaining({title:source}),
    expect.objectContaining({title:'Final transcript received', detail:transcription}),
  ]));
}
let take: RingCaptionTake;
const event = (phase: RingAudioEvent['phase'], extra: Partial<RingAudioEvent> = {}) =>
  take.audio({phase, sessionId: 'physical-1', startedAt: Date.now(), ...extra});
const pcm = (base64 = 'AAAA') => event('pcm', {pcmBase64: base64, sampleRate: 16000});
beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  NativeModules.SpurTranscriptOverlay = overlay;
  global.WebSocket = Socket as unknown as typeof WebSocket;
  jest.mocked(readTranscriptionKey).mockResolvedValue('test-key');
  jest.mocked(liveRingTranscriptionEnabled).mockResolvedValue(true);
  jest.mocked(ringPhoneControlEnabled).mockResolvedValue(true);
  jest.mocked(runPhoneCommand).mockResolvedValue('Opened WeChat.');
  jest.mocked(transcribe).mockResolvedValue('Open WeChat');
  useRecordingStore.setState({files: [], deletedUris: []});
  take = new RingCaptionTake('physical-1', Date.now());
});
afterEach(() => {
  take.cancel();
  NativeModules.SpurTranscriptOverlay = oldOverlay;
  global.WebSocket = originalWS;
  jest.useRealTimers();
});
test('connects on press, sends each real chunk immediately, and commits as soon as all samples arrive', async () => {
  const previous = (await listVoiceCommandSessions()).map(s => s.id);
  await flush();
  const ws = Socket.last;
  expect(readTranscriptionKey).toHaveBeenCalledTimes(1);
  expect(ws.sent).toEqual([]);
  ws.emit('session_started');
  pcm('AQI=');
  expect(ws.sent.map(x => [x.audio_base_64,x.commit])).toEqual([['AQI=',false]]);
  ws.emit('partial_transcript', 'Open');
  expect(overlay.update).toHaveBeenLastCalledWith('physical-1', 'partial', 'Open');
  expect(runPhoneCommand).not.toHaveBeenCalled();
  take.stopped();
  expect(overlay.update.mock.lastCall).toEqual(['physical-1','transcribing','Open']);
  // A release can precede the last BLE notification and codec output.
  pcm('AwQ=');
  expect(ws.sent.map(x => [x.audio_base_64,x.commit])).toEqual([['AQI=',false],['AwQ=',false]]);
  event('pcm_end');
  expect(ws.sent.map(x => x.commit)).toEqual([false, false, true]);
  expect(Buffer.from(ws.sent[2].audio_base_64,'base64')).toEqual(Buffer.alloc(3200));
  expect(runPhoneCommand).not.toHaveBeenCalled();
  ws.emit('committed_transcript', 'Open WeChat');
  await flush();
  expect(runPhoneCommand).toHaveBeenCalledTimes(1);
  event('end', {file, pcmComplete: true});
  await flush();
  expect(runPhoneCommand).toHaveBeenCalledWith('Open WeChat', expect.anything(), 'ring', expect.any(Function));
  useRecordingStore.getState().merge([alias]);
  take.acceptFile(alias);
  event('end', {file});
  await flush();
  expect(runPhoneCommand).toHaveBeenCalledTimes(1);
  expect(transcribe).not.toHaveBeenCalled();
  expect(useRecordingStore.getState().files.map(x => x.transcript)).toEqual(['Open WeChat','Open WeChat']);
  await checkNewSession(previous, 'Ring microphone capture', 'Received the realtime transcript.');
});

test('validated audio commits before release and the matching release finalizes it even when saving fails', async () => {
  pcm(); await flush();
  const ws = Socket.last;
  ws.emit('session_started');
  event('pcm_end');
  ws.emit('committed_transcript', 'Open WeChat');
  await flush();
  expect(runPhoneCommand).not.toHaveBeenCalled();
  take.stopped(); take.stopped();
  event('end', {pcmComplete:true, reasonCode:'archive_failed'});
  await flush();
  expect(runPhoneCommand).toHaveBeenCalledTimes(1);
  expect(overlay.update.mock.lastCall).toEqual(['physical-1','result','Opened WeChat.']);
  expect(transcribe).not.toHaveBeenCalled();
  useRecordingStore.getState().merge([file]); take.acceptFile(file);
  await flush();
  expect(useRecordingStore.getState().files[0].transcript).toBe('Open WeChat');
  expect(runPhoneCommand).toHaveBeenCalledTimes(1);
});

test('complete native end without a separate touch release can finish despite an archive failure', async () => {
  pcm(); await flush(); const ws = Socket.last; ws.emit('session_started');
  event('pcm_end'); event('end', {pcmComplete:true, reasonCode:'archive_failed'});
  await flush();
  expect(runPhoneCommand).not.toHaveBeenCalled();
  ws.emit('committed_transcript','Open WeChat'); await flush();
  expect(runPhoneCommand).toHaveBeenCalledTimes(1);
  expect(transcribe).not.toHaveBeenCalled();
});

test('release without the final packet count keeps the partial visible until a verified file supplies the command', async () => {
  pcm(); await flush(); const ws = Socket.last; ws.emit('session_started');
  ws.emit('partial_transcript','Tap Send'); take.stopped();
  event('end',{pcmComplete:false,reasonCode:'awaiting_saved_recording'});
  take.stopped(); ws.emit('committed_transcript','Tap Send'); await flush();
  expect(overlay.update.mock.lastCall).toEqual(['physical-1','waiting','Tap Send']);
  expect(runPhoneCommand).not.toHaveBeenCalled();
  expect(transcribe).not.toHaveBeenCalled();
  useRecordingStore.getState().merge([file]); take.acceptFile(file); await flush();
  expect(runPhoneCommand).toHaveBeenCalledTimes(1);
  expect(runPhoneCommand).toHaveBeenCalledWith('Open WeChat',expect.anything(), 'ring', expect.any(Function));
});

test('a final-word timeout before file arrival accepts later matched audio and never acts on partial words', async () => {
  pcm(); await flush(); const ws = Socket.last; ws.emit('session_started');
  ws.emit('partial_transcript','Tap Send'); take.stopped(); event('pcm_end');
  jest.advanceTimersByTime(4001); await flush();
  expect(overlay.update.mock.lastCall).toEqual(['physical-1','waiting','Tap Send']);
  expect(runPhoneCommand).not.toHaveBeenCalled();
  useRecordingStore.getState().merge([file]); take.acceptFile(file); await flush();
  expect(runPhoneCommand).toHaveBeenCalledTimes(1);
  expect(runPhoneCommand).toHaveBeenCalledWith('Open WeChat',expect.anything(), 'ring', expect.any(Function));
});
test('a committed 打开 OTrails launches the installed AllTrails app once and preserves the spoken transcript', async () => {
  const os = jest.replaceProperty(Platform, 'OS', 'android');
  const previousDevices = NativeModules.SpurDevices;
  const previousActions = NativeModules.SpurPhoneActions;
  const openInstalledApp = jest.fn().mockResolvedValue('Asked Android to open AllTrails.');
  NativeModules.SpurDevices = {launchableAppPackages: jest.fn().mockResolvedValue({AllTrails: ['com.alltrails.alltrails']})};
  NativeModules.SpurPhoneActions = {openInstalledApp};
  jest.mocked(runPhoneCommand).mockImplementationOnce(jest.requireActual('../src/services/phoneCommands').runPhoneCommand);
  try {
    pcm();
    await flush();
    const socket = Socket.last;
    socket.emit('session_started');
    socket.emit('partial_transcript', '打开 OTrails');
    expect(openInstalledApp).not.toHaveBeenCalled();
    take.stopped();
    event('pcm_end');
    socket.emit('committed_transcript', '打开 OTrails');
    event('end', {file, pcmComplete: true});
    await flush();
    take.acceptFile(alias);
    event('end', {file});
    await flush();
    expect(openInstalledApp.mock.calls).toHaveLength(1);
    expect(openInstalledApp.mock.calls[0][0]).toBe('com.alltrails.alltrails');
    expect(overlay.update.mock.lastCall).toEqual(['physical-1', 'result', 'Asked Android to open AllTrails.']);
    expect(useRecordingStore.getState().files.find(item => item.uri === file.uri)?.transcript).toBe('打开 OTrails');
  } finally {
    os.restore();
    NativeModules.SpurDevices = previousDevices;
    NativeModules.SpurPhoneActions = previousActions;
  }
});

test.each(['打开Alltrails', '打开Alltrails。Alltrails'])(
  'revised or repeated partials route only the original final transcript once: %s', async finalText => {
    pcm(); await flush();
    const ws = Socket.last;
    ws.emit('session_started');
    for (const partial of ['打开', '打开 OTrails', '打开Alltrails', '打开Alltrails']) {
      ws.emit('partial_transcript', partial);
      expect(overlay.update.mock.lastCall).toEqual(['physical-1', 'partial', partial]);
    }
    take.stopped(); event('pcm_end');
    expect(ws.sent.filter(chunk => chunk.commit)).toHaveLength(1);
    expect(runPhoneCommand).not.toHaveBeenCalled();
    ws.emit('committed_transcript', finalText);
    event('end', {file, pcmComplete: true});
    await flush();
    useRecordingStore.getState().merge([alias]);
    take.acceptFile(alias);
    event('end', {file, pcmComplete: true});
    await flush();
    expect(overlay.update).toHaveBeenCalledWith('physical-1', 'processing', finalText);
    expect(runPhoneCommand).toHaveBeenCalledTimes(1);
    expect(runPhoneCommand).toHaveBeenCalledWith(finalText, expect.anything(), 'ring', expect.any(Function));
    expect(useRecordingStore.getState().files.map(item => item.transcript)).toEqual([finalText, finalText]);
    expect(transcribe).not.toHaveBeenCalled();
  });

test('only the committed spoken request reaches the harness when live audio and its verified file both finish', async () => {
  const text = '帮我导航到苏州';
  let complete!: () => void;
  const request = jest.spyOn(chatApi, 'runChatTask').mockImplementation(() => new Promise(resolve => {
    complete = () => resolve({requestId:'ring-request', response:'好，准备路线。', sources:[], artifacts:[]});
  }));
  jest.mocked(runPhoneCommand).mockResolvedValue(null);
  try {
    pcm(); await flush();
    const ws = Socket.last;
    ws.emit('session_started'); ws.emit('partial_transcript','帮我导航');
    expect(request).not.toHaveBeenCalled();
    take.stopped(); event('pcm_end');
    ws.emit('committed_transcript',text);
    event('end',{file,pcmComplete:true});
    await flush(); await flush();
    take.acceptFile(file); event('end',{file,pcmComplete:true}); await flush();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith([{role:'user',content:text}], '', expect.anything(), expect.any(Function), 'ring', expect.any(Function));
    expect(overlay.update.mock.lastCall).toEqual(['physical-1','executing',text]);
    const progress = request.mock.lastCall![3]!;
    progress({progress:'Waiting for Poe…'});
    jest.advanceTimersByTime(16000);
    expect(overlay.update.mock.lastCall).toEqual(['physical-1','executing',text + '\nWaiting for Poe…']);
    expect(overlay.hide).not.toHaveBeenCalled();
    progress({progress:'phone read screen…'});
    expect(overlay.update.mock.lastCall).toEqual(['physical-1','executing',text + '\nphone read screen…']);
    complete(); await flush();
    progress({progress:'Late progress'});
    expect(overlay.update.mock.lastCall).toEqual(['physical-1','result','好，准备路线。']);
    expect(useRecordingStore.getState().files[0].transcript).toBe(text);
  } finally { request.mockRestore(); }
});

test('captions-only stored-audio firmware uses the verified file and never invokes a command', async () => {
  take.cancel();
  jest.mocked(ringPhoneControlEnabled).mockResolvedValue(false);
  take = new RingCaptionTake('saved-only', Date.now());
  take.stopped();
  event('error');
  useRecordingStore.getState().merge([file]);
  take.acceptFile(file);
  await flush();
  expect(transcribe).toHaveBeenCalledTimes(1);
  expect(overlay.update).toHaveBeenLastCalledWith('saved-only', 'final', 'Open WeChat');
  expect(overlay.update.mock.calls.some(call => call[1] === 'executing')).toBe(false);
  expect(runPhoneCommand).not.toHaveBeenCalled();
});
test('press, release and final audio during handshake retain every sample in order', async () => {
  pcm('AQI='); take.stopped(); pcm('AwQ='); event('pcm_end'); event('end', {file});
  await flush();
  const ws = Socket.last;
  expect(ws.sent).toHaveLength(0);
  ws.emit('session_started');
  expect(ws.sent.slice(0,2).map(x => x.audio_base_64)).toEqual(['AQI=','AwQ=']);
  expect(ws.sent.map(x => x.commit)).toEqual([false,false,true]);
  ws.emit('committed_transcript','Open WeChat'); await flush();
  expect(runPhoneCommand).toHaveBeenCalledTimes(1);
  expect(transcribe).not.toHaveBeenCalled();
});
test('a newer ring press supersedes an older take waiting for final confirmation', async () => {
  pcm(); await flush();
  const older = Socket.last;
  older.emit('session_started');
  event('pcm_end'); event('end', {file}); await flush();
  const newer = new RingCaptionTake('newer', Date.now());
  older.emit('committed_transcript','Open WeChat'); await flush();
  expect(runPhoneCommand).not.toHaveBeenCalled();
  expect(useRecordingStore.getState().files[0].transcript).toBe('Open WeChat');
  newer.cancel();
});
test('commit timeout falls back to the saved audio, never the partial text', async () => {
  pcm(); await flush(); Socket.last.emit('session_started');
  Socket.last.emit('partial_transcript', 'Tap Send');
  take.stopped(); event('end', {file, pcmComplete:true}); await flush();
  jest.advanceTimersByTime(4001);
  await flush();
  expect(runPhoneCommand).toHaveBeenCalledTimes(1);
  expect(runPhoneCommand).toHaveBeenCalledWith('Open WeChat', expect.anything(), 'ring', expect.any(Function));
});
test('disconnect cancels an outstanding commit and ignores a late completion', async () => {
  pcm(); await flush(); Socket.last.emit('session_started');
  take.stopped(); event('end', {file}); await flush(); take.cancel();
  Socket.last.emit('committed_transcript','Tap Send'); await flush();
  expect(overlay.hide).toHaveBeenCalledWith('physical-1');
  expect(transcribe).not.toHaveBeenCalled();
  expect(runPhoneCommand).not.toHaveBeenCalled();
});

test('a stalled saved upload shows a terminal status and discards its late command', async () => {
  let finish!: (text: string) => void;
  jest.mocked(transcribe).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  event('error', {message:'The ring reported an empty live queue.'});
  expect(overlay.update).toHaveBeenLastCalledWith('physical-1','waiting','The ring reported an empty live queue.');
  take.acceptFile(file); await flush();
  expect(overlay.update.mock.lastCall?.[1]).toBe('uploading');
  jest.advanceTimersByTime(120000); await flush();
  expect(overlay.update.mock.lastCall).toEqual(['physical-1','error',expect.stringMatching(/timed out.*retry/)]);
  expect(jest.mocked(transcribe).mock.calls[0][1].aborted).toBe(true);
  finish('Open WeChat'); await flush();
  expect(runPhoneCommand).not.toHaveBeenCalled();
  expect(overlay.update.mock.lastCall?.[1]).toBe('error');
});

test('a phone microphone take streams and runs one final command without a saved file', async () => {
  const previous = (await listVoiceCommandSessions()).map(s => s.id);
  take.cancel();
  take = new RingCaptionTake('phone-1', Date.now(), 'phone');
  await flush(); const socket = Socket.last; socket.emit('session_started');
  event('pcm', {source:'phone', pcmBase64:'AAAA', sampleRate:16000});
  socket.emit('partial_transcript','Open');
  expect(overlay.update).toHaveBeenLastCalledWith('phone-1','partial','Open');
  take.acceptFile(file);
  take.stopped(); event('end', {source:'phone', pcmComplete:true}); await flush();
  socket.emit('committed_transcript','Open WeChat'); await flush();
  event('end', {source:'phone', pcmComplete:true}); take.acceptFile(alias); await flush();
  expect(runPhoneCommand).toHaveBeenCalledTimes(1);
  expect(transcribe).not.toHaveBeenCalled();
  expect(useRecordingStore.getState().files).toEqual([]);
  await checkNewSession(previous, 'Phone microphone capture', 'Received the realtime transcript.');
});

test('phone-only failure reports its cause and never uploads a saved ring recording', async () => {
  take.cancel(); take = new RingCaptionTake('phone-1', Date.now(), 'phone');
  await flush(); Socket.last.emit('session_started'); Socket.last.onerror?.(); await flush();
  expect(overlay.update.mock.lastCall).toEqual(['phone-1','error',expect.stringMatching(/ElevenLabs/)]);
  event('end', {file}); take.acceptFile(file); await flush();
  expect(transcribe).not.toHaveBeenCalled();
  expect(runPhoneCommand).not.toHaveBeenCalled();
});

test('phone missing its first PCM reports microphone access and ignores late samples', async () => {
  take.cancel(); take = new RingCaptionTake('phone-1', Date.now(), 'phone');
  await flush(); Socket.last.emit('session_started');
  jest.advanceTimersByTime(12_000); await flush();
  expect(overlay.update.mock.lastCall).toEqual(['phone-1','error',expect.stringMatching(/Phone microphone audio/)]);
  event('pcm', {source:'phone', pcmBase64:'AAAA', sampleRate:16000});
  expect(Socket.last.sent).toEqual([]);
});

test('a touch-only failure expires with the JS clock paused and a late file can reopen the latest bar', async () => {
  const deadlines = new Map<number, {ms: number; resolve: (expired: boolean) => void}>();
  NativeModules.SpurTranscriptOverlay = {
    ...overlay,
    waitForDeadline: (id: number, ms: number) =>
      new Promise<boolean>(resolve => deadlines.set(id, {ms, resolve})),
    cancelDeadline: jest.fn((id: number) => { deadlines.get(id)?.resolve(false); }),
  };
  event('error'); // No recording-state stop for this touch-only firmware.
  const wait = [...deadlines.values()].find(d => d.ms === 45000);
  expect(wait).toBeDefined();
  wait!.resolve(true); await flush();
  expect(overlay.update.mock.lastCall?.[1]).toBe('error');
  useRecordingStore.getState().merge([file]);
  take.acceptFile(file); await flush();
  expect(overlay.update).toHaveBeenCalledWith('physical-1-saved','listening','Transcribing saved ring audio…');
  expect(overlay.update.mock.lastCall).toEqual(['physical-1-saved','result','Opened WeChat.']);
});

test('late saved audio from an expired earlier press cannot take over a newer caption or trigger its old command', async () => {
  event('error');
  jest.advanceTimersByTime(51000);
  const newer = new RingCaptionTake('newer', Date.now());
  const calls = overlay.update.mock.calls.length;
  useRecordingStore.getState().merge([file]);
  take.acceptFile(file); await flush();
  expect(useRecordingStore.getState().files[0].transcript).toBe('Open WeChat');
  expect(overlay.update.mock.calls.length).toBe(calls);
  expect(runPhoneCommand).not.toHaveBeenCalled();
  newer.cancel();
});

test('native adoption and a late saved retry preserve one physical overlay identity', async () => {
  const previous = (await listVoiceCommandSessions()).map(s => s.id);
  take.cancel();
  take = new RingCaptionTake('stored-123', Date.now());
  take.useNativeSession('physical-123');
  expect(overlay.linkSession).toHaveBeenCalledWith('stored-123', 'physical-123');
  expect(overlay.linkSession.mock.invocationCallOrder[0]).toBeLessThan(overlay.update.mock.invocationCallOrder.slice(-1)[0]);
  take.useNativeSession('physical-123');
  expect(overlay.linkSession).toHaveBeenCalledTimes(1);
  event('error', {sessionId:'physical-123'});
  jest.advanceTimersByTime(45001);
  useRecordingStore.getState().merge([file]);
  take.acceptFile(file);
  await flush();
  expect(overlay.update).toHaveBeenCalledWith('physical-123-saved','listening','Transcribing saved ring audio…');
  expect(reportRingCommandResult).toHaveBeenCalledWith('Opened WeChat.', 'physical-123-saved');
  await checkNewSession(previous, 'Ring microphone capture', 'Transcribed the saved audio.');
  expect(useRecordingStore.getState().files[0].transcript).toBe('Open WeChat');
});
test('a long note holds all committed segments and shows only the tail in the floating bar', async () => {
  jest.mocked(runPhoneCommand).mockResolvedValue(null);
  pcm(); await flush(); const ws = Socket.last; ws.emit('session_started');
  const long = '很长的日记'.repeat(160);
  // Generate a periodic manual commit before the final explicit release.
  for (let i = 0; i < 32; i++) pcm('A'.repeat(42668));
  expect(ws.sent.some(chunk => chunk.commit)).toBe(true);
  ws.emit('committed_transcript', long);
  ws.emit('partial_transcript', '尾声');
  expect(overlay.update.mock.lastCall?.[2].length).toBeLessThanOrEqual(480);
  take.stopped(); event('end', {file, pcmComplete:true}); await flush();
  ws.emit('committed_transcript', '尾声'); await flush();
  expect(useRecordingStore.getState().files[0].transcript).toBe(long + '尾声');
  expect(overlay.update.mock.lastCall?.[1]).toBe('final');
});

test('normal Bluetooth events use one physical take across live audio and subsequent storage sync', async () => {
  const os = jest.replaceProperty(Platform, 'OS', 'android');
  const handlers = new Map<string, (body: object) => void>();
  jest.mocked(vendorEvents).mockReturnValue({addListener: (name: string, cb: (body: object) => void) => {
    handlers.set(name, cb); return {remove: () => handlers.delete(name)};
  }} as unknown as ReturnType<typeof vendorEvents>);
  const sync = jest.fn().mockResolvedValueOnce({files: [], cleanTransfer: true}).mockResolvedValue({
    files: [alias], cleanTransfer: true, freshRecordingUri: alias.uri, freshRecordingTime: Date.now(),
  });
  const enable = jest.fn().mockResolvedValue(undefined);
  jest.mocked(vendorModule).mockReturnValue({
    initSdk: async () => true, setLiveRingAudioEnabled: enable, listSavedRingRecordings: async () => [],
    syncVoiceRecordings: sync, disconnect: async () => true,
    waitForRecordingSync: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
  } as unknown as ReturnType<typeof vendorModule>);
  jest.mocked(subscribeRingTranscriptionSettings).mockReturnValue(() => {});
  try {
    await ringConnectionService.initialize();
    expect(enable).toHaveBeenCalledWith(true);
    const emit = (name: string, body: object) => handlers.get(name)!(body);
    emit('yanqiangVoiceConnectionChanged', {status:'connected'});
    jest.advanceTimersByTime(1200); await flush();
    const startedAt = Date.now();
    const live = (phase: string, extra = {}) => emit('yanqiangLiveAudio', {sessionId:'ring-id', startedAt, phase, ...extra});
    // Some firmware emits working state before native has published the exact live session id.
    emit('yanqiangVoiceStatusUpdate', {status:'recording', function:1});
    const keyReadsAfterPress = jest.mocked(readTranscriptionKey).mock.calls.length;
    live('start');
    emit('yanqiangSmartTouchEvent',{event:0x0103,liveSessionId:'ring-id'});
    expect(readTranscriptionKey).toHaveBeenCalledTimes(keyReadsAfterPress);
    live('pcm',{pcmBase64:'AAAA',sampleRate:16000}); live('pcm',{pcmBase64:'AAAA',sampleRate:16000});
    await flush();
    Socket.last.emit('session_started');
    Socket.last.emit('partial_transcript','Open');
    expect(overlay.update).toHaveBeenLastCalledWith('ring-id','partial','Open');
    expect(runPhoneCommand).not.toHaveBeenCalled();
    emit('yanqiangSmartTouchEvent',{event:0x0106,liveSessionId:'ring-id'});
    emit('yanqiangVoiceStatusUpdate',{status:'idle'});
    emit('yanqiangVoiceStatusUpdate',{status:'ready_to_sync'});
    emit('yanqiangLiveAudio',{phase:'pcm_end',sessionId:'unrelated-session',startedAt});
    expect(Socket.last.sent.some(chunk => chunk.commit)).toBe(false);
    live('end',{file, pcmComplete:true}); await flush();
    Socket.last.emit('committed_transcript','Open WeChat'); await flush();
    expect(sync).toHaveBeenCalledTimes(1);
    expect(runPhoneCommand).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1200); await flush();
    expect(sync).toHaveBeenCalledTimes(2);
    expect(runPhoneCommand).toHaveBeenCalledTimes(1);
    expect(transcribe).not.toHaveBeenCalled();
    expect(useRecordingStore.getState().files.find(f => f.uri === alias.uri)?.transcript).toBe('Open WeChat');

    // Legacy firmware can send only touch press/release, with no recording work-state.
    const press = (id: string) => {
      emit('yanqiangLiveAudio', {phase:'start', sessionId:id, startedAt:Date.now()});
      emit('yanqiangSmartTouchEvent', {event:0x0103, liveSessionId:id});
      emit('yanqiangLiveAudio', {phase:'error', sessionId:id, startedAt:Date.now()});
    };
    press('touch-only');
    emit('yanqiangVoiceStatusUpdate',{function:2,status:'recording'});
    emit('yanqiangVoiceStatusUpdate',{function:2,status:'ready_to_sync'});
    expect(useRingStore.getState().status).toBe('connected');
    jest.advanceTimersByTime(1200); await flush();
    expect(sync).toHaveBeenCalledTimes(2);
    const touchedFile = {...file, uri:'file:///voice-recordings/touched.ogg'};
    sync.mockResolvedValueOnce({files:[touchedFile], cleanTransfer:true,
      freshRecordingUri:touchedFile.uri, freshRecordingTime:Date.now()});
    // The native decoder already stopped on error, so release can lack an id.
    emit('yanqiangSmartTouchEvent',{event:0x0106});
    emit('yanqiangSmartTouchEvent',{event:0x0106});
    jest.advanceTimersByTime(1200); await flush();
    expect(sync).toHaveBeenCalledTimes(3);
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(runPhoneCommand).toHaveBeenCalledTimes(2);
    press('touch-stale');
    const old = {...file, uri:'file:///voice-recordings/older.ogg'};
    sync.mockResolvedValueOnce({files:[old], cleanTransfer:true, freshRecordingUri:old.uri,
      freshRecordingTime:Date.now() - 60000});
    emit('yanqiangSmartTouchEvent',{event:0x0106,liveSessionId:'touch-stale'});
    jest.advanceTimersByTime(1200); await flush();
    expect(runPhoneCommand).toHaveBeenCalledTimes(2);
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(useRecordingStore.getState().files.find(f => f.uri === old.uri)?.commandRecordedAt).toBeUndefined();
  } finally {
    await ringConnectionService.disconnect();
    os.restore();
  }
});
