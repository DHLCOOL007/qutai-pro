import type { CustomHeader } from './customHeaders';
import { recordRequest, recordRequestCost } from './audit';
import { failedRequestCost, priceRequest } from './cost';
import { creditsEnabled } from '../config/features';
import { creditsProvider, creditsReady } from '../credits';
import { anthropic } from './anthropic';
import { custom } from './custom';
import { gemini } from './gemini';
import { openai } from './openai';
import { openrouter } from './openrouter';
import { catalogModel } from './openrouterModels';
import { aiConsent } from './consent';
import { ConsentNeededError } from './consentLogic';
import { pruneScreenshots } from './pruneImages';
import { parseApiKeys, withKeyIndexRotation, withKeyRotation } from './keyRotation';
import {
  nativeVault,
  vaultAvailable,
  vaultKeyCount,
  vaultSlot,
} from './credentialVault';
import { AttemptBudget } from './attemptBudget';
import type { Provider, ProviderId } from './types';

/**
 * The adapters are reached only through here. With an own key, nothing goes out before the user accepted the screen
 * naming that provider (or the custom endpoint's host) on this phone (AI-32): the request waits for the screen, and a
 * cancel throws ConsentNeededError with nothing sent and nothing recorded. Every call is recorded for "What was sent
 * to the AI" before it goes out. Recording never throws, so it can't fail a request. The reply's usage is priced here
 * (cost.ts; a cost the adapter already set, such as a server's charge, is kept) and added to the log entry.
 */
/**
 * One request on the native-vault path. Saved keys rotate by index. A key
 * field still present in JS (typed in setup/settings and not saved yet, or a
 * migration that could not be verified) is deposited into the pending slot,
 * used from there, and cleared afterwards — dispatch is native either way.
 * The custom endpoint's typed extra headers and address get the same
 * pending treatment; saved ones are bound/injected natively.
 */
async function callWithVaultKeys(
  provider: Provider,
  req: Parameters<Provider['call']>[0],
  budget: AttemptBudget,
): ReturnType<Provider['call']> {
  const bridge = nativeVault()!;
  const typedKeys = parseApiKeys(req.apiKey);
  const typedHeaders = (req.extraHeaders ?? []).filter((h) => h.value.trim());
  const pending = typedKeys.length > 0 || typedHeaders.length > 0;
  let slot = req.credentialSlot ?? vaultSlot(provider.id);
  let keyCount = req.keyCount ?? vaultKeyCount(provider.id);
  try {
    if (pending) {
      slot = vaultSlot(provider.id, true);
      if (typedKeys.length) {
        await bridge.storeKeys(slot, typedKeys);
        keyCount = typedKeys.length;
      } else {
        // No typed key: the pending slot mirrors the saved list natively.
        await bridge.copyKeys(vaultSlot(provider.id), slot);
        keyCount = vaultKeyCount(provider.id);
      }
      if (provider.id === 'custom') {
        if (req.endpoint) await bridge.bindCustomEndpoint('pending', req.endpoint);
        await bridge.storeCustomHeaders('pending', req.extraHeaders ?? []);
      }
    } else if (provider.id === 'custom' && req.endpoint) {
      // The saved address is bound at save time; binding again is idempotent
      // and covers a restore that arrived by another path.
      await bridge.bindCustomEndpoint('saved', req.endpoint);
    }
    return await withKeyIndexRotation(
      { provider: provider.id, keyCount, signal: req.signal, budget },
      (keyIndex) =>
        provider.call({
          ...req,
          apiKey: '',
          keyCount,
          keyIndex,
          credentialSlot: slot,
          // Header values never travel in JS on this path; names only.
          extraHeaders: (req.extraHeaders ?? []).map((h) => ({ name: h.name, value: '' })),
        }),
    );
  } finally {
    if (pending) {
      await bridge.clearKeys(vaultSlot(provider.id, true)).catch(() => false);
      if (provider.id === 'custom') {
        await bridge.storeCustomHeaders('pending', []).catch(() => false);
        await bridge.bindCustomEndpoint('pending', '').catch(() => false);
      }
    }
  }
}

function recorded(provider: Provider): Provider {
  // Over the adapter rather than a copy of it, so labels that follow the app's language stay getters.
  const wrapped: Provider = Object.create(provider);
  wrapped.call = async (req) => {
    if (!(await aiConsent.ensure({ provider: provider.id, endpoint: req.endpoint }, req.signal))) throw new ConsentNeededError();
    // Rolling screenshot pruning on the outgoing copy only (ai/pruneImages.ts): every provider, stored history untouched.
    req = { ...req, turns: pruneScreenshots(req.turns, req.keepLastScreenshots ?? 2) };
    const at = Date.now();
    const id = recordRequest(provider.id, req);
    let reply;
    try {
      // Multi-key auto-rotation: several comma/newline-separated keys rotate on 429/503/500
      // (ai/keyRotation.ts); a single key backs off on 429. The loop never stops for a rate limit.
      // Native vault (AI-39): rotation is by index into the Keychain list and
      // the request carries no key at all; Swift injects it at dispatch.
      const budget = req.attemptBudget ?? new AttemptBudget(25);
      if (vaultAvailable() && provider.id !== 'qutai') {
        reply = await callWithVaultKeys(provider, req, budget);
      } else {
        reply = await withKeyRotation(
          { provider: provider.id, keyField: req.apiKey, signal: req.signal, budget },
          (apiKey) => provider.call({ ...req, apiKey }),
        );
      }
    } catch (e) {
      // Qutai Credits: a request that failed part-way may still have been charged.
      const charged = failedRequestCost(e);
      if (charged && id) recordRequestCost(id, charged);
      throw e;
    }
    const cost = reply.cost ?? (reply.usage ? priceRequest(provider.id, req.model, reply.usage, at) : undefined);
    if (!cost) return reply;
    if (id) recordRequestCost(id, cost);
    return { ...reply, cost };
  };
  return wrapped;
}

