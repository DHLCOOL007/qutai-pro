import { Directory, File, Paths } from 'expo-file-system';
import { BUILT_IN_WATCHER_SCRIPT } from './watcherScript.generated';

/**
 * Hot-swappable watch_chart_signal script (Settings › Assistant › Remote Watcher & Hot-Reload).
 *
 * The watcher that runs in the page is, in precedence order:
 *   1. the user's Custom JS Override (settings),
 *   2. the last successfully synced remote script (cached on disk),
 *   3. the built-in copy bundled with the app (byte-identical to remote/watch_chart_signal.js).
 * Sync fetches only the user-configured URL (HTTPS, cache-busting), validates size, entry point
 * and syntax (parse-only) before caching, and never replaces a good copy with a bad one:
 * offline or invalid downloads fall back to the cached/built-in script. This is what makes the
 * .ipa "install once, never rebuild": TradingView selector fixes ship by editing
 * remote/watch_chart_signal.js on GitHub.
 */
export const DEFAULT_REMOTE_WATCHER_URL =
  'https://raw.githubusercontent.com/DHLCOOL007/qutai-pro/main/remote/watch_chart_signal.js';
export const MAX_WATCHER_BYTES = 256 * 1024;

export type WatcherSyncStatus = {
  /** Epoch ms of the last successful sync, or null if never. */
  syncedAt: number | null;
  /** Byte size of the cached synced script (0 when none). */
  bytes: number;
  /** Last sync error message, or null. */
  error: string | null;
  syncing: boolean;
};

let cachedScript: string | null = null;
let status: WatcherSyncStatus = { syncedAt: null, bytes: 0, error: null, syncing: false };
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((fn) => fn());
}
export function subscribeWatcherStatus(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function watcherSyncStatus(): WatcherSyncStatus {
  return status;
}

/** Parse-only syntax + entry-point validation; never executes the script in the app. */
export function validateWatcherScript(source: string): { ok: true } | { ok: false; error: string } {
  if (!source.trim()) return { ok: false, error: 'empty script' };
  if (new TextEncoder().encode(source).length > MAX_WATCHER_BYTES)
    return { ok: false, error: `script larger than ${MAX_WATCHER_BYTES} bytes` };
  if (!source.includes('__qutaiWatchChartSignal'))
    return { ok: false, error: 'missing __qutaiWatchChartSignal entry point' };
  try {
    // Parse-only: constructing the function compiles but does not run the body.
    new Function(source);
  } catch (e) {
    // Some JS engines restrict Function construction; the entry-point + size checks above
    // still apply, and a syntax-broken script simply fails in the page and is reported.
    if (e instanceof SyntaxError) return { ok: false, error: `syntax error: ${e.message}` };
  }
  return { ok: true };
}

const dir = new Directory(Paths.document, 'remote-watcher');
const scriptFile = () => new File(dir, 'watch_chart_signal.js');
const metaFile = () => new File(dir, 'meta.json');

async function ensureDir() {
  try {
    if (!dir.exists) dir.create({ intermediates: true });
  } catch {}
}

/** Loads the cached synced script + status from disk (once; later calls return the memory copy). */
export async function loadCachedWatcher(): Promise<string | null> {
  if (cachedScript) return cachedScript;
  try {
    const file = scriptFile();
    if (file.exists) {
      const text = await file.text();
      if (validateWatcherScript(text).ok) {
        cachedScript = text;
        let syncedAt: number | null = null;
        try {
          const meta = JSON.parse(await metaFile().text()) as { syncedAt?: number };
          syncedAt = typeof meta.syncedAt === 'number' ? meta.syncedAt : null;
        } catch {}
        status = { ...status, syncedAt, bytes: new TextEncoder().encode(text).length };
        emit();
        return cachedScript;
      }
    }
  } catch {}
  return null;
}

/**
 * Fetches the watcher from `url` (the user's setting; HTTPS only), validates it, and caches it.
 * On any failure the previous cached/built-in copy stays in use and the error is recorded.
 */
export async function syncRemoteWatcher(url: string): Promise<WatcherSyncStatus> {
  const target = url.trim() || DEFAULT_REMOTE_WATCHER_URL;
  status = { ...status, syncing: true, error: null };
  emit();
  try {
    if (!/^https:\/\//i.test(target)) throw new Error('Remote Watcher URL must start with https://');
    const bust = `${target.includes('?') ? '&' : '?'}t=${Date.now()}`;
    const res = await fetch(target + bust, { headers: { 'Cache-Control': 'no-cache' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const check = validateWatcherScript(text);
    if (!check.ok) throw new Error(check.error);
    await ensureDir();
    await scriptFile().write(text);
    const syncedAt = Date.now();
    await metaFile().write(JSON.stringify({ syncedAt, url: target }));
    cachedScript = text;
    status = { syncedAt, bytes: new TextEncoder().encode(text).length, error: null, syncing: false };
  } catch (e) {
    status = { ...status, syncing: false, error: e instanceof Error ? e.message : String(e) };
  }
  emit();
  return status;
}

/** The script to inject now: custom override > synced cache > built-in. Invalid override falls back. */
export async function activeWatcherScript(customOverride: string): Promise<{ source: string; origin: 'custom' | 'remote' | 'built-in' }> {
  if (customOverride.trim() && validateWatcherScript(customOverride).ok)
    return { source: customOverride, origin: 'custom' };
  const cached = await loadCachedWatcher();
  if (cached) return { source: cached, origin: 'remote' };
  return { source: BUILT_IN_WATCHER_SCRIPT, origin: 'built-in' };
}
