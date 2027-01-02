import { nativeVault, refreshVaultState, vaultSlot } from '../ai/credentialVault';
import type { Settings } from '../storage/settings';
import { wipeLegacySecretStorage } from '../storage/settings';
import { isAgentWebViewAvailable } from './agentWebViewNative';
import { migrateCredentialsAtStartup } from './agentRuntime/credentialMigration';

/**
 * Startup wiring for credential migration (AI-39). The migration itself runs
 * inside loadSettings(), before settings reach app state, so raw keys never
 * sit in JS state: copy to the Keychain list, verify by count + hash, wipe
 * the SecureStore copy. This call is the belt-and-braces pass for a settings
 * object that still carries legacy fields (e.g. loaded before the native
 * module registered): it migrates + wipes those too, binds the saved custom
 * endpoint origin natively, and refreshes presence state. Fire-and-forget
 * and failure-silent: a failed provider keeps its legacy copy and retries
 * next startup. iOS builds without the agent module skip entirely (the
 * documented JS fallback keeps working from SecureStore).
 */
let started = false;

export function startCredentialMigration(settings: Settings): void {
  if (started || !isAgentWebViewAvailable()) return;
  started = true;
  const bridge = nativeVault();
  if (!bridge) return;
  void (async () => {
    await migrateCredentialsAtStartup({
      readLegacyKey: (provider) => settings.apiKeys[provider] ?? null,
      hasNativeCredential: async (provider) => (await bridge.keyInfo(vaultSlot(provider))).count > 0,
      storeNativeCredential: (provider, key) => bridge.storeKeys(vaultSlot(provider), [key]),
      storeNativeKeys: (provider, keys) => bridge.storeKeys(vaultSlot(provider), keys),
      nativeKeyHashes: async (provider) => (await bridge.keyInfo(vaultSlot(provider))).hashes,
      wipeLegacyKey: (provider) => wipeLegacySecretStorage(provider),
      readLegacyCustomHeaders: () => settings.customHeaders,
      storeNativeCustomHeaders: (headers) => bridge.storeCustomHeaders('saved', headers),
      nativeCustomHeaderInfo: () => bridge.customHeaderInfo('saved'),
      wipeLegacyCustomHeaders: () => wipeLegacySecretStorage('customHeaders'),
    });
    if (settings.customBaseUrl) await bridge.bindCustomEndpoint('saved', settings.customBaseUrl);
    await refreshVaultState();
  })().catch(() => undefined);
}
