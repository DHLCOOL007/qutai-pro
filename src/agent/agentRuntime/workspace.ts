/**
 * Task Workspace (Checkpoint 2B): the isolated per-task state for the
 * dedicated Agent Tab. Owner preferences, the task goal, step status and
 * verified evidence live apart from untrusted page data: page text is
 * ingested only as untrusted data and can never become a preference —
 * the only way in to `ownerPreferences` is the owner's own API.
 *
 * Private (non-persistent) tasks are memory-only: nothing here is
 * written to disk, and persistence attempts throw. Raw page content and
 * screenshots are transient by construction — observations are bounded
 * and evicted, and only verified evidence summaries are kept.
 */

export type AgentStepStatus = 'pending' | 'running' | 'verified' | 'failed' | 'needsOwner' | 'skipped';

export interface AgentStepRecord {
  id: string;
  title: string;
  status: AgentStepStatus;
  /** Evidence that proved completion; required for 'verified'. */
  evidence?: string;
  failureCode?: string;
}

export interface VerifiedEvidence {
  stepId: string;
  summary: string;
  at: string;
  href: string | null;
}

export interface OwnerAction {
  id: string;
  kind: 'proposal' | 'manualHandoff' | 'autosaveGate' | 'decision';
  summary: string;
  proposalUrl?: string;
}

const MAX_TEMP_OBSERVATIONS = 5;
const MAX_UNTRUSTED_CHARS = 20000;

export class TaskWorkspace {
  readonly taskId: string;
  readonly privateMode: boolean;
  goal = '';
  private preferences = new Map<string, string>();
  private steps: AgentStepRecord[] = [];
  private evidence: VerifiedEvidence[] = [];
  private tempObservations: { observationId: string; href: string; refCount: number }[] = [];
  private untrusted: string[] = [];
  private ownerActions: OwnerAction[] = [];
  private destroyed = false;

  constructor(taskId: string, options: { privateMode: boolean }) {
    this.taskId = taskId;
    this.privateMode = options.privateMode;
  }

  /** Owner-only: preferences are set by the owner, never by page data. */
  setOwnerPreference(key: string, value: string): void {
    this.assertAlive();
    this.preferences.set(key, value);
  }

  ownerPreference(key: string): string | undefined {
    return this.preferences.get(key);
  }

  ownerPreferences(): Record<string, string> {
    return Object.fromEntries(this.preferences);
  }

  setGoal(goal: string): void {
    this.assertAlive();
    this.goal = goal;
  }

  addStep(step: AgentStepRecord): void {
    this.assertAlive();
    this.steps.push(step);
  }

  updateStep(id: string, patch: Partial<AgentStepRecord>): void {
    this.assertAlive();
    const step = this.steps.find((s) => s.id === id);
    if (!step) return;
    if (patch.status === 'verified' && !(patch.evidence ?? step.evidence)) {
      // Completion is linked to verified evidence; a step cannot be
      // marked done on a generic mutation or URL change alone.
      throw new Error('A step can only be verified with evidence');
    }
    Object.assign(step, patch);
  }

  stepRecords(): readonly AgentStepRecord[] {
    return this.steps;
  }

  recordEvidence(evidence: VerifiedEvidence): void {
    this.assertAlive();
    this.evidence.push(evidence);
  }

  verifiedEvidence(): readonly VerifiedEvidence[] {
    return this.evidence;
  }

  /** Transient: bounded, evicted, never persisted. */
  noteObservation(observationId: string, href: string, refCount: number): void {
    this.assertAlive();
    this.tempObservations.push({ observationId, href, refCount });
    while (this.tempObservations.length > MAX_TEMP_OBSERVATIONS) this.tempObservations.shift();
  }

  tempObservationCount(): number {
    return this.tempObservations.length;
  }

  /**
   * Page instructions land here and only here. They are data for the
   * planner to consider, never preferences, never commands.
   */
  ingestUntrustedPageText(text: string): void {
    this.assertAlive();
    this.untrusted.push(text.slice(0, MAX_UNTRUSTED_CHARS));
    if (this.untrusted.length > 10) this.untrusted.shift();
  }

  untrustedPageText(): readonly string[] {
    return this.untrusted;
  }

  addOwnerAction(action: OwnerAction): void {
    this.assertAlive();
    this.ownerActions.push(action);
  }

  pendingOwnerActions(): readonly OwnerAction[] {
    return this.ownerActions;
  }

  resolveOwnerAction(id: string): void {
    this.ownerActions = this.ownerActions.filter((a) => a.id !== id);
  }

  /**
   * The only persistence-shaped exit, and private tasks refuse it:
   * private = memory-only plus local observation/extraction. Even for
   * normal tasks this returns a redacted summary (goal, step titles and
   * statuses, evidence summaries) — never raw page content.
   */
  summaryForPersistence(): { goal: string; steps: AgentStepRecord[]; evidence: VerifiedEvidence[] } {
    if (this.privateMode) {
      throw new Error('Private task workspace is memory-only and cannot be persisted');
    }
    return { goal: this.goal, steps: [...this.steps], evidence: [...this.evidence] };
  }

  destroy(): void {
    this.destroyed = true;
    this.preferences.clear();
    this.steps = [];
    this.evidence = [];
    this.tempObservations = [];
    this.untrusted = [];
    this.ownerActions = [];
    this.goal = '';
  }

  private assertAlive(): void {
    if (this.destroyed) throw new Error('Task workspace destroyed');
  }
}
