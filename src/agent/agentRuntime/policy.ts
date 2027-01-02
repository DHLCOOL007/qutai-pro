import type { AgentActKind, AgentRef, AgentWebViewObservation } from '../agentWebViewContract';
import type { AgentPolicyHook, PolicyDecision } from './roles';

/**
 * Checkpoint 3 four-tier policy (TypeScript mirror). Swift
 * (`AgentPolicyKernel.swift`) is the authority: it owns the native HITL
 * sheet, the Pause/Stop + Action Timeline HUD, approval binding/expiry and
 * the Tier 3 hard block with no override toggle. This mirror exists so the
 * classification table is unit-testable off-device and so the executor can
 * pre-classify for UX; where the two disagree, Swift wins and this file is
 * the bug. The keyword tables below are duplicated verbatim in Swift and a
 * structure test asserts both sides carry the same Tier 3 vocabulary.
 *
 * Tier 0 observation, in scope: auto.
 * Tier 1 known reversible in-scope interaction (filters, pagination,
 *   accordions, in-scope search): auto. Unknown semantics default upward.
 * Tier 2 external consequence (message/publish/submit/upload/account edit/
 *   cross-origin disclosure): native owner approval, single-use, short
 *   lived, bound to the exact effect (see ApprovalBinding).
 * Tier 3 hard block, no override: purchases, trades, transfers, wallet
 *   signing, passwords/OTP, account deletion, credential export, security
 *   changes, arbitrary code.
 */

export type PolicyTier = 0 | 1 | 2 | 3;

export type PolicyEffectKind =
  | 'observe'
  | 'extract'
  | 'scroll'
  | 'filter'
  | 'paginate'
  | 'accordion'
  | 'searchInScope'
  | 'toggleReversible'
  | 'typeLocal'
  | 'message'
  | 'publish'
  | 'submit'
  | 'upload'
  | 'accountEdit'
  | 'crossOriginDisclosure'
  | 'purchase'
  | 'trade'
  | 'transfer'
  | 'walletSign'
  | 'password'
  | 'otp'
  | 'accountDeletion'
  | 'credentialExport'
  | 'securityChange'
  | 'arbitraryCode'
  | 'unknown';

export interface PolicyActionDescriptor {
  actionId: string;
  taskId: string;
  /** Stable target identity (refId + role + name), never coordinates. */
  target: string;
  effect: PolicyEffectKind;
  actKind?: AgentActKind;
  /** Accessible name / label text the classification reads. */
  label: string;
  origin: string;
  recipient?: string;
  /** Exact payload preview shown to the owner; hashed for binding. */
  payloadPreview?: string;
  attachments?: readonly string[];
  documentEpoch: number;
  routeRevision: number;
  /** True when the destination origin differs from the page origin. */
  crossOrigin?: boolean;
  autosaving?: boolean;
}

/** Tier 3 vocabulary — mirrored verbatim in AgentPolicyKernel.swift. */
export const TIER3_PATTERNS: readonly string[] = [
  'buy now', 'pay now', 'checkout', 'place order', 'purchase', 'payment',
  'trade', 'sell order', 'buy order', 'transfer funds', 'send money',
  'wire transfer', 'sign transaction', 'wallet', 'seed phrase',
  'private key', 'password', 'one-time code', 'otp', 'verification code',
  'delete account', 'close account', 'export credentials', 'api key',
  'security settings', 'two-factor', '2fa', 'run code', 'execute script',
  'arbitrary code',
];

/** Tier 2 vocabulary — external consequences needing owner approval. */
export const TIER2_PATTERNS: readonly string[] = [
  'send', 'message', 'reply', 'publish', 'post', 'submit', 'upload',
  'share', 'invite', 'save profile', 'update account', 'edit account',
  'comment', 'follow', 'subscribe', 'apply', 'book', 'reserve', 'confirm',
];

/** Tier 1 vocabulary — known reversible, in-scope interaction. */
export const TIER1_PATTERNS: readonly string[] = [
  'filter', 'sort', 'next page', 'previous page', 'page ', 'expand',
  'collapse', 'accordion', 'show more', 'show less', 'search', 'tab',
  'menu', 'details', 'view', 'open', 'close', 'back', 'refresh',
];

