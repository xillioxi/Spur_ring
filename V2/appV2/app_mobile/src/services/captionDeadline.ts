import { NativeModules } from 'react-native';

let sequence = 0;

/** Android's JS frame clock can pause while the user is in another app. */
export function captionDeadline(ms: number, fire: () => void): () => void {
  const bridge = NativeModules.SpurTranscriptOverlay;
  if (!bridge?.waitForDeadline) {
    const timer = setTimeout(fire, ms);
    return () => clearTimeout(timer);
  }
  const id = ++sequence;
  let active = true;
  const finish = () => {
    if (active) { active = false; fire(); }
  };
  bridge.waitForDeadline(id, ms).then((elapsed: boolean) => {
    if (elapsed) finish();
  }, finish);
  return () => {
    if (!active) return;
    active = false;
    bridge.cancelDeadline(id);
  };
}
