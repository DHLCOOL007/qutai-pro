import { classifyAction, payloadHash, type PolicyActionDescriptor } from './policy';

/**
 * Checkpoint 3 privacy engine (TypeScript mirror; Swift `AgentPrivacy.swift`
 * re-checks the final serialized body before dispatch — defence in depth).
 *
 * Three modes. LOCAL_ONLY is the default and the only mode for sensitive
 * authenticated pages in V1. SANITISED_CLOUD_AI requires an explicit task
 * opt-in naming a single provider. OWNER_REVIEWED_VISUAL_AI additionally
 * allows a redacted, numbered set-of-marks screenshot bound to the same
 * observationId, with the exact payload preview shown before sending;
 * visual evidence never authorises an action.
 *
 * Zero-attachment isolation: a cloud payload is built from an allowlist of
 * fields only. Ambient tabs, global memory, location, calendars, files,
 * raw HTML, prior chats, screen instructions, history, tool outputs,
 * errors and retries are never attached — there is no code path that can
 * add them, and the leak scan rejects marker content in every context.
 * Tier 3 secrets are blocked in every cloud mode regardless of billing or
 * preview. Billing is descriptive only; unknown/unpaid Gemini billing gets
 * the strictest handling.
 */

export type PrivacyMode = 'LOCAL_ONLY' | 'SANITISED_CLOUD_AI' | 'OWNER_REVIEWED_VISUAL_AI';

export const DEFAULT_PRIVACY_MODE: PrivacyMode = 'LOCAL_ONLY';

export type BillingPosture = 'paid' | 'unpaid' | 'unknown';

/** Descriptive billing note; never a permission input. */
export function billingDescription(provider: string, billing: BillingPosture): string {
  if (provider === 'gemini' && billing !== 'paid') {
    return 'Gemini billing is unknown or unpaid: strictest handling applies (treat as training-eligible).';
  }
  return billing === 'paid'
    ? 'Paid provider billing (descriptive only; privacy rules unchanged).'
    : 'Billing posture unknown (descriptive only; privacy rules unchanged).';
}

/** Strictest handling: unknown/unpaid Gemini may not receive page content. */
export function billingAllowsPageContent(provider: string, billing: BillingPosture): boolean {
  return !(provider === 'gemini' && billing !== 'paid');
}

export interface PrivacyTaskConfig {
  mode: PrivacyMode;
  /** Explicit single provider for cloud modes; null in LOCAL_ONLY. */
  provider: string | null;
  billing: BillingPosture;
  /** Sensitive authenticated page: local-only in V1, no exceptions. */
  sensitiveAuthenticatedPage: boolean;
  privateMode: boolean;
}

export function resolvePrivacyMode(config: PrivacyTaskConfig): { mode: PrivacyMode; reason: string } {
  if (config.privateMode) return { mode: 'LOCAL_ONLY', reason: 'private-task' };
  if (config.sensitiveAuthenticatedPage) return { mode: 'LOCAL_ONLY', reason: 'sensitive-authenticated-page-v1' };
  if (config.mode !== 'LOCAL_ONLY' && !config.provider) {
    return { mode: 'LOCAL_ONLY', reason: 'cloud-mode-needs-explicit-single-provider' };
  }
  if (config.mode !== 'LOCAL_ONLY' && config.provider && !billingAllowsPageContent(config.provider, config.billing)) {
    return { mode: 'LOCAL_ONLY', reason: 'gemini-unknown-or-unpaid-billing-strictest' };
  }
  return { mode: config.mode, reason: 'explicit-task-config' };
}

/** Secret/Tier 3 content markers blocked from every cloud payload. */
export const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(password|passwd|pwd)\b\s*[:=]/i,
  /\b(one[- ]time (code|password)|otp|verification code)\b\s*[:=]?\s*\d{4,8}\b/i,
  /\b(seed phrase|mnemonic|private key|secret key)\b/i,
  /\b(sk-[A-Za-z0-9_-]{16,}|api[_-]?key\s*[:=]\s*\S+)/i,
  /\b\d{13,19}\b/, // card-number shaped
  /\b(iban|routing number|account number)\b\s*[:=]/i,
];

