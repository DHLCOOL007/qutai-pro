import { keyHash, VAULT_PROVIDERS } from '../../ai/credentialVault';
import type { CustomHeader } from '../../ai/customHeaders';
import { parseApiKeys } from '../../ai/keyRotation';
import type { ProviderId } from '../../ai/types';
import type { ProtectedProviderId } from './protectedTransport';

/**
 * Credential migration (AI-39): SecureStore -> native Keychain, then wipe.
 *
 * The legacy assistant now routes through the Swift gateway like protected
 * tasks do, so the JS-readable SecureStore copy is no longer needed and must
 * not remain. For each provider (custom included) the legacy key field —
 * which may hold several keys — is stored as the Keychain list, verified by
 * count + SHA-256 of each key read back natively (the raw keys never return
 * to JS), and only then is the SecureStore copy wiped. The custom endpoint's
 * extra-header values migrate the same way. Any failure leaves the legacy
 * copy untouched and authoritative for that provider; the next startup
 * retries. Idempotent: with no legacy copy left, a provider is 'absent' (or
 * 'already-present' when the Keychain already holds keys), and a legacy copy
 * that matches the Keychain exactly is wiped without rewriting.
 *
 * If a legacy copy differs from the Keychain list, the legacy copy wins: it
 * can only exist if an older build wrote it after migration, or a wipe
 * failed before any newer edit could be saved through the vault UI.
 */

export const MIGRATABLE_PROVIDERS: readonly ProviderId[] = VAULT_PROVIDERS;

export type CredentialMigrationOutcome =
  | 'already-present'
  | 'copied'
  | 'absent'
  | 'failed';

export interface CredentialMigrationDeps {
  /** Legacy key field (settings as loaded from SecureStore); null/'' when unset. */
  readLegacyKey(provider: ProviderId): string | null;
  hasNativeCredential(provider: ProviderId): Promise<boolean>;
  storeNativeCredential(provider: ProviderId, key: string): Promise<boolean>;
  /** Full-list store + hash verification + wipe (AI-39 path). */
  storeNativeKeys?(provider: ProviderId, keys: string[]): Promise<boolean>;
  nativeKeyHashes?(provider: ProviderId): Promise<string[]>;
  wipeLegacyKey?(provider: ProviderId): Promise<void>;
  readLegacyCustomHeaders?(): CustomHeader[];
  storeNativeCustomHeaders?(headers: CustomHeader[]): Promise<boolean>;
  nativeCustomHeaderInfo?(): Promise<{ names: string[]; hashes: string[] }>;
  wipeLegacyCustomHeaders?(): Promise<void>;
}

function sameHashes(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((h, i) => h === b[i]);
}

export async function migrateCredentialsAtStartup(
  deps: CredentialMigrationDeps,
): Promise<Record<ProviderId, CredentialMigrationOutcome>> {
  const outcomes = {} as Record<ProviderId, CredentialMigrationOutcome>;
  for (const provider of MIGRATABLE_PROVIDERS) {
    try {
      outcomes[provider] = await migrateProvider(provider, deps);
    } catch {
      outcomes[provider] = 'failed';
    }
  }
  if (deps.readLegacyCustomHeaders && deps.storeNativeCustomHeaders && deps.wipeLegacyCustomHeaders) {
    try {
      await migrateCustomHeaders(deps);
    } catch {
      // The legacy header rows stay; the next startup retries.
    }
  }
  return outcomes;
}

async function migrateProvider(
  provider: ProviderId,
  deps: CredentialMigrationDeps,
): Promise<CredentialMigrationOutcome> {
  const legacy = deps.readLegacyKey(provider)?.trim() ?? '';
  const keys = parseApiKeys(legacy);
  if (!keys.length) {
    return (await deps.hasNativeCredential(provider)) ? 'already-present' : 'absent';
  }
  const expected = keys.map(keyHash);
  // Already migrated but the wipe did not land: verify and finish the wipe.
  if (deps.nativeKeyHashes && sameHashes(await deps.nativeKeyHashes(provider), expected)) {
    await deps.wipeLegacyKey?.(provider);
    return 'already-present';
  }
  let stored = false;
  if (deps.storeNativeKeys) {
    stored = await deps.storeNativeKeys(provider, keys);
  } else if (keys.length === 1) {
    // Single-key store (protected-task era bridge); multi-key needs the list store.
    if (await deps.hasNativeCredential(provider)) return 'already-present';
    stored = await deps.storeNativeCredential(provider, keys[0]);
  }
  if (!stored) return 'failed';
  // Verify presence/count/hashes natively before any wipe.
  if (deps.nativeKeyHashes) {
    if (!sameHashes(await deps.nativeKeyHashes(provider), expected)) return 'failed';
  } else if (!(await deps.hasNativeCredential(provider))) {
    return 'failed';
  }
  await deps.wipeLegacyKey?.(provider);
  return 'copied';
}

async function migrateCustomHeaders(deps: CredentialMigrationDeps): Promise<void> {
  const legacy = (deps.readLegacyCustomHeaders?.() ?? []).filter((h) => h.name.trim() && h.value.trim());
  if (!legacy.length) return;
  const expectedNames = legacy.map((h) => h.name.trim());
  const expectedHashes = legacy.map((h) => keyHash(h.value.trim()));
  const info = await deps.nativeCustomHeaderInfo?.();
  const matches = (i: { names: string[]; hashes: string[] } | undefined) =>
    !!i &&
    i.names.length === expectedNames.length &&
    i.names.every((n, j) => n.toLowerCase() === expectedNames[j].toLowerCase()) &&
    sameHashes(i.hashes, expectedHashes);
  if (matches(info)) {
    await deps.wipeLegacyCustomHeaders?.();
    return;
  }
  const stored = await deps.storeNativeCustomHeaders!(legacy);
  if (!stored) return;
  if (deps.nativeCustomHeaderInfo && !matches(await deps.nativeCustomHeaderInfo())) return;
  await deps.wipeLegacyCustomHeaders?.();
}

// Re-exported for callers that still name the protected subset.
export type { ProtectedProviderId };
