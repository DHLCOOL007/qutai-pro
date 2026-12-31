import type { Tab } from '../../browser/Tab';
import type { ToolContext, ToolOutput } from '../executeTool';

/**
 * watch_chart_signal: a true in-page TradingView DOM watcher (browser/pageScript.ts watchChartSignal).
 * The page polls its own DOM every pollMs with setInterval — zero LLM tokens while waiting — and resolves
 * the moment the entry/exit condition is true, or with { triggered: false, reason: "timeout", ...snapshot }
 * so the agent can call it again immediately. The WebView bridge timeout is timeoutSeconds + 10s (max 610s),
 * so a long watch is never cut off early by the tool layer.
 */
export async function watchChartSignalTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
  tab: Tab,
): Promise<ToolOutput> {
  const mode = input.mode === 'exit_or_flat' || input.mode === 'snapshot' ? input.mode : 'entry';
  const timeoutSeconds = Math.min(600, Math.max(5, Number(input.timeoutSeconds) || 120));
  const pollMs = Math.min(5000, Math.max(500, Number(input.pollMs) || 1000));
  try {
    const result = await tab.run<Record<string, unknown>>(
      'watchChartSignal',
      [{ mode, timeoutSeconds, pollMs }],
      timeoutSeconds * 1000 + 10_000,
      ctx.signal,
    );
    return { content: JSON.stringify(result), isError: false };
  } catch (e) {
    return {
      content: `watch_chart_signal failed: ${e instanceof Error ? e.message : String(e)}. The page may still be loading or not be a TradingView chart; call read_page to check, then call watch_chart_signal again.`,
      isError: true,
    };
  }
}
