import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import type { Tab } from '../browser/Tab';
import { t } from '../i18n';
import { AppModal } from '../ui/AppModal';
import { makeStyles } from '../ui/theme';
import { AgentWebViewHost } from '../agent/AgentWebViewHost';
import type { AgentWebViewEvent, AgentWebViewObservation } from '../agent/agentWebViewContract';
import {
  agentTabHidden,
  agentTabVisible,
  closeAgentTask,
  nativeDriver,
  resumeAgentTask,
  runAgentOnThisPage,
  type AgentTask,
} from '../agent/agentRuntime/agentTab';
import {
  applyFilters,
  exportTable,
  exportWarning,
  extractVerified,
  type ExportFormat,
  type ExtractedTable,
} from '../agent/agentRuntime/extraction';
import { Executor, Planner, Recovery, Summary, Verifier, type StepOutcome } from '../agent/agentRuntime/roles';
import { createPolicyHook } from '../agent/agentRuntime/policy';
import {
  isAgentWebViewAvailable, nativePolicyKernel, policyPause, policyResume, policyStop,
} from '../agent/agentWebViewNative';
import { DialogHost, dialog } from './Dialog';
import { MODAL_SCREEN_EDGES } from './BottomSheet';
import { ScreenHeader } from './ScreenHeader';

type Props = { tab: Tab | null; onClose: () => void };

/**
 * The dedicated foreground Agent Tab (Checkpoint 2B). The Swift web view
 * host fills the screen and its bounds never change with the keyboard —
 * controls float in an overlay panel, so layout revision is not churned
 * by typing a goal. One active task; the ordinary tab that handed the
 * page over is untouched. Proposals from the page are owner decisions
 * listed here, never opened automatically.
 */
export function AgentTabScreen({ tab, onClose }: Props) {
  return (
    <AppModal visible={!!tab} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      {tab && <AgentTabBody tab={tab} onClose={onClose} />}
      <DialogHost />
    </AppModal>
  );
}

