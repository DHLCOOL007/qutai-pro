/**
 * Checkpoint 3 action ledger (TypeScript mirror of the Swift SQLite WAL
 * ledger in `AgentLedger.swift`). Swift + SQLite is the durable authority
 * for ordinary tasks; this mirror carries the same state machine so crash
 * recovery and UNKNOWN_OUTCOME handling are unit-testable off-device.
 * Private tasks are memory-only on both sides: no ledger rows, no audit
 * rows, nothing persisted, nothing backed up.
 *
 * Seven states. DISPATCHING is write-ahead: the transition commits BEFORE
 * the action is dispatched, and a failed commit aborts the dispatch.
 * Startup reconciliation moves DISPATCHING/VERIFYING to UNKNOWN_OUTCOME
 * before any new work. UNKNOWN_OUTCOME is never auto-retried: only a
 * read-only receipt check or a fresh owner decision (with a duplicate
 * warning) may resolve it. CONFIRMED keeps machine-verified and
 * owner-attested apart. The audit trail is append-only. Recovery cards
 * carry a hash and a summary, never the raw sensitive payload. Backups
 * never replay actions and never reinstate approvals.
 */

export type LedgerState =
  | 'PENDING_APPROVAL'
  | 'DISPATCHING'
  | 'VERIFYING'
  | 'CONFIRMED'
  | 'UNKNOWN_OUTCOME'
  | 'FAILED'
  | 'CANCELLED';

export type AuditKind =
  | 'proposed'
  | 'policy_checked'
  | 'authorized'
  | 'dispatched'
  | 'reconciling'
  | 'owner_resolved';

export type ConfirmationKind = 'machine' | 'ownerAttested';

export interface LedgerAction {
  actionId: string;
  taskId: string;
  tier: 0 | 1 | 2 | 3;
  state: LedgerState;
  /** Non-sensitive summary for the timeline/recovery card. */
  summary: string;
  origin: string;
  recipient: string;
  /** Hash of the exact payload; the raw payload is never persisted. */
  payloadHash: string;
  confirmation: ConfirmationKind | null;
  createdAt: number;
  updatedAt: number;
}

export interface AuditEntry {
  seq: number;
  actionId: string;
  kind: AuditKind;
  at: number;
  detail: string;
}

const TRANSITIONS: Record<LedgerState, readonly LedgerState[]> = {
  PENDING_APPROVAL: ['DISPATCHING', 'CANCELLED', 'FAILED'],
  DISPATCHING: ['VERIFYING', 'UNKNOWN_OUTCOME', 'FAILED'],
  VERIFYING: ['CONFIRMED', 'UNKNOWN_OUTCOME', 'FAILED'],
  CONFIRMED: [],
  UNKNOWN_OUTCOME: ['CONFIRMED', 'FAILED', 'CANCELLED'],
  FAILED: [],
  CANCELLED: [],
};

export class LedgerTransitionError extends Error {
  readonly code = 'ERR_LEDGER_TRANSITION';
  constructor(from: LedgerState, to: LedgerState) {
    super(`Ledger transition ${from} -> ${to} is not allowed`);
    this.name = 'LedgerTransitionError';
  }
}

export class LedgerCommitError extends Error {
  readonly code = 'ERR_LEDGER_COMMIT';
  constructor(message = 'Ledger write-ahead commit failed; dispatch aborted') {
    super(message);
    this.name = 'LedgerCommitError';
  }
}

/**
 * Persistence seam. The Swift side is SQLite in WAL mode; tests use an
 * in-memory WAL (append-only log lines) and simulate a crash by dropping
 * the in-memory index and replaying the log.
 */
export interface LedgerStore {
  /** Append one durable record; throw to simulate a failed commit. */
  append(record: string): void;
  readAll(): string[];
}

export class MemoryWalStore implements LedgerStore {
  lines: string[] = [];
  failNextAppend = false;
  append(record: string): void {
    if (this.failNextAppend) {
      this.failNextAppend = false;
      throw new LedgerCommitError();
    }
    this.lines.push(record);
  }
  readAll(): string[] {
    return [...this.lines];
  }
}

