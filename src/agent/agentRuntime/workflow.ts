import { applyFilters, toCsv, type ExtractedTable, type ExtractionFilters } from './extraction';
import { classifyAction, type PolicyActionDescriptor } from './policy';

/**
 * Checkpoint 4 declarative workflow runner: data only, never code.
 *
 * A workflow is a JSON document with a closed step vocabulary
 * (observe / act / extractTable / filter / verify / exportCsv / wait).
 * There are no expressions, no templating, no recursion, no URLs, no
 * endpoints, no credentials and no permission fields: the strict
 * validator rejects unknown keys at every level, so an imported
 * workflow cannot expand what the agent may do or add a credential
 * destination. Bounds: file <= 64 KiB, JSON depth <= 12, steps <= 20 by
 * default and <= 50 with an explicit limit, wall time <= 180 s.
 * `submit` is not in the vocabulary: a workflow can never send, publish
 * or pay; Tier 2/3 classification at run time stops the run for the
 * owner (Tier 2) or blocks it outright (Tier 3).
 *
 * Local versioning: versions are staged, previewed (a diff summary the
 * owner reads) and only then activated; rollback is one tap to the
 * previous active version. Nothing here touches the network or an AI
 * provider — the flagship demo runs with zero AI calls.
 */

export const WORKFLOW_SCHEMA_VERSION = 1;
export const WORKFLOW_MAX_BYTES = 65_536;
export const WORKFLOW_MAX_DEPTH = 12;
export const WORKFLOW_DEFAULT_MAX_STEPS = 20;
export const WORKFLOW_HARD_MAX_STEPS = 50;
export const WORKFLOW_MAX_TIME_MS = 180_000;
export const WORKFLOW_MAX_VERSIONS = 10;

export type WorkflowActKind = 'click' | 'toggle' | 'setValue' | 'selectOption' | 'reveal';

export type WorkflowStep =
  | { kind: 'observe' }
  | { kind: 'act'; nameIncludes: string; action: WorkflowActKind; text?: string; value?: string }
  | { kind: 'extractTable'; maxRows?: number }
  | { kind: 'filter'; contains?: string; numericRange?: { column: number; min?: number; max?: number }; columns?: number[]; maxRows?: number }
  | { kind: 'verify'; minRows?: number; maxRows?: number; containsText?: string }
  | { kind: 'exportCsv' }
  | { kind: 'wait'; ms: number };

export interface WorkflowDoc {
  schemaVersion: typeof WORKFLOW_SCHEMA_VERSION;
  id: string;
  title: string;
  version: number;
  limits?: { maxSteps?: number; timeBudgetMs?: number };
  steps: WorkflowStep[];
}

export type WorkflowValidation =
  | { ok: true; workflow: WorkflowDoc }
  | { ok: false; errors: string[] };

/** Keys that would turn data into code, a destination or a permission. */
const FORBIDDEN_KEYS = new Set([
  'script', 'code', 'expression', 'expr', 'function', 'url', 'href',
  'endpoint', 'host', 'origin', 'credential', 'credentials', 'apikey',
  'api_key', 'authorization', 'headers', 'permission', 'permissions',
  'allow', 'allowlist', 'provider', 'model', 'destination', 'recipient',
  'selector', 'xpath', 'coordinates', 'x', 'y', 'import', 'include',
  'steps_ref', 'workflow_ref', 'repeat', 'loop', 'while', 'if', 'else',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scanValue(value: unknown, depth: number, seen: Set<object>, errors: string[], path: string): void {
  if (depth > WORKFLOW_MAX_DEPTH) {
    errors.push(`${path}: depth exceeds ${WORKFLOW_MAX_DEPTH}`);
    return;
  }
  if (typeof value === 'string') {
    if (value.length > 2000) errors.push(`${path}: string too long`);
    if (/^\s*(javascript|data|file|vbscript):/i.test(value)) errors.push(`${path}: scheme not allowed in workflow data`);
    if (value.includes('${') || value.includes('{{')) errors.push(`${path}: templating/expressions are not allowed`);
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) errors.push(`${path}: non-finite number`);
    return;
  }
  if (value === null || typeof value === 'boolean' || value === undefined) return;
  if (typeof value !== 'object') {
    errors.push(`${path}: ${typeof value} is not JSON data`);
    return;
  }
  if (seen.has(value)) {
    errors.push(`${path}: recursive structure is not allowed`);
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    if (value.length > 500) errors.push(`${path}: array too long`);
    value.forEach((item, i) => scanValue(item, depth + 1, seen, errors, `${path}[${i}]`));
  } else {
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key.toLowerCase())) {
        errors.push(`${path}.${key}: key is not allowed in workflow data`);
      }
      scanValue(item, depth + 1, seen, errors, `${path}.${key}`);
    }
  }
  seen.delete(value);
}

