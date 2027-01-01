import type { ProtectedProviderId } from './protectedTransport';

/**
 * Checkpoint 4 credential migration, invoked at startup.
 *
 * Existing provider keys live in SecureStore and the legacy assistant
 * reads them into JS for its own requests. Protected tasks must never
 * do that: their keys belong in the native Keychain, injected by the
 * Swift gateway. This migration therefore COPIES each configured
 * protected-provider key into the Keychain once (idempotent: a provider
 * already present in the Keychain is skipped) and verifies presence
 * afterwards.
 *
 * Honest limit, by design: the SecureStore copy is NOT wiped. The
 * legacy assistant path does not yet route through the protected
 * gateway, so wiping would break the existing assistant and could lose
 * the only copy if the Keychain entry were later removed. The plain
 * copy may only be wiped once the legacy path works through the
 * gateway; until then both copies exist and the Keychain copy is the
 * one protected tasks use. Nothing here logs or returns key material.
 */

export const MIGRATABLE_PROVIDERS: readonly ProtectedProviderId[] = [
  'anthropic', 'openai', 'gemini', 'openrouter',
];

export type CredentialMigrationOutcome =
  | 'already-present'
  | 'copied'
  | 'absent'
  | 'failed';

export interface CredentialMigrationDeps {
  /** Legacy key lookup (settings already loaded); null when unset. */
  readLegacyKey(provider: ProtectedProviderId): string | null;
  hasNativeCredential(provider: ProtectedProviderId): Promise<boolean>;
  storeNativeCredential(provider: ProtectedProviderId, key: string): Promise<boolean>;
}

export async function migrateCredentialsAtStartup(
  deps: CredentialMigrationDeps,
): Promise<Record<ProtectedProviderId, CredentialMigrationOutcome>> {
  const outcomes = {} as Record<ProtectedProviderId, CredentialMigrationOutcome>;
  for (const provider of MIGRATABLE_PROVIDERS) {
    try {
      if (await deps.hasNativeCredential(provider)) {
        outcomes[provider] = 'already-present';
        continue;
      }
      const key = deps.readLegacyKey(provider)?.trim();
      if (!key) {
        outcomes[provider] = 'absent';
        continue;
      }
      const stored = await deps.storeNativeCredential(provider, key);
      // Verify before reporting success; a store that claims success
      // without a readable entry is a failure, and the legacy copy
      // (never wiped here) remains authoritative either way.
      outcomes[provider] = stored && (await deps.hasNativeCredential(provider))
        ? 'copied'
        : 'failed';
    } catch {
      outcomes[provider] = 'failed';
    }
  }
  return outcomes;
}
