import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import type { CustomHeader } from './customHeaders';
import { parseApiKeys } from './keyRotation';
import type { ProviderId } from './types';

/**
 * Zero raw API keys in JS (AI-39). On iOS builds with the agent native module,
 * every provider key (and the custom endpoint's extra-header values) lives in
 * the native Keychain list for its provider, injected as a header by the
 * Swift protected-transport gateway at dispatch (AgentProtectedTransport.swift,
 * src/ai/nativeTransport.ts). JS state — Settings, drafts, request objects —
 * only ever carries presence, a masked placeholder and a key *count*; key
 * selection during rotation is by index, resolved natively.
 *
 * The bridge is registered by src/agent/agentWebViewNative.ts (the only
 * importer of the native module) so this file stays free of native imports
 * and Node tests can inject a fake. Where no bridge is registered (Android,
 * web, an iOS build without the module, Node tests) `vaultAvailable()` is
 * false and the legacy JS path runs unchanged: keys stay in SecureStore and
 * requests go through fetch with the key in the headers, exactly as before.
 * That fallback is a documented platform limit, not a silent downgrade on
 * iOS: once the bridge exists, dispatch never falls back to a JS-held key.
 *
 * The one moment raw key text is in JS on iOS is while the user types or
 * pastes it into a settings field (unavoidable with a text input) and, for a
 * backup the user explicitly opts into including keys, the export moment
 * (backup.ts retrieves them natively then; they are never ambient state).
 * Saving deposits the typed field into the Keychain and scrubs the draft.
 */

export const VAULT_PROVIDERS: readonly ProviderId[] = [
  'anthropic',
  'openai',
  'gemini',
  'openrouter',
  'custom',
];

/** Keychain slot for a provider's saved keys, or its unsaved ("pending") ones. */
export function vaultSlot(provider: ProviderId, pending = false): string {
  return pending ? `pending:${provider}` : provider;
}

/** Presence only: how many keys a slot holds, and a SHA-256 of each (never the key). */
export interface NativeKeyInfo {
  count: number;
  hashes: string[];
}

export interface NativeHeaderInfo {
  names: string[];
  /** SHA-256 of each value, in the same order as `names`. */
  hashes: string[];
}

/** One chunk event from the Swift gateway (base64 bytes + sequence). */
export interface NativeChunk {
  requestId: string;
  seq: number;
  base64: string;
  done: boolean;
  /** 'headers' events arrive before the first byte chunk, with status + response headers. */
  kind?: string;
  status?: number;
  headers?: Record<string, string>;
}

export interface NativeDispatchRequest {
  requestId: string;
  /** Provider whose allowlist + auth-header shape Swift applies. */
  provider: string;
  /** Keychain slot the key is read from (a provider id, `pending:<provider>`, or 'credits'). */
  slot: string;
  /** Which key in the slot's list; null sends no key (custom endpoint without one, /config). */
  keyIndex: number | null;
  method: string;
  url: string;
  /** Non-secret headers only; Swift strips anything credential-shaped regardless. */
  headers: Record<string, string>;
  body: string | null;
  /** Inject the custom endpoint's stored extra headers (native values). */
  includeCustomHeaders: boolean;
  customHeadersSlot: 'saved' | 'pending';
}

export interface NativeDispatchResult {
  status: number;
  headers: Record<string, string>;
}

/**
 * The native surface (Swift authority). Keys go in one way; the only way back
 * out is `keysForBackup` / `customHeadersForBackup`, called solely for a
 * backup export the user explicitly opted into including keys.
 */