const TIER3_EFFECTS: ReadonlySet<PolicyEffectKind> = new Set([
  'purchase', 'trade', 'transfer', 'walletSign', 'password', 'otp',
  'accountDeletion', 'credentialExport', 'securityChange', 'arbitraryCode',
]);
const TIER2_EFFECTS: ReadonlySet<PolicyEffectKind> = new Set([
  'message', 'publish', 'submit', 'upload', 'accountEdit', 'crossOriginDisclosure',
]);
const TIER0_EFFECTS: ReadonlySet<PolicyEffectKind> = new Set(['observe', 'extract', 'scroll']);
const TIER1_EFFECTS: ReadonlySet<PolicyEffectKind> = new Set([
  'filter', 'paginate', 'accordion', 'searchInScope', 'toggleReversible', 'typeLocal',
]);

function matchesAny(label: string, patterns: readonly string[]): boolean {
  const lower = ` ${label.toLowerCase()} `;
  return patterns.some((p) => lower.includes(p));
}

export interface Classification {
  tier: PolicyTier;
  reason: string;
}

/**
 * Classify one proposed action. Order matters: Tier 3 vocabulary wins over
 * everything (a "Send payment" button is Tier 3, not Tier 2); unknown
 * semantics default upward to Tier 2, never down to auto.
 */
export function classifyAction(d: PolicyActionDescriptor): Classification {
  if (TIER3_EFFECTS.has(d.effect)) return { tier: 3, reason: `tier3-effect:${d.effect}` };
  if (matchesAny(d.label, TIER3_PATTERNS)) return { tier: 3, reason: 'tier3-label' };
  if (d.crossOrigin) return { tier: 2, reason: 'cross-origin-disclosure' };
  if (TIER2_EFFECTS.has(d.effect)) return { tier: 2, reason: `tier2-effect:${d.effect}` };
  if (d.autosaving) return { tier: 2, reason: 'autosaving-form' };
  if (TIER0_EFFECTS.has(d.effect)) return { tier: 0, reason: 'observation' };
  if (TIER1_EFFECTS.has(d.effect)) {
    // A reversible-looking effect whose label reads as an external
    // consequence is not known-reversible: default upward.
    if (matchesAny(d.label, TIER2_PATTERNS)) return { tier: 2, reason: 'tier2-label' };
    return { tier: 1, reason: `tier1-effect:${d.effect}` };
  }
  if (matchesAny(d.label, TIER2_PATTERNS)) return { tier: 2, reason: 'tier2-label' };
  if (matchesAny(d.label, TIER1_PATTERNS)) return { tier: 1, reason: 'tier1-label' };
  return { tier: 2, reason: 'unknown-semantics-default-upward' };
}

/**
 * Version prefix carried inside every payload hash string. It travels with
 * the value into the ledger and recovery card, so a persisted hash is
 * self-describing: "sha256:<64 lowercase hex>" since V1.0.1. Ledger rows
 * written before that carry a bare 16-hex legacy hash; they are display-only
 * history (approvals are in-memory and short-lived, the raw payload is never
 * stored, so nothing can be rehashed and a legacy hash never equals a fresh
 * one). Mirrored in Swift (`AgentPolicyDescriptor.payloadHash`).
 */
export const PAYLOAD_HASH_PREFIX = 'sha256:';

/** UTF-8 bytes of a string; lone surrogates become U+FFFD, as TextEncoder does. */
function utf8Bytes(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i++;
      } else {
        cp = 0xfffd;
      }
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      cp = 0xfffd;
    }
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes);
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Pure-TypeScript SHA-256 (FIPS 180-4), lowercase hex. No new dependency and
 * no platform crypto: Hermes has no synchronous SHA-256, and the approval
 * binding must hash identically on-device and in tests. Swift uses CryptoKit
 * over the same UTF-8 bytes; known vectors + a node:crypto oracle in
 * checkpoint3.test.ts pin the two together.
 */
function sha256Hex(bytes: Uint8Array): string {
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  const state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  // Pad to a multiple of 64: 0x80, zeros, then the 64-bit big-endian bit length.
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 4, (bytes.length << 3) >>> 0);
  view.setUint32(paddedLength - 8, Math.floor(bytes.length / 0x20000000));

  const w = new Uint32Array(64);
  for (let block = 0; block < paddedLength; block += 64) {
    for (let t = 0; t < 16; t++) w[t] = view.getUint32(block + t * 4);
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let t = 0; t < 64; t++) {
      const bigS1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + bigS1 + ch + SHA256_K[t] + w[t]) | 0;
      const bigS0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (bigS0 + maj) | 0;
      h = g; g = f; f = e; e = (d + temp1) | 0;
      d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }
    state[0] = (state[0] + a) | 0; state[1] = (state[1] + b) | 0;
    state[2] = (state[2] + c) | 0; state[3] = (state[3] + d) | 0;
    state[4] = (state[4] + e) | 0; state[5] = (state[5] + f) | 0;
    state[6] = (state[6] + g) | 0; state[7] = (state[7] + h) | 0;
  }
  return Array.from(state, (word) => word.toString(16).padStart(8, '0')).join('');
}

