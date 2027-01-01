import {
  isAgentWebUrl,
  type AgentWebViewEvent,
  type AgentWebViewSessionState,
} from '../agentWebViewContract';
import {
  actOnAgentRef,
  createAgentSession,
  destroyAgentSession,
  extractAgentPage,
  getAgentSessionState,
  isAgentWebViewAvailable,
  pressAgentKey,
  requestAgentObservation,
  resumeAgentSession,
  scrollAgentPage,
  signalAgentLifecycle,
  stopAgentSessionLoading,
  subscribeAgentWebViewEvents,
  suspendAgentSession,
  verifyAgentPostCondition,
} from '../agentWebViewNative';
import type { AgentSessionDriver } from './roles';
import { TaskWorkspace } from './workspace';

/**
 * "Run Agent on This Page" handoff (Checkpoint 2B): an ordinary tab
 * hands its URL (and private/normal nature) to a dedicated foreground
 * Agent Tab with its own Swift session. The ordinary tab is untouched —
 * only its URL/title/incognito flag are read. One active agent task at
 * a time; starting a second requires finishing or closing the first.
 *
 * Proposal events (new window, external link, download, permission) are
 * surfaced as owner decisions in the workspace; nothing is opened,
 * downloaded or granted by the runtime.
 */

export interface AgentTabSource {
  tabId: string;
  url: string;
  title: string;
  incognito: boolean;
}

export interface AgentTask {
  taskId: string;
  agentTabId: string;
  sessionId: string;
  workspace: TaskWorkspace;
  source: AgentTabSource;
  state: AgentWebViewSessionState;
}

let activeTask: AgentTask | null = null;
let taskCounter = 0;

export function currentAgentTask(): AgentTask | null {
  return activeTask;
}

export function agentTabAvailable(): boolean {
  return isAgentWebViewAvailable();
}

export const nativeDriver: AgentSessionDriver = {
  getState: getAgentSessionState,
  observe: requestAgentObservation,
  act: actOnAgentRef,
  extract: extractAgentPage,
  verify: verifyAgentPostCondition,
};

export { pressAgentKey, scrollAgentPage };

const PROPOSAL_KINDS = new Set([
  'newWindowProposed',
  'externalLinkProposed',
  'downloadProposed',
  'permissionRequested',
]);

export function proposalToOwnerAction(event: AgentWebViewEvent): {
  id: string;
  kind: 'proposal';
  summary: string;
  proposalUrl?: string;
} | null {
  if (!PROPOSAL_KINDS.has(event.kind)) return null;
  const summary =
    event.kind === 'permissionRequested'
      ? `Page asked for permission: ${event.permission ?? 'unknown'}`
      : `Page proposed: ${event.proposalUrl ?? event.kind}`;
  return {
    id: `proposal-${event.activeGeneration}-${event.kind}`,
    kind: 'proposal',
    summary,
    proposalUrl: event.proposalUrl,
  };
}

export async function runAgentOnThisPage(
  source: AgentTabSource,
  goal: string,
  onEvent?: (event: AgentWebViewEvent) => void,
): Promise<{ task: AgentTask; unsubscribe: () => void }> {
  if (!isAgentWebViewAvailable()) {
    throw new Error('The dedicated agent web view is not available in this build');
  }
  if (!isAgentWebUrl(source.url)) {
    throw new Error('Only http(s) pages can be handed to the Agent Tab');
  }
  if (activeTask) {
    throw new Error('An agent task is already active; close it before starting another');
  }
  taskCounter += 1;
  const taskId = `agent-task-${Date.now().toString(36)}-${taskCounter}`;
  const agentTabId = `agent-tab-${taskCounter}`;
  const workspace = new TaskWorkspace(taskId, { privateMode: source.incognito });
  workspace.setGoal(goal);
  const state = await createAgentSession({
    taskId,
    tabId: agentTabId,
    // Private source tab: in-memory store, memory-only workspace,
    // local observation/extraction only. Normal tab: shared cookies so
    // the owner stays signed in where they signed in.
    dataStore: source.incognito ? 'nonPersistent' : 'default',
    initialUrl: source.url,
  });
  const task: AgentTask = { taskId, agentTabId, sessionId: state.sessionId, workspace, source, state };
  activeTask = task;
  const subscription = subscribeAgentWebViewEvents((event) => {
    if (event.sessionId !== task.sessionId) return;
    task.state = event;
    const proposal = proposalToOwnerAction(event);
    if (proposal) workspace.addOwnerAction(proposal);
    onEvent?.(event);
  });
  return { task, unsubscribe: () => subscription.remove() };
}

export async function closeAgentTask(task: AgentTask): Promise<void> {
  try {
    await stopAgentSessionLoading(task.sessionId).catch(() => undefined);
    await destroyAgentSession(task.sessionId);
  } finally {
    task.workspace.destroy();
    if (activeTask === task) activeTask = null;
  }
}

/** Tab visibility signals: hiding pauses; showing never auto-resumes. */
export async function agentTabHidden(task: AgentTask): Promise<void> {
  await signalAgentLifecycle(task.sessionId, 'tabHidden').catch(() => undefined);
}

export async function agentTabVisible(task: AgentTask): Promise<AgentWebViewSessionState> {
  return signalAgentLifecycle(task.sessionId, 'tabVisible');
}

/** Owner resume after a pause; a fresh observation is still required. */
export async function resumeAgentTask(task: AgentTask): Promise<AgentWebViewSessionState> {
  return resumeAgentSession(task.sessionId);
}

export async function suspendAgentTask(task: AgentTask): Promise<AgentWebViewSessionState> {
  return suspendAgentSession(task.sessionId, 'ownerSuspended');
}
