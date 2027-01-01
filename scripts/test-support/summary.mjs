// Exact pass/fail counting for one suite's node --test output.
//
// Node's spec reporter ends with a summary block ("ℹ tests N", "ℹ pass
// N", "ℹ fail N", ...); Node 22 in CI (non-TTY) emits TAP instead
// ("# tests N", "# pass N", ...), which is how the CI summary once
// read "33/33 suites, 0 tests passed" while every suite passed. The
// runner now forces the spec reporter, and this parser accepts both
// shapes regardless. The exact shape also varies by Node version and
// environment: ANSI colour codes may wrap it, lines may be indented,
// and a suite whose files each print a summary (or a rerun banner)
// leaves several blocks in one capture. Counting the first "ℹ pass"
// match therefore under- or over-counts. This parser strips ANSI,
// takes the LAST summary block as authoritative, and only falls back
// to counting top-level ✔/✖ result lines when no summary exists at
// all (e.g. the process died before printing one).

const ANSI = /\u001b\[[0-9;]*m/g;

export function parseTestSummary(out) {
  const clean = String(out ?? '').replace(ANSI, '');
  const blocks = [...clean.matchAll(/^[ \t]*(?:ℹ|#) (tests|pass|fail|skipped|todo) (\d+)[ \t]*$/gm)];
  if (blocks.length > 0) {
    // The last block wins: collect its fields by walking backwards
    // until a field repeats (that is the previous block's tail).
    const fields = {};
    for (let i = blocks.length - 1; i >= 0; i--) {
      const [, word, count] = blocks[i];
      if (word in fields) break;
      fields[word] = Number(count);
    }
    return {
      tests: fields.tests ?? (fields.pass ?? 0) + (fields.fail ?? 0),
      pass: fields.pass ?? 0,
      fail: fields.fail ?? 0,
      skipped: fields.skipped ?? 0,
      todo: fields.todo ?? 0,
      source: 'summary',
    };
  }
  // No summary block: count unindented result lines only (nested
  // subtests are indented and would double-count their parents).
  const pass = (clean.match(/^✔ /gm) ?? []).length;
  const fail = (clean.match(/^✖ /gm) ?? []).length;
  return { tests: pass + fail, pass, fail, skipped: 0, todo: 0, source: 'lines' };
}
