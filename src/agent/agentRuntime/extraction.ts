import type { AgentExtractResult } from '../agentWebViewContract';
import type { AgentSessionDriver } from './roles';
import type { TaskWorkspace } from './workspace';

/**
 * LOCAL_ONLY deterministic extraction (Checkpoint 2B): public tables,
 * lists and articles read by the bundled runtime on-device, owner
 * filters applied locally, rows re-verified against the live DOM before
 * export, and CSV/JSON/Markdown produced locally. Zero AI calls — this
 * module has no transport import and must never gain one.
 */

export interface ExtractionFilters {
  /** Keep only these column indexes (headers follow). */
  columns?: number[];
  /** Keep rows where any cell contains this text (case-insensitive). */
  contains?: string;
  /** Keep rows where the numeric cell at `column` is within range. */
  numericRange?: { column: number; min?: number; max?: number };
  maxRows?: number;
}

export interface ExtractedTable {
  kind: 'table' | 'list' | 'article';
  headers: string[];
  rows: string[][];
  href: string;
  capturedAt: string;
  rowHash: string;
  sourceIndex: number;
}

export function applyFilters(table: ExtractedTable, filters: ExtractionFilters): ExtractedTable {
  let headers = table.headers;
  let rows = table.rows;
  if (filters.contains) {
    const needle = filters.contains.toLowerCase();
    rows = rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(needle)));
  }
  if (filters.numericRange) {
    const { column, min, max } = filters.numericRange;
    rows = rows.filter((row) => {
      const value = Number(String(row[column] ?? '').replace(/[^0-9.\-]/g, ''));
      if (!Number.isFinite(value)) return false;
      if (min !== undefined && value < min) return false;
      if (max !== undefined && value > max) return false;
      return true;
    });
  }
  if (filters.columns && filters.columns.length) {
    headers = filters.columns.map((i) => headers[i] ?? `Column ${i + 1}`);
    rows = rows.map((row) => filters.columns!.map((i) => row[i] ?? ''));
  }
  if (filters.maxRows !== undefined) rows = rows.slice(0, Math.max(0, filters.maxRows));
  return { ...table, headers, rows };
}

/**
 * CSV formula-injection neutralization: a cell whose first character is
 * =, +, -, @, tab or carriage return is prefixed with a single quote so
 * spreadsheet apps treat it as text, never as a formula.
 */
export function neutralizeCsvCell(cell: string): string {
  if (cell.length > 0 && '=+-@\t\r'.includes(cell[0])) return `'${cell}`;
  return cell;
}

function csvField(cell: string): string {
  const safe = neutralizeCsvCell(cell);
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function toCsv(table: ExtractedTable): string {
  const lines = [table.headers.map(csvField).join(',')];
  for (const row of table.rows) lines.push(row.map(csvField).join(','));
  return lines.join('\r\n') + '\r\n';
}

export function toJson(table: ExtractedTable): string {
  return JSON.stringify(
    {
      kind: table.kind,
      source: table.href,
      capturedAt: table.capturedAt,
      headers: table.headers,
      rows: table.rows,
    },
    null,
    2,
  );
}

function markdownCell(cell: string): string {
  return cell.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
}

export function toMarkdown(table: ExtractedTable): string {
  const width = Math.max(table.headers.length, ...table.rows.map((r) => r.length), 1);
  const pad = (row: string[]) => Array.from({ length: width }, (_, i) => markdownCell(row[i] ?? ''));
  const lines = [
    `| ${pad(table.headers).join(' | ')} |`,
    `| ${Array.from({ length: width }, () => '---').join(' | ')} |`,
    ...table.rows.map((row) => `| ${pad(row).join(' | ')} |`),
  ];
  return lines.join('\n') + '\n';
}

export type ExportFormat = 'csv' | 'json' | 'markdown';

export function exportTable(table: ExtractedTable, format: ExportFormat): { content: string; mimeType: string; extension: string } {
  switch (format) {
    case 'csv':
      return { content: toCsv(table), mimeType: 'text/csv', extension: 'csv' };
    case 'json':
      return { content: toJson(table), mimeType: 'application/json', extension: 'json' };
    case 'markdown':
      return { content: toMarkdown(table), mimeType: 'text/markdown', extension: 'md' };
  }
}

/**
 * Extracts, then re-extracts the same source and compares the row hash:
 * rows are verified against the live DOM at export time, so a page that
 * changed under the task cannot silently export stale data.
 */
export async function extractVerified(
  driver: AgentSessionDriver,
  sessionId: string,
  workspace: TaskWorkspace,
  request: { kind: 'auto' | 'table' | 'list' | 'article'; maxRows?: number } = { kind: 'auto' },
): Promise<ExtractedTable> {
  const first = await driver.extract(sessionId, request);
  const table = toExtractedTable(first);
  const second = await driver.extract(sessionId, {
    kind: table.kind,
    sourceIndex: table.sourceIndex,
    maxRows: request.maxRows,
  });
  const recheck = toExtractedTable(second);
  if (recheck.rowHash !== table.rowHash) {
    throw new Error('Page changed during extraction; rows do not verify against the live DOM');
  }
  workspace.recordEvidence({
    stepId: 'extract',
    summary: `Extracted ${table.rows.length} ${table.kind} rows verified against the live DOM`,
    at: new Date().toISOString(),
    href: table.href,
  });
  return table;
}

function toExtractedTable(result: AgentExtractResult): ExtractedTable {
  if (!result.ok || !result.kind || !result.rows || !result.headers) {
    throw new Error(result.detail ?? result.code ?? 'Extraction failed');
  }
  return {
    kind: result.kind,
    headers: result.headers,
    rows: result.rows,
    href: result.href ?? result.url ?? '',
    capturedAt: result.capturedAt ?? new Date().toISOString(),
    rowHash: result.rowHash ?? '',
    sourceIndex: result.sourceIndex ?? 0,
  };
}

/**
 * Private-tab export gate: exporting from a private session persists
 * data the owner expected to stay in memory, so the UI must warn and
 * get an explicit confirmation first. Returns the warning key or null.
 */
export function exportWarning(workspace: TaskWorkspace): 'privatePersistence' | null {
  return workspace.privateMode ? 'privatePersistence' : null;
}
