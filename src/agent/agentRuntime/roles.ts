import type {
  AgentActKind,
  AgentActRequest,
  AgentExtractRequest,
  AgentExtractResult,
  AgentRef,
  AgentRuntimeResult,
  AgentVerifyCheck,
  AgentVerifyResult,
  AgentWebViewObservation,
  AgentWebViewSessionState,
} from '../agentWebViewContract';
import { postConditionFor, type PostCondition } from './deadlines';
import type { TaskWorkspace } from './workspace';

/**
 * The five roles of the Agent Tab runtime (Checkpoint 2B): Planner,
 * Executor, Verifier, Recovery, Summary. They are separate objects with
 * separate inputs so Checkpoint 3 can insert policy tiers, approvals and
 * the AI transport at named seams without rewriting the loop:
 *
 * - `AgentPolicyHook.beforeAct` — where tier checks / approval / ledger
 *   entries must insert (called before every act, may veto or demand an
 *   owner decision; the executor never acts around a veto).
 * - `PlannerTransport` — where the src/ai transport plugs in for
 *   AI-planned steps. LOCAL_ONLY extraction never touches it.
 * - `AgentSessionDriver` — the native session surface (agentWebViewNative
 *   in the app, a fake in tests).
 */

export interface AgentSessionDriver {
  getState(sessionId: string): Promise<AgentWebViewSessionState>;
  observe(sessionId: string): Promise<AgentWebViewObservation>;
  act(sessionId: string, request: AgentActRequest): Promise<AgentRuntimeResult>;
  extract(sessionId: string, request: AgentExtractRequest): Promise<AgentExtractResult>;
  verify(sessionId: string, check: AgentVerifyCheck): Promise<AgentVerifyResult>;
}

export type PolicyDecision =
  | { allow: true; allowAutosave?: boolean; tier?: 0 | 1 | 2 | 3; approvalId?: string; actionId?: string }
  | { allow: false; needsOwner: string }
  | { allow: false; denied: string };

/**
 * Checkpoint 3: `createPolicyHook` (policy.ts) wires this hook to the
 * native Swift policy kernel (authority); the 2B default below remains
 * only as a fail-closed fallback for contexts without the kernel.
 */
export interface AgentPolicyHook {
  beforeAct(input: {
    action: AgentActKind;
    ref: AgentRef;
    observation: AgentWebViewObservation;
    workspace: TaskWorkspace;
  }): Promise<PolicyDecision>;
}

export const defaultPolicyHook: AgentPolicyHook = {
  async beforeAct({ action, ref }) {
    if (action === 'setValue' && ref.form?.autosaving) {
      return { allow: false, needsOwner: 'This form saves as you type; approve typing into it.' };
    }
    return { allow: true };
  },
};

export interface PlannedStep {
  id: string;
  title: string;
  action: AgentActKind;
  refId: string;
  text?: string;
  value?: string;
  /** Planner-supplied post-condition; defaults are derived otherwise. */
  postCondition?: PostCondition;
}

/**
 * Checkpoint 3 transport seam: an AI planner receives the goal, owner
 * preferences and the Level A tree (untrusted page data labelled as
 * such) and returns steps. 2B ships the deterministic local planner
 * only; no AI call happens in this checkpoint's extraction path.
 */
export interface PlannerTransport {
  plan(input: {
    goal: string;
    ownerPreferences: Record<string, string>;
    observation: AgentWebViewObservation;
    untrustedPageText: readonly string[];
  }): Promise<PlannedStep[]>;
}

export class Planner {
  constructor(private transport?: PlannerTransport) {}

  /** Deterministic local plan for a named control (no AI). */
  planLocal(observation: AgentWebViewObservation, nameIncludes: string, action: AgentActKind = 'click'): PlannedStep[] {
    const ref = observation.refs.find(
      (r) => r.name.toLowerCase().includes(nameIncludes.toLowerCase()) && !r.state.disabled,
    );
    if (!ref) return [];
    return [{ id: `step-${ref.refId}`, title: `${action} “${ref.name}”`, action, refId: ref.refId }];
  }

  async plan(workspace: TaskWorkspace, observation: AgentWebViewObservation): Promise<PlannedStep[]> {
    if (!this.transport) return [];
    return this.transport.plan({
      goal: workspace.goal,
      ownerPreferences: workspace.ownerPreferences(),
      observation,
      untrustedPageText: workspace.untrustedPageText(),
    });
  }
}

