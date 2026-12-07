import type { RingRecording } from '../ring/types';
import { identityStore } from './identityStore';

const scope = 'spur-memory-elevenlabs-stt-v1';
export async function readTranscriptionKey() {
  const credentials = identityStore();
  return (await credentials.read(scope)) || (await credentials.memoryTestKey?.()) || '';
}
export async function hasMemoryTestKey() {
  return Boolean(await identityStore().memoryTestKey?.());
}
export async function hasMemoryTranscriptionKey() {
  return Boolean(await identityStore().read(scope));
}
export async function saveMemoryTranscriptionKey(input: string) {
  const key = input.trim();
  if (key && /[^!-~]/.test(key)) throw new Error('密钥含有空格或无效字符。');
  if (!(await identityStore().write(scope, key)))
    throw new Error('无法保存密钥。');
}

export async function transcribeWithElevenLabs(
  file: RingRecording,
  signal: AbortSignal,
) {
  const key = await readTranscriptionKey();
  if (!key)
    throw Object.assign(new Error('请先在设置中保存 ElevenLabs API 密钥。'), {
      code: 'ELEVENLABS_KEY',
    });
  if (signal.aborted)
    throw Object.assign(new Error('转写已取消'), { name: 'AbortError' });
  if (!file.uri.startsWith('file://') || !file.size)
    throw new Error('录音文件为空或无法读取。');
  const types: Record<string, string> = {
    ogg: 'audio/ogg',
    opus: 'audio/ogg',
    m4a: 'audio/mp4',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    aac: 'audio/aac',
  };
  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  const body = new FormData();
  body.append('file', {
    uri: file.uri,
    name: file.name,
    type: types[ext] || 'application/octet-stream',
  });
  body.append('model_id', 'scribe_v2');
  body.append('timestamps_granularity', 'none');
  body.append('tag_audio_events', 'false');
  const res = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
    method: 'POST',
    headers: { 'xi-api-key': key },
    body,
    signal,
  });
  if (res.status === 401 || res.status === 403)
    throw Object.assign(
      new Error('ElevenLabs 拒绝了密钥，请检查密钥及语音转文字权限。'),
      { code: 'ELEVENLABS_KEY' },
    );
  if (res.status === 402 || res.status === 429)
    throw new Error('ElevenLabs 额度不足或请求过于频繁，请检查账户后重试。');
  if (!res.ok)
    throw new Error('ElevenLabs 转写失败（HTTP ' + res.status + '）。');
  const result = await res.json();
  if (typeof result?.text !== 'string' || !result.text.trim())
    throw new Error('未识别到语音，请检查录音内容。');
  return result.text.trim() as string;
}