function exactKeys(record: Record<string, unknown>, allowed: readonly string[], path: string, errors: string[]): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) errors.push(`${path}.${key}: unknown key`);
  }
}

function boundedString(value: unknown, path: string, errors: string[], max = 200): string | null {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) {
    errors.push(`${path}: needs a non-empty string of at most ${max} characters`);
    return null;
  }
  return value;
}

function optionalInt(value: unknown, path: string, errors: string[], min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    errors.push(`${path}: needs an integer between ${min} and ${max}`);
    return undefined;
  }
  return value;
}

function validateStep(raw: unknown, index: number, errors: string[]): WorkflowStep | null {
  const path = `steps[${index}]`;
  if (!isRecord(raw)) {
    errors.push(`${path}: step must be an object`);
    return null;
  }
  const kind = raw.kind;
  switch (kind) {
    case 'observe':
      exactKeys(raw, ['kind'], path, errors);
      return { kind: 'observe' };
    case 'exportCsv':
      exactKeys(raw, ['kind'], path, errors);
      return { kind: 'exportCsv' };
    case 'wait': {
      exactKeys(raw, ['kind', 'ms'], path, errors);
      const ms = optionalInt(raw.ms, `${path}.ms`, errors, 0, 30_000);
      return ms === undefined ? null : { kind: 'wait', ms };
    }
    case 'act': {
      exactKeys(raw, ['kind', 'nameIncludes', 'action', 'text', 'value'], path, errors);
      const nameIncludes = boundedString(raw.nameIncludes, `${path}.nameIncludes`, errors, 120);
      const actions: WorkflowActKind[] = ['click', 'toggle', 'setValue', 'selectOption', 'reveal'];
      if (!actions.includes(raw.action as WorkflowActKind)) {
        errors.push(`${path}.action: must be one of ${actions.join(', ')} (submit is never a workflow step)`);
        return null;
      }
      const text = raw.text === undefined ? undefined : boundedString(raw.text, `${path}.text`, errors, 500) ?? undefined;
      const value = raw.value === undefined ? undefined : boundedString(raw.value, `${path}.value`, errors, 500) ?? undefined;
      if (raw.action === 'setValue' && text === undefined) errors.push(`${path}.text: setValue needs text`);
      if (!nameIncludes) return null;
      return { kind: 'act', nameIncludes, action: raw.action as WorkflowActKind, text, value };
    }
    case 'extractTable': {
      exactKeys(raw, ['kind', 'maxRows'], path, errors);
      return { kind: 'extractTable', maxRows: optionalInt(raw.maxRows, `${path}.maxRows`, errors, 1, 1000) };
    }
    case 'filter': {
      exactKeys(raw, ['kind', 'contains', 'numericRange', 'columns', 'maxRows'], path, errors);
      const step: Extract<WorkflowStep, { kind: 'filter' }> = { kind: 'filter' };
      if (raw.contains !== undefined) step.contains = boundedString(raw.contains, `${path}.contains`, errors, 200) ?? undefined;
      if (raw.numericRange !== undefined) {
        if (!isRecord(raw.numericRange)) {
          errors.push(`${path}.numericRange: must be an object`);
        } else {
          exactKeys(raw.numericRange, ['column', 'min', 'max'], `${path}.numericRange`, errors);
          const column = optionalInt(raw.numericRange.column, `${path}.numericRange.column`, errors, 0, 50);
          const min = raw.numericRange.min;
          const max = raw.numericRange.max;
          if (min !== undefined && (typeof min !== 'number' || !Number.isFinite(min))) errors.push(`${path}.numericRange.min: number required`);
          if (max !== undefined && (typeof max !== 'number' || !Number.isFinite(max))) errors.push(`${path}.numericRange.max: number required`);
          if (column !== undefined) {
            step.numericRange = {
              column,
              min: typeof min === 'number' ? min : undefined,
              max: typeof max === 'number' ? max : undefined,
            };
          }
        }
      }
      if (raw.columns !== undefined) {
        if (!Array.isArray(raw.columns) || raw.columns.length > 50 ||
            !raw.columns.every((c) => typeof c === 'number' && Number.isInteger(c) && c >= 0 && c <= 50)) {
          errors.push(`${path}.columns: array of column indexes (0-50) required`);
        } else {
          step.columns = [...raw.columns] as number[];
        }
      }
      step.maxRows = optionalInt(raw.maxRows, `${path}.maxRows`, errors, 0, 1000);
      return step;
    }
    case 'verify': {
      exactKeys(raw, ['kind', 'minRows', 'maxRows', 'containsText'], path, errors);
      return {
        kind: 'verify',
        minRows: optionalInt(raw.minRows, `${path}.minRows`, errors, 0, 1000),
        maxRows: optionalInt(raw.maxRows, `${path}.maxRows`, errors, 0, 1000),
        containsText: raw.containsText === undefined
          ? undefined
          : boundedString(raw.containsText, `${path}.containsText`, errors, 200) ?? undefined,
      };
    }
    default:
      errors.push(`${path}.kind: unknown step kind ${JSON.stringify(kind)}`);
      return null;
  }
}

