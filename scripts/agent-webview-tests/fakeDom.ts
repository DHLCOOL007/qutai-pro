// Minimal owned fake DOM for executing the bundled agent runtime in Node
// (no jsdom in this repo; no new dependency). It implements exactly the
// surface qutai-agent-runtime.js uses: selectors, rects from data-*
// attributes, computed style from the style attribute, elementsFromPoint
// by rect + stacking order, events, forms and a controllable
// MutationObserver. Fixtures are owned HTML files in ./fixtures.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const HERE = dirname(fileURLToPath(import.meta.url));
export const RUNTIME_PATH = join(
  HERE, '..', '..', 'modules', 'qutai-agent-webview', 'ios', 'Resources', 'qutai-agent-runtime.js',
);

export class FakeEvent {
  type: string;
  bubbles: boolean;
  key?: string;
  constructor(type: string, init: { bubbles?: boolean; key?: string } = {}) {
    this.type = type;
    this.bubbles = !!init.bubbles;
    this.key = init.key;
  }
}

export class FakeMutationObserver {
  static instances: FakeMutationObserver[] = [];
  callback: (mutations: unknown[]) => void;
  constructor(callback: (mutations: unknown[]) => void) {
    this.callback = callback;
    FakeMutationObserver.instances.push(this);
  }
  observe(): void {}
  disconnect(): void {}
  trigger(mutations: unknown[]): void {
    this.callback(mutations);
  }
}

const VOID = new Set(['input', 'br', 'hr', 'img', 'meta', 'link', 'area', 'base', 'col', 'source']);

export class FakeElement {
  nodeType = 1;
  tagName: string;
  attributes = new Map<string, string>();
  children: (FakeElement | { nodeType: 3; text: string })[] = [];
  parentElement: FakeElement | null = null;
  parentNode: FakeElement | null = null;
  ownerDocument: FakeDocument | null = null;
  value = '';
  checked = false;
  selected = false;
  disabled = false;
  required = false;
  readOnly = false;
  hidden = false;
  isContentEditable = false;
  shadowRoot: unknown = null;
  clicks = 0;
  events: string[] = [];
  submitted = false;

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get isConnected(): boolean {
    let node: FakeElement | null = this;
    while (node) {
      if (node.tagName === 'HTML') return true;
      node = node.parentElement;
    }
    return false;
  }

  get form(): FakeElement | null {
    return this.closest('form');
  }

  get href(): string {
    const raw = this.getAttribute('href') ?? '';
    try {
      return new URL(raw, this.ownerDocument?.location.href).href;
    } catch {
      return raw;
    }
  }

  get style(): Record<string, string> {
    return parseStyle(this.getAttribute('style') ?? '');
  }

  get textContent(): string {
    return this.children
      .map((child) => (child.nodeType === 3 ? (child as { text: string }).text : (child as FakeElement).textContent))
      .join('');
  }

  set textContent(value: string) {
    this.children = value ? [{ nodeType: 3, text: value }] : [];
  }

