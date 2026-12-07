import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  Linking,
  Modal,
  NativeModules,
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  Switch,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  hasMemoryTestKey,
  hasMemoryTranscriptionKey,
  saveMemoryTranscriptionKey,
} from '../services/elevenLabsTranscription';
import { phoneAudio } from '../services/phoneAudio';
import { refreshAutomaticRecognition } from '../services/automaticRecognition';
import { useProfileStore, saveProfile } from '../profile/profileStore';
import { ProfileAvatar } from '../components/ProfileAvatar';
import { SiliconFlowChatSettings } from '../components/SiliconFlowChatSettings';
import {
  assistantOnEveryPress, setAssistantOnEveryPress, getLiveAudioSource, setLiveAudioSource, type LiveAudioSource,
  liveRingTranscriptionEnabled, notifyRingTranscriptionSettingsChanged, ringPhoneControlEnabled,
  setLiveRingTranscriptionEnabled, setRingPhoneControlEnabled, useRingCommandFeedback,
} from '../services/ringPhoneControlSettings';
import { useLastLiveAudio } from '../services/ringAudioDiagnostic';
import { resolveRingActionReview, useRingActionReview } from '../services/agentActionReview';
import { OnboardingFlow } from '../components/OnboardingFlow';
import {
  getCreatorAgentUrl,
  getDefaultCreatorAgentUrl,
  hasCreatorAgentToken,
  saveCreatorAgentToken,
  setCreatorAgentUrl,
  testCreatorAgentConnection,
} from '../services/creatorAgentApi';
import { PrimaryButton } from '../components/PrimaryButton';
import {
  confirmEnableAutomaticReplies,
  useReplySettings,
} from '../services/automaticReplies';

type AssistantStatus = 'selected' | 'available' | 'unavailable';
type AssistantBridge = {
  getStatus(): Promise<AssistantStatus>;
  openAssistantSettings(): Promise<void>;
  openPhoneSettings(): Promise<void>;
};
const assistantSteps = 'In phone Settings, open Apps → Default apps. If Digital assistant app is listed, open it and select Spur.';
export function AndroidAssistantSettings() {
  const assistant = NativeModules.SpurAssistant as AssistantBridge | undefined;
  const [status, setStatus] = useState<AssistantStatus>();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');
  const [attempted, setAttempted] = useState(false);
  const generation = useRef(0);
  const mounted = useRef(false);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    try {
      const next = assistant ? await assistant.getStatus() : 'unavailable';
      if (mounted.current && request === generation.current) setStatus(next);
    } catch {
      if (mounted.current && request === generation.current) {
        setStatus(undefined);
        setError('Could not check which assistant is selected.');
      }
    }
  }, [assistant]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') void refresh();
    });
    return () => {
      mounted.current = false;
      generation.current++;
      subscription.remove();
    };
  }, [refresh]);
  async function chooseAssistant(path: 'defaultApps' | 'settings') {
    if (opening) return;
    setOpening(true);
    setAttempted(true);
    setError('');
    try {
      if (path === 'defaultApps' && assistant) await assistant.openAssistantSettings();
      else if (assistant) await assistant.openPhoneSettings();
      else await Linking.sendIntent('android.settings.SETTINGS');
    } catch {
      if (mounted.current) setError('Spur couldn’t open that system screen.');
    } finally {
      if (mounted.current) {
        setOpening(false);
        void refresh();
      }
    }
  }
  return (
    <View style={styles.speechCard}>
      <Text style={styles.label}>Default digital assistant</Text>
      <Text style={styles.speechHint} accessibilityLiveRegion="polite">
        {status === 'selected' ? 'Spur is your default assistant.' :
          [error, attempted || status === 'unavailable' ? assistantSteps :
            (status ? 'Choose Spur in Android’s Default apps settings.' : 'Checking your default assistant…')].filter(Boolean).join(' ')}
      </Text>
      {assistant && status !== 'selected' && (
        <PrimaryButton
          title="Set Spur as default assistant"
          disabled={opening}
          onPress={() => chooseAssistant('defaultApps')}
        />
      )}
      {status !== 'selected' && (
        <Text accessibilityRole="button" disabled={opening} style={styles.action}
          onPress={() => chooseAssistant('settings')}>
          Open phone Settings
        </Text>
      )}
    </View>
  );
}