/**
 * Validate an already-parsed value (import path, backup restore). A
 * schemaVersion 0 document (pre-versioning: no `version`, no `limits`)
 * is migrated to v1; anything newer is refused, never guessed at.
 */
export function validateWorkflow(value: unknown): WorkflowValidation {
  const errors: string[] = [];
  scanValue(value, 0, new Set(), errors, '$');
  if (!isRecord(value)) return { ok: false, errors: [...errors, '$: workflow must be an object'] };
  exactKeys(value, ['schemaVersion', 'id', 'title', 'version', 'limits', 'steps'], '$', errors);
  const schemaVersion = value.schemaVersion;
  if (schemaVersion !== 0 && schemaVersion !== WORKFLOW_SCHEMA_VERSION) {
    errors.push(`$.schemaVersion: unsupported version ${JSON.stringify(schemaVersion)}`);
  }
  const id = boundedString(value.id, '$.id', errors, 80);
  if (id && !/^[a-z0-9][a-z0-9-]*$/.test(id)) errors.push('$.id: lowercase slug required');
  const title = boundedString(value.title, '$.title', errors, 120);
  const version = schemaVersion === 0
    ? 1
    : optionalInt(value.version, '$.version', errors, 1, 1_000_000);
  if (schemaVersion !== 0 && version === undefined && value.version === undefined) {
    errors.push('$.version: required');
  }

  let limits: WorkflowDoc['limits'];
  if (value.limits !== undefined) {
    if (!isRecord(value.limits)) {
      errors.push('$.limits: must be an object');
    } else {
      exactKeys(value.limits, ['maxSteps', 'timeBudgetMs'], '$.limits', errors);
      limits = {
        maxSteps: optionalInt(value.limits.maxSteps, '$.limits.maxSteps', errors, 1, WORKFLOW_HARD_MAX_STEPS),
        timeBudgetMs: optionalInt(value.limits.timeBudgetMs, '$.limits.timeBudgetMs', errors, 1000, WORKFLOW_MAX_TIME_MS),
      };
    }
  }

  const steps: WorkflowStep[] = [];
  if (!Array.isArray(value.steps) || value.steps.length === 0) {
    errors.push('$.steps: non-empty array required');
  } else {
    const cap = limits?.maxSteps ?? WORKFLOW_DEFAULT_MAX_STEPS;
    if (value.steps.length > WORKFLOW_HARD_MAX_STEPS) {
      errors.push(`$.steps: ${value.steps.length} steps exceeds the hard max ${WORKFLOW_HARD_MAX_STEPS}`);
    } else if (value.steps.length > cap) {
      errors.push(`$.steps: ${value.steps.length} steps exceeds the limit ${cap} (default ${WORKFLOW_DEFAULT_MAX_STEPS})`);
    }
    value.steps.forEach((raw, i) => {
      const step = validateStep(raw, i, errors);
      if (step) steps.push(step);
    });
  }

  if (errors.length > 0 || !id || !title || version === undefined) return { ok: false, errors };
  return {
    ok: true,
    workflow: { schemaVersion: WORKFLOW_SCHEMA_VERSION, id, title, version, limits, steps },
  };
}