  get innerText(): string {
    return this.textContent;
  }

  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    this.syncProperty(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  syncProperty(name: string, value: string): void {
    if (name === 'value') this.value = value;
    if (name === 'checked') this.checked = true;
    if (name === 'selected') this.selected = true;
    if (name === 'disabled') this.disabled = true;
    if (name === 'required') this.required = true;
    if (name === 'readonly') this.readOnly = true;
    if (name === 'hidden') this.hidden = true;
    if (name === 'contenteditable') this.isContentEditable = value === 'true';
    void value;
  }

  getBoundingClientRect() {
    const num = (name: string, fallback: number) => {
      const raw = this.getAttribute(name);
      return raw === null ? fallback : Number(raw);
    };
    const x = num('data-x', 10);
    const y = num('data-y', 10);
    const width = num('data-w', 120);
    const height = num('data-h', 40);
    return { left: x, top: y, width, height, right: x + width, bottom: y + height };
  }

  contains(other: FakeElement | null): boolean {
    let node = other;
    while (node) {
      if (node === this) return true;
      node = node.parentElement;
    }
    return false;
  }

  closest(selector: string): FakeElement | null {
    let node: FakeElement | null = this;
    while (node) {
      if (matchesSelector(node, selector)) return node;
      node = node.parentElement;
    }
    return null;
  }

  matches(selector: string): boolean {
    return matchesSelector(this, selector);
  }

  get previousElementSibling(): FakeElement | null {
    if (!this.parentElement) return null;
    const siblings = this.parentElement.children.filter((c) => c.nodeType === 1) as FakeElement[];
    const index = siblings.indexOf(this);
    return index > 0 ? siblings[index - 1] : null;
  }

  descendants(): FakeElement[] {
    const out: FakeElement[] = [];
    for (const child of this.children) {
      if (child.nodeType === 1) {
        out.push(child as FakeElement);
        out.push(...(child as FakeElement).descendants());
      }
    }
    return out;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return queryAll(this, selector);
  }

  querySelector(selector: string): FakeElement | null {
    return queryAll(this, selector)[0] ?? null;
  }

  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  click(): void {
    this.clicks += 1;
    const type = (this.getAttribute('type') ?? '').toLowerCase();
    if (this.tagName === 'INPUT' && (type === 'checkbox' || type === 'radio')) {
      this.checked = !this.checked;
    }
    if (this.getAttribute('data-toggle-expanded')) {
      const expanded = this.getAttribute('aria-expanded') === 'true';
      this.setAttribute('aria-expanded', expanded ? 'false' : 'true');
      const targetId = this.getAttribute('aria-controls');
      const target = targetId ? this.ownerDocument?.getElementById(targetId) : null;
      if (target) {
        target.hidden = expanded;
        if (expanded) target.setAttribute('hidden', '');
        else target.removeAttribute('hidden');
      }
    }
    this.dispatchEvent(new FakeEvent('click', { bubbles: true }));
  }

  dispatchEvent(event: FakeEvent): boolean {
    this.events.push(event.type);
    return true;
  }

  scrollIntoView(): void {
    this.setAttribute('data-x', '10');
    this.setAttribute('data-y', '10');
  }

  requestSubmit(): void {
    this.submitted = true;
  }

  submit(): void {
    this.submitted = true;
  }

  remove(): void {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
    this.parentNode = null;
  }
}

function parseStyle(style: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of style.split(';')) {
    const [key, value] = part.split(':').map((s) => s?.trim());
    if (key && value) {
      const camel = key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      out[camel] = value;
      out[key] = value;
    }
  }
  return out;
}

// --- Selector engine: tag, #id, .class, [attr], [attr="v"], :not(...),
// descendant, child (>), :scope, comma groups. Enough for the runtime.
function splitGroups(selector: string): string[] {
  const groups: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of selector) {
    if (ch === '[' || ch === '(') depth += 1;
    if (ch === ']' || ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      groups.push(current.trim());
      current = '';
    } else current += ch;
  }
  if (current.trim()) groups.push(current.trim());
  return groups;
}

function splitChain(selector: string): { combinator: ' ' | '>'; simple: string }[] {
  const parts: { combinator: ' ' | '>'; simple: string }[] = [];
  let depth = 0;
  let current = '';
  let combinator: ' ' | '>' = ' ';
  const flush = () => {
    if (current.trim()) parts.push({ combinator, simple: current.trim() });
    current = '';
  };
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '[' || ch === '(') depth += 1;
    if (ch === ']' || ch === ')') depth -= 1;
    if (depth === 0 && ch === '>') {
      flush();
      combinator = '>';
    } else if (depth === 0 && /\s/.test(ch)) {
      if (current.trim()) {
        flush();
        combinator = ' ';
      }
    } else current += ch;
  }
  flush();
  return parts;
}

