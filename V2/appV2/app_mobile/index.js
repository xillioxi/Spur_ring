/**
 * @format
 */

import 'react-native-gesture-handler';

import { AppRegistry } from 'react-native';
import App from './App';
import { name as appName } from './app.json';
import { ringConnectionService } from './src/ring/RingConnectionService';
import { useRingStore } from './src/ring/store/useRingStore';
import { vendorModule } from './src/ring/native';

AppRegistry.registerComponent(appName, () => App);
AppRegistry.registerHeadlessTask('SpurRestoreRing', () => async ({address, recovery}) => {
  try {
    await ringConnectionService.restoreInBackground(address, recovery);
  } catch (error) {
    useRingStore.getState().setError(error instanceof Error ? error.message : 'Could not restore the ring connection.');
  } finally {
    vendorModule().finishRingRecovery?.(recovery);
  }
});
