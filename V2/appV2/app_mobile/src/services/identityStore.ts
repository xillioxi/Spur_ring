import { NativeModules } from 'react-native';

export function identityStore() {
  const identity = NativeModules.SpurIdentity;
  if (!identity?.read || !identity?.write) {
    throw new Error('此版本没有安全凭据存储模块，请更新 Spur App');
  }
  return identity as {
    memoryTestKey?(): Promise<string | null>;
    poeTestKey?(): Promise<string | null>;
    deviceGroupTestCode?(): Promise<string | null>;
    read(scope: string): Promise<string | null>;
    write(scope: string, value: string): Promise<boolean>;
  };
}
