/**
 * Phase 1 upgrade migration: the TradingView watcher, remote/custom JS and blanket domain
 * approval were removed from Qutai Pro. On startup, wipe their persisted settings and the
 * cached script directory. Idempotent: deleting absent keys/files is a no-op, and nothing
 * else (bookmarks, history, provider settings) is touched.
 */
export const LEGACY_SECURE_KEYS = [
  'remote_watcher_url',
  'remote_watcher_auto_sync',
  'remote_watcher_custom_js',
  'auto_approve_domains',
] as const;

export const LEGACY_CACHE_DIR = 'remote-watcher';

export type LegacyCleanupDeps = {
  deleteSecureKey: (key: string) => Promise<void>;
  deleteCacheDir: (name: string) => Promise<void>;
};

/** Pure, testable core: deletes exactly the legacy keys and cache dir, nothing else. */
export async function wipeLegacyWatcherDataWith(deps: LegacyCleanupDeps): Promise<void> {
  for (const key of LEGACY_SECURE_KEYS) {
    try {
      await deps.deleteSecureKey(key);
    } catch {}
  }
  try {
    await deps.deleteCacheDir(LEGACY_CACHE_DIR);
  } catch {}
}

let done: Promise<void> | null = null;

/** Startup entry point (settings load). Runs once per process; safe to call again. */
export function wipeLegacyWatcherData(): Promise<void> {
  done ??= (async () => {
    const SecureStore = await import('expo-secure-store');
    const { Directory, Paths } = await import('expo-file-system');
    await wipeLegacyWatcherDataWith({
      deleteSecureKey: (key) => SecureStore.deleteItemAsync(key),
      deleteCacheDir: async (name) => {
        const dir = new Directory(Paths.document, name);
        if (dir.exists) dir.delete();
      },
    });
  })();
  return done;
}