/** Parse + validate imported JSON text with the file-size bound first. */
export function parseWorkflowJson(text: string): WorkflowValidation {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > WORKFLOW_MAX_BYTES) {
    return { ok: false, errors: [`$: file is ${bytes} bytes; limit is ${WORKFLOW_MAX_BYTES}`] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, errors: ['$: not valid JSON'] };
  }
  return validateWorkflow(parsed);
}

export interface WorkflowPreview {
  previewId: string;
  workflowId: string;
  version: number;
  title: string;
  stepCount: number;
  /** Human-readable lines the owner reads before activation. */
  lines: string[];
  /** True when this version would replace a different active version. */
  replacesActive: boolean;
}

interface StoredWorkflow {
  versions: WorkflowDoc[];
  activeVersion: number | null;
  history: number[];
}

/**
 * Local version store. Staging never activates: `stage` returns a
 * preview, `activate(previewId)` is the owner's explicit tap, and
 * `rollback` returns to the previously active version in one call.
 * Serialisation is plain JSON validated on the way back in, so a
 * backup cannot smuggle a workflow past the schema.
 */
export class WorkflowStore {
  private workflows = new Map<string, StoredWorkflow>();
  private previews = new Map<string, WorkflowDoc>();
  private counter = 0;

  stage(workflow: WorkflowDoc): WorkflowPreview {
    const checked = validateWorkflow(workflow);
    if (!checked.ok) throw new Error(`Invalid workflow: ${checked.errors.join('; ')}`);
    const doc = checked.workflow;
    const stored = this.workflows.get(doc.id) ?? { versions: [], activeVersion: null, history: [] };
    const existing = stored.versions.find((v) => v.version === doc.version);
    if (existing && JSON.stringify(existing) !== JSON.stringify(doc)) {
      throw new Error(`Workflow ${doc.id} version ${doc.version} already exists with different content`);
    }
    if (!existing) {
      stored.versions.push(doc);
      stored.versions.sort((a, b) => a.version - b.version);
      while (stored.versions.length > WORKFLOW_MAX_VERSIONS) {
        const removable = stored.versions.findIndex((v) => v.version !== stored.activeVersion);
        if (removable < 0) break;
        stored.versions.splice(removable, 1);
      }
    }
    this.workflows.set(doc.id, stored);
    const previewId = `preview-${++this.counter}`;
    this.previews.set(previewId, doc);
    const active = this.active(doc.id);
    const lines = [
      `${doc.title} (v${doc.version}, ${doc.steps.length} steps)`,
      ...doc.steps.map((step, i) => `${i + 1}. ${describeStep(step)}`),
      active && active.version !== doc.version
        ? `Replaces active v${active.version} (${active.steps.length} steps).`
        : 'No active version is replaced.',
      'Data only: no code, no destinations, no permissions are added.',
    ];
    return {
      previewId,
      workflowId: doc.id,
      version: doc.version,
      title: doc.title,
      stepCount: doc.steps.length,
      lines,
      replacesActive: !!active && active.version !== doc.version,
    };
  }

