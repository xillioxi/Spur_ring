// Exercise Metro's actual platform selection and JSX transformation.
const assert = require('node:assert/strict');
const { transformFileSync, traverse } = require('@babel/core');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const han = /[\u3400-\u9fff]/;
const screens = [
  'App.tsx', 'components/OnboardingFlow', 'components/Sidebar', 'screens/HomeScreen',
  'screens/PairingGuideScreen', 'screens/RingSearchScreen', 'screens/PairingResultScreen',
  'screens/DeviceScreen', 'screens/HealthScreen', 'components/HealthVisuals',
  'screens/NoteScreen', 'components/RecordingReplyCard', 'components/RecordingPipelineNotice',
  'screens/ChatScreen', 'screens/SettingsScreen', 'screens/ConnectAppsScreen',
  'components/RealAppConnections', 'adaptive/ChatWorkspaceHome',
  'components/ConversationView', 'screens/RecordingChatScreen', 'components/PeopleMemory', 'components/MemoryNotes',
];
function strings(file, platform) {
  const { ast } = transformFileSync(path.join(root, file), {
    cwd: root, caller: { name: 'metro', bundler: 'metro', platform }, ast: true, code: false,
  });
  const values = [];
  traverse(ast, {
    StringLiteral({ node }) { values.push(node.value); },
    TemplateElement({ node }) { values.push(node.value.cooked || ''); },
  });
  return values;
}
for (const screen of screens) {
  const file = screen === 'App.tsx' ? screen : 'src/' + screen + '.tsx';
  const values = strings(file, 'android');
  // Settings demonstrates a supported Mandarin voice command inside English instructions.
  const copy = screen === 'screens/SettingsScreen' ? values.map(v => v.replace('“打开 AllTrails”', '')) : values;
  assert.deepEqual(copy.filter(v => han.test(v)), [], file);
}
assert.ok(strings('src/screens/SettingsScreen.tsx', 'android').includes('Recording transcription · ElevenLabs'));
assert.ok(strings('App.tsx', 'android').includes('My ring'));
assert.ok(strings('App.tsx', 'ios').includes('我的戒指'));
console.log('Verified English Android copy in ' + screens.length + ' screens and components.');