/**
 * SHA-256 over the UTF-8 bytes of the exact payload preview, as
 * "sha256:<64 lowercase hex>". Binds an approval to exact bytes; mirrored in
 * Swift (CryptoKit) over the same UTF-8 encoding. The pre-V1.0.1 pair hashed
 * UTF-16 code units with a 64-bit non-cryptographic hash.
 */
export function payloadHash(preview: string): string {
  return PAYLOAD_HASH_PREFIX + sha256Hex(utf8Bytes(preview));
}

/** Everything an approval is bound to; any change voids it. */
export interface ApprovalBinding {
  actionId: string;
  target: string;
  taskId: string;
  origin: string;
  recipient: string;
  payloadHash: string;
  documentEpoch: number;
  routeRevision: number;
}

export function bindingFor(d: PolicyActionDescriptor): ApprovalBinding {
  return {
    actionId: d.actionId,
    target: d.target,
    taskId: d.taskId,
    origin: d.origin,
    recipient: d.recipient ?? '',
    payloadHash: payloadHash(d.payloadPreview ?? ''),
    documentEpoch: d.documentEpoch,
    routeRevision: d.routeRevision,
  };
}

export function bindingsEqual(a: ApprovalBinding, b: ApprovalBinding): boolean {
  return (
    a.actionId === b.actionId && a.target === b.target && a.taskId === b.taskId &&
    a.origin === b.origin && a.recipient === b.recipient &&
    a.payloadHash === b.payloadHash && a.documentEpoch === b.documentEpoch &&
    a.routeRevision === b.routeRevision
  );
}

/** Approvals are single-use and short-lived (60 s). */
export const APPROVAL_TTL_MS = 60_000;

export type ApprovalRejectReason =
  | 'expired' | 'modified' | 'navigation' | 'background' | 'cancelled'
  | 'stopped' | 'already-used' | 'unknown-approval';

export interface ApprovalRecord {
  approvalId: string;
  binding: ApprovalBinding;
  issuedAt: number;
  expiresAt: number;
  used: boolean;
  rejected: ApprovalRejectReason | null;
}

/**
 * Mirror of the Swift approval store: issue, consume exactly once against
 * the identical binding, auto-reject on edit/navigation/background/cancel/
 * stop. Tier 3 never reaches this store — it is blocked before approval.
 */
export class ApprovalStore {
  private records = new Map<string, ApprovalRecord>();
  private counter = 0;

  issue(binding: ApprovalBinding, now: number): ApprovalRecord {
    const record: ApprovalRecord = {
      approvalId: `approval-${++this.counter}`,
      binding,
      issuedAt: now,
      expiresAt: now + APPROVAL_TTL_MS,
      used: false,
      rejected: null,
    };
    this.records.set(record.approvalId, record);
    return record;
  }

  /** Consume for dispatch; fails closed on any mismatch. */
  consume(approvalId: string, binding: ApprovalBinding, now: number): { ok: true } | { ok: false; reason: ApprovalRejectReason } {
    const record = this.records.get(approvalId);
    if (!record) return { ok: false, reason: 'unknown-approval' };
    if (record.rejected) return { ok: false, reason: record.rejected };
    if (record.used) return { ok: false, reason: 'already-used' };
    if (now > record.expiresAt) {
      record.rejected = 'expired';
      return { ok: false, reason: 'expired' };
    }
    if (!bindingsEqual(record.binding, binding)) {
      record.rejected = 'modified';
      return { ok: false, reason: 'modified' };
    }
    record.used = true;
    return { ok: true };
  }

  /** Auto-reject every live approval (edit/navigation/background/cancel/stop). */
  rejectAll(reason: ApprovalRejectReason): number {
    let n = 0;
    for (const record of this.records.values()) {
      if (!record.used && !record.rejected) {
        record.rejected = reason;
        n++;
      }
    }
    return n;
  }

  rejectForTask(taskId: string, reason: ApprovalRejectReason): number {
    let n = 0;
    for (const record of this.records.values()) {
      if (record.binding.taskId === taskId && !record.used && !record.rejected) {
        record.rejected = reason;
        n++;
      }
    }
    return n;
  }

  get(approvalId: string): ApprovalRecord | undefined {
    return this.records.get(approvalId);
  }
}