const backgroundCaptionStatus: Record<string, string> = {
  'app-overlay': 'The last background caption window opened using Display over other apps.',
  'accessibility-overlay': 'The last background caption window opened using Spur ring controls.',
  'permission-needed': 'Spur needed permission to open the last background caption window.',
  unavailable: 'Android could not open the last background caption window.',
};

function RingActionReview() {
  const { item, running, result } = useRingActionReview();
  const submitting = useRef<string | null>(null);
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);
  const decide = async (id: string, confirm: boolean) => {
    const latest = useRingActionReview.getState();
    if (submitting.current || latest.running || latest.item?.id !== id) return;
    submitting.current = id;
    setFailure(null);
    try {
      await resolveRingActionReview(id, confirm);
    } catch (err) {
      setFailure({ id, message: err instanceof Error ? err.message : 'Could not complete this review.' });
    } finally {
      submitting.current = null;
    }
  };
  const error = (!item || item.id === failure?.id) ? failure?.message : null;
  if (!item && !running && !result && !error) return null;
  return <View style={styles.reviewCard}>
    {item && <>
      <Text style={styles.commandTitle}>Review connected action</Text>
      <Text selectable style={styles.speechHint} accessibilityLiveRegion="polite">{item.question}</Text>
      <PrimaryButton title="Confirm action" disabled={running} onPress={() => void decide(item.id, true)} />
      <PrimaryButton title="Cancel action" variant="secondary" disabled={running} onPress={() => void decide(item.id, false)} />
    </>}
    {running && <Text style={styles.commandStatus} accessibilityLiveRegion="polite">Running connected action…</Text>}
    {!item && !running && !!result && <Text selectable style={styles.commandStatus} accessibilityLiveRegion="polite">{result}</Text>}
    {!!error && <Text style={styles.commandStatus} accessibilityRole="alert">{error}</Text>}
  </View>;
}