export const PROVIDERS: Record<ProviderId, Provider> = {
  anthropic: recorded(anthropic),
  openai: recorded(openai),
  gemini: recorded(gemini),
  openrouter: recorded(openrouter),
  custom: recorded(custom),
  qutai: recorded(creditsProvider),
};

/**
 * Every provider this build offers, in the order the settings list them (Qutai Credits first when offered). Nothing else may assume how many there are.
 * Qutai Credits only in pro mode with a server address (`creditsEnabled`).
 */
export const PROVIDER_ORDER: ProviderId[] = [
  // Pro mode puts Qutai Credits first (owner, 22 Nov 2026).
  ...(creditsEnabled ? (['qutai'] as const) : []),
  'anthropic',
  'openai',
  'gemini',
  'openrouter',
  'custom',
];

export function getProvider(id: ProviderId): Provider {
  return PROVIDERS[id];
}

export function modelLabel(id: ProviderId, model: string): string {
  const provider = getProvider(id);
  const listed = provider.models.find((m) => m.id === model)?.name;
  if (listed) return listed;
  // Qutai Credits never names the model behind it, wherever a label is shown (CRED-44).
  if (id === 'qutai') return '';
  return (provider.catalog && catalogModel(model)?.name) || model;
}

/** The AI part of the settings (structurally; settings.ts imports this file). */
export type AiConfig = {
  apiKeys: Record<ProviderId, string>;
  models: Record<ProviderId, string>;
  /** The custom endpoint's base URL, checked when it was saved ('' when not set up). */
  customBaseUrl: string;
  /** The custom endpoint's model takes images (set by "Test connection", changeable by the user). */
  customImages: boolean;
  /** The custom endpoint's extra headers (customHeaders.ts); values are secrets like the keys. */
  customHeaders: CustomHeader[];
};

/**
 * The provider can be used: a key, or for the custom endpoint an address and a model (the key is optional there).
 * Qutai Credits: signed in and the disclosure accepted (it has no key; the account pays).
 */
export function isConfigured(cfg: AiConfig, id: ProviderId): boolean {
  if (id === 'qutai') return creditsReady();
  if (getProvider(id).needsEndpoint) return !!cfg.customBaseUrl.trim() && !!cfg.models[id]?.trim();
  // Native vault: presence is a count, not a JS-held key (AI-39). A typed,
  // unsaved field still counts, so setup/settings behave as before saving.
  return !!cfg.apiKeys[id]?.trim() || (vaultAvailable() && vaultKeyCount(id) > 0);
}

export type RequestTarget = {
  provider: ProviderId;
  model: string;
  /** Native vault key count for this provider (AI-39); apiKey is '' then. */
  keyCount?: number;
  apiKey: string;
  endpoint?: string;
  extraHeaders?: CustomHeader[];
  /** The model takes images; when false, view_screenshot returns a tool error. */
  images: boolean;
  maxOutputTokens?: number;
};

/**
 * Everything a request to this provider and model needs from the settings, and what is known about the model
 * before sending (from OpenRouter's catalogue, or the custom endpoint's image setting; other providers' models all
 * take images). `model` defaults to the provider's model in the settings.
 */
export function requestTarget(cfg: AiConfig, id: ProviderId, model = cfg.models[id]): RequestTarget {
  const provider = getProvider(id);
  // Qutai Credits never gets a key: the server's own is used, on the server.
  // Native vault: a saved key stays in the Keychain (count only here); a
  // typed, unsaved field is passed through and deposited pending at dispatch.
  const typed = id === 'qutai' ? '' : (cfg.apiKeys[id] ?? '');
  const base: RequestTarget = {
    provider: id,
    model,
    apiKey: typed,
    ...(vaultAvailable() && id !== 'qutai' ? { keyCount: vaultKeyCount(id) } : {}),
    images: true,
  };
  if (provider.needsEndpoint) {
    const extraHeaders = vaultAvailable()
      ? cfg.customHeaders.map((h) => ({ name: h.name, value: h.value }))
      : cfg.customHeaders;
    return { ...base, endpoint: cfg.customBaseUrl, extraHeaders, images: cfg.customImages };
  }
  if (!provider.catalog) return base;
  const info = catalogModel(model);
  return { ...base, images: info?.images ?? true, ...(info?.maxOutput ? { maxOutputTokens: info.maxOutput } : {}) };
}
