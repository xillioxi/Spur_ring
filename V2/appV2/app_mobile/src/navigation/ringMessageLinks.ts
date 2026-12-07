import type { LinkingOptions } from '@react-navigation/native';
import type { RootStackParamList } from './types';

export const ringMessageLinks: LinkingOptions<RootStackParamList> = {
  prefixes: ['spur-ring://memory/', 'spur-ring://assistant/'],
  filter: url =>
    url === 'spur-ring://assistant/chat' ||
    url.startsWith('spur-ring://memory/recordings/'),
  config: {
    initialRouteName: 'Home',
    screens: { Home: '', Chat: 'chat', Note: 'recordings/:recordingUri' },
  },
};
