import React, { useEffect, useState } from 'react';
import {
  Alert,
  FlatList,
  Keyboard,
  Modal,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  DEFAULT_SILICONFLOW_MODEL,
  getPhoneModelRouting,
  getSiliconFlowSettings,
  listSiliconFlowModels,
  savePhoneModelRouting,
  saveSiliconFlowKey,
  saveSiliconFlowModel,
  type PhoneModelRouting,
} from '../services/siliconFlowSettings';
import {
  confirmLastPhoneWorkflow,
  getLastPhoneRoutingResult,
  subscribePhoneRoutingResult,
  type PhoneRoutingResult,
} from '../services/phoneWorkflowMemory';
import { PrimaryButton } from './PrimaryButton';

function ModelPicker({
  current,
  onSelect,
  onClose,
}: {
  current: string;
  onSelect: (model: string) => void;
  onClose: () => void;
}) {
  const [models, setModels] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    async function loadModels() {
      setLoading(true);
      setError('');
      try {
        const { apiKey } = await getSiliconFlowSettings();
        if (controller.signal.aborted) return;
        const result = await listSiliconFlowModels(apiKey, controller.signal);
        if (!controller.signal.aborted) setModels(result);
      } catch (reason) {
        if (!controller.signal.aborted) {
          setModels([]);
          setError(
            reason instanceof Error ? reason.message : 'Could not load models.',
          );
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void loadModels();
    return () => controller.abort();
  }, [refresh]);

  async function select(model: string) {
    setSaving(true);
    setError('');
    try {
      await saveSiliconFlowModel(model);
      onSelect(model);
    } catch {
      setError('Could not save the model. Try again.');
      setSaving(false);
    }
  }
  const filter = query.trim().toLowerCase();
  const visibleModels = models.filter(id => id.toLowerCase().includes(filter));
  return (
    <Modal
      animationType="slide"
      visible
      onRequestClose={() => !saving && onClose()}
    >
      <SafeAreaView style={styles.picker}>
        <View style={styles.row}>
          <Text accessibilityRole="header" style={styles.heading}>
            Choose a chat model
          </Text>
          <Text
            accessibilityRole="button"
            style={styles.action}
            disabled={saving}
            onPress={onClose}
          >
            Close
          </Text>
        </View>
        <Text style={styles.caption}>Current model</Text>
        <Text selectable style={styles.model}>
          {current}
        </Text>
        <Text style={styles.caption}>
          Choosing a model uses it for chat and phone tasks. You can turn automatic phone routing back on in Settings.
        </Text>
        <TextInput
          accessibilityLabel="Search chat models"
          placeholder="Search models"
          value={query}
          onChangeText={setQuery}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          style={styles.input}
        />
        <View style={styles.row}>
          <Text accessibilityLiveRegion="polite" style={styles.listTitle}>
            {loading ? 'Loading models…' : 'Available chat models'}
          </Text>
          <Text
            accessibilityRole="button"
            disabled={loading || saving}
            onPress={() => setRefresh(n => n + 1)}
            style={styles.action}
          >
            Refresh
          </Text>
        </View>
        {!!error && (
          <Text accessibilityLiveRegion="polite" style={styles.error}>
            {error}
          </Text>
        )}
        <FlatList
          data={visibleModels}
          keyExtractor={model => model}
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={
            !loading && !error ? (
              <Text style={styles.caption}>
                {models.length
                  ? 'No models match your search.'
                  : 'Poe returned no chat models for this key.'}
              </Text>
            ) : null
          }
          renderItem={({ item }) => (
            <Pressable
              accessibilityRole="radio"
              accessibilityState={{
                checked: item === current,
                disabled: saving || loading,
              }}
              accessibilityLabel={item}
              disabled={saving || loading}
              onPress={() => select(item)}
              style={[styles.option, item === current && styles.selected]}
            >
              <Text style={styles.optionName}>{item}</Text>
              {item === current && <Text style={styles.check}>✓</Text>}
            </Pressable>
          )}
        />
      </SafeAreaView>
    </Modal>
  );
}

export function SiliconFlowChatSettings() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [model, setModel] = useState(DEFAULT_SILICONFLOW_MODEL);
  const [routing, setRouting] = useState<PhoneModelRouting>('adaptive');
  const [lastResult, setLastResult] = useState<PhoneRoutingResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    setError('');
    Promise.all([getSiliconFlowSettings(), getPhoneModelRouting()])
      .then(([settings, mode]) => {
        if (active) {
          setEnabled(!!settings.apiKey);
          setModel(settings.model);
          setRouting(mode);
        }
      })
      .catch(() => {
        if (active) setError('Could not read Poe settings.');
      });
    return () => {
      active = false;
    };
  }, [attempt]);

  useEffect(() => {
    let active = true;
    let updated = false;
    const unsubscribe = subscribePhoneRoutingResult(result => {
      updated = true;
      setLastResult(result);
    });
    void getLastPhoneRoutingResult().then(result => {
      if (active && !updated) setLastResult(result);
    }).catch(() => {});
    return () => { active = false; unsubscribe(); };
  }, []);

  async function updateRouting(automatic: boolean) {
    const next = automatic ? 'adaptive' : 'fixed';
    setBusy(true);
    setError('');
    try {
      await savePhoneModelRouting(next);
      setRouting(next);
    } catch {
      setError('Could not save phone model routing. Try again.');
    } finally {
      setBusy(false);
    }
  }

  async function rateResult(worked: boolean) {
    if (!lastResult || busy) return;
    const at = lastResult.at;
    setBusy(true);
    setError('');
    try {
      if (!await confirmLastPhoneWorkflow(at, worked)) {
        const latest = await getLastPhoneRoutingResult();
        setLastResult(current => current?.at === at ? latest : current);
        setError('That result has changed. Review the latest phone task.');
      }
    } catch {
      setError('Could not save your feedback. Try again.');
    } finally {
      setBusy(false);
    }
  }

  async function updateKey(value: string) {
    setBusy(true);
    setError('');
    try {
      await saveSiliconFlowKey(value);
      setEnabled(!!value);
      setDraft('');
      Keyboard.dismiss();
    } catch {
      setError('Could not update the API key on this device. Try again.');
    } finally {
      setBusy(false);
    }
  }
  function confirmRemoval() {
    Alert.alert(
      'Remove Poe API key?',
      'Direct chat will turn off. To enable it again, enter a Poe API key.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Remove', style: 'destructive', onPress: () => updateKey('') },
      ],
    );
  }
  return (
    <View style={styles.card}>
      <Text accessibilityRole="header" style={styles.heading}>
        Chat · Poe
      </Text>
      <Text style={styles.caption} accessibilityLiveRegion="polite">
        {enabled === null
          ? error || 'Checking chat settings…'
          : enabled
          ? 'Direct chat is on. Spur sends your messages and relevant tool results, including visible text and screenshots from the app Spur is controlling during phone tasks, to Poe.'
          : 'Use your Poe API key to chat directly with a model.'}
      </Text>
      {enabled === null ? (
        !!error && (
          <PrimaryButton
            title="Retry"
            variant="secondary"
            onPress={() => setAttempt(n => n + 1)}
          />
        )
      ) : (
        <>
          <View style={styles.modelBox}>
            <Text style={styles.caption}>Chat model</Text>
            <Text selectable style={styles.model}>
              {model}
            </Text>
            {enabled && (
              <PrimaryButton
                title="Choose model"
                variant="secondary"
                disabled={busy}
                onPress={() => setPicking(true)}
              />
            )}
          </View>
          {enabled && (
            <View style={styles.modelBox}>
              <View style={styles.row}>
                <Text style={styles.listTitle}>Automatic phone model</Text>
                <Switch
                  accessibilityLabel="Automatic phone model"
                  value={routing === 'adaptive'}
                  disabled={busy}
                  onValueChange={updateRouting}
                />
              </View>
              <Text style={styles.caption}>{routing === 'adaptive'
                ? 'Gemini Hydrogen handles new tasks and reuses verified workflows for repeat commands.'
                : 'Ring commands and typed phone navigation use your chat model.'}</Text>
              {lastResult && <>
                <Text style={styles.listTitle}>Last phone task handled by a model</Text>
                <Text style={styles.caption}>{new Date(lastResult.at).toLocaleString()}</Text>
                <Text selectable style={styles.model}>{lastResult.model}</Text>
                <Text style={styles.caption} accessibilityLiveRegion="polite">
                  {routeLabel[lastResult.route]} · {outcomeLabel[lastResult.outcome]}
                </Text>
                {lastResult.outcome === 'needs_confirmation' && (
                  <PrimaryButton title="Worked" disabled={busy} onPress={() => rateResult(true)} />
                )}
                {canRejectOutcome.includes(lastResult.outcome) && (
                  <PrimaryButton title="Didn’t work" variant="secondary" disabled={busy} onPress={() => rateResult(false)} />
                )}
              </>}
            </View>
          )}
          <Text style={styles.fieldLabel}>Poe API key</Text>
          <TextInput
            accessibilityLabel="Poe API key"
            placeholder={
              enabled
                ? 'Paste a new key to replace it'
                : 'Paste your Poe API key'
            }
            value={draft}
            onChangeText={setDraft}
            editable={!busy}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            autoComplete="off"
            importantForAutofill="no"
            style={styles.input}
          />
          {!!error && (
            <Text accessibilityLiveRegion="polite" style={styles.error}>
              {error}
            </Text>
          )}
          <PrimaryButton
            title={enabled ? 'Replace key' : 'Enable direct chat'}
            disabled={busy || !draft.trim()}
            onPress={() => updateKey(draft.trim())}
          />
          {enabled && (
            <Text
              accessibilityRole="button"
              style={styles.action}
              disabled={busy}
              onPress={confirmRemoval}
            >
              Remove key and turn off direct chat
            </Text>
          )}
        </>
      )}
      {picking && (
        <ModelPicker
          current={model}
          onClose={() => setPicking(false)}
          onSelect={id => {
            setModel(id);
            setRouting('fixed');
            setPicking(false);
          }}
        />
      )}
    </View>
  );
}