export function RingPhoneControlSettings({ hasTranscriptionKey }: { hasTranscriptionKey: boolean }) {
  const actions = NativeModules.SpurPhoneActions;
  const overlay = NativeModules.SpurTranscriptOverlay;
  const microphones = NativeModules.YanqiangVoiceModule;
  const diagnostic = useLastLiveAudio(state => state.last);
  const [source, setSource] = useState<LiveAudioSource>('ring');
  const [armed, setArmed] = useState(false);
  const [enabled, setEnabled] = useState<boolean>();
  const [everyPress, setEveryPress] = useState<boolean>();
  const [live, setLive] = useState<boolean>();
  const [access, setAccess] = useState<boolean>();
  const [drawOverApps, setDrawOverApps] = useState<boolean>();
  const [lastWindow, setLastWindow] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const result = useRingCommandFeedback(state => state.result);
  useEffect(() => {
    let mounted = true;
    let generation = 0;
    async function refresh() {
      const request = ++generation;
      try {
        const [saved, captions, active, draw, currentSource, micReady, lastBackgroundWindow, allRequests] = await Promise.all([
          ringPhoneControlEnabled(), liveRingTranscriptionEnabled(), actions?.status(), overlay?.canDrawOverApps?.(),
          getLiveAudioSource(), microphones?.isPhoneMicArmed?.(),
          Promise.resolve(overlay?.lastBackgroundWindow?.()).catch(() => null), assistantOnEveryPress(),
        ]);
        if (mounted && request === generation) {
          setEnabled(saved);
          setEveryPress(allRequests);
          setLive(captions);
          setAccess(active === true);
          setDrawOverApps(draw === true);
          setLastWindow(lastBackgroundWindow ?? null);
          setSource(currentSource);
          setArmed(micReady === true);
          setError('');
        }
      } catch {
        if (mounted && request === generation) setError('Could not read phone control settings.');
      }
    }
    void refresh();
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') void refresh();
    });
    return () => { mounted = false; subscription.remove(); };
  }, [actions, overlay, microphones]);
  async function toggle(setting: 'commands' | 'live' | 'everyPress', value: boolean) {
    setSaving(true);
    try {
      if (setting === 'everyPress') {
        await setAssistantOnEveryPress(value);
        setEveryPress(value);
        setError('');
        return;
      } else if (setting === 'live') {
        await setLiveRingTranscriptionEnabled(value);
      } else {
        await setRingPhoneControlEnabled(value);
        setEnabled(value);
      }
      const nextLive = setting === 'live' ? value : await liveRingTranscriptionEnabled();
      setLive(nextLive);
      if (!nextLive && microphones?.setPhoneMicArmed) {
        await microphones.setPhoneMicArmed(false);
        setArmed(false);
      }
      setError('');
    } catch { setError('Could not save the ring setting.'); }
    finally { setSaving(false); }
  }
  async function openAccess() {
    try {
      if (!await actions?.openSettings()) throw new Error();
      setError('');
    } catch { setError('Open Android Settings → Accessibility and select Spur ring controls.'); }
  }
  async function openOverlaySettings() {
    try {
      if (!await overlay?.openOverlaySettings?.()) throw new Error();
      setError('');
    } catch { setError('In Android Settings, open Special app access → Display over other apps → Spur.'); }
  }
  async function chooseSource(next: LiveAudioSource) {
    if (saving || next === source) return;
    setSaving(true);
    try {
      await microphones.setLiveRingAudioSource(next);
      await setLiveAudioSource(next);
      setSource(next);
      setArmed(await microphones.isPhoneMicArmed());
      setError('');
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not change the microphone.'); }
    finally { setSaving(false); }
  }
  async function togglePhoneMic() {
    setSaving(true);
    try {
      if (!armed) {
        const mic = PermissionsAndroid.PERMISSIONS.RECORD_AUDIO;
        if (!await PermissionsAndroid.check(mic) && await PermissionsAndroid.request(mic) !== PermissionsAndroid.RESULTS.GRANTED) {
          throw new Error('Allow microphone access for Spur to use the phone microphone.');
        }
        if (!await liveRingTranscriptionEnabled() || await getLiveAudioSource() !== 'phone') return;
        await microphones.setLiveRingAudioSource('phone');
        await microphones.setLiveRingAudioEnabled(true);
      }
      await microphones.setPhoneMicArmed(!armed);
      setArmed(await microphones.isPhoneMicArmed());
      setError('');
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not change phone microphone access.'); }
    finally { setSaving(false); }
  }
  return <View style={styles.speechCard}>
    <View style={styles.commandHeading}>
      <Text style={styles.commandTitle}>Ring phone commands</Text>
      <Switch accessibilityLabel="Ring phone commands" disabled={enabled === undefined || saving}
        value={enabled === true} onValueChange={value => toggle('commands', value)} />
    </View>
    <Text style={styles.speechHint}>Say “AllTrails” to open the app, or “打开微信付款码” or “打开支付宝付款码” to bring up your payment code. Release the ring when you finish speaking. For requests that need the agent, Spur uses the phone model settings in Chat · Poe.</Text>
    {enabled && <>
      <View style={styles.commandHeading}>
        <Text style={styles.commandTitle}>Use every press for the assistant</Text>
        <Switch accessibilityLabel="Use every press for the assistant" disabled={everyPress === undefined || saving}
          value={everyPress === true} onValueChange={value => toggle('everyPress', value)} />
      </View>
      <Text style={styles.speechHint}>Turn this on to ask in your own words. Each ring recording can then be sent to the model, including ordinary speech. Leave it off to use the ring for both notes and commands.</Text>
    </>}
    <RingActionReview />
    <View style={styles.commandHeading}>
      <Text style={styles.commandTitle}>Live ring transcription</Text>
      <Switch accessibilityLabel="Live ring transcription" disabled={live === undefined || saving}
        value={live === true} onValueChange={value => toggle('live', value)} />
    </View>
    <Text style={styles.speechHint}>Streams the selected microphone to ElevenLabs while you record. You can use captions with phone commands turned off.</Text>
    {live && microphones?.setLiveRingAudioSource && <View>
      <Text style={styles.commandTitle}>Microphone for live captions</Text>
      <View style={styles.sourceOptions} accessibilityRole="radiogroup">
        {(['ring','phone'] as const).map(item => <Pressable key={item} accessibilityRole="radio"
          accessibilityState={{checked:source === item, disabled:saving}} disabled={saving}
          onPress={() => chooseSource(item)} style={[styles.sourceOption, source === item && styles.sourceSelected]}>
          <Text style={styles.sourceLabel}>{item === 'ring' ? 'Ring microphone' : 'Phone microphone'}</Text>
        </Pressable>)}
      </View>
      <Text style={styles.speechHint}>{source === 'ring' ? 'Receives audio over Bluetooth from the ring.' :
        'Like v1.0.15, the ring starts and stops recording from your phone. Speak near your phone.'}</Text>
      {source === 'phone' && <PrimaryButton title={armed ? 'Disarm phone microphone' : 'Arm phone microphone'}
        variant="secondary" disabled={saving} onPress={togglePhoneMic} />}
    </View>}
    {live && diagnostic && <Text style={styles.speechHint} accessibilityLiveRegion="polite">
      Last press · {diagnostic.source === 'ring' ? 'Ring mic' : 'Phone mic'} · {diagnostic.audio ? 'Audio received' : 'No audio received'} · {({
        connecting:'Connecting to ElevenLabs', connected:'ElevenLabs connected', sending:'Audio sent to ElevenLabs',
        transcribing:'Live words received', failed:'ElevenLabs realtime unavailable',
      })[diagnostic.provider]}{diagnostic.detail ? '\n' + diagnostic.detail : ''}
    </Text>}
    {live && <Text style={styles.speechHint} accessibilityLiveRegion="polite">
      {drawOverApps ? 'Display over other apps is enabled for floating captions.' :
        access ? 'Spur ring controls can display captions. You can also allow a separate floating window.' :
        'Tap Allow floating captions, select Spur and enable Display over other apps.'}
    </Text>}
    {live && lastWindow && backgroundCaptionStatus[lastWindow] && <Text style={styles.speechHint}>
      {backgroundCaptionStatus[lastWindow]}
    </Text>}
    {live && (drawOverApps === false || lastWindow === 'unavailable') &&
      <PrimaryButton title={drawOverApps ? 'Review floating captions access' : 'Allow floating captions'}
        variant="secondary" onPress={openOverlaySettings} />}
    {!hasTranscriptionKey && <Text style={styles.speechHint}>Add your ElevenLabs key in the transcription settings below for ring transcription.</Text>}
    <Text style={styles.speechHint} accessibilityLiveRegion="polite">
      {access ? 'Spur ring controls is enabled in Android Accessibility.' :
        'For tapping buttons and typing by voice, turn on “Spur ring controls” in Android Accessibility.'}
    </Text>
    <PrimaryButton title="Open accessibility settings" onPress={openAccess} />
    {!!result && !/^(?:待确认|Review) #[A-Z0-9]+ · /.test(result) &&
      <Text accessibilityLiveRegion="polite" style={styles.commandStatus}>{result}</Text>}
    {!!error && <Text accessibilityRole="alert" style={styles.commandStatus}>{error}</Text>}
  </View>;
}

export function SettingsScreen() {
  const profile = useProfileStore(state => state.profile);
  const [editingProfile, setEditingProfile] = useState(false);
  const autoReply = useReplySettings(state => state.choice === 'enabled');
  const [memoryKey, setMemoryKey] = useState('');
  const [memoryTestKey, setMemoryTestKey] = useState(false);
  const [memoryKeySaved, setMemoryKeySaved] = useState(false);
  const [savingMemoryKey, setSavingMemoryKey] = useState(false);
  async function updateMemoryKey(value: string) {
    setSavingMemoryKey(true);
    try {
      await saveMemoryTranscriptionKey(value);
      notifyRingTranscriptionSettingsChanged();
      setMemoryKey('');
      setMemoryKeySaved(Boolean(value.trim()));
    } catch (error) {
      Alert.alert('无法更新密钥', (error as Error).message);
    } finally {
      setSavingMemoryKey(false);
    }
  }
  const [creatorUrl, setCreatorUrl] = useState('');
  const [creatorStatus, setCreatorStatus] = useState('');
  const [creatorBusy, setCreatorBusy] = useState(false);
  const [creatorToken, setCreatorToken] = useState('');
  const [creatorTokenSaved, setCreatorTokenSaved] = useState(false);
  const [permissions, setPermissions] = useState('正在检查本机识别…');
  const refreshPermissions = () => {
    if (!phoneAudio?.getPermissions) {
      setPermissions('此版本仅支持 iPhone 录音文件本机识别');
      return;
    }
    return phoneAudio
      .getPermissions()
      .then(result => {
        setPermissions(
          `麦克风${result.microphone ? '已允许' : '未允许'} · 语音识别${
            result.speech ? '已允许' : '未允许'
          }\n中文本机识别${result.onDeviceAvailable ? '可用' : '尚未就绪'}`,
        );
      })
      .catch(() => setPermissions('本机语音识别状态暂不可用'));
  };
  const creatorRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    getCreatorAgentUrl().then(base => {
      setCreatorUrl(base);
      if (base)
        hasCreatorAgentToken(base)
          .then(setCreatorTokenSaved)
          .catch(() => setCreatorTokenSaved(false));
    });
    if (Platform.OS === 'android') {
      hasMemoryTestKey().then(setMemoryTestKey).catch(() => {});
      hasMemoryTranscriptionKey()
        .then(setMemoryKeySaved)
        .catch(() => {});
    } else refreshPermissions();
    const app = AppState.addEventListener('change', state => {
      if (state === 'active' && Platform.OS === 'ios') {
        refreshPermissions();
      }
    });
    return () => {
      creatorRequest.current?.abort();
      creatorRequest.current = null;
      app.remove();
    };
  }, []);
  return (
    <ScrollView
      contentContainerStyle={styles.root}
      keyboardShouldPersistTaps="handled"
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="编辑个人资料"
        onPress={() => setEditingProfile(true)}
        style={styles.profileCard}
      >
        <ProfileAvatar
          id={profile.avatarId}
          variant={profile.avatarStyle}
          size={60}
        />
        <View style={styles.profileInfo}>
          <Text style={styles.profileName}>{profile.name || '我的 Spur'}</Text>
          <Text style={styles.speechHint}>
            {profile.email || '尚未填写邮箱'}
          </Text>
          <Text style={styles.profilePrivacy}>
            仅本机资料 · 邮箱未验证 · 点击修改
          </Text>
        </View>
      </Pressable>
      <Modal
        visible={editingProfile}
        animationType="slide"
        presentationStyle="fullScreen"
        onRequestClose={() => setEditingProfile(false)}
      >
        <OnboardingFlow
          initial={profile}
          editing
          onCancel={() => setEditingProfile(false)}
          onComplete={async value => {
            await saveProfile(value);
            setEditingProfile(false);
          }}
        />
      </Modal>
      {Platform.OS === 'android' && (
        <>
          <AndroidAssistantSettings />
          <RingPhoneControlSettings hasTranscriptionKey={memoryKeySaved || memoryTestKey} />
        </>
      )}
      {Platform.OS === 'android' ? (
        <View style={styles.speechCard}>
          <Text style={styles.label}>录音转写 · ElevenLabs</Text>
          <Text style={styles.speechHint}>
            在录音记录中选择录音并点击「识别文字」，该条音频会发送给
            ElevenLabs。
            {memoryTestKey && !memoryKeySaved
              ? '已启用测试密钥，可直接转写。'
              : '你保存的密钥会加密存放在这台手机上。'}
          </Text>
          <TextInput
            accessibilityLabel="ElevenLabs API 密钥"
            placeholder={
              memoryKeySaved
                ? '已保存，可输入新密钥替换'
                : 'ElevenLabs API 密钥'
            }
            value={memoryKey}
            editable={!savingMemoryKey}
            onChangeText={setMemoryKey}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.input}
          />
          <PrimaryButton
            title="保存 ElevenLabs 密钥"
            disabled={savingMemoryKey || !memoryKey.trim()}
            onPress={() => updateMemoryKey(memoryKey)}
          />
          {memoryKeySaved && (
            <Text
              accessibilityRole="button"
              style={styles.action}
              disabled={savingMemoryKey}
              onPress={() => updateMemoryKey('')}
            >
              清除已保存的密钥
            </Text>
          )}
        </View>
      ) : (
        <View style={styles.speechCard}>
          <Text style={styles.label}>本机语音识别</Text>
          <Text style={styles.speechHint}>{permissions}</Text>
          <Text style={styles.speechHint}>
            录音仅在 iPhone 本地识别，自动生成标题。AI
            回复会发送文字，不发送音频。
          </Text>
          <Text
            style={styles.action}
            onPress={async () => {
              try {
                if (!phoneAudio?.requestPermissions) {
                  throw new Error('此版本仅支持 iPhone 录音文件本机识别');
                }
                await phoneAudio.requestPermissions();
                refreshPermissions();
                refreshAutomaticRecognition();
              } catch (error) {
                Alert.alert('权限申请未完成', (error as Error).message);
              }
            }}
          >
            申请麦克风和语音识别权限
          </Text>
          <Text
            style={styles.speechHint}
            onPress={() => Linking.openSettings()}
          >
            已拒绝权限？打开系统设置 ↗
          </Text>
        </View>
      )}
      {Platform.OS === 'android' && <SiliconFlowChatSettings />}
      <View style={styles.speechCard}>
        <View style={styles.toggleRow}>
          <Text style={styles.toggleLabel}>转写后自动理解与整理</Text>
          <Switch
            accessibilityLabel="转写后自动理解与整理"
            value={autoReply}
            trackColor={{ true: '#7B9165' }}
            onValueChange={value =>
              value
                ? confirmEnableAutomaticReplies()
                : useReplySettings.getState().choose(false)
            }
          />
        </View>
        <Text style={styles.speechHint}>
          开启后自动发送最新一条已有及后续新增录音的转写文字至 Personal
          Agent，自动整理想法和待办，明确的公开网页研究请求会执行。自动理解仅发送文字。
        </Text>
      </View>
      {Platform.OS === 'android' && (
        <View style={styles.hostedIntro}>
          <Text accessibilityRole="header" style={styles.label}>Hosted Personal Agent</Text>
          <Text style={styles.speechHint}>
            Set up your server URL and server access token for Personal Agent tasks.
          </Text>
        </View>
      )}
      <Text style={styles.label}>Personal Agent 服务地址</Text>
      <TextInput
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        value={creatorUrl}
        editable={!creatorBusy}
        onChangeText={value => {
          setCreatorUrl(value);
          setCreatorStatus('');
          setCreatorTokenSaved(false);
        }}
        placeholder="https://你的 Personal Agent 域名"
        style={styles.input}
      />
      <PrimaryButton
        title="保存 Personal Agent 地址"
        disabled={creatorBusy}
        onPress={() =>
          setCreatorAgentUrl(creatorUrl)
            .then(async () => {
              setCreatorTokenSaved(await hasCreatorAgentToken(creatorUrl));
              Alert.alert('已保存');
            })
            .catch(error => Alert.alert('地址错误', error.message))
        }
      />
      <Text
        style={styles.action}
        onPress={() => {
          if (!creatorBusy) {
            setCreatorUrl(getDefaultCreatorAgentUrl());
            setCreatorStatus(
              '已填入本次构建的默认 Personal Agent 地址，保存后生效',
            );
          }
        }}
      >
        使用当前构建的 Personal Agent 默认地址
      </Text>
      <Text style={styles.label}>Personal Agent 访问令牌</Text>
      <TextInput
        autoCapitalize="none"
        autoCorrect={false}
        value={creatorToken}
        editable={!creatorBusy}
        onChangeText={setCreatorToken}
        placeholder={
          creatorTokenSaved
            ? '已安全保存；输入新令牌可替换'
            : '粘贴 ECS 配置的访问令牌'
        }
        secureTextEntry
        style={styles.input}
      />
      <PrimaryButton
        title="安全保存访问令牌"
        disabled={creatorBusy || !creatorUrl.trim() || !creatorToken.trim()}
        onPress={() =>
          saveCreatorAgentToken(creatorUrl, creatorToken)
            .then(() => {
              setCreatorToken('');
              setCreatorTokenSaved(true);
              Alert.alert('已安全保存', '访问令牌保存在本机系统安全存储中。');
            })
            .catch(error => Alert.alert('令牌未保存', error.message))
        }
      />
      {creatorTokenSaved ? (
        <Text
          style={styles.action}
          onPress={() =>
            saveCreatorAgentToken(creatorUrl, '')
              .then(() => setCreatorTokenSaved(false))
              .catch(error => Alert.alert('无法清除令牌', error.message))
          }
        >
          清除本机保存的 Personal Agent 令牌
        </Text>
      ) : null}
      <Text style={styles.hint}>
        令牌由 ECS 生成，和模型 API Key 不同。App
        将它存入系统安全存储，不写进普通设置文件。
      </Text>
      <PrimaryButton
        title={creatorBusy ? '检测中…' : '检测 Personal Agent'}
        disabled={creatorBusy || !creatorUrl.trim()}
        onPress={async () => {
          const controller = new AbortController();
          creatorRequest.current = controller;
          setCreatorBusy(true);
          setCreatorStatus('');
          const timer = setTimeout(() => controller.abort(), 10000);
          try {
            await testCreatorAgentConnection(creatorUrl, controller.signal);
            if (!controller.signal.aborted) {
              setCreatorStatus('连接成功：硅谷 Personal Agent 健康检查通过。');
            }
          } catch (error) {
            if (creatorRequest.current === controller) {
              setCreatorStatus(
                controller.signal.aborted
                  ? '连接超时，请检查 Personal Agent 地址和手机网络。'
                  : (error as Error).message,
              );
            }
          } finally {
            clearTimeout(timer);
            if (creatorRequest.current === controller) {
              creatorRequest.current = null;
              setCreatorBusy(false);
            }
          }
        }}
      />
      {!!creatorStatus && (
        <Text selectable accessibilityLiveRegion="polite" style={styles.hint}>
          {creatorStatus}
        </Text>
      )}
      <Text style={styles.hint}>
        这是独立于音频服务的地址。硅谷 ECS 当前只监听本机端口；手机接入前需配置
        HTTPS 和访问鉴权，不要直接开放 4173 端口。
      </Text>
    </ScrollView>
  );
}
const styles = StyleSheet.create({
  sourceOptions: {flexDirection:'row', gap:8, marginVertical:8, flexWrap:'wrap'},
  sourceOption: {minHeight:44, justifyContent:'center', alignItems:'center', flexGrow:1, paddingHorizontal:12,
    borderRadius:12, borderWidth:1, borderColor:'#AFBAC0'},
  sourceSelected: {backgroundColor:'#D2E8E2', borderColor:'#397266'},
  sourceLabel: {color:'#243D39', fontWeight:'600', fontSize:14},
  commandHeading: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 10 },
  commandTitle: { flex: 1, color: '#333A2D', fontSize: 17 },
  commandStatus: { color: '#42596D', fontSize: 13, lineHeight: 20, marginTop: 12 },
  reviewCard: { gap: 8, paddingVertical: 12 },
  profileCard: {
    padding: 18,
    borderRadius: 24,
    backgroundColor: '#EDF2F7',
    borderWidth: 1,
    borderColor: '#DFE7EE',
    flexDirection: 'row',
    gap: 14,
    alignItems: 'center',
    marginBottom: 24,
  },
  profileInfo: { flex: 1 },
  hostedIntro: { marginBottom: 8 },
  profileName: { fontSize: 18, fontWeight: '600', color: '#42596D' },
  profilePrivacy: { fontSize: 10, color: '#8D9BA5', marginTop: 6 },
  root: { flexGrow: 1, padding: 24, backgroundColor: '#F4F4F4' },
  speechCard: {
    backgroundColor: '#FFFFFF',
    padding: 20,
    borderRadius: 20,
    marginBottom: 28,
  },
  speechHint: {
    fontSize: 12,
    lineHeight: 21,
    color: '#909A83',
    marginBottom: 10,
  },
  label: { color: '#333A2D', fontSize: 17, marginBottom: 16 },
  input: {
    backgroundColor: 'white',
    padding: 16,
    borderRadius: 12,
    color: '#333A2D',
    marginBottom: 24,
  },
  hint: { color: '#929A87', lineHeight: 23, marginTop: 20 },
  action: { color: '#606D51', paddingVertical: 20 },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14,
    gap: 12,
  },
  toggleLabel: { color: '#43513B', fontSize: 15, flex: 1 },
});