  activate(previewId: string): WorkflowDoc {
    const doc = this.previews.get(previewId);
    if (!doc) throw new Error('Unknown or expired workflow preview; preview again before activating');
    this.previews.delete(previewId);
    const stored = this.workflows.get(doc.id);
    if (!stored) throw new Error(`Workflow ${doc.id} is not stored`);
    if (stored.activeVersion !== null && stored.activeVersion !== doc.version) {
      stored.history.push(stored.activeVersion);
    }
    stored.activeVersion = doc.version;
    return doc;
  }

  /** One-tap rollback to the previously active version. */
  rollback(workflowId: string): WorkflowDoc | null {
    const stored = this.workflows.get(workflowId);
    if (!stored || stored.history.length === 0) return null;
    const previous = stored.history.pop()!;
    const doc = stored.versions.find((v) => v.version === previous);
    if (!doc) return null;
    stored.activeVersion = previous;
    return doc;
  }

  active(workflowId: string): WorkflowDoc | null {
    const stored = this.workflows.get(workflowId);
    if (!stored || stored.activeVersion === null) return null;
    return stored.versions.find((v) => v.version === stored.activeVersion) ?? null;
  }

  versions(workflowId: string): number[] {
    return (this.workflows.get(workflowId)?.versions ?? []).map((v) => v.version);
  }

  serialize(): string {
    return JSON.stringify({
      kind: 'qutai-workflows',
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      workflows: [...this.workflows.entries()].map(([id, stored]) => ({
        id,
        versions: stored.versions,
        activeVersion: stored.activeVersion,
        history: stored.history,
      })),
    });
  }

  /** Restore validates every document; a bad entry is dropped, reported. */
  static restore(json: string): { store: WorkflowStore; dropped: string[] } {
    const store = new WorkflowStore();
    const dropped: string[] = [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return { store, dropped: ['unparseable backup'] };
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.workflows)) {
      return { store, dropped: ['backup has no workflows array'] };
    }
    for (const entry of parsed.workflows) {
      if (!isRecord(entry) || !Array.isArray(entry.versions)) {
        dropped.push('malformed entry');
        continue;
      }
      for (const raw of entry.versions) {
        const checked = validateWorkflow(raw);
        if (!checked.ok) {
          dropped.push(checked.errors[0] ?? 'invalid workflow');
          continue;
        }
        try {
          store.stage(checked.workflow);
        } catch (e) {
          dropped.push(e instanceof Error ? e.message : 'stage failed');
        }
      }
      const id = typeof entry.id === 'string' ? entry.id : '';
      const stored = store.workflows.get(id);
      if (stored && typeof entry.activeVersion === 'number' &&
          stored.versions.some((v) => v.version === entry.activeVersion)) {
        stored.activeVersion = entry.activeVersion;
        stored.history = Array.isArray(entry.history)
          ? entry.history.filter((v): v is number =>
              typeof v === 'number' && stored.versions.some((doc) => doc.version === v))
          : [];
      }
    }
    store.previews.clear();
    return { store, dropped };
  }
}

export function describeStep(step: WorkflowStep): string {
  switch (step.kind) {
    case 'observe': return 'Observe the page';
    case 'act': return `${step.action} “${step.nameIncludes}”${step.text ? ` with text` : ''}`;
    case 'extractTable': return 'Extract the table (verified against the live page)';
    case 'filter': return `Filter rows${step.contains ? ` containing “${step.contains}”` : ''}${step.numericRange ? ' by numeric range' : ''}`;
    case 'verify': return `Verify${step.minRows !== undefined ? ` at least ${step.minRows} rows` : ''}${step.containsText ? ` containing “${step.containsText}”` : ''}`;
    case 'exportCsv': return 'Export CSV locally';
    case 'wait': return `Wait ${step.ms} ms`;
  }
}

/** Driver seam: native session on device, fake DOM in Node tests. */
export interface WorkflowDriver {
  observe(): Promise<{
    observationId: string;
    href: string;
    documentEpoch: number;
    routeRevision: number;
    refs: { refId: string; role: string; name: string; disabled: boolean; nearbyLabel?: string }[];
  }>;
  act(request: {
    observationId: string;
    refId: string;
    kind: WorkflowActKind;
    text?: string;
    value?: string;
    expectedRole: string;
    expectedName: string;
  }): Promise<{ ok: boolean; code?: string; detail?: string }>;
  extract(maxRows?: number): Promise<ExtractedTable>;
}

