import type {
  AgentActKind,
  AgentRef,
  AgentVerifyCheck,
  AgentWebViewObservation,
} from '../agentWebViewContract';

/**
 * Post-condition deadlines (Checkpoint 2B). Every act names the evidence
 * that proves it and the deadline for that evidence; a generic mutation
 * or URL change alone is never proof for a consequential step.
 */
export const AGENT_DEADLINES_MS = {
  /** Simple click/toggle/select with an immediate visible effect. */
  simple: 2000,
  /** Drawer/modal: mounted + expanded + visible. */
  drawer: 3000,
  /** Controlled/autosaving input: value survives a rerender. */
  controlledInput: 3000,
  /** Search/dynamic: query accepted + results or a verified empty state. */
  search: 8000,
  /** Navigation: destination + page identity. */
  navigation: 20000,
} as const;

export type AgentDeadlineKind = keyof typeof AGENT_DEADLINES_MS;

export interface PostCondition {
  kind: AgentDeadlineKind;
  deadlineMs: number;
  /** Checks polled until one is satisfied (any-of). */
  checks: AgentVerifyCheck[];
  /** Human-readable evidence description for the summary role. */
  evidence: string;
  /** Navigation also requires the destination identity, checked in TS. */
  expectNavigation?: { fromHref: string };
}

function isSearchRef(ref: AgentRef): boolean {
  return (
    ref.role === 'searchbox' ||
    (ref.form?.name.toLowerCase().includes('search') ?? false) ||
    ref.name.toLowerCase().includes('search')
  );
}

function isDrawerRef(ref: AgentRef): boolean {
  return ref.state.expanded !== null || ref.role === 'tab' || ref.role === 'menuitem';
}

/**
 * Derives the post-condition for one act from the observed ref. The
 * planner may override with a more specific check; it may not weaken a
 * consequential step to "something changed".
 */
export function postConditionFor(
  action: AgentActKind,
  ref: AgentRef,
  observation: AgentWebViewObservation,
  options: { text?: string } = {},
): PostCondition {
  if (action === 'setValue' || action === 'selectOption') {
    const expected = action === 'setValue' ? (options.text ?? '') : undefined;
    if (isSearchRef(ref)) {
      return {
        kind: 'search',
        deadlineMs: AGENT_DEADLINES_MS.search,
        checks: [
          ...(expected !== undefined
            ? [{ kind: 'refValueEquals', refId: ref.refId, value: expected } as AgentVerifyCheck]
            : []),
          { kind: 'resultsPresent', minCount: 1 },
          { kind: 'emptyStatePresent' },
        ],
        evidence: 'query accepted and results (or a verified empty state) shown',
      };
    }
    return {
      kind: 'controlledInput',
      deadlineMs: AGENT_DEADLINES_MS.controlledInput,
      checks:
        expected !== undefined
          ? [{ kind: 'refValueEquals', refId: ref.refId, value: expected }]
          : [{ kind: 'refVisible', refId: ref.refId }],
      evidence: 'value survives rerender',
    };
  }
  if (action === 'toggle') {
    return {
      kind: 'simple',
      deadlineMs: AGENT_DEADLINES_MS.simple,
      checks: [{ kind: 'refChecked', refId: ref.refId, value: ref.state.checked ? 'false' : 'true' }],
      evidence: 'checked state flipped',
    };
  }
  if (action === 'submit' || (action === 'click' && ref.href)) {
    return {
      kind: 'navigation',
      deadlineMs: AGENT_DEADLINES_MS.navigation,
      checks: [{ kind: 'hrefChangedFrom', href: observation.href }],
      evidence: 'destination reached with a new page identity',
      expectNavigation: { fromHref: observation.href },
    };
  }
  if (action === 'click' && isDrawerRef(ref)) {
    return {
      kind: 'drawer',
      deadlineMs: AGENT_DEADLINES_MS.drawer,
      checks: [
        { kind: 'refExpanded', refId: ref.refId },
        { kind: 'anyVisible', role: 'dialog' },
        { kind: 'anyVisible', expanded: true },
      ],
      evidence: 'drawer/modal mounted, expanded and visible',
    };
  }
  return {
    kind: 'simple',
    deadlineMs: AGENT_DEADLINES_MS.simple,
    checks: [{ kind: 'anyVisible', role: ref.role, nameIncludes: ref.name || undefined }],
    evidence: 'control still present and visible after the step',
  };
}