const routeLabel: Record<PhoneRoutingResult['route'], string> = {
  new: 'New task', repeat: 'Known workflow', fixed: 'Selected model',
};
const outcomeLabel: Record<PhoneRoutingResult['outcome'], string> = {
  saved: 'Workflow saved',
  verified: 'Result verified',
  unverified: 'Result unverified',
  invalidated: 'Workflow needs to be learned again',
  failed: 'Task failed',
  needs_confirmation: 'If Spur opened the right screen, tap Worked to save this workflow for next time.',
};
const canRejectOutcome: PhoneRoutingResult['outcome'][] = ['needs_confirmation', 'saved', 'verified'];

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#FFF',
    padding: 20,
    borderRadius: 20,
    marginBottom: 28,
    gap: 12,
  },
  heading: { flexShrink: 1, fontSize: 18, fontWeight: '600', color: '#333A2D' },
  caption: { fontSize: 14, lineHeight: 21, color: '#606A57' },
  modelBox: {
    backgroundColor: '#F3F5F0',
    borderRadius: 12,
    padding: 14,
    gap: 8,
  },
  model: { color: '#333A2D', fontSize: 16, fontWeight: '600' },
  fieldLabel: { color: '#43513B', fontSize: 15, fontWeight: '600' },
  input: {
    color: '#333A2D',
    backgroundColor: '#FFF',
    borderColor: '#DCE2D2',
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
  },
  action: {
    color: '#536047',
    fontSize: 15,
    fontWeight: '600',
    paddingVertical: 12,
  },
  error: { color: '#8D3D35', lineHeight: 21 },
  picker: {
    flex: 1,
    backgroundColor: '#FFF',
    paddingHorizontal: 20,
    paddingVertical: 12,
    gap: 10,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  listTitle: {
    flexShrink: 1,
    color: '#43513B',
    fontSize: 15,
    fontWeight: '600',
  },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 48,
    padding: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: '#DCE2D2',
  },
  selected: { backgroundColor: '#EDF2E8' },
  optionName: { flex: 1, fontSize: 15, color: '#333A2D' },
  check: { color: '#536047', fontSize: 18 },
});
