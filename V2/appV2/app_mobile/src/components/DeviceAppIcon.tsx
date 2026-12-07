import React, { useEffect, useState } from 'react';
import { Image, NativeModules, StyleSheet, Text, View } from 'react-native';
import type { McpProvider } from '../services/mcpCatalog';
import { Icon } from './Icon';
import { IntegrationIcon } from './IntegrationIcon';
import { getPublisherIcon } from './publisherIcons';

type Props = {
  localPackageName?: string;
  provider?: McpProvider;
  wechat?: boolean;
};

export function DeviceAppIcon({ localPackageName, provider, wechat }: Props) {
  const [loaded, setLoaded] = useState<{ packageName: string; uri: string }>();
  useEffect(() => {
    setLoaded(undefined);
    if (!localPackageName || !NativeModules.SpurDevices?.getLauncherIcon) return;
    let active = true;
    const read = async () => {
      try {
        const uri = await NativeModules.SpurDevices.getLauncherIcon(localPackageName);
        if (active && typeof uri === 'string' && uri.startsWith('data:image/png;base64,')) {
          setLoaded({ packageName: localPackageName, uri });
        }
      } catch {
        // A package can disappear between inventory and icon lookup.
      }
    };
    void read();
    return () => { active = false; };
  }, [localPackageName]);

  const publisher = wechat ? 'wechat' : provider?.id;
  const uri = localPackageName && loaded?.packageName === localPackageName ? loaded.uri : undefined;
  const source = uri ? { uri } : publisher && getPublisherIcon(publisher);
  if (source) return <Image key={uri ? localPackageName : publisher} source={source} style={s.mark}
    resizeMode="contain" fadeDuration={0} accessible={false} />;
  if (!provider) return <View style={[s.mark, s.generic]}>
    <Icon name="grid" size={17} color="#707C91" />
  </View>;
  if (['notion', 'gmail', 'google-drive'].includes(provider.id)) return <View style={s.mark}>
    <IntegrationIcon id={provider.id === 'google-drive' ? 'drive' : provider.id} />
  </View>;
  const color = provider.id === 'linear' ? '#5D60CC' : provider.id === 'github' ? '#252D3D' : '#25688C';
  return <View style={[s.mark, { backgroundColor: color, borderRadius: 10 }]}>
    <Text style={s.monogram}>{provider.name.split(/\s+/).slice(0, 2).map(word => word[0]).join('')}</Text>
  </View>;
}

const s = StyleSheet.create({
  mark: { width: 36, height: 36, flexShrink: 0, alignItems: 'center', justifyContent: 'center' },
  generic: { backgroundColor: '#F0F2F6', borderRadius: 9 },
  monogram: { color: 'white', fontSize: 17, fontWeight: '700' },
});