interface WalRecord {
  type: 'action' | 'audit';
  action?: LedgerAction;
  audit?: AuditEntry;
}

export class ActionLedger {
  private actions = new Map<string, LedgerAction>();
  private audit: AuditEntry[] = [];
  private seq = 0;
  readonly privateMode: boolean;

  /**
   * Ordinary tasks pass a durable store; private tasks pass none and the
   * ledger is memory-only (every write stays in this object, `persisted`
   * stays false, export/backup return nothing).
   */
  constructor(
    private store: LedgerStore | null,
    options: { privateMode: boolean; now?: () => number } = { privateMode: false },
  ) {
    this.privateMode = options.privateMode;
    if (this.privateMode && store) {
      throw new Error('Private tasks are memory-only: no ledger store may be attached');
    }
    this.nowFn = options.now ?? (() => Date.now());
  }
  private nowFn: () => number;

  get persisted(): boolean {
    return this.store !== null;
  }

  private commit(record: WalRecord): void {
    if (!this.store) return; // private: memory-only by construction
    this.store.append(JSON.stringify(record)); // may throw LedgerCommitError
  }

  private appendAudit(actionId: string, kind: AuditKind, detail: string): void {
    const entry: AuditEntry = { seq: ++this.seq, actionId, kind, at: this.nowFn(), detail };
    this.commit({ type: 'audit', audit: entry });
    this.audit.push(entry);
  }

  propose(input: Omit<LedgerAction, 'state' | 'confirmation' | 'createdAt' | 'updatedAt'>): LedgerAction {
    const at = this.nowFn();
    const action: LedgerAction = {
      ...input, state: 'PENDING_APPROVAL', confirmation: null, createdAt: at, updatedAt: at,
    };
    this.commit({ type: 'action', action });
    this.actions.set(action.actionId, action);
    this.appendAudit(action.actionId, 'proposed', action.summary);
    return action;
  }

  policyChecked(actionId: string, detail: string): void {
    this.mustGet(actionId);
    this.appendAudit(actionId, 'policy_checked', detail);
  }

  authorized(actionId: string, detail: string): void {
    this.mustGet(actionId);
    this.appendAudit(actionId, 'authorized', detail);
  }

  private transition(actionId: string, to: LedgerState): LedgerAction {
    const action = this.mustGet(actionId);
    if (!TRANSITIONS[action.state].includes(to)) throw new LedgerTransitionError(action.state, to);
    const next: LedgerAction = { ...action, state: to, updatedAt: this.nowFn() };
    // Write-ahead: durable commit first; only then does memory move. A
    // failed commit leaves the previous state authoritative.
    this.commit({ type: 'action', action: next });
    this.actions.set(actionId, next);
    return next;
  }

  /**
   * Write-ahead dispatch gate: commits DISPATCHING before the caller may
   * dispatch. If the commit throws, the caller must not dispatch.
   */
  beginDispatch(actionId: string): LedgerAction {
    const action = this.transition(actionId, 'DISPATCHING');
    this.appendAudit(actionId, 'dispatched', 'write-ahead commit before dispatch');
    return action;
  }

  beginVerify(actionId: string): LedgerAction {
    return this.transition(actionId, 'VERIFYING');
  }

  confirm(actionId: string, kind: ConfirmationKind): LedgerAction {
    const action = this.mustGet(actionId);
    if (!TRANSITIONS[action.state].includes('CONFIRMED')) {
      throw new LedgerTransitionError(action.state, 'CONFIRMED');
    }
    const next: LedgerAction = {
      ...action, state: 'CONFIRMED', confirmation: kind, updatedAt: this.nowFn(),
    };
    this.commit({ type: 'action', action: next });
    this.actions.set(actionId, next);
    return next;
  }

  fail(actionId: string): LedgerAction {
    return this.transition(actionId, 'FAILED');
  }

  cancel(actionId: string): LedgerAction {
    return this.transition(actionId, 'CANCELLED');
  }

  markUnknown(actionId: string): LedgerAction {
    return this.transition(actionId, 'UNKNOWN_OUTCOME');
  }