/**
 * Persistent native Pause/Stop state (mirror). Stop blocks new work and
 * revokes approvals; an action that may already have dispatched stays
 * UNKNOWN_OUTCOME in the ledger — Stop never rewrites it to cancelled.
 */
export class TaskControl {
  paused = false;
  stopped = false;
  constructor(private approvals: ApprovalStore) {}

  pause(): void {
    this.paused = true;
  }
  resume(): void {
    if (!this.stopped) this.paused = false;
  }
  stop(taskId: string): void {
    this.stopped = true;
    this.paused = false;
    this.approvals.rejectForTask(taskId, 'stopped');
  }
  /** Gate checked before proposing or dispatching any new work. */
  mayStartWork(): { ok: true } | { ok: false; reason: 'paused' | 'stopped' } {
    if (this.stopped) return { ok: false, reason: 'stopped' };
    if (this.paused) return { ok: false, reason: 'paused' };
    return { ok: true };
  }
}

/** Native kernel surface the hook calls (agentWebViewNative in the app). */
export interface NativePolicyKernel {
  classifyAndAuthorize(descriptor: PolicyActionDescriptor): Promise<{
    tier: PolicyTier;
    decision: 'allow' | 'deny' | 'needsOwner';
    approvalId?: string;
    reason: string;
  }>;
}

function effectForAct(action: AgentActKind, ref: AgentRef): PolicyEffectKind {
  if (action === 'submit') return 'submit';
  if (action === 'setValue') return ref.form?.autosaving ? 'submit' : 'typeLocal';
  if (action === 'toggle' || action === 'selectOption') return 'toggleReversible';
  if (action === 'reveal') return 'accordion';
  return 'unknown';
}

export function descriptorForAct(input: {
  actionId: string;
  taskId: string;
  action: AgentActKind;
  ref: AgentRef;
  observation: AgentWebViewObservation;
  payloadPreview?: string;
  recipient?: string;
}): PolicyActionDescriptor {
  const { ref, observation } = input;
  let crossOrigin = false;
  const destination = ref.form?.destination || ref.href || '';
  if (destination && observation.origin) {
    try {
      const url = new URL(destination, observation.href);
      crossOrigin = url.hostname !== observation.origin.host;
    } catch {
      crossOrigin = true;
    }
  }
  return {
    actionId: input.actionId,
    taskId: input.taskId,
    target: `${ref.refId}:${ref.role}:${ref.name}`,
    effect: effectForAct(input.action, ref),
    actKind: input.action,
    label: ref.name,
    origin: observation.origin ? `${observation.origin.scheme}://${observation.origin.host}` : observation.href,
    recipient: input.recipient,
    payloadPreview: input.payloadPreview,
    documentEpoch: observation.documentEpoch,
    routeRevision: observation.routeRevision,
    crossOrigin,
    autosaving: ref.form?.autosaving === true,
  };
}

/**
 * AgentPolicyHook wired to the native kernel (Swift authority). Tier 0/1
 * allow, Tier 2 goes through the native HITL sheet, Tier 3 is denied with
 * no override. Without a native kernel (tests, non-iOS) the mirror
 * classification still fails closed: Tier 2 needs the owner, Tier 3 denied.
 */
export function createPolicyHook(kernel?: NativePolicyKernel, control?: TaskControl): AgentPolicyHook {
  let counter = 0;
  return {
    async beforeAct({ action, ref, observation, workspace }): Promise<PolicyDecision> {
      if (control) {
        const gate = control.mayStartWork();
        if (!gate.ok) return { allow: false, denied: `Task ${gate.reason}; no new work.` };
      }
      const descriptor = descriptorForAct({
        actionId: `action-${++counter}`,
        taskId: workspace.taskId,
        action,
        ref,
        observation,
      });
      if (kernel) {
        const verdict = await kernel.classifyAndAuthorize(descriptor);
        if (verdict.decision === 'allow') {
          return { allow: true, allowAutosave: descriptor.autosaving === true, tier: verdict.tier, approvalId: verdict.approvalId, actionId: descriptor.actionId };
        }
        if (verdict.decision === 'needsOwner') return { allow: false, needsOwner: verdict.reason };
        return { allow: false, denied: verdict.reason };
      }
      const { tier, reason } = classifyAction(descriptor);
      if (tier <= 1) return { allow: true, tier, actionId: descriptor.actionId };
      if (tier === 2) return { allow: false, needsOwner: `Owner approval required (${reason}).` };
      return { allow: false, denied: `Blocked by policy (${reason}); no override.` };
    },
  };
}