function AgentTabBody({ tab, onClose }: { tab: Tab; onClose: () => void }) {
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const [task, setTask] = useState<AgentTask | null>(null);
  const [goal, setGoal] = useState('');
  const [observation, setObservation] = useState<AgentWebViewObservation | null>(null);
  const [table, setTable] = useState<ExtractedTable | null>(null);
  const [outcomes, setOutcomes] = useState<StepOutcome[]>([]);
  const [paused, setPaused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [policyPaused, setPolicyPaused] = useState(false);
  const [policyStopped, setPolicyStopped] = useState(false);
  const [dismissedOwnerActions, setDismissedOwnerActions] = useState<ReadonlySet<string>>(new Set());
  const unsubscribe = useRef<(() => void) | null>(null);
  const taskRef = useRef<AgentTask | null>(null);

  const onEvent = useCallback((event: AgentWebViewEvent) => {
    setPaused(event.lifecycle === 'paused');
  }, []);

  useEffect(() => {
    let cancelled = false;
    runAgentOnThisPage(
      { tabId: tab.id, url: tab.url, title: tab.title, incognito: tab.incognito },
      '',
      onEvent,
    )
      .then(({ task: started, unsubscribe: unsub }) => {
        if (cancelled) {
          unsub();
          void closeAgentTask(started);
          return;
        }
        taskRef.current = started;
        unsubscribe.current = unsub;
        setTask(started);
        void agentTabVisible(started).catch(() => undefined);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
      const current = taskRef.current;
      if (current) {
        void agentTabHidden(current);
        unsubscribe.current?.();
        void closeAgentTask(current);
        taskRef.current = null;
      }
    };
    // One handoff per mount; the source tab identity is fixed at open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const observe = useCallback(async () => {
    if (!task) return;
    setBusy(true);
    setError(null);
    try {
      task.workspace.setGoal(goal);
      const next = await nativeDriver.observe(task.sessionId);
      task.workspace.noteObservation(next.observationId ?? '', next.href, next.refs.length);
      setObservation(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [task, goal]);

  const runLocalStep = useCallback(async () => {
    if (!task || !observation || !goal.trim()) return;
    setBusy(true);
    setError(null);
    try {
      task.workspace.setGoal(goal);
      const planner = new Planner();
      const steps = planner.planLocal(observation, goal.trim());
      const executor = new Executor(
        nativeDriver, new Verifier(nativeDriver), new Recovery(),
        // Checkpoint 3: Swift policy kernel is the authority when present.
        createPolicyHook(isAgentWebViewAvailable() ? nativePolicyKernel : undefined),
      );
      const results: StepOutcome[] = [];
      let current = observation;
      for (const step of steps) {
        const { outcome, observation: next } = await executor.runStep(task.sessionId, task.workspace, current, step);
        results.push(outcome);
        current = next;
      }
      setOutcomes(results);
      setObservation(current);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [task, observation, goal]);

  const extract = useCallback(async () => {
    if (!task) return;
    setBusy(true);
    setError(null);
    try {
      const extracted = await extractVerified(nativeDriver, task.sessionId, task.workspace, { kind: 'auto' });
      setTable(applyFilters(extracted, {}));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [task]);

  const shareExport = useCallback(
    async (format: ExportFormat) => {
      if (!task || !table) return;
      if (exportWarning(task.workspace) === 'privatePersistence') {
        const confirmed = await dialog.confirm({
          title: t('agentTab.title'),
          message: t('agentTab.privateWarning'),
          confirmText: t('common.ok'),
          cancelText: t('common.cancel'),
        });
        if (!confirmed) return;
      }
      const { content, mimeType, extension } = exportTable(table, format);
      const fileName = `qutai-extract.${extension}`;
      const file = new File(Paths.cache, fileName);
      try {
        if (file.exists) file.delete();
        file.create();
        file.write(content);
        await Sharing.shareAsync(file.uri, { mimeType, dialogTitle: fileName });
      } finally {
        try {
          if (file.exists) file.delete();
        } catch {
          // The share sheet may still hold the file; cache cleanup owns it.
        }
      }
    },
    [task, table],
  );

  const summary = task ? new Summary().summarise(task.workspace, outcomes) : null;
  const ownerActions = (task?.workspace.pendingOwnerActions() ?? [])
    .filter((action) => !dismissedOwnerActions.has(action.id));

  const decideOwnerAction = useCallback(async (id: string, summaryText: string) => {
    const approved = await dialog.confirm({
      title: t('agentTab.approveTitle'),
      message: summaryText,
      confirmText: t('agentTab.approveOnce'),
      cancelText: t('agentTab.reject'),
    });
    void approved;
    setDismissedOwnerActions((prev) => new Set(prev).add(id));
  }, []);

  return (
    <SafeAreaView style={styles.root} edges={MODAL_SCREEN_EDGES}>
      <ScreenHeader
        title={t('agentTab.title')}
        left={{ label: t('agentTab.close'), onPress: onClose }}
        right={paused && task ? { label: t('agentTab.resume'), onPress: () => void resumeAgentTask(task) } : undefined}
      />
      {/* Keyboard-stable host: fills the screen; the panel below floats
          over it, so showing the keyboard never resizes the web view. */}
      <View style={styles.host}>
        {task && <AgentWebViewHost sessionId={task.sessionId} style={styles.webView} />}
      </View>
      {/* HUD panel (Run Agent / Pause / Stop / outcomes): absolutely
          positioned, so it bypasses the SafeAreaView padding above —
          pad by the insets explicitly or its controls sit under the
          home indicator / landscape notch. Background still bleeds to
          the screen edges (bottom/left/right stay 0). The header/host
          are in normal flow inside the SafeAreaView (pageSheet on iOS,
          MODAL_SCREEN_EDGES top inset on Android), so they already
          clear the status/address/tab bars the modal covers. */}
      <View
        style={[
          styles.panel,
          {
            paddingBottom: 12 + insets.bottom,
            paddingLeft: 12 + insets.left,
            paddingRight: 12 + insets.right,
          },
        ]}
      >
        <ScrollView keyboardShouldPersistTaps="handled">
          {paused && <Text style={styles.note}>{t('agentTab.paused')}</Text>}
          {error && <Text style={styles.error}>{error}</Text>}
          <TextInput
            style={styles.goal}
            value={goal}
            onChangeText={setGoal}
            placeholder={t('agentTab.goalPlaceholder')}
            accessibilityLabel={t('agentTab.goalPlaceholder')}
          />
          <View style={styles.row}>
            <Pressable style={styles.button} disabled={busy || !task} onPress={() => void observe()}>
              <Text style={styles.buttonText}>{t('agentTab.observe')}</Text>
            </Pressable>
            <Pressable style={styles.button} disabled={busy || !task} onPress={() => void extract()}>
              <Text style={styles.buttonText}>{t('agentTab.extract')}</Text>
            </Pressable>
            <Pressable style={styles.button} disabled={busy || !observation || !goal.trim()} onPress={() => void runLocalStep()}>
              <Text style={styles.buttonText}>{t('menu.runAgent')}</Text>
            </Pressable>
          </View>
          <Text style={styles.note}>{t('agentTab.privacyLocalOnly')}</Text>
          <View style={styles.row}>
            <Pressable
              style={styles.button}
              disabled={!task || policyStopped}
              onPress={() => {
                if (policyPaused) { void policyResume().catch(() => undefined); setPolicyPaused(false); }
                else { void policyPause().catch(() => undefined); setPolicyPaused(true); }
              }}
            >
              <Text style={styles.buttonText}>{policyPaused ? t('agentTab.resume') : t('agentTab.pause')}</Text>
            </Pressable>
            <Pressable
              style={styles.button}
              disabled={!task || policyStopped}
              onPress={() => {
                if (task) void policyStop(task.taskId).catch(() => undefined);
                setPolicyStopped(true);
              }}
            >
              <Text style={styles.buttonText}>{t('agentTab.stop')}</Text>
            </Pressable>
          </View>
          {observation && (
            <Text style={styles.note}>
              {observation.refs.length} controls · {observation.href}
            </Text>
          )}
          {table && (
            <View style={styles.row}>
              <Pressable style={styles.button} onPress={() => void shareExport('csv')}>
                <Text style={styles.buttonText}>{t('agentTab.exportCsv')}</Text>
              </Pressable>
              <Pressable style={styles.button} onPress={() => void shareExport('json')}>
                <Text style={styles.buttonText}>{t('agentTab.exportJson')}</Text>
              </Pressable>
              <Pressable style={styles.button} onPress={() => void shareExport('markdown')}>
                <Text style={styles.buttonText}>{t('agentTab.exportMarkdown')}</Text>
              </Pressable>
            </View>
          )}
          {ownerActions.length > 0 && (
            <View>
              <Text style={styles.heading}>{t('agentTab.ownerDecision')}</Text>
              {ownerActions.map((action) => (
                <Pressable key={action.id} onPress={() => void decideOwnerAction(action.id, action.summary)}>
                  <Text style={styles.note}>{action.summary}</Text>
                </Pressable>
              ))}
            </View>
          )}
          {summary && summary.completed.length > 0 && (
            <View>
              <Text style={styles.heading}>{t('agentTab.verified')}</Text>
              {summary.completed.map((item) => (
                <Text key={item.stepId} style={styles.note}>
                  {item.title} — {item.evidence}
                </Text>
              ))}
            </View>
          )}
          {summary && summary.unresolved.length > 0 && (
            <View>
              <Text style={styles.heading}>{t('agentTab.unresolved')}</Text>
              {summary.unresolved.map((item) => (
                <Text key={item.stepId} style={styles.note}>
                  {item.title} ({item.failureCode ?? ''})
                  {item.failureCode === 'ERR_POLICY_BLOCKED' ? ` — ${t('agentTab.blockedNoOverride')}` : ''}
                  {item.failureCode === 'UNKNOWN_OUTCOME'
                    ? ` — ${t('agentTab.unknownOutcome')} ${t('agentTab.duplicateWarning')}` : ''}
                </Text>
              ))}
            </View>
          )}
        </ScrollView>
      </View>
    </SafeAreaView>
  );
}

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.bg },
  host: { flex: 1 },
  webView: { flex: 1 },
  panel: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    maxHeight: '45%',
    backgroundColor: c.surface,
    borderTopWidth: 1,
    borderTopColor: c.border,
    padding: 12,
  },
  goal: {
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: c.text,
    marginBottom: 10,
  },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 10 },
  button: {
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 44,
    justifyContent: 'center',
  },
  buttonText: { color: c.text },
  note: { color: c.textSecondary, marginBottom: 8 },
  error: { color: c.danger, marginBottom: 8 },
  heading: { color: c.text, fontWeight: '600', marginTop: 8, marginBottom: 4 },
}));
