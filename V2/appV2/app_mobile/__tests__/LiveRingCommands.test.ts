import { processLiveRingRecording } from '../src/services/liveRingCommands';
import { useRecordingStore } from '../src/ring/store/useRecordingStore';
import { runPhoneCommand } from '../src/services/phoneCommands';
import { ringPhoneControlEnabled, reportRingCommandResult, subscribeRingTranscriptionSettings } from '../src/services/ringPhoneControlSettings';
import { transcribe } from '../src/services/transcriptionApi';
import * as chatApi from '../src/services/chatApi';
import { NativeModules } from 'react-native';
import { getVoiceCommandSession, listVoiceCommandSessions } from '../src/services/voiceCommandSessions';

jest.mock('../src/services/transcriptionApi', () => ({transcribe: jest.fn()}));
jest.mock('../src/services/phoneCommands', () => ({runPhoneCommand: jest.fn()}));
jest.mock('../src/services/ringPhoneControlSettings', () => ({
  assistantOnEveryPress: jest.fn(async () => false),
  ringPhoneControlEnabled: jest.fn(), reportRingCommandResult: jest.fn(),
  subscribeRingTranscriptionSettings: jest.fn(() => () => {}),
}));
const file = { name: 'voice.ogg', uri: 'file:///voice.ogg', timestamp: 10, size: 30 };
const process = (finish = Date.now()) => processLiveRingRecording(file, finish, Promise.resolve(true), () => true);
beforeEach(() => {
  jest.clearAllMocks();
  useRecordingStore.setState({ files: [file], deletedUris: [] });
  jest.mocked(ringPhoneControlEnabled).mockResolvedValue(true);
});
test('turning off ring control during transcription still saves the note and skips the action', async () => {
  jest.mocked(transcribe).mockImplementationOnce(async () => {
    jest.mocked(ringPhoneControlEnabled).mockResolvedValue(false);
    return 'Open WeChat';
  });
  await process();
  expect(useRecordingStore.getState().files[0].transcript).toBe('Open WeChat');
  expect(runPhoneCommand).not.toHaveBeenCalled();
});
test('changing settings during transcription invalidates the take even if commands are enabled again at release', async () => {
  jest.mocked(transcribe).mockImplementationOnce(async () => {
    jest.mocked(subscribeRingTranscriptionSettings).mock.lastCall![0]();
    return '帮我导航到苏州';
  });
  await process();
  expect(useRecordingStore.getState().files[0].transcript).toBe('帮我导航到苏州');
  expect(runPhoneCommand).not.toHaveBeenCalled();
  expect(reportRingCommandResult).not.toHaveBeenCalled();
});
test('an expired capture never starts transcription, and an edited note cannot replace the audio command', async () => {
  await process(Date.now() - 180_000);
  expect(transcribe).not.toHaveBeenCalled();
  jest.mocked(transcribe).mockImplementationOnce(async () => {
    useRecordingStore.getState().setTranscript(file.uri, 'Open WeChat');
    return 'Just a note';
  });
  await process();
  expect(useRecordingStore.getState().files[0].transcript).toBe('Open WeChat');
  expect(runPhoneCommand).not.toHaveBeenCalled();
});
test('a transcription failure preserves the recording and reports the reason', async () => {
  jest.mocked(transcribe).mockRejectedValueOnce(new Error('ElevenLabs needs a key.'));
  await process();
  expect(useRecordingStore.getState().files[0]).toMatchObject({ ...file, recognitionState: 'failed' });
  expect(reportRingCommandResult).toHaveBeenCalledWith('ElevenLabs needs a key.');
  expect(runPhoneCommand).not.toHaveBeenCalled();
});

test('a freshly verified spoken request reaches the harness once and reprocessing its saved file does nothing', async () => {
  const text = '帮我叫一杯奶茶';
  const originalOverlay = NativeModules.SpurTranscriptOverlay;
  const overlay = {update:jest.fn(), hide:jest.fn()};
  NativeModules.SpurTranscriptOverlay = overlay;
  const finishedAt = Date.now();
  const overlayId = 'stored-' + finishedAt;
  jest.mocked(transcribe).mockResolvedValueOnce(text);
  jest.mocked(runPhoneCommand).mockResolvedValueOnce(null);
  const request = jest.spyOn(chatApi, 'runChatTask').mockResolvedValue({
    requestId:'ring', response:'已显示奶茶选项。', sources:[], artifacts:[],
  });
  try {
    await process(finishedAt);
    await process();
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(runPhoneCommand).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith([{role:'user',content:text}], '', expect.anything(), expect.any(Function), 'ring', expect.any(Function));
    expect(useRecordingStore.getState().files[0].transcript).toBe(text);
    expect(overlay.update.mock.calls).toEqual([[overlayId,'executing',text],[overlayId,'result','已显示奶茶选项。']]);
    expect(reportRingCommandResult).toHaveBeenCalledWith('已显示奶茶选项。', overlayId);
    const sessions = await listVoiceCommandSessions();
    expect(sessions).toHaveLength(1);
    const session = await getVoiceCommandSession(sessions[0].id);
    expect(session).toMatchObject({transcript:text, status:'completed'});
    expect(session!.events).toContainEqual(expect.objectContaining({title:'Final transcript received', detail:'Transcribed the saved audio.'}));
  } finally {
    NativeModules.SpurTranscriptOverlay = originalOverlay;
    request.mockRestore();
  }
});