  /**
   * Startup reconciliation, before any new work: anything left in
   * DISPATCHING/VERIFYING may or may not have taken effect, so it becomes
   * UNKNOWN_OUTCOME. Never auto-retried.
   */
  reconcileOnStartup(): LedgerAction[] {
    const moved: LedgerAction[] = [];
    for (const action of [...this.actions.values()]) {
      if (action.state === 'DISPATCHING' || action.state === 'VERIFYING') {
        moved.push(this.transition(action.actionId, 'UNKNOWN_OUTCOME'));
        this.appendAudit(action.actionId, 'reconciling', 'startup: dispatched outcome unknown');
      }
    }
    return moved;
  }

  /**
   * Resolve UNKNOWN_OUTCOME. Only two routes: a read-only receipt check
   * (machine confirmation) or a fresh owner decision. The owner route
   * requires the duplicate warning to have been shown — repeating the
   * action could duplicate an effect that already happened.
   */
  resolveUnknown(
    actionId: string,
    resolution:
      | { route: 'receiptCheck'; found: boolean }
      | { route: 'ownerDecision'; outcome: 'confirmed' | 'failed' | 'cancelled'; duplicateWarningShown: boolean },
  ): LedgerAction {
    const action = this.mustGet(actionId);
    if (action.state !== 'UNKNOWN_OUTCOME') throw new LedgerTransitionError(action.state, 'CONFIRMED');
    if (resolution.route === 'receiptCheck') {
      const next = resolution.found ? this.confirm(actionId, 'machine') : this.fail(actionId);
      this.appendAudit(actionId, 'owner_resolved', `receipt-check:${resolution.found ? 'found' : 'absent'}`);
      return next;
    }
    if (!resolution.duplicateWarningShown) {
      throw new Error('Owner resolution of UNKNOWN_OUTCOME requires the duplicate warning');
    }
    const next =
      resolution.outcome === 'confirmed'
        ? this.confirm(actionId, 'ownerAttested')
        : resolution.outcome === 'failed'
          ? this.fail(actionId)
          : this.cancel(actionId);
    this.appendAudit(actionId, 'owner_resolved', `owner:${resolution.outcome}`);
    return next;
  }

  /** Recovery card data: summary + hash only, never the raw payload. */
  recoveryCard(actionId: string): { summary: string; origin: string; recipient: string; payloadHash: string; state: LedgerState; duplicateWarning: true } {
    const action = this.mustGet(actionId);
    return {
      summary: action.summary,
      origin: action.origin,
      recipient: action.recipient,
      payloadHash: action.payloadHash,
      state: action.state,
      duplicateWarning: true,
    };
  }

  /**
   * Backup/export view. Approvals are never exported and actions are
   * exported as history only — a restore must not replay them or reinstate
   * any approval. Private ledgers export nothing.
   */
  exportForBackup(): { actions: LedgerAction[]; audit: AuditEntry[] } {
    if (this.privateMode) return { actions: [], audit: [] };
    return { actions: [...this.actions.values()], audit: [...this.audit] };
  }

  get(actionId: string): LedgerAction | undefined {
    return this.actions.get(actionId);
  }
  all(): LedgerAction[] {
    return [...this.actions.values()];
  }
  auditTrail(): readonly AuditEntry[] {
    return this.audit;
  }

  private mustGet(actionId: string): LedgerAction {
    const action = this.actions.get(actionId);
    if (!action) throw new Error(`Unknown ledger action ${actionId}`);
    return action;
  }

  /**
   * Rebuild from the WAL after a crash (last record per action wins; audit
   * is append-only), then reconcile. This is the crash-recovery path the
   * Swift side runs against SQLite WAL on launch.
   */
  static recover(store: LedgerStore, options: { now?: () => number } = {}): ActionLedger {
    const ledger = new ActionLedger(store, { privateMode: false, now: options.now });
    for (const line of store.readAll()) {
      const record = JSON.parse(line) as WalRecord;
      if (record.type === 'action' && record.action) ledger.actions.set(record.action.actionId, record.action);
      if (record.type === 'audit' && record.audit) {
        ledger.audit.push(record.audit);
        ledger.seq = Math.max(ledger.seq, record.audit.seq);
      }
    }
    ledger.reconcileOnStartup();
    return ledger;
  }
}
