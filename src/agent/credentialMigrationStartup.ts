import type { Settings } from '../storage/settings';
import {
  isAgentWebViewAvailable, protectedHasCredential, protectedStoreCredential,
} from './agentWebViewNative';
import { migrateCredentialsAtStartup } from './agentRuntime/credentialMigration';

/**
 * Startup wiring for Checkpoint 4 credential migration: copy existing
 * protected-provider keys from settings (SecureStore) into the native
 * Keychain once. Fire-and-forget and failure-silent by design — the
 * legacy assistant keeps working from SecureStore either way, and the
 * plain copy is never wiped here (see credentialMigration.ts for the
 * honest limit). iOS builds without the agent module skip entirely.
 */
let started = false;

export function startCredentialMigration(settings: Settings): void {
  if (started || !isAgentWebViewAvailable()) return;
  started = true;
  void migrateCredentialsAtStartup({
    readLegacyKey: (provider) => settings.apiKeys[provider] ?? null,
    hasNativeCredential: (provider) => protectedHasCredential(provider),
    storeNativeCredential: (provider, key) => protectedStoreCredential(provider, key),
  }).catch(() => undefined);
}