export interface VerifyOutcome {
  satisfied: boolean;
  evidence: string;
  detail?: string;
  /** Generation moved during verification: caller must re-observe. */
  generationChanged: boolean;
}

export class Verifier {
  constructor(
    private driver: AgentSessionDriver,
    private sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    private now: () => number = () => Date.now(),
  ) {}

  /**
   * Polls the post-condition checks until one is satisfied or the
   * deadline passes. The session generation is re-read each poll: if it
   * moved for a reason other than the expected navigation, verification
   * stops and reports generationChanged instead of believing stale refs.
   */
  async verify(
    sessionId: string,
    post: PostCondition,
    startedGeneration: number,
  ): Promise<VerifyOutcome> {
    const deadline = this.now() + post.deadlineMs;
    let lastDetail: string | undefined;
    for (;;) {
      const state = await this.driver.getState(sessionId);
      const navigated = post.expectNavigation !== undefined && state.url !== null &&
        state.url !== post.expectNavigation.fromHref && !state.isSuspendedForNavigation;
      if (state.activeGeneration !== startedGeneration && !post.expectNavigation) {
        return { satisfied: false, evidence: post.evidence, detail: 'generation changed', generationChanged: true };
      }
      if (post.expectNavigation) {
        // Navigation proof is destination + page identity: a committed
        // document at a new URL, no longer suspended. URL alone while
        // still loading is not proof.
        if (navigated && state.origin !== null) {
          return { satisfied: true, evidence: post.evidence, detail: state.url ?? undefined, generationChanged: true };
        }
      } else {
        for (const check of post.checks) {
          const result = await this.driver.verify(sessionId, check);
          lastDetail = result.detail ?? lastDetail;
          if (result.ok && result.satisfied) {
            return { satisfied: true, evidence: post.evidence, detail: result.detail, generationChanged: false };
          }
        }
      }
      if (this.now() >= deadline) {
        return { satisfied: false, evidence: post.evidence, detail: lastDetail ?? 'deadline', generationChanged: false };
      }
      await this.sleep(Math.min(150, Math.max(10, deadline - this.now())));
    }
  }
}

export type RecoveryAction =
  | { kind: 'reobserve'; reason: string }
  | { kind: 'revealThenRetry'; reason: string }
  | { kind: 'needsOwner'; reason: string }
  | { kind: 'giveUp'; reason: string };

export class Recovery {
  /** Maps a structured failure code to the next move. Bounded by the
   * executor's attempt budget; never substitutes a target. */
  decide(code: string | undefined, attempt: number): RecoveryAction {
    switch (code) {
      case 'ERR_STALE_EPOCH':
      case 'ERR_STALE_OBSERVATION':
      case 'ERR_NODE_DETACHED':
      case 'ERR_UNRESOLVED_TARGET':
        return attempt < 2
          ? { kind: 'reobserve', reason: code }
          : { kind: 'giveUp', reason: code };
      case 'ERR_OCCLUDED':
        return attempt < 1
          ? { kind: 'revealThenRetry', reason: code }
          : { kind: 'needsOwner', reason: 'The control is covered; take over manually.' };
      case 'ERR_OPAQUE_SURFACE':
        return { kind: 'needsOwner', reason: 'Canvas, closed shadow or cross-origin frame: manual handoff.' };
      case 'ERR_AUTOSAVE_GATE':
        return { kind: 'needsOwner', reason: 'Autosaving form needs owner approval before typing.' };
      case 'ERR_DISABLED':
        return { kind: 'giveUp', reason: code };
      default:
        return { kind: 'giveUp', reason: code ?? 'unknown failure' };
    }
  }
}

export interface StepOutcome {
  step: PlannedStep;
  status: 'verified' | 'failed' | 'needsOwner';
  evidence?: string;
  failureCode?: string;
}

export class Executor {
  constructor(
    private driver: AgentSessionDriver,
    private verifier: Verifier,
    private recovery: Recovery,
    private policy: AgentPolicyHook = defaultPolicyHook,
  ) {}

