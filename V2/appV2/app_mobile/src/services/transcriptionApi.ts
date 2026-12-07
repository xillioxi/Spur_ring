import { Platform } from 'react-native';
import type { RingRecording } from '../ring/types';
import { transcribeWithElevenLabs } from './elevenLabsTranscription';
import { phoneAudio } from './phoneAudio';
import { captionDeadline } from './captionDeadline';

let sequence = 0;
let queue: Promise<unknown> = Promise.resolve();
function cancelled() {
  return Object.assign(new Error('转写已取消'), { name: 'AbortError' });
}
async function recoverableRecognition(
  file: RingRecording,
  signal: AbortSignal,
) {
  const started = Date.now();
  try {
    return await perform(file, signal);
  } catch (error) {
    // A quick local engine interruption is safe to retry once. Never retry a
    // denied permission, unreadable file, empty speech or a long partial job.
    if (signal.aborted) throw cancelled();
    if (
      (error as { code?: string }).code !== 'SPEECH_SERVICE' ||
      Date.now() - started > 15000
    )
      throw error;
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        reject(cancelled());
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      }, 600);
      signal.addEventListener('abort', abort);
      if (signal.aborted) abort();
    });
    return perform(file, signal);
  }
}

// iOS continues to use the local speech engine.
async function perform(
  file: RingRecording,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) {
    throw cancelled();
  }
  if (Platform.OS !== 'ios' || !phoneAudio?.transcribeRecording) {
    throw new Error(
      '当前版本仅支持 iPhone 本地录音识别；此设备暂不可用，录音不会上传云端。',
    );
  }
  const requestId = `speech-${Date.now()}-${++sequence}`;
  const abort = () => phoneAudio.cancelTranscription?.(requestId);
  signal.addEventListener('abort', abort);
  try {
    const text = await phoneAudio.transcribeRecording(file.uri, requestId);
    if (signal.aborted) {
      throw cancelled();
    }
    if (!text?.trim()) {
      throw new Error('未识别到语音，请检查录音内容');
    }
    return text.trim();
  } catch (error) {
    if (signal.aborted) {
      throw cancelled();
    }
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function transcribeQueued(
  file: RingRecording,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) {
    return Promise.reject(cancelled());
  }
  const task = queue.then(() => recoverableRecognition(file, signal));
  queue = task.catch(() => undefined);
  return new Promise((resolve, reject) => {
    const abort = () => reject(cancelled());
    signal.addEventListener('abort', abort);
    task.then(
      value => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

// A live ring command and the recording detail screen can request the same Android upload.
// Either caller can leave independently. Abort the upload once neither needs it.
type SharedRequest = { task: Promise<string>; controller: AbortController; listeners: number };
const androidRequests = new Map<string, SharedRequest>();

// Cover credential lookup, upload and response-body reads even when the native
// transport does not settle its Promise after an abort. A stalled upload must
// never occupy the serial queue used by the iOS speech engine.
function uploadRecording(file: RingRecording, controller: AbortController): Promise<string> {
  const {signal} = controller;
  const limit = file.size > 2 * 1024 * 1024 ? 300_000 : 75_000;
  let cleanup: () => void;
  return new Promise<string>((resolve, reject) => {
    const abort = () => reject(cancelled());
    signal.addEventListener('abort', abort);
    const stop = captionDeadline(limit, () => {
      reject(new Error('ElevenLabs timed out. Check your connection and retry this recording in Recordings.'));
      controller.abort();
    });
    cleanup = () => { stop(); signal.removeEventListener('abort', abort); };
    transcribeWithElevenLabs(file, signal).then(resolve, reject);
  }).finally(() => cleanup());
}

export function transcribe(file: RingRecording, signal: AbortSignal): Promise<string> {
  if (Platform.OS !== 'android') return transcribeQueued(file, signal);
  if (signal.aborted) return Promise.reject(cancelled());
  const key = file.uri;
  let request = androidRequests.get(key);
  if (!request || request.controller.signal.aborted) {
    const controller = new AbortController();
    const task = uploadRecording(file, controller);
    request = { task, controller, listeners: 0 };
    androidRequests.set(key, request);
    const forget = () => {
      if (androidRequests.get(key)?.task === task) androidRequests.delete(key);
    };
    task.then(forget, forget);
  }
  const current = request;
  current.listeners++;
  return new Promise<string>((resolve, reject) => {
    let active = true;
    const release = () => {
      active = false;
      current.listeners--;
      signal.removeEventListener('abort', abort);
    };
    const abort = () => {
      release();
      if (current.listeners === 0) current.controller.abort();
      reject(cancelled());
    };
    signal.addEventListener('abort', abort);
    current.task.then(text => {
      if (active) { release(); resolve(text); }
    }, error => {
      if (active) { release(); reject(error); }
    });
  });
}