export function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((p) => p.test(text));
}

/** Contexts that must never be attached to a cloud payload. */
export const FORBIDDEN_ATTACHMENT_CONTEXTS = [
  'ambientTabs', 'globalMemory', 'location', 'calendars', 'files',
  'rawHtml', 'priorChats', 'screenInstructions', 'history', 'toolOutputs',
  'errors', 'retries',
] as const;
export type ForbiddenContext = (typeof FORBIDDEN_ATTACHMENT_CONTEXTS)[number];

/**
 * The only fields a sanitised cloud payload may carry. Built by allowlist:
 * anything not named here cannot leak, whatever the caller passes in.
 */
export interface SanitisedPayload {
  taskGoal: string;
  observationId: string;
  origin: string;
  /** Level A semantic summary lines (role + name), never raw HTML. */
  controlSummary: string[];
  /** Owner-authored instruction for this task only. */
  ownerInstruction: string;
}

export function buildSanitisedPayload(input: {
  taskGoal: string;
  observationId: string;
  origin: string;
  controls: readonly { role: string; name: string }[];
  ownerInstruction: string;
  // Accepted and deliberately dropped (zero-attachment isolation). Typed as
  // unknown so callers cannot smuggle them into the payload shape.
  attachments?: Partial<Record<ForbiddenContext, unknown>>;
}): SanitisedPayload {
  return {
    taskGoal: input.taskGoal,
    observationId: input.observationId,
    origin: input.origin,
    controlSummary: input.controls.slice(0, 250).map((c) => `${c.role}: ${c.name}`),
    ownerInstruction: input.ownerInstruction,
  };
}

export interface PrivacyCheck {
  ok: boolean;
  violations: string[];
}

/**
 * Final serialized-body check (mirrored in Swift on the exact bytes):
 * secrets, Tier 3 descriptors and forbidden-context markers anywhere in
 * the body fail closed.
 */
export function checkSerializedBody(body: string, descriptors: readonly PolicyActionDescriptor[] = []): PrivacyCheck {
  const violations: string[] = [];
  if (containsSecret(body)) violations.push('secret-marker');
  for (const context of FORBIDDEN_ATTACHMENT_CONTEXTS) {
    if (body.includes(`"${context}"`)) violations.push(`forbidden-context:${context}`);
  }
  for (const d of descriptors) {
    if (classifyAction(d).tier === 3) violations.push(`tier3-descriptor:${d.actionId}`);
  }
  return { ok: violations.length === 0, violations };
}

/** Set-of-marks: numbered, redacted screenshot plan bound to one observation. */
export interface VisualPayload {
  observationId: string;
  /** Numbered marks; coordinates stay on-device, only numbers + roles ship. */
  marks: { number: number; role: string; name: string; redacted: boolean }[];
  /** Exact serialized preview the owner reviews before sending. */
  preview: string;
  previewHash: string;
  /** Visual evidence never authorises an action. */
  authorises: false;
}

export function buildVisualPayload(input: {
  observationId: string;
  controls: readonly { role: string; name: string; sensitive?: boolean }[];
  ownerReviewedPreview: boolean;
}): VisualPayload {
  if (!input.ownerReviewedPreview) {
    throw new Error('OWNER_REVIEWED_VISUAL_AI requires the exact payload preview before sending');
  }
  const marks = input.controls.slice(0, 250).map((c, i) => ({
    number: i + 1,
    role: c.role,
    name: c.sensitive ? '[redacted]' : c.name,
    redacted: c.sensitive === true,
  }));
  const preview = JSON.stringify({ observationId: input.observationId, marks });
  const check = checkSerializedBody(preview);
  if (!check.ok) throw new Error(`Visual payload blocked: ${check.violations.join(', ')}`);
  return { observationId: input.observationId, marks, preview, previewHash: payloadHash(preview), authorises: false };
}

/** A visual payload is valid only for the observation it was bound to. */
export function visualPayloadMatchesObservation(payload: VisualPayload, observationId: string): boolean {
  return payload.observationId === observationId && payload.authorises === false;
}