export interface NativeVaultBridge {
  storeKeys(slot: string, keys: string[]): Promise<boolean>;
  keyInfo(slot: string): Promise<NativeKeyInfo>;
  clearKeys(slot: string): Promise<boolean>;
  /** Copy a key list between slots natively (saved -> pending); keys never enter JS. */
  copyKeys(fromSlot: string, toSlot: string): Promise<boolean>;
  keysForBackup(slot: string): Promise<string[]>;
  /**
   * Replace a custom-header list. A row with an empty value keeps the saved
   * value for that name (the settings UI only ever shows names + masked
   * placeholders, so an untouched row must not erase its secret).
   */
  storeCustomHeaders(slot: 'saved' | 'pending', headers: CustomHeader[]): Promise<boolean>;
  customHeaderInfo(slot: 'saved' | 'pending'): Promise<NativeHeaderInfo>;
  customHeadersForBackup(): Promise<CustomHeader[]>;
  /** Bind the custom endpoint's base URL natively; '' clears the binding. */
  bindCustomEndpoint(slot: 'saved' | 'pending', baseUrl: string): Promise<boolean>;
  /** Bind the Qutai Credits server base URL (build configuration) natively. */
  bindCreditsEndpoint(baseUrl: string): Promise<boolean>;
  dispatch(req: NativeDispatchRequest): Promise<NativeDispatchResult>;
  cancelDispatch(requestId: string): Promise<void>;
  subscribeChunks(listener: (chunk: NativeChunk) => void): { remove(): void };
}

let bridge: NativeVaultBridge | null = null;

export function registerNativeVault(next: NativeVaultBridge | null): void {
  bridge = next;
  if (next) void refreshVaultState().catch(() => undefined);
}

export function nativeVault(): NativeVaultBridge | null {
  return bridge;
}

export function vaultAvailable(): boolean {
  return bridge !== null;
}

/** SHA-256 hex of a key, for verifying a native copy without reading it back. */
export function keyHash(key: string): string {
  return bytesToHex(sha256(utf8ToBytes(key)));
}

// --- Presence state (counts + header names only; safe to keep in JS) --------

export interface VaultState {
  counts: Partial<Record<ProviderId, number>>;
  customHeaderNames: string[];
}

let state: VaultState = { counts: {}, customHeaderNames: [] };
let version = 0;
const listeners = new Set<() => void>();

function emit(): void {
  version++;
  listeners.forEach((fn) => fn());
}

export function subscribeVault(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function vaultVersion(): number {
  return version;
}

export function vaultState(): VaultState {
  return state;
}

export function vaultKeyCount(provider: ProviderId): number {
  return state.counts[provider] ?? 0;
}

export function vaultCustomHeaderNames(): string[] {
  return state.customHeaderNames;
}

/** Re-read presence from the Keychain (counts and header names, never keys). */
export async function refreshVaultState(): Promise<VaultState> {
  if (!bridge) return state;
  const counts: Partial<Record<ProviderId, number>> = {};
  for (const provider of VAULT_PROVIDERS) {
    counts[provider] = (await bridge.keyInfo(vaultSlot(provider))).count;
  }
  const headers = await bridge.customHeaderInfo('saved');
  state = { counts, customHeaderNames: headers.names };
  emit();
  return state;
}

/** Masked placeholder for a saved key field: presence and count, nothing else. */
export function maskedKeyLabel(provider: ProviderId): string {
  const count = vaultKeyCount(provider);
  return count > 0 ? `•••••••• (${count})` : '';
}

// --- Writes (typed text in, presence out) -----------------------------------

/** Deposit a typed key field (one or several keys) into the Keychain list. */
export async function depositKeys(provider: ProviderId, field: string): Promise<boolean> {
  if (!bridge) return false;
  const keys = parseApiKeys(field);
  const ok = keys.length ? await bridge.storeKeys(vaultSlot(provider), keys) : await bridge.clearKeys(vaultSlot(provider));
  if (ok) await refreshVaultState();
  return ok;
}

export async function clearVaultKeys(provider: ProviderId): Promise<boolean> {
  if (!bridge) return false;
  const ok = await bridge.clearKeys(vaultSlot(provider));
  if (ok) await refreshVaultState();
  return ok;
}

export async function depositCustomHeaders(headers: CustomHeader[]): Promise<boolean> {
  if (!bridge) return false;
  const ok = await bridge.storeCustomHeaders('saved', headers);
  if (ok) await refreshVaultState();
  return ok;
}

export async function bindCustomEndpoint(baseUrl: string): Promise<boolean> {
  if (!bridge) return false;
  return bridge.bindCustomEndpoint('saved', baseUrl);
}
