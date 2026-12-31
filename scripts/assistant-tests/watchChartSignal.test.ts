import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The remote watcher is plain JS (also fetched hot by the app); load it as-is.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const watcher = require('../../remote/watch_chart_signal.js') as {
  watchChartSignal: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
  chartSnapshot: (opts?: Record<string, unknown>) => Record<string, unknown>;
};

type Rect = { top: number; left: number; width: number; height: number };
class El {
  children: El[] = [];
  parent: El | null = null;
  className = '';
  onClick: (() => void) | null = null;
  constructor(
    public tag: string,
    public text = '',
    public attrs: Record<string, string> = {},
    public rect: Rect = { top: 0, left: 0, width: 200, height: 20 },
  ) {}
  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join('');
  }
  get innerText(): string {
    return [this.text, ...this.children.map((c) => c.innerText)].filter(Boolean).join(' ');
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  getBoundingClientRect() {
    return { ...this.rect, bottom: this.rect.top + this.rect.height, right: this.rect.left + this.rect.width };
  }
  click() {
    this.onClick?.();
  }
  add(child: El): El {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  descendants(): El[] {
    return this.children.flatMap((c) => [c, ...c.descendants()]);
  }
  querySelectorAll(selector: string): El[] {
    return this.descendants().filter((el) => selector.split(',').some((s) => matches(el, s.trim())));
  }
  querySelector(selector: string): El | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matches(el: El, simple: string): boolean {
  const attr = simple.match(/^\[([\w-]+)([*]?=)"([^"]*)"( i)?\]$/);
  if (attr) {
    const [, name, op, value, ci] = attr;
    const actual = name === 'class' ? el.className : (el.attrs[name] ?? '');
    return ci ? actual.toLowerCase().includes(value.toLowerCase()) : op === '*=' ? actual.includes(value) : actual === value;
  }
  return el.tag === simple;
}

function installDom(body: El) {
  const g = globalThis as Record<string, unknown>;
  g.innerHeight = 1000;
  g.NodeFilter = { SHOW_TEXT: 4 };
  g.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
  g.document = {
    body,
    documentElement: { clientHeight: 1000 },
    querySelectorAll: (s: string) => body.querySelectorAll(s),
    querySelector: (s: string) => body.querySelector(s),
    createTreeWalker: (root: El) => {
      const nodes: { nodeValue: string }[] = [];
      const walk = (el: El) => {
        if (el.text) nodes.push({ nodeValue: el.text });
        el.children.forEach(walk);
      };
      walk(root);
      let i = 0;
      return { nextNode: () => nodes[i++] ?? null };
    },
  };
}

const span = (text: string, top = 40, className = '') => {
  const el = new El('span', text, {}, { top, left: 0, width: 80, height: 16 });
  el.className = className;
  return el;
};
const div = (text: string, top: number, attrs: Record<string, string> = {}) =>
  new El('div', text, attrs, { top, left: 0, width: 400, height: 24 });

/** The live iPad layout: MA ribbon values split across spans, no whitespace in textContent. */
function chartBody(bottom: El[]): El {
  const body = new El('body', '', {}, { top: 0, left: 0, width: 1000, height: 1000 });
  const legend = body.add(div('', 10, { 'data-name': 'legend-series-item' }));
  ['BTCUSDT', 'O', '49,310.00', 'H', '49,400.00', 'L', '49,200.00', 'C', '49,350.00'].forEach((t) =>
    legend.add(span(t, 10)),
  );
  const ma = body.add(div('', 40, { 'data-name': 'legend-source-item' }));
  ['MA ribbon', 'EMA', '9', 'EMA', '21', 'SMA', '100', 'SMA', '200'].forEach((t) => ma.add(span(t)));
  ['49,300.86', '49,296.99', '49,250.10', '49,100.00'].forEach((t) => ma.add(span(t, 40, 'valueValue-abc')));
  bottom.forEach((el) => body.add(el));
  return body;
}

test('EMA leaf parser fixes the split-span live bug; FLAT + equity parse; no debug on success', () => {
  const tab = div('Positions', 620, { role: 'tab', 'aria-selected': 'true' });
  tab.className = 'tab active';
  installDom(
    chartBody([
      div('Paper Trading', 600),
      tab,
      div('Nothing to show yet', 700),
      div('Paper Equity $100,000.16', 760),
    ]),
  );
  const snap = watcher.chartSnapshot();
  assert.equal(snap.o, 49310);
  assert.equal(snap.c, 49350);
  assert.equal(snap.ema9, 49300.86);
  assert.equal(snap.ema21, 49296.99);
  assert.equal(snap.signal, 'LONG');
  assert.equal(snap.isPaperTrading, true);
  assert.equal(snap.positionState, 'FLAT');
  assert.equal(snap.paperEquity, '$100,000.16');
  assert.equal(snap.debug, undefined);
});

test('OPEN wins over FLAT text (badge + symbol Long row)', () => {
  installDom(
    chartBody([
      div('Paper Trading', 600),
      div('Positions 1', 620, { role: 'tab', 'aria-selected': 'true' }),
      div('BTCUSDT Long 0.02 PnL +12.34 USDT', 700),
      div('Nothing to show yet', 760),
    ]),
  );
  assert.equal(watcher.chartSnapshot().positionState, 'OPEN');
});

test('collapsed drawer reports COLLAPSED, watch auto-expands once and re-checks', async () => {
  const toggle = div('Paper Trading', 950);
  const body = chartBody([toggle]);
  toggle.onClick = () => {
    const tab = div('Positions', 620, { role: 'tab', 'aria-selected': 'true' });
    tab.className = 'tab active';
    body.add(tab);
    body.add(div('No open positions', 700));
  };
  installDom(body);
  assert.equal(watcher.chartSnapshot().positionState, 'COLLAPSED');
  const result = await watcher.watchChartSignal({ mode: 'snapshot', timeoutSeconds: 5, pollMs: 500 });
  assert.equal(result.positionState, 'FLAT');
  assert.equal(result.triggered, true);
});

test('entry triggers immediately on FLAT + LONG; bundled copy is byte-identical to remote/', () => {
  const tab = div('Positions', 620, { role: 'tab', 'aria-selected': 'true' });
  tab.className = 'tab active';
  installDom(chartBody([div('Paper Trading', 600), tab, div("You don't have any open positions", 700)]));
  return watcher.watchChartSignal({ mode: 'entry', timeoutSeconds: 5, pollMs: 500 }).then((result) => {
    assert.equal(result.triggered, true);
    assert.equal(result.signal, 'LONG');
    const remote = readFileSync(new URL('../../remote/watch_chart_signal.js', import.meta.url), 'utf8');
    const bundled = readFileSync(new URL('../../src/agent/watcher/watcherScript.generated.ts', import.meta.url), 'utf8');
    assert.ok(bundled.includes(JSON.stringify(remote)), 'generated bundled watcher must equal remote/watch_chart_signal.js');
  });
});
