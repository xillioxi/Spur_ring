import { Platform } from 'react-native';
import { transcribe } from '../src/services/transcriptionApi';
import {
  hasMemoryTranscriptionKey,
  saveMemoryTranscriptionKey,
} from '../src/services/elevenLabsTranscription';
import { startAutomaticRecognition } from '../src/services/automaticRecognition';
import { identityStore } from '../src/services/identityStore';

jest.mock('../src/services/identityStore', () => {
  const store = { read: jest.fn(), write: jest.fn(), memoryTestKey: jest.fn() };
  return { identityStore: () => store };
});
const clip = {
  name: 'ring.ogg',
  uri: 'file:///data/voice-recordings/ring.ogg',
  size: 125,
  timestamp: 0,
};
const creds = identityStore() as jest.Mocked<ReturnType<typeof identityStore>>;
const fetchBefore = global.fetch;
const rnGlobals = global as typeof global & { FormData: typeof FormData };
const formDataBefore = rnGlobals.FormData;
const testKey = creds.memoryTestKey as jest.MockedFunction<NonNullable<typeof creds.memoryTestKey>>;
beforeAll(() => {
  rnGlobals.FormData = jest.requireActual('react-native/Libraries/Network/FormData').default;
});
afterAll(() => { rnGlobals.FormData = formDataBefore; });
beforeEach(() => {
  jest.replaceProperty(Platform, 'OS', 'android');
  creds.read.mockReset().mockResolvedValue('fixture-only');
  testKey.mockReset().mockResolvedValue(null);
  global.fetch = jest
    .fn()
    .mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ text: '  Test memory.  ' }),
    });
});
afterEach(() => {
  global.fetch = fetchBefore;
  jest.restoreAllMocks();
});
test('Memory posts the selected ring file and returns the transcript', async () => {
  const signal = new AbortController().signal;
  await expect(transcribe(clip, signal)).resolves.toBe('Test memory.');
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, request] = (fetch as jest.Mock).mock.calls[0];
  expect(url).toBe('https://api.elevenlabs.io/v1/speech-to-text');
  expect(request).toMatchObject({
    method: 'POST',
    headers: { 'xi-api-key': 'fixture-only' },
    signal,
  });
  expect(request.body.getParts()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ fieldName: 'model_id', string: 'scribe_v2' }),
      expect.objectContaining({
        fieldName: 'file',
        uri: clip.uri,
        type: 'audio/ogg',
      }),
    ]),
  );
});
test('missing key and cancellation issue no upload; rejected key can be replaced', async () => {
  creds.read.mockResolvedValueOnce('');
  await expect(
    transcribe(clip, new AbortController().signal),
  ).rejects.toMatchObject({ code: 'ELEVENLABS_KEY' });
  const cancelled = new AbortController();
  cancelled.abort();
  await expect(transcribe(clip, cancelled.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(fetch).not.toHaveBeenCalled();
  (fetch as jest.Mock).mockResolvedValueOnce({ status: 401, ok: false });
  await expect(
    transcribe(clip, new AbortController().signal),
  ).rejects.toMatchObject({ code: 'ELEVENLABS_KEY' });
  creds.write.mockResolvedValue(true);
  await saveMemoryTranscriptionKey(' replacement ');
  expect(creds.write).toHaveBeenCalledWith(
    'spur-memory-elevenlabs-stt-v1',
    'replacement',
  );
  await saveMemoryTranscriptionKey('');
  creds.read.mockResolvedValueOnce('');
  expect(await hasMemoryTranscriptionKey()).toBe(false);
});
test('opening the app alone never submits stored recordings on Android', () => {
  const stop = startAutomaticRecognition();
  expect(fetch).not.toHaveBeenCalled();
  stop();
});

test('closing Memory leaves the same in-flight ring transcription running, with one upload', async () => {
  const memory = new AbortController();
  const manual = transcribe(clip, memory.signal);
  const automatic = transcribe(clip, new AbortController().signal);
  memory.abort();
  await expect(manual).rejects.toMatchObject({ name: 'AbortError' });
  await expect(automatic).resolves.toBe('Test memory.');
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('a fresh test install uses the bundled credential, and a saved key takes precedence', async () => {
  creds.read.mockResolvedValueOnce(null);
  testKey.mockResolvedValue('bundled-fixture');
  await transcribe(clip, new AbortController().signal);
  await transcribe(clip, new AbortController().signal);
  expect((fetch as jest.Mock).mock.calls.map(([, req]) => req.headers['xi-api-key']))
    .toEqual(['bundled-fixture', 'fixture-only']);
  expect(creds.memoryTestKey).toHaveBeenCalledTimes(1);
});

test('a stuck provider response cannot block the next recording and can be retried', async () => {
  jest.useFakeTimers();
  try {
    (fetch as jest.Mock).mockResolvedValueOnce({ok:true, status:200, json:() => new Promise(() => {})});
    const first = transcribe(clip, new AbortController().signal);
    const failed = expect(first).rejects.toThrow(/ElevenLabs timed out/);
    await expect(transcribe({...clip, uri:'file:///another.ogg'}, new AbortController().signal)).resolves.toBe('Test memory.');
    const upload = (fetch as jest.Mock).mock.calls[0][1].signal;
    jest.advanceTimersByTime(75_000);
    await failed;
    expect(upload.aborted).toBe(true);
    await expect(transcribe(clip, new AbortController().signal)).resolves.toBe('Test memory.');
  } finally { jest.useRealTimers(); }
});
