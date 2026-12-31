import type { Tab } from '../../browser/Tab';
import { readOutcome, wrapScript } from '../../content/userScripts';
import type { ToolContext, ToolOutput } from '../executeTool';
import { fenceUntrusted, neutralize } from '../untrusted';
import { activeWatcherScript } from '../watcher/remoteWatcher';

/**
 * watch_chart_signal: a true in-page TradingView DOM watcher. The watcher script is hot-swappable
 * (agent/watcher/remoteWatcher.ts): the user's Custom JS Override, else the last synced remote
 * copy of remote/watch_chart_signal.js, else the built-in bundled copy — injected into the tab for
 * each call, so selector fixes never need an .ipa rebuild. The page polls its own DOM every pollMs
 * with setInterval — zero LLM tokens while waiting — and resolves the moment the entry/exit
 * condition is true, or with { triggered: false, reason: "timeout", ...snapshot } so the agent can
 * call it again immediately. timeoutSeconds may be up to 3600; the bridge timeout exceeds it.
 *
 * Output is strictly sanitized telemetry (numbers, booleans, fixed enums, numeric equity string)
 * and is therefore exempt from the <<<untrusted page>>> wrapper on normal success, so lightweight
 * models never falsely refuse it. When the debug field is present (EMA/position parse trouble) the
 * whole result is fenced as untrusted instead, with markers/control chars stripped from debug.
 */
const POSITION_STATES = ['FLAT', 'OPEN', 'COLLAPSED', 'UNKNOWN'];
const SIGNALS = ['LONG', 'SHORT', 'WAIT'];

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function cleanDebug(v: unknown): string {
  return neutralize(String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ')).slice(0, 180);
}

/** Allowlist-sanitizes a watcher result; anything not telemetry-shaped is dropped. */
export function sanitizeWatchResult(raw: Record<string, unknown>): Record<string, unknown> {
  const equity =
    typeof raw.paperEquity === 'string' && /^[$€£]?-?\d[\d,]*\.\d{2}$/.test(raw.paperEquity) ? raw.paperEquity : null;
  const out: Record<string, unknown> = {
    triggered: raw.triggered === true,
    ...(raw.reason === 'timeout' ? { reason: 'timeout' } : {}),
    mode: ['entry', 'exit_or_flat', 'snapshot'].includes(String(raw.mode)) ? raw.mode : 'entry',
    o: num(raw.o),
    h: num(raw.h),
    l: num(raw.l),
    c: num(raw.c),
    ema9: num(raw.ema9),
    ema21: num(raw.ema21),
    signal: SIGNALS.includes(String(raw.signal)) ? raw.signal : 'WAIT',
    isPaperTrading: raw.isPaperTrading === true,
    positionState: POSITION_STATES.includes(String(raw.positionState)) ? raw.positionState : 'UNKNOWN',
    paperEquity: equity,
    at: typeof raw.at === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(raw.at) ? raw.at : new Date().toISOString(),
  };
  const debug = raw.debug as Record<string, unknown> | undefined;
  if (debug && typeof debug === 'object') {
    out.debug = { maLeafTexts: cleanDebug(debug.maLeafTexts), bottomSample: cleanDebug(debug.bottomSample) };
  }
  return out;
}

export async function watchChartSignalTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
  tab: Tab,
): Promise<ToolOutput> {
  const mode = input.mode === 'exit_or_flat' || input.mode === 'snapshot' ? input.mode : 'entry';
  const timeoutSeconds = Math.min(3600, Math.max(5, Number(input.timeoutSeconds) || 120));
  const pollMs = Math.min(5000, Math.max(500, Number(input.pollMs) || 1000));
  const symbol =
    typeof input.symbol === 'string' && /^[A-Za-z0-9:._-]{1,30}$/.test(input.symbol) ? input.symbol : 'BTCUSDT';
  const opts = { mode, timeoutSeconds, pollMs, symbol, autoExpandPaperPanel: input.autoExpandPaperPanel !== false };
  try {
    const settings = ctx.appSettings?.get();
    const { source } = await activeWatcherScript(settings?.remoteWatcherCustomJs ?? '');
    const code = `${source}\nreturn await window.__qutaiWatchChartSignal(${JSON.stringify(opts)});`;
    const bridgeMs = timeoutSeconds * 1000 + 15_000;
    const raw = await Promise.race([
      tab.runScript<unknown>(
        (nonce, id) => wrapScript(code, { mode: 'page', nonce, id, url: tab.url.split('#')[0], limitMs: bridgeMs }),
        bridgeMs,
      ),
      new Promise<never>((_, reject) => {
        if (ctx.signal?.aborted) reject(new Error('Stopped by the user.'));
        ctx.signal?.addEventListener('abort', () => reject(new Error('Stopped by the user.')), { once: true });
      }),
    ]);
    const outcome = readOutcome(raw);
    if (outcome.status !== 'ok' || !outcome.json) {
      throw new Error(outcome.status === 'error' ? outcome.message : `watcher ${outcome.status}`);
    }
    const result = sanitizeWatchResult(JSON.parse(outcome.json) as Record<string, unknown>);
    const json = JSON.stringify(result);
    // Debug carries page-derived text: fence it. Clean telemetry stays unfenced (exempt).
    return { content: result.debug ? fenceUntrusted(json, 'page') : json, isError: false };
  } catch (e) {
    if (ctx.signal?.aborted) throw e;
    return {
      content: `watch_chart_signal failed: ${e instanceof Error ? e.message : String(e)}. The page may still be loading or not be a TradingView chart; call read_page to check, then call watch_chart_signal again.`,
      isError: true,
    };
  }
}
