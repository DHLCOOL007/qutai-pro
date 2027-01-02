import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, Platform, Pressable, Switch, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { t } from '../i18n';
import { Button } from '../ui/Button';
import { makeStyles } from '../ui/theme';
import { appVersion } from '../device/appVersion';
import { AgentWebViewHost } from '../agent/AgentWebViewHost';
import { isAgentWebViewAvailable } from '../agent/agentWebViewNative';
import {
  CORE25_SCENARIOS, QA_CHECKLIST, buildQaReport, runCoreScenario,
  type BenchmarkSummary, type CoreResult, type QaChecklistItem,
} from '../agent/agentRuntime/core25';
import { FLAGSHIP_WORKFLOW, WorkflowStore } from '../agent/agentRuntime/workflow';
import { openQaSession, runBenchmark, runFlagshipDemo, type QaSession } from '../agent/deviceQa';

/**
 * Settings → V1 Diagnostics & QA (Checkpoint 4). One tap runs Core 25
 * in the dedicated agent web view on bundled fixtures (no network),
 * with a live PASS/FAIL table; the flagship demo, the 4-mode benchmark
 * and the interactive lifecycle checklist live here too, and the whole
 * run exports as a JSON report with numerators and denominators.
 */
export function V1DiagnosticsScreen() {
  const styles = useStyles();
  const [results, setResults] = useState<CoreResult[]>([]);
  const [benchmark, setBenchmark] = useState<BenchmarkSummary[]>([]);
  const [checklist, setChecklist] = useState<QaChecklistItem[]>(
    QA_CHECKLIST.map((item) => ({ ...item, status: 'pending', note: '' })),
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [flagship, setFlagship] = useState<{ status: string; csv: string | null; rows: number | null; aiCalls: 0; detail: string } | null>(null);
  const [allSummary, setAllSummary] = useState<string | null>(null);
  const [summaryCopied, setSummaryCopied] = useState(false);
  const [billingPaid, setBillingPaid] = useState(false);
  const [visualReviewed, setVisualReviewed] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const sessionRef = useRef<QaSession | null>(null);

  const device = useMemo(() => {
    const isPad = (Platform as { isPad?: boolean }).isPad === true;
    return {
      model: Platform.OS === 'ios' ? (isPad ? 'iPad' : 'iPhone') : Platform.OS,
      os: Platform.OS === 'ios'
        ? `${isPad ? 'iPadOS' : 'iOS'} ${String(Platform.Version)}`
        : `${Platform.OS} ${String(Platform.Version)}`,
      appVersion: `${appVersion().version} (${appVersion().build})`,
    };
  }, []);

  const preview = useMemo(() => new WorkflowStore().stage(FLAGSHIP_WORKFLOW), []);

  useEffect(() => () => {
    void sessionRef.current?.close();
    sessionRef.current = null;
  }, []);

  const ensureSession = useCallback(async (): Promise<QaSession> => {
    if (!sessionRef.current) {
      sessionRef.current = await openQaSession();
      setSessionId(sessionRef.current.sessionId);
    }
    return sessionRef.current;
  }, []);

  const runCoreInternal = useCallback(async (): Promise<CoreResult[]> => {
    setResults([]);
    const session = isAgentWebViewAvailable() ? await ensureSession() : null;
    const collected: CoreResult[] = [];
    for (const scenario of CORE25_SCENARIOS) {
      const result = await runCoreScenario(scenario, session?.driver ?? null);
      collected.push(result);
      setResults([...collected]);
    }
    return collected;
  }, [ensureSession]);

  const runFlagshipInternal = useCallback(async () => {
    const session = await ensureSession();
    const demo = await runFlagshipDemo(session.driver);
    setFlagship(demo);
    return demo;
  }, [ensureSession]);

  const runCore = useCallback(async () => {
    setBusy(t('qa.running'));
    setError(null);
    try {
      await runCoreInternal();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }, [runCoreInternal]);

  const runFlagship = useCallback(async () => {
    setBusy(t('qa.running'));
    setError(null);
    try {
      await runFlagshipInternal();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }, [runFlagshipInternal]);

  /** Core 25 then the flagship demo, back-to-back in the same session,
   * ending in one compact copyable PASS/FAIL summary. Overall PASS
   * needs every scenario passed (no FAIL, no SKIP) and the flagship
   * completed; anything else is FAIL with the counts shown. */
  const runAll = useCallback(async () => {
    setBusy(t('qa.running'));
    setError(null);
    setAllSummary(null);
    setSummaryCopied(false);
    try {
      const collected = await runCoreInternal();
      const demo = await runFlagshipInternal();
      const pass = collected.filter((r) => r.status === 'PASS').length;
      const fail = collected.filter((r) => r.status === 'FAIL');
      const skip = collected.filter((r) => r.status === 'SKIP').length;
      const flagshipOk = demo.status === 'completed';
      const overall = fail.length === 0 && skip === 0 && flagshipOk ? t('qa.pass') : t('qa.fail');
      setAllSummary([
        `${overall} — ${t('qa.runAll')}`,
        `Core 25: ${pass}/${collected.length} ${t('qa.pass')} · ${fail.length} ${t('qa.fail')} · ${skip} ${t('qa.skip')}`,
        `${t('qa.flagship')}: ${flagshipOk ? t('qa.pass') : t('qa.fail')} (${demo.status}, ${demo.rows ?? 0} rows, ${demo.aiCalls} AI calls)`,
        ...(fail.length > 0 ? [`${t('qa.fail')}: ${fail.map((r) => r.id).join(', ')}`] : []),
        `${device.model} · ${device.os} · ${device.appVersion}`,
      ].join('\n'));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }, [runCoreInternal, runFlagshipInternal, device]);

  const copySummary = useCallback(async () => {
    if (!allSummary) return;
    await Clipboard.setStringAsync(allSummary);
    setSummaryCopied(true);
    AccessibilityInfo.announceForAccessibility(t('common.copied'));
  }, [allSummary]);

  const runBench = useCallback(async () => {
    setBusy(t('qa.running'));
    setError(null);
    try {
      const session = await ensureSession();
      setBenchmark(await runBenchmark(session.driver, {
        geminiBillingPaidAttested: billingPaid,
        visualPreviewReviewed: visualReviewed,
        onProgress: (line) => setBusy(line),
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }, [ensureSession, billingPaid, visualReviewed]);

  const shareFile = useCallback(async (name: string, content: string, mimeType: string) => {
    const file = new File(Paths.cache, name);
    try {
      if (file.exists) file.delete();
      file.create();
      file.write(content);
      await Sharing.shareAsync(file.uri, { mimeType, dialogTitle: name });
    } finally {
      try {
        if (file.exists) file.delete();
      } catch {
        // The share sheet may still hold the file; cache cleanup owns it.
      }
    }
  }, []);

  const exportReport = useCallback(async () => {
    const report = buildQaReport({
      device,
      results,
      checklist,
      benchmark,
      flagship: flagship
        ? { status: flagship.status, aiCalls: flagship.aiCalls, csvRows: flagship.rows }
        : null,
    });
    await shareFile('qutai-v1-qa-report.json', JSON.stringify(report, null, 2), 'application/json');
  }, [device, results, checklist, benchmark, flagship, shareFile]);

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const skipped = results.filter((r) => r.status === 'SKIP').length;
  const statusLabel = (status: CoreResult['status']) =>
    status === 'PASS' ? t('qa.pass') : status === 'FAIL' ? t('qa.fail') : t('qa.skip');

  return (
    <View style={styles.root}>
      <Text style={styles.note}>{t('qa.summary')}</Text>
      <Text style={styles.note}>
        {t('qa.device')}: {device.model} · {device.os} · {device.appVersion}
      </Text>
      {!isAgentWebViewAvailable() && <Text style={styles.error}>{t('qa.unavailable')}</Text>}
      {error && <Text style={styles.error}>{error}</Text>}
      {busy && <Text style={styles.note}>{busy}</Text>}

      <Button
        label={t('qa.runAll')}
        size="large"
        disabled={!!busy}
        busy={!!busy}
        onPress={() => void runAll()}
        style={styles.runAll}
      />
      {allSummary && (
        <View style={styles.summaryCard} accessibilityLiveRegion="polite">
          <Text style={styles.summaryText} selectable>{allSummary}</Text>
          <Button
            label={summaryCopied ? t('common.copied') : t('qa.copySummary')}
            variant="secondary"
            onPress={() => void copySummary()}
          />
        </View>
      )}

      <View style={styles.host}>
        {sessionId && <AgentWebViewHost sessionId={sessionId} style={styles.webView} />}
      </View>

      <View style={styles.row}>
        <Pressable style={styles.button} disabled={!!busy} onPress={() => void runCore()}>
          <Text style={styles.buttonText}>{t('qa.runCore')}</Text>
        </Pressable>
        <Pressable style={styles.button} disabled={!!busy} onPress={() => void runFlagship()}>
          <Text style={styles.buttonText}>{t('qa.flagship')}</Text>
        </Pressable>
        <Pressable style={styles.button} disabled={!!busy} onPress={() => void runBench()}>
          <Text style={styles.buttonText}>{t('qa.benchmark')}</Text>
        </Pressable>
        <Pressable style={styles.button} disabled={results.length === 0} onPress={() => void exportReport()}>
          <Text style={styles.buttonText}>{t('qa.exportReport')}</Text>
        </Pressable>
      </View>

      <Text style={styles.note}>{t('qa.coreNote')}</Text>
      <Text style={styles.heading}>
        {t('qa.results')}: {passed}/{results.length} {t('qa.pass')} · {failed} {t('qa.fail')} · {skipped} {t('qa.skip')} / 25
      </Text>
      {results.map((result) => (
        <Text key={result.id} style={result.status === 'FAIL' ? styles.error : styles.note}>
          {String(result.number).padStart(2, '0')} {statusLabel(result.status)} — {result.title} ({result.durationMs} ms)
          {'\n'}{result.detail}
        </Text>
      ))}

      <Text style={styles.heading}>{t('qa.workflowPreview')}</Text>
      {preview.lines.map((line) => (
        <Text key={line} style={styles.note}>{line}</Text>
      ))}
      <Text style={styles.note}>{t('qa.flagshipNote')}</Text>
      {flagship && (
        <View>
          <Text style={styles.note}>
            {flagship.status} · {flagship.rows ?? 0} rows · {flagship.aiCalls} AI calls — {flagship.detail}
          </Text>
          {flagship.csv && (
            <Pressable
              style={styles.button}
              onPress={() => void shareFile('qutai-flagship.csv', flagship.csv!, 'text/csv')}
            >
              <Text style={styles.buttonText}>{t('qa.shareCsv')}</Text>
            </Pressable>
          )}
        </View>
      )}

      <Text style={styles.heading}>{t('qa.benchmark')}</Text>
      <Text style={styles.note}>{t('qa.benchmarkNote')}</Text>
      <View style={styles.switchRow}>
        <Text style={styles.note}>{t('qa.billingPaid')}</Text>
        <Switch value={billingPaid} onValueChange={setBillingPaid} />
      </View>
      <View style={styles.switchRow}>
        <Text style={styles.note}>{t('qa.visualReviewed')}</Text>
        <Switch value={visualReviewed} onValueChange={setVisualReviewed} />
      </View>
      {benchmark.map((mode) => (
        <Text key={mode.mode} style={styles.note}>
          {mode.mode} {mode.title}: {mode.status === 'SKIP'
            ? `${t('qa.skip')} — ${mode.skipReason}`
            : `${mode.completed}/${mode.trials} completed, ${mode.falseSuccesses} false-success, ` +
              `median ${mode.medianLatencyMs} ms, p95 ${mode.p95LatencyMs} ms, ${mode.calls} calls, ` +
              `tokens ${mode.inputTokens ?? '?'}/${mode.outputTokens ?? '?'}, ` +
              `est. cost ${mode.costNanos === null ? 'unknown' : `$${(mode.costNanos / 1e9).toFixed(4)}`}`}
        </Text>
      ))}

      <Text style={styles.heading}>{t('qa.checklist')}</Text>
      {checklist.map((item) => (
        <View key={item.id} style={styles.checkItem}>
          <Text style={styles.note}>
            {item.title}: {item.status === 'pending'
              ? t('qa.pending')
              : item.status === 'pass' ? t('qa.pass') : t('qa.fail')}
          </Text>
          <Text style={styles.note}>{item.instruction}</Text>
          <View style={styles.row}>
            <Pressable
              style={styles.button}
              onPress={() => setChecklist((prev) => prev.map((p) => p.id === item.id ? { ...p, status: 'pass' } : p))}
            >
              <Text style={styles.buttonText}>{t('qa.markPass')}</Text>
            </Pressable>
            <Pressable
              style={styles.button}
              onPress={() => setChecklist((prev) => prev.map((p) => p.id === item.id ? { ...p, status: 'fail' } : p))}
            >
              <Text style={styles.buttonText}>{t('qa.markFail')}</Text>
            </Pressable>
          </View>
        </View>
      ))}
    </View>
  );
}

const useStyles = makeStyles((c) => ({
  root: { paddingBottom: 24 },
  runAll: { marginVertical: 10 },
  summaryCard: {
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: 10,
    padding: 12,
    gap: 10,
    marginBottom: 10,
    backgroundColor: c.surface,
  },
  summaryText: { color: c.text },
  host: {
    height: 260,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: 10,
    overflow: 'hidden',
    marginVertical: 10,
    backgroundColor: c.surface,
  },
  webView: { flex: 1 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 10 },
  button: {
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  buttonText: { color: c.text },
  note: { color: c.textSecondary, marginBottom: 8 },
  error: { color: c.danger, marginBottom: 8 },
  heading: { color: c.text, fontWeight: '600', marginTop: 12, marginBottom: 6 },
  switchRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  checkItem: { marginBottom: 12 },
}));