export interface WorkflowStepResult {
  index: number;
  kind: WorkflowStep['kind'];
  ok: boolean;
  detail: string;
}

export interface WorkflowRunResult {
  status: 'completed' | 'failed' | 'needsOwner' | 'blocked' | 'timeout';
  steps: WorkflowStepResult[];
  csv: string | null;
  table: ExtractedTable | null;
  /** Always 0: the runner has no AI transport. Asserted in tests. */
  aiCalls: 0;
  elapsedMs: number;
}

/**
 * Run a validated workflow against a driver. Every act is classified
 * first: Tier 3 blocks, Tier 2 stops for the owner (a workflow never
 * approves itself), ambiguous control names stop instead of guessing.
 * Extraction is verified by a second extract with a matching row hash
 * before filtering/export.
 */
export async function runWorkflow(
  workflow: WorkflowDoc,
  driver: WorkflowDriver,
  options: { now?: () => number; sleep?: (ms: number) => Promise<void>; taskId?: string } = {},
): Promise<WorkflowRunResult> {
  const checked = validateWorkflow(workflow);
  if (!checked.ok) throw new Error(`Invalid workflow: ${checked.errors.join('; ')}`);
  const doc = checked.workflow;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = now();
  const budget = Math.min(doc.limits?.timeBudgetMs ?? WORKFLOW_MAX_TIME_MS, WORKFLOW_MAX_TIME_MS);
  const results: WorkflowStepResult[] = [];
  let observation: Awaited<ReturnType<WorkflowDriver['observe']>> | null = null;
  let table: ExtractedTable | null = null;
  let verified = false;
  let csv: string | null = null;

  const finish = (status: WorkflowRunResult['status']): WorkflowRunResult => ({
    status, steps: results, csv, table, aiCalls: 0, elapsedMs: now() - started,
  });

  for (let index = 0; index < doc.steps.length; index++) {
    const step = doc.steps[index];
    if (now() - started > budget) {
      results.push({ index, kind: step.kind, ok: false, detail: `time budget ${budget} ms exceeded` });
      return finish('timeout');
    }
    try {
      switch (step.kind) {
        case 'observe': {
          observation = await driver.observe();
          results.push({ index, kind: step.kind, ok: true, detail: `${observation.refs.length} controls at ${observation.href}` });
          break;
        }
        case 'wait': {
          await sleep(step.ms);
          results.push({ index, kind: step.kind, ok: true, detail: `waited ${step.ms} ms` });
          break;
        }
        case 'act': {
          if (!observation) observation = await driver.observe();
          const needle = step.nameIncludes.toLowerCase();
          const matches = observation.refs.filter(
            (ref) => !ref.disabled && ref.name.toLowerCase().includes(needle),
          );
          if (matches.length === 0) {
            results.push({ index, kind: step.kind, ok: false, detail: `no control matching “${step.nameIncludes}”` });
            return finish('failed');
          }
          if (matches.length > 1) {
            results.push({
              index, kind: step.kind, ok: false,
              detail: `ambiguous: ${matches.length} controls match “${step.nameIncludes}”; refusing to guess`,
            });
            return finish('needsOwner');
          }
          const ref = matches[0];
          const descriptor: PolicyActionDescriptor = {
            actionId: `workflow-${index}`,
            taskId: options.taskId ?? doc.id,
            target: `${ref.refId}:${ref.role}:${ref.name}`,
            effect: step.action === 'setValue' ? 'typeLocal' : step.action === 'reveal' ? 'accordion' : 'toggleReversible',
            label: ref.name,
            origin: observation.href,
            documentEpoch: observation.documentEpoch,
            routeRevision: observation.routeRevision,
          };
          const { tier, reason } = classifyAction(descriptor);
          if (tier === 3) {
            results.push({ index, kind: step.kind, ok: false, detail: `blocked by policy (${reason}); no override` });
            return finish('blocked');
          }
          if (tier === 2) {
            results.push({ index, kind: step.kind, ok: false, detail: `owner approval required (${reason}); workflows never self-approve` });
            return finish('needsOwner');
          }
          const outcome = await driver.act({
            observationId: observation.observationId,
            refId: ref.refId,
            kind: step.action,
            text: step.text,
            value: step.value,
            expectedRole: ref.role,
            expectedName: ref.name,
          });
          results.push({
            index, kind: step.kind, ok: outcome.ok,
            detail: outcome.ok ? `${step.action} “${ref.name}”` : (outcome.code ?? outcome.detail ?? 'act failed'),
          });
          if (!outcome.ok) return finish('failed');
          observation = null; // refs expire after an act; re-observe next time
          break;
        }
        case 'extractTable': {
          const first = await driver.extract(step.maxRows);
          const second = await driver.extract(step.maxRows);
          if (first.rowHash !== second.rowHash) {
            results.push({ index, kind: step.kind, ok: false, detail: 'page changed during extraction; rows do not verify' });
            return finish('failed');
          }
          table = first;
          verified = true;
          results.push({ index, kind: step.kind, ok: true, detail: `${first.rows.length} rows verified against the live page` });
          break;
        }
        case 'filter': {
          if (!table) {
            results.push({ index, kind: step.kind, ok: false, detail: 'filter before extractTable' });
            return finish('failed');
          }
          const filters: ExtractionFilters = {
            contains: step.contains,
            numericRange: step.numericRange,
            columns: step.columns,
            maxRows: step.maxRows,
          };
          table = applyFilters(table, filters);
          results.push({ index, kind: step.kind, ok: true, detail: `${table.rows.length} rows after filter` });
          break;
        }
        case 'verify': {
          if (!table) {
            results.push({ index, kind: step.kind, ok: false, detail: 'verify before extractTable' });
            return finish('failed');
          }
          const problems: string[] = [];
          if (step.minRows !== undefined && table.rows.length < step.minRows) {
            problems.push(`expected at least ${step.minRows} rows, have ${table.rows.length}`);
          }
          if (step.maxRows !== undefined && table.rows.length > step.maxRows) {
            problems.push(`expected at most ${step.maxRows} rows, have ${table.rows.length}`);
          }
          if (step.containsText && !table.rows.some((row) => row.join(' ').toLowerCase().includes(step.containsText!.toLowerCase()))) {
            problems.push(`no row contains “${step.containsText}”`);
          }
          results.push({
            index, kind: step.kind, ok: problems.length === 0,
            detail: problems.length === 0 ? `${table.rows.length} rows verified` : problems.join('; '),
          });
          if (problems.length > 0) return finish('failed');
          break;
        }
        case 'exportCsv': {
          if (!table || !verified) {
            results.push({ index, kind: step.kind, ok: false, detail: 'export before verified extraction' });
            return finish('failed');
          }
          csv = toCsv(table);
          results.push({ index, kind: step.kind, ok: true, detail: `CSV ready (${csv.length} chars, formula cells neutralised)` });
          break;
        }
      }
    } catch (e) {
      results.push({ index, kind: step.kind, ok: false, detail: e instanceof Error ? e.message : String(e) });
      return finish('failed');
    }
  }
  return finish('completed');
}

/** Flagship demo: filter, verify and export a public table, 0 AI calls. */
export const FLAGSHIP_WORKFLOW: WorkflowDoc = {
  schemaVersion: WORKFLOW_SCHEMA_VERSION,
  id: 'public-table-filter-verify-csv',
  title: 'Public Table Filter, Verify & CSV Export',
  version: 1,
  steps: [
    { kind: 'observe' },
    { kind: 'extractTable' },
    { kind: 'filter', contains: 'widget', numericRange: { column: 1, max: 30 } },
    { kind: 'verify', minRows: 2, maxRows: 2, containsText: 'Alpha widget' },
    { kind: 'exportCsv' },
  ],
};
