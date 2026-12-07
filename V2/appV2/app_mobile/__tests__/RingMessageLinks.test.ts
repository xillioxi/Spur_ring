import { getStateFromPath } from '@react-navigation/native';
import { ringMessageLinks } from '../src/navigation/ringMessageLinks';

test('Android assistant opens the Spur composer without submitting a message', () => {
  expect(ringMessageLinks.filter?.('spur-ring://assistant/chat')).toBe(true);
  expect(ringMessageLinks.filter?.('spur-ring://assistant/chat?autoSend=true')).toBe(false);
  expect(ringMessageLinks.filter?.('spur-ring://memory/chat')).toBe(false);
  const routes = getStateFromPath('chat', ringMessageLinks.config)?.routes;
  expect(routes?.map(route => route.name)).toEqual(['Home', 'Chat']);
  expect(routes?.[1]?.params).toBeUndefined();
});

test.each(['first.ogg', '语音 2.ogg'])('notification opens its own Memory recording: %s', name => {
  const uri = 'file:///data/user/0/com.suprring/files/voice-recordings/' + name;
  const path = 'recordings/' + encodeURIComponent(uri);
  expect(ringMessageLinks.filter?.('spur-ring://memory/' + path)).toBe(true);
  const state = getStateFromPath(path, ringMessageLinks.config);
  expect(state?.routes.map(r => r.name)).toEqual(['Home', 'Note']);
  expect(state?.routes[1].params).toEqual({ recordingUri: uri });
});