function matchesSimple(el: FakeElement, simple: string): boolean {
  if (simple === ':scope') return true;
  let rest = simple;
  const notMatch = rest.match(/:not\(([^)]+)\)/);
  if (notMatch) {
    if (matchesSimple(el, notMatch[1])) return false;
    rest = rest.replace(notMatch[0], '');
  }
  const tagMatch = rest.match(/^[a-zA-Z][\w-]*/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const tokenRe = /([#.])([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g;
  let token: RegExpExecArray | null;
  let consumed = '';
  while ((token = tokenRe.exec(rest)) !== null) {
    consumed += token[0];
    if (token[1] === '#') {
      if (el.getAttribute('id') !== token[2]) return false;
    } else if (token[1] === '.') {
      const classes = (el.getAttribute('class') ?? '').split(/\s+/);
      if (!classes.includes(token[2])) return false;
    } else {
      const value = el.getAttribute(token[3]);
      if (value === null) return false;
      if (token[4] !== undefined && value !== token[4]) return false;
    }
  }
  return consumed === rest;
}

function matchesSelector(el: FakeElement, selector: string): boolean {
  return splitGroups(selector).some((group) => {
    const chain = splitChain(group);
    return matchesChain(el, chain, chain.length - 1);
  });
}

function matchesChain(
  el: FakeElement,
  chain: { combinator: ' ' | '>'; simple: string }[],
  index: number,
): boolean {
  if (index < 0) return true;
  if (!matchesSimple(el, chain[index].simple)) return false;
  if (index === 0) return true;
  if (chain[index].combinator === '>') {
    return !!el.parentElement && matchesChain(el.parentElement, chain, index - 1);
  }
  let node = el.parentElement;
  while (node) {
    if (matchesChain(node, chain, index - 1)) return true;
    node = node.parentElement;
  }
  return false;
}

function queryAll(root: FakeElement, selector: string): FakeElement[] {
  const scopeSelector = selector.includes(':scope');
  const effective = scopeSelector ? selector.replace(/:scope\s*>\s*/, '') : selector;
  const all = root.descendants();
  return all.filter((el) => {
    if (scopeSelector && el.parentElement !== root) return false;
    return matchesSelector(el, effective);
  });
}

export class FakeDocument {
  documentElement: FakeElement;
  body: FakeElement | null = null;
  title = '';
  readyState = 'complete';
  activeElement: FakeElement | null = null;
  location: { href: string };

  constructor(root: FakeElement, href: string) {
    this.documentElement = root;
    this.location = { href };
    const bodies = root.descendants().filter((el) => el.tagName === 'BODY');
    this.body = bodies[0] ?? root;
    const titles = root.descendants().filter((el) => el.tagName === 'TITLE');
    this.title = titles[0]?.textContent ?? '';
    for (const el of [root, ...root.descendants()]) el.ownerDocument = this;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return queryAll(this.documentElement, selector);
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getElementById(id: string): FakeElement | null {
    return this.documentElement.descendants().find((el) => el.getAttribute('id') === id) ?? null;
  }

  elementsFromPoint(x: number, y: number): FakeElement[] {
    const hits = this.documentElement.descendants().filter((el) => {
      if (el.hidden) return false;
      const style = el.style;
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
    });
    // Later document order and deeper nesting stack on top; data-z wins.
    const order = new Map(this.documentElement.descendants().map((el, i) => [el, i]));
    const depth = (el: FakeElement) => {
      let d = 0;
      let node = el.parentElement;
      while (node) {
        d += 1;
        node = node.parentElement;
      }
      return d;
    };
    return hits.sort((a, b) => {
      const za = Number(a.getAttribute('data-z') ?? 0);
      const zb = Number(b.getAttribute('data-z') ?? 0);
      if (za !== zb) return zb - za;
      if (depth(a) !== depth(b)) return depth(b) - depth(a);
      return (order.get(b) ?? 0) - (order.get(a) ?? 0);
    });
  }
}

export function parseHtml(html: string): FakeElement {
  const root = new FakeElement('html');
  const stack: FakeElement[] = [root];
  const tokenRe = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/?[a-zA-Z][^>]*>|[^<]+/gi;
  let token: RegExpExecArray | null;
  let sawHtml = false;
  while ((token = tokenRe.exec(html)) !== null) {
    const text = token[0];
    if (text.startsWith('<!--') || /^<!doctype/i.test(text)) continue;
    if (!text.startsWith('<')) {
      if (text.trim()) stack[stack.length - 1].children.push({ nodeType: 3, text });
      continue;
    }
    const closing = text.startsWith('</');
    const tagMatch = text.match(/^<\/?([a-zA-Z][\w-]*)/);
    if (!tagMatch) continue;
    const tag = tagMatch[1].toLowerCase();
    if (closing) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === tag.toUpperCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    if (tag === 'html' && !sawHtml) {
      sawHtml = true;
      continue;
    }
    const el = new FakeElement(tag);
    const attrRe = /([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    const attrText = text.slice(tagMatch[0].length, -1);
    let attr: RegExpExecArray | null;
    while ((attr = attrRe.exec(attrText)) !== null) {
      const name = attr[1].toLowerCase();
      const value = attr[2] ?? attr[3] ?? attr[4] ?? '';
      el.setAttribute(name, value);
    }
    const parent = stack[stack.length - 1];
    el.parentElement = parent;
    el.parentNode = parent;
    parent.children.push(el);
    if (!VOID.has(tag) && !text.endsWith('/>')) stack.push(el);
  }
  return root;
}

export interface RuntimeHarness {
  dispatch: (payload: Record<string, unknown>) => Record<string, unknown>;
  document: FakeDocument;
  bridgeMessages: unknown[];
  refCount: () => number;
  /** Timers the runtime scheduled but has not fired yet (manual clock). */
  pendingTimerCount: () => number;
  /**
   * Fires every pending timer in delay order, including timers those
   * timers schedule. The runtime's clock is manual: nothing fires on
   * wall-clock time, so tests assert before/after firing instead of
   * sleeping past a debounce window (the old 350 ms sleeps flaked
   * under load when the 300 ms notice debounce had not elapsed).
   */
  runPendingTimers: () => void;
}

/** Loads a fixture HTML file and executes the bundled runtime against it. */
export function loadRuntime(fixture: string, href = 'https://example.com/page'): RuntimeHarness {
  const html = readFileSync(join(HERE, 'fixtures', fixture), 'utf8');
  return loadRuntimeHtml(html, href);
}

export function loadRuntimeHtml(html: string, href = 'https://example.com/page'): RuntimeHarness {
  FakeMutationObserver.instances = [];
  const document = new FakeDocument(parseHtml(html), href);
  const bridgeMessages: unknown[] = [];
  // Manual clock injected into the runtime sandbox (see RuntimeHarness).
  const timers = new Map<number, { fn: () => void; delay: number }>();
  let nextTimerId = 1;
  const fakeSetTimeout = (fn: () => void, delay = 0): number => {
    const id = nextTimerId++;
    timers.set(id, { fn, delay });
    return id;
  };
  const fakeClearTimeout = (id: number): void => {
    timers.delete(id);
  };
  const runPendingTimers = (): void => {
    for (let guard = 0; timers.size > 0; guard++) {
      if (guard > 1000) throw new Error('runPendingTimers: timers keep rescheduling');
      const [id, timer] = [...timers.entries()].sort((a, b) => a[1].delay - b[1].delay || a[0] - b[0])[0];
      timers.delete(id);
      timer.fn();
    }
  };
  class FakeInputElement extends FakeElement {}
  class FakeTextAreaElement extends FakeElement {}
  const sandbox: Record<string, unknown> = {
    document,
    location: document.location,
    innerWidth: 400,
    innerHeight: 800,
    scrollY: 0,
    scrollBy: () => undefined,
    getComputedStyle: (el: FakeElement) => el.style,
    MutationObserver: FakeMutationObserver,
    Event: FakeEvent,
    URL,
    console,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    HTMLInputElement: FakeInputElement,
    HTMLTextAreaElement: FakeTextAreaElement,
    webkit: {
      messageHandlers: {
        qutaiAgentBridge: {
          postMessage: (message: unknown) => bridgeMessages.push(message),
        },
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(RUNTIME_PATH, 'utf8'), sandbox);
  const runtime = sandbox.__qutaiAgentRuntime as {
    dispatch: (payload: Record<string, unknown>) => Record<string, unknown>;
    _refCount: () => number;
  };
  return {
    dispatch: (payload) => JSON.parse(JSON.stringify(runtime.dispatch(payload))) as Record<string, unknown>,
    document,
    bridgeMessages,
    refCount: () => runtime._refCount(),
    pendingTimerCount: () => timers.size,
    runPendingTimers,
  };
}

export const IDENTITY = {
  sessionId: 'session-1',
  documentEpoch: 1,
  routeRevision: 1,
  activeGeneration: 1,
};

export function observe(harness: RuntimeHarness, observationId = 'obs-1') {
  return harness.dispatch({ op: 'observe', identity: IDENTITY, observationId, maxRefs: 250 }) as {
    ok: boolean;
    refs: { refId: string; role: string; name: string; form: unknown; state: Record<string, unknown> }[];
    opaqueSurfaces: { kind: string; name: string }[];
    truncated: boolean;
    totalVisible: number;
  };
}
