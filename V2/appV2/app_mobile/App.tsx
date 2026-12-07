import { CreatorDetailScreen } from './src/creatorSpace/CreatorDetailScreen';
import { AgentMailboxScreen } from './src/screens/AgentMailboxScreen';
import { MailNotificationSync } from './src/components/MailNotificationSync';
import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import React from 'react';
import { Platform, StatusBar } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ringMessageLinks } from './src/navigation/ringMessageLinks';
import type { RootStackParamList } from './src/navigation/types';
import { HomeScreen } from './src/screens/HomeScreen';
import { PairingGuideScreen } from './src/screens/PairingGuideScreen';
import { PairingResultScreen } from './src/screens/PairingResultScreen';
import { RingSearchScreen } from './src/screens/RingSearchScreen';
import { colors } from './src/theme/tokens';
import { ChatScreen } from './src/screens/ChatScreen';
import { RecordingChatScreen } from './src/screens/RecordingChatScreen';
import { DeviceScreen } from './src/screens/DeviceScreen';
import { HealthScreen } from './src/screens/HealthScreen';
import { NoteScreen } from './src/screens/NoteScreen';
import { ConnectAppsScreen } from './src/screens/ConnectAppsScreen';
import { SettingsScreen } from './src/screens/SettingsScreen';
import { DevicesScreen, DeviceInventoryScreen } from './src/screens/DevicesScreen';
import { VoiceCommandSessionsScreen, VoiceCommandSessionScreen } from './src/screens/VoiceCommandSessionsScreen';
import { startDevicePresence } from './src/services/nearbyDevices';
import { RecorderScreen } from './src/screens/RecorderScreen';
import { PermissionGate } from './src/components/PermissionGate';

const Stack = createNativeStackNavigator<RootStackParamList>();

function App() {
  React.useEffect(startDevicePresence, []);
  const isAndroid = Platform.OS === 'android';
  return (
    <SafeAreaProvider>
      <StatusBar barStyle="dark-content" backgroundColor={colors.background} />
      <PermissionGate>
        <NavigationContainer linking={isAndroid ? ringMessageLinks : undefined}>
          {!isAndroid && <MailNotificationSync />}
          <Stack.Navigator
            initialRouteName="Home"
            screenOptions={{
              contentStyle: { backgroundColor: colors.background },
              headerStyle: { backgroundColor: colors.background },
              headerShadowVisible: false,
              headerTintColor: colors.text,
              headerTitle: '',
            }}
          >
            {isAndroid ? (
              <Stack.Screen
                name="Health"
                component={HealthScreen}
                options={{
                  headerTitle: 'Health',
                  headerTitleAlign: 'center',
                  headerStyle: { backgroundColor: '#15272D' },
                  headerTintColor: '#F0F4F2',
                  statusBarStyle: 'light',
                }}
              />
            ) : (
              <>
                <Stack.Screen
                  name="Recorder"
                  component={RecorderScreen}
                  options={{ headerTitle: '手机录音', gestureEnabled: false }}
                />
                <Stack.Screen
                  name="CreatorDetail"
                  component={CreatorDetailScreen}
                  options={{ headerShown: false }}
                />
                <Stack.Screen
                  name="AgentMailbox"
                  component={AgentMailboxScreen}
                  options={{ headerShown: false }}
                />
              </>
            )}
            <Stack.Screen
              name="Home"
              component={HomeScreen}
              options={{ headerShown: false }}
            />
            <Stack.Screen
              name="ConnectApps"
              component={ConnectAppsScreen}
              options={{ headerShown: false }}
            />
            <Stack.Screen name="PairingGuide" component={PairingGuideScreen} />
            <Stack.Screen name="RingSearch" component={RingSearchScreen} />
            <Stack.Screen
              name="PairingResult"
              component={PairingResultScreen}
              options={{ headerBackVisible: false, gestureEnabled: false }}
            />
            <Stack.Screen
              name="Device"
              component={DeviceScreen}
              options={{ headerTitle: '我的戒指' }}
            />
            <Stack.Screen name="Devices" component={DevicesScreen} options={{ headerTitle: 'Devices' }} />
            {isAndroid && <>
              <Stack.Screen name="VoiceCommandSessions" component={VoiceCommandSessionsScreen} options={{ headerTitle: 'Voice command sessions' }} />
              <Stack.Screen name="VoiceCommandSession" component={VoiceCommandSessionScreen} options={{ headerTitle: 'Command details' }} />
            </>}
            <Stack.Screen name="DeviceInventory" component={DeviceInventoryScreen} options={{ headerTitle: 'Device details' }} />
            <Stack.Screen
              name="Chat"
              component={isAndroid ? RecordingChatScreen : ChatScreen}
              options={{ headerShown: false }}
            />
            <Stack.Screen
              name="Note"
              getId={({ params }) => params?.recordingUri || params?.id}
              component={NoteScreen}
              options={{ headerShown: false }}
            />
            <Stack.Screen
              name="Settings"
              component={SettingsScreen}
              options={{ headerTitle: '设置' }}
            />
          </Stack.Navigator>
        </NavigationContainer>
      </PermissionGate>
    </SafeAreaProvider>
  );
}

export default App;
