// Status messages can come from an earlier app version or from the ring SDK.
// Call this only for app status fields, never for a note, title, transcript or reply.
import { Platform } from 'react-native';
import english from '../../localization/android-en.json';

export function displayStatus(message: string | undefined, fallback: string) {
  if (!message) return fallback;
  if (Platform.OS !== 'android' || !/[\u3400-\u9fff]/.test(message)) return message;
  const translated = (english as Record<string, string>)[message.trim().replace(/\s+/g, ' ')];
  if (translated) return translated;
  const code = message.match(/\b(?:HTTP|SDK)\s*[-:]?\s*\d+/i);
  return code ? `${fallback} (${code[0]})` : fallback;
}
