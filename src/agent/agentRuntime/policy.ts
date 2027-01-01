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

/** FNV-1a 64-bit, hex. Mirrored in Swift; binds an approval to exact bytes. */
export function payloadHash(preview: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < preview.length; i++) {
    hash ^= BigInt(preview.charCodeAt(i) & 0xff);
    hash = (hash * prime) & mask;
    hash ^= BigInt((preview.charCodeAt(i) >> 8) & 0xff);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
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