  /**
   * Runs one planned step: policy hook first (Checkpoint 3 tiers insert
   * there), then the atomic act, then post-condition verification with
   * its deadline. Recovery is bounded and explicit.
   */
  async runStep(
    sessionId: string,
    workspace: TaskWorkspace,
    observation: AgentWebViewObservation,
    step: PlannedStep,
  ): Promise<{ outcome: StepOutcome; observation: AgentWebViewObservation }> {
    let current = observation;
    for (let attempt = 0; attempt < 3; attempt++) {
      const ref = current.refs.find((r) => r.refId === step.refId);
      if (!ref) {
        return {
          outcome: { step, status: 'failed', failureCode: 'ERR_UNRESOLVED_TARGET' },
          observation: current,
        };
      }
      const decision = await this.policy.beforeAct({
        action: step.action,
        ref,
        observation: current,
        workspace,
      });
      if (!decision.allow) {
        const reason = 'needsOwner' in decision ? decision.needsOwner : decision.denied;
        workspace.addOwnerAction({ id: `owner-${step.id}`, kind: 'decision', summary: reason });
        return { outcome: { step, status: 'needsOwner', evidence: reason }, observation: current };
      }
      const post = step.postCondition ?? postConditionFor(step.action, ref, current, { text: step.text });
      const result = await this.driver.act(sessionId, {
        observationId: current.observationId ?? '',
        refId: ref.refId,
        kind: step.action,
        text: step.text,
        value: step.value,
        expectedRole: ref.role,
        expectedName: ref.name,
        expectedFormDestination: ref.form?.destination ?? null,
        allowAutosave: decision.allowAutosave === true,
      });
      if (!result.ok) {
        const recovery = this.recovery.decide(result.code, attempt);
        if (recovery.kind === 'reobserve') {
          current = await this.driver.observe(sessionId);
          workspace.noteObservation(current.observationId ?? '', current.href, current.refs.length);
          // Re-find the same control by role+name in the fresh tree; if
          // it is gone, the step fails rather than substituting.
          const fresh = current.refs.find((r) => r.role === ref.role && r.name === ref.name);
          if (!fresh) {
            return { outcome: { step, status: 'failed', failureCode: result.code }, observation: current };
          }
          step = { ...step, refId: fresh.refId };
          continue;
        }
        if (recovery.kind === 'revealThenRetry') {
          await this.driver.act(sessionId, {
            observationId: current.observationId ?? '',
            refId: ref.refId,
            kind: 'reveal',
            expectedRole: ref.role,
            expectedName: ref.name,
          });
          continue;
        }
        if (recovery.kind === 'needsOwner') {
          workspace.addOwnerAction({
            id: `owner-${step.id}`,
            kind: result.code === 'ERR_OPAQUE_SURFACE' ? 'manualHandoff' : 'decision',
            summary: recovery.reason,
          });
          return { outcome: { step, status: 'needsOwner', failureCode: result.code }, observation: current };
        }
        return { outcome: { step, status: 'failed', failureCode: result.code }, observation: current };
      }
      const verified = await this.verifier.verify(sessionId, post, current.activeGeneration);
      if (verified.satisfied) {
        workspace.recordEvidence({
          stepId: step.id,
          summary: `${step.title}: ${verified.evidence}`,
          at: new Date().toISOString(),
          href: verified.detail ?? current.href,
        });
        return {
          outcome: { step, status: 'verified', evidence: verified.evidence },
          observation: current,
        };
      }
      if (verified.generationChanged) {
        current = await this.driver.observe(sessionId);
        workspace.noteObservation(current.observationId ?? '', current.href, current.refs.length);
        return {
          outcome: { step, status: 'failed', failureCode: 'ERR_STALE_OBSERVATION' },
          observation: current,
        };
      }
      return {
        outcome: { step, status: 'failed', failureCode: 'ERR_POSTCONDITION', evidence: verified.detail },
        observation: current,
      };
    }
    return { outcome: { step, status: 'failed', failureCode: 'ERR_ATTEMPTS_EXHAUSTED' }, observation: current };
  }
}

export interface AgentSummary {
  completed: { stepId: string; title: string; evidence: string }[];
  unresolved: { stepId: string; title: string; failureCode?: string }[];
  ownerActions: { id: string; summary: string }[];
}

export class Summary {
  /** Completion is linked to verified evidence; unresolved steps and
   * owner actions are reported separately, never merged into "done". */
  summarise(workspace: TaskWorkspace, outcomes: StepOutcome[]): AgentSummary {
    return {
      completed: outcomes
        .filter((o) => o.status === 'verified')
        .map((o) => ({ stepId: o.step.id, title: o.step.title, evidence: o.evidence ?? '' })),
      unresolved: outcomes
        .filter((o) => o.status === 'failed')
        .map((o) => ({ stepId: o.step.id, title: o.step.title, failureCode: o.failureCode })),
      ownerActions: workspace.pendingOwnerActions().map((a) => ({ id: a.id, summary: a.summary })),
    };
  }
}
