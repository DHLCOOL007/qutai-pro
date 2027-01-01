/*
 * Qutai Pro — watch_chart_signal (hot-swappable remote watcher)
 *
 * Standalone plain JavaScript, safe to inject into a WebView page. It defines
 *   window.__qutaiWatchChartSignal(opts)  -> Promise<snapshot & {triggered, mode, reason?}>
 *   window.__qutaiWatchChartSnapshot(opts) -> snapshot (synchronous, no auto-expand click)
 * and, under Node (tests), module.exports = { watchChartSignal, chartSnapshot }.
 *
 * The app fetches this file from the user's Remote Watcher URL, caches it, and
 * injects it into the active tab for every watch_chart_signal call, so selector
 * fixes ship by editing this file on GitHub — never by rebuilding the .ipa.
 * A byte-identical copy is bundled in the app as the offline fallback.
 *
 * opts: { mode: 'entry'|'exit_or_flat'|'snapshot' (default 'entry'),
 *         timeoutSeconds: 5..3600 (default 120), pollMs: 500..5000 (default 1000),
 *         symbol: string (default 'BTCUSDT'), autoExpandPaperPanel: boolean (default true) }
 *
 * Snapshot: { o, h, l, c, ema9, ema21, signal: 'LONG'|'SHORT'|'WAIT', isPaperTrading,
 *             positionState: 'FLAT'|'OPEN'|'COLLAPSED'|'UNKNOWN', paperEquity, at, debug? }
 * debug { maLeafTexts (<=260 chars), bottomSample (<=180 chars) } is present ONLY when
 * ema9/ema21 is null or positionState is COLLAPSED/UNKNOWN, or a DOM order attempt failed.
 *
 * In-Browser Autonomous Scalping Engine: CONFIG-driven multi-trade autopilot in entry
 * mode (TP/SL/trailing/time exits, risk circuit breakers, persistent session state,
 * overlap guard), prepareWorkspace() frames the chart
 * (dismiss clutter, expand Paper Trading/Positions, Auto-scale ON, scroll to realtime),
 * mode 'entry' clicks the exact top-left BUY/SELL DOM button on a FLAT paper account
 * (20s cooldown, order-panel submission only for Market + Paper Trading), and a
 * pointer-events:none HUD pill makes every screenshot self-explaining. The return
 * payload stays strictly within the installed app's telemetry allowlist — no extra
 * fields; order outcomes are encoded in positionState/triggered/signal (+debug on failure).
 */
(function (global) {
  'use strict';

  var STRICT_DECIMAL = /^-?\d{1,3}(?:,\d{3})*\.\d+$/;
  var STRICT_DECIMAL_PLAIN = /^-?\d+\.\d+$/;
  var FLAT_MESSAGES = [
    'nothing to show yet',
    'no open positions',
    "don't have any open positions",
    'do not have any open positions',
    'there are no open positions',
    'no positions',
    'no active positions',
  ];

  function doc() {
    return global.document;
  }
  function viewportH() {
    return global.innerHeight || (doc() && doc().documentElement && doc().documentElement.clientHeight) || 0;
  }
  function rectOf(el) {
    try {
      return el.getBoundingClientRect();
    } catch (e) {
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
    }
  }
  var HUD_ID = '__qutaiWatcherHud';
  function inHud(el) {
    var cur = el;
    for (var i = 0; i < 8 && cur; i++) {
      if (cur.id === HUD_ID) return true;
      cur = cur.parentElement || cur.parentNode || cur.parent || null;
    }
    return false;
  }
  function visible(el) {
    if (!el || inHud(el)) return false;
    try {
      var r = rectOf(el);
      if (!r.width && !r.height) return false;
      var st = global.getComputedStyle ? global.getComputedStyle(el) : null;
      if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return false;
      return true;
    } catch (e) {
      return true;
    }
  }
  function clean(s) {
    return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  }
  /*
   * Text with a space between every text node. TradingView splits values across
   * spans with NO whitespace in raw textContent ("MA ribbonEMA 9EMA 21SMA 100
   * SMA 20049,300.8649,296.99"), so raw textContent must never be regexed for
   * numbers — joining leaf text nodes with ' ' keeps every token separate.
   */
  function spacedText(el) {
    if (!el) return '';
    try {
      var d = doc();
      if (d && d.createTreeWalker && global.NodeFilter) {
        var walker = d.createTreeWalker(el, global.NodeFilter.SHOW_TEXT, null);
        var parts = [];
        var node;
        while ((node = walker.nextNode())) {
          var t = clean(node.nodeValue);
          if (t && !inHud(node.parentElement || node.parentNode || node.parent)) parts.push(t);
        }
        if (parts.length) return parts.join(' ');
      }
    } catch (e) {}
    return clean(el.innerText || el.textContent || '');
  }
  function all(root, selector) {
    try {
      return Array.prototype.slice.call((root || doc()).querySelectorAll(selector));
    } catch (e) {
      return [];
    }
  }
  function first(root, selector) {
    try {
      return (root || doc()).querySelector(selector);
    } catch (e) {
      return null;
    }
  }
  function parseNum(s) {
    var n = parseFloat(String(s).replace(/,/g, ''));
    return isFinite(n) ? n : null;
  }
  function decimalsIn(text) {
    var m = String(text || '').match(/\b\d[\d,]*\.\d+\b/g) || [];
    return m.map(parseNum).filter(function (x) { return x !== null; });
  }
  function labelled(text, label) {
    var re = new RegExp('(?:^|[\\s·•|])' + label + '\\s*[:=]?\\s*(-?\\d[\\d,]*\\.?\\d*)');
    var m = String(text || '').match(re);
    return m ? parseNum(m[1]) : null;
  }
  function inLower(el, fraction) {
    var h = viewportH();
    if (!h) return true;
    return rectOf(el).top >= h * fraction;
  }
  function inUpper(el, fraction) {
    var h = viewportH();
    if (!h) return true;
    return rectOf(el).top < h * fraction;
  }

  /* ---------- OHLC legend ---------- */
  function readOhlc() {
    var legendEl = first(null, '[data-name="legend-series-item"]');
    var text = spacedText(legendEl);
    if (!text) {
      var cands = all(null, '[data-name*="legend"], [class*="legend"]');
      for (var i = 0; i < cands.length; i++) {
        var t = spacedText(cands[i]);
        if (/\bO\s*-?\d/.test(t) && /\bC\s*-?\d/.test(t)) { text = t; break; }
      }
    }
    var o = labelled(text, 'O');
    var h = labelled(text, 'H');
    var l = labelled(text, 'L');
    var c = labelled(text, 'C');
    if (o === null || c === null) {
      var dec = decimalsIn(text);
      if (dec.length >= 4) { o = dec[0]; h = dec[1]; l = dec[2]; c = dec[3]; }
    }
    return { o: o, h: h, l: l, c: c };
  }

  /* ---------- MA ribbon EMA 9 / EMA 21 (leaf-node parser) ---------- */
  function maRibbonRow() {
    var sources = all(null, '[data-name="legend-source-item"]');
    for (var i = 0; i < sources.length; i++) {
      if (/MA\s*ribbon/i.test(spacedText(sources[i]))) return sources[i];
    }
    // Fallback: a visible container in the top 45% of the viewport whose spaced
    // text names the MA ribbon and is short enough to be the legend row itself.
    var cands = all(null, 'div, span');
    var best = null;
    for (var j = 0; j < cands.length; j++) {
      var el = cands[j];
      if (!visible(el) || !inUpper(el, 0.45)) continue;
      var t = spacedText(el);
      if (t.length < 300 && /MA\s*ribbon/i.test(t)) {
        if (!best || t.length < spacedText(best).length) best = el;
      }
    }
    return best;
  }
  function leafDecimalTexts(row) {
    var texts = [];
    var seen = [];
    function take(el) {
      if (!el || seen.indexOf(el) !== -1) return;
      seen.push(el);
      var t = clean(el.textContent || '');
      if (STRICT_DECIMAL.test(t) || STRICT_DECIMAL_PLAIN.test(t)) texts.push(t);
    }
    all(row, '[data-name="legend-value-item"]').forEach(take);
    all(row, '[class*="valueValue"]').forEach(take);
    if (texts.length < 2) {
      // Leaf div/span nodes whose whole trimmed text is one strict decimal.
      all(row, 'div, span').forEach(function (el) {
        if (el.children && el.children.length) return;
        take(el);
      });
    }
    return texts;
  }
  function parentOf(el) {
    return el ? el.parentElement || el.parentNode || el.parent || null : null;
  }
  /* Visible text nodes under root (default body), each with its parent element. */
  function textNodesIn(rootEl) {
    var out = [];
    var d = doc();
    var root = rootEl || (d && d.body);
    if (!root || !d || !d.createTreeWalker || !global.NodeFilter) return out;
    try {
      var walker = d.createTreeWalker(root, global.NodeFilter.SHOW_TEXT, null);
      var node;
      while ((node = walker.nextNode())) {
        var t = clean(node.nodeValue);
        if (!t) continue;
        var parent = parentOf(node) || root;
        if (inHud(parent)) continue;
        if (parent && parent.getBoundingClientRect && !visible(parent)) continue;
        out.push({ node: node, text: t, parent: parent });
      }
    } catch (e) {}
    return out;
  }
  /* "MA ribbon" text node in the top half — zero dependence on legend data-names,
   * which current TradingView may not render at all (live iPad: 0 matches). */
  function maRibbonTextNode() {
    var h = viewportH();
    var nodes = textNodesIn(null);
    for (var i = 0; i < nodes.length; i++) {
      if (!/MA\s*ribbon/i.test(nodes[i].text)) continue;
      var r = nodes[i].parent ? rectOf(nodes[i].parent) : { top: 0 };
      if (h && r.top >= h * 0.5) continue;
      return nodes[i];
    }
    return null;
  }
  function filterEmaValues(values, c) {
    if (c !== null && c > 0) {
      return values.filter(function (v) { return v >= 0.5 * c && v <= 1.5 * c; });
    }
    return values.filter(function (v) {
      return v > 0 && v !== 9 && v !== 21 && v !== 100 && v !== 200;
    });
  }
  /*
   * Ancestor walk from the "MA ribbon" text node: smallest ancestor (<=6 levels)
   * that is not polluted by VWAP / the main OHLC legend and yields >=2 price-like
   * decimals (leaf strict-decimals, else space-joined text-node decimals after the
   * "MA ribbon" label). 1st = ema9, 2nd = ema21.
   */
  function emaFromAncestorWalk(c) {
    var hit = maRibbonTextNode();
    if (!hit || !hit.parent) return null;
    var el = hit.parent;
    for (var level = 0; level <= 6 && el; level++) {
      var text = spacedText(el);
      var polluted = /VWAP/i.test(text) || /\bO\s*-?[\d,]+\.\d+[\s\S]*\bH\s*-?[\d,]+\.\d+[\s\S]*\bL\s*-?[\d,]+\.\d+[\s\S]*\bC\s*-?[\d,]+\.\d+/.test(text);
      if (!polluted) {
        var values = leafDecimalTexts(el).map(parseNum).filter(function (x) { return x !== null; });
        if (values.length < 2) {
          var idx = text.search(/MA\s*ribbon/i);
          values = decimalsIn(idx >= 0 ? text.slice(idx) : text);
        }
        values = filterEmaValues(values, c);
        if (values.length >= 2) return values;
      }
      el = parentOf(el);
    }
    return null;
  }
  /* Debug: what TradingView actually rendered in the top-left chart area. */
  function topLeftTextSample() {
    var parts = [];
    var nodes = textNodesIn(null);
    for (var i = 0; i < nodes.length; i++) {
      var r = nodes[i].parent ? rectOf(nodes[i].parent) : { top: 0, left: 0 };
      if (r.top < 420 && r.left < 650) parts.push(nodes[i].text);
    }
    return parts.join(' ').slice(0, 260);
  }
  function readEma(c) {
    var values = emaFromAncestorWalk(c);
    var leafTexts = [];
    if (!values || values.length < 2) {
      // Fallback path: legend-source-item / short top container row.
      var row = maRibbonRow();
      leafTexts = row ? leafDecimalTexts(row) : [];
      var rowValues = leafTexts.map(parseNum).filter(function (x) { return x !== null; });
      if (rowValues.length < 2 && row) rowValues = decimalsIn(spacedText(row));
      rowValues = filterEmaValues(rowValues, c);
      if (!values || rowValues.length > values.length) values = rowValues;
    }
    values = values || [];
    var ema9 = values.length > 0 ? values[0] : null;
    var ema21 = values.length > 1 ? values[1] : null;
    return {
      ema9: ema9,
      ema21: ema21,
      maLeafTexts: (ema9 === null || ema21 === null
        ? topLeftTextSample() || leafTexts.join(' | ')
        : leafTexts.join(' | ')
      ).slice(0, 260),
    };
  }
  /* Legend expand chevron (top-left), used once when no "MA ribbon" text exists. */
  function legendExpandButton() {
    var named = all(
      null,
      '[data-name="legend-toggle-button"], [data-name="legend-collapse-button"], ' +
        '[data-name*="legend"][role="button"]',
    );
    for (var i = 0; i < named.length; i++) {
      var r = rectOf(named[i]);
      if (visible(named[i]) && r.left < 300 && r.top < 420) return named[i];
    }
    var buttons = all(null, 'button');
    for (var j = 0; j < buttons.length; j++) {
      var b = buttons[j];
      var br = rectOf(b);
      if (!visible(b)) continue;
      if (!(br.left < 220 && br.top >= 80 && br.top <= 360 && br.width <= 48 && br.height <= 48)) continue;
      if (all(b, 'svg').length > 0) return b;
    }
    return null;
  }

  /* ---------- Paper Trading panel / position state ---------- */
  function positionsTab() {
    var cands = all(null, '[role="tab"], button, div, span');
    var best = null;
    for (var i = 0; i < cands.length; i++) {
      var el = cands[i];
      if (!visible(el) || !inLower(el, 0.45)) continue;
      var t = spacedText(el);
      if (!/^positions\b/i.test(t) || t.length > 40) continue;
      if (!best || t.length < spacedText(best).length) best = el;
    }
    return best;
  }
  function tabBadge(tab) {
    if (!tab) return null;
    var t = spacedText(tab);
    var m = t.match(/positions\s*\(?\s*(\d+)\s*\)?/i);
    if (m) return parseInt(m[1], 10);
    var kids = all(tab, 'span, div');
    for (var i = 0; i < kids.length; i++) {
      var kt = clean(kids[i].textContent || '');
      if (/^\d+$/.test(kt)) return parseInt(kt, 10);
    }
    return null;
  }
  function tabActive(tab) {
    if (!tab) return false;
    try {
      if (tab.getAttribute && tab.getAttribute('aria-selected') === 'true') return true;
      var cls = String(tab.className || '');
      return /(^|[\s_-])(active|selected)([\s_-]|$)/i.test(cls);
    } catch (e) {
      return false;
    }
  }
  function paperToggle() {
    var cands = all(null, 'button, [role="button"], div, span');
    var best = null;
    for (var i = 0; i < cands.length; i++) {
      var el = cands[i];
      if (!visible(el) || !inLower(el, 0.55)) continue;
      var t = spacedText(el);
      if (!/^paper\s*trading\b/i.test(t) || t.length > 60) continue;
      if (!best || t.length < spacedText(best).length) best = el;
    }
    return best;
  }
  function lowerLeafTexts() {
    var out = [];
    var els = all(null, 'div, span, td, li, button, [role="tab"], [role="row"]');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!visible(el) || !inLower(el, 0.45)) continue;
      if (el.children && el.children.length > 12) continue;
      var t = spacedText(el);
      if (t && t.length <= 300) out.push(t);
    }
    return out;
  }
  function readPosition(symbol) {
    var tab = positionsTab();
    var toggle = paperToggle();
    var collapsed = !!toggle && !tab;
    var bodyText = spacedText(doc() && doc().body);
    var isPaperTrading = /paper\s*trading/i.test(bodyText) || !!toggle || !!tab;

    /* OPEN first (safety priority). */
    var open = false;
    var closeBtn = all(
      null,
      '[data-name="close-position-button"], [data-name="position-close-button"], ' +
        '[aria-label*="Close position" i], [title*="Close position" i]',
    ).some(visible);
    if (closeBtn) open = true;
    if (!open && all(null, '[data-name="position-tag"]').some(visible)) open = true;
    var badge = tabBadge(tab);
    if (!open && badge !== null && badge >= 1) open = true;

    var lower = lowerLeafTexts();
    var sym = String(symbol || 'BTCUSDT').toUpperCase();
    var positionRows = 0;
    for (var i = 0; i < lower.length; i++) {
      var t = lower[i];
      var up = t.toUpperCase();
      var hasSymbol = up.indexOf(sym) !== -1;
      var hasSide = /\b(long|short)\b/i.test(t);
      var hasQtyPnl = /[+-]?\d[\d,]*\.\d+\s*(usdt|usd|\$|%)/i.test(t) || /\bp&l\b|\bpnl\b/i.test(t);
      if (hasSymbol && (hasSide || hasQtyPnl)) positionRows++;
    }
    if (!open && positionRows > 0) open = true;

    /*
     * Account-summary metrics from the bottom Paper Trading text. On iPad the
     * summary stays visible even when the Positions table is compact/collapsed,
     * so margin/PnL/buffer reliably separate OPEN from FLAT (live sample:
     * "Unrealized PnL 0.00 ... Account margin 0.00 ... Margin buffer 100.00").
     */
    function metric(labelRe) {
      var m = bodyText.match(labelRe);
      return m ? parseNum(m[1]) : null;
    }
    var accountMargin = metric(/account\s*margin[^0-9+\-]{0,20}([+-]?\d[\d,]*\.?\d*)/i);
    var unrealizedPnl = metric(/\bunrealized\s*pnl[^0-9+\-]{0,20}([+-]?\d[\d,]*\.?\d*)/i);
    var marginBuffer = metric(/margin\s*buffer[^0-9+\-]{0,20}([+-]?\d[\d,]*\.?\d*)/i);
    var metricsOpen =
      (accountMargin !== null && accountMargin > 0) ||
      (unrealizedPnl !== null && Math.abs(unrealizedPnl) > 0) ||
      (marginBuffer !== null && marginBuffer < 99.99);

    var state;
    if (open || metricsOpen) {
      state = 'OPEN';
    } else {
      var lowerJoined = lower.join(' \n ').toLowerCase();
      var flatMsg = FLAT_MESSAGES.some(function (m) { return lowerJoined.indexOf(m) !== -1; });
      if (flatMsg) state = 'FLAT';
      else if (tab && tabActive(tab) && (badge === null || badge === 0) && positionRows === 0 && !collapsed) state = 'FLAT';
      else if (isPaperTrading && accountMargin === 0 && (unrealizedPnl === null || unrealizedPnl === 0)) state = 'FLAT';
      else if (collapsed) state = 'COLLAPSED';
      else state = 'UNKNOWN';
    }

    var paperEquity = null;
    var eq = bodyText.match(/(?:paper\s*)?equity[^0-9$€£-]{0,30}([$€£]\s*-?\d[\d,]*\.\d{2}|-?\d[\d,]*\.\d{2})/i);
    if (eq) paperEquity = eq[1].replace(/\s+/g, '');

    var bottomSample = '';
    var idx = bodyText.toLowerCase().indexOf('paper trading');
    bottomSample = (idx >= 0 ? bodyText.slice(idx, idx + 180) : lower.join(' | ').slice(0, 180)).slice(0, 180);

    return {
      isPaperTrading: isPaperTrading,
      positionState: state,
      paperEquity: paperEquity,
      collapsed: collapsed,
      bottomSample: bottomSample,
      accountMargin: accountMargin,
      unrealizedPnl: unrealizedPnl,
      marginBuffer: marginBuffer,
    };
  }

  /* ---------- Bracket / orders detection (HUD + post-order recheck) ---------- */
  function tabByName(name) {
    var re = new RegExp('^' + name + '\\b', 'i');
    var cands = all(null, '[role="tab"], button, div, span');
    var best = null;
    for (var i = 0; i < cands.length; i++) {
      var el = cands[i];
      if (!visible(el) || !inLower(el, 0.45)) continue;
      var t = spacedText(el);
      if (!re.test(t) || t.length > 40) continue;
      if (!best || t.length < spacedText(best).length) best = el;
    }
    return best;
  }
  function bracketsVisible() {
    var orders = tabByName('orders');
    var badge = null;
    if (orders) {
      var m = spacedText(orders).match(/orders\s*\(?\s*(\d+)\s*\)?/i);
      if (m) badge = parseInt(m[1], 10);
      else {
        var kids = all(orders, 'span, div');
        for (var i = 0; i < kids.length; i++) {
          var kt = clean(kids[i].textContent || '');
          if (/^\d+$/.test(kt)) { badge = parseInt(kt, 10); break; }
        }
      }
    }
    if (badge !== null && badge >= 2) return true;
    if (all(null, '[data-name*="order-tag"], [data-name*="bracket"], [data-name*="tp-sl"], [data-name*="take-profit"], [data-name*="stop-loss"]').some(visible)) return true;
    var tags = all(null, 'div, span');
    for (var j = 0; j < tags.length; j++) {
      var el = tags[j];
      if (!visible(el)) continue;
      var r = rectOf(el);
      if (r.width > 160 || r.height > 48) continue;
      if (/^(TP|SL)\b/.test(clean(el.textContent || ''))) return true;
    }
    return false;
  }

  /* ================= Autonomous scalping engine ================= */
  var CONFIG = {
    TP_PCT: 0.18,
    SL_PCT: 0.12,
    TRAIL_ARM_PCT: 0.11,
    TRAIL_OFFSET_PCT: 0.06,
    MAX_HOLD_SEC: 1200,
    MIN_EMA_SPREAD_PCT: 0.005,
    MAX_CHASE_PCT: 0.25,
    COOLDOWN_AFTER_WIN_SEC: 10,
    COOLDOWN_AFTER_LOSS_SEC: 25,
    MAX_CONSECUTIVE_LOSSES: 4,
    MAX_SESSION_LOSS_USD: 25,
    MAX_BAD_READ_TICKS: 15,
    STALE_FEED_SEC: 180,
  };

  function clickEl(el) {
    if (!el) return false;
    try { el.click(); return true; } catch (e) { return false; }
  }
  function delay(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }
  function realisticClick(el) {
    if (!el) return false;
    var types = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
    var dispatched = false;
    try {
      if (el.dispatchEvent && (global.PointerEvent || global.MouseEvent)) {
        var r = rectOf(el);
        var init = {
          bubbles: true, cancelable: true, view: global,
          clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
          button: 0, buttons: 1, pointerId: 1, pointerType: 'touch', isPrimary: true,
        };
        types.forEach(function (type) {
          var ev = null;
          try { ev = global.PointerEvent ? new global.PointerEvent(type, init) : null; } catch (e) {}
          if (!ev) { try { ev = new global.MouseEvent(type, init); } catch (e2) {} }
          if (ev) { el.dispatchEvent(ev); dispatched = true; }
        });
      }
    } catch (e) {}
    if (!dispatched) return clickEl(el);
    return true;
  }
  function dispatchEscape() {
    try {
      var d = doc();
      if (!d || !d.dispatchEvent || !global.KeyboardEvent) return false;
      d.dispatchEvent(new global.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
      try { d.dispatchEvent(new global.KeyboardEvent('keyup', { key: 'Escape', code: 'Escape', bubbles: true })); } catch (e) {}
      return true;
    } catch (e) { return false; }
  }
  function ancestorInfo(el, levels) {
    var parts = [];
    var cur = el;
    for (var i = 0; i < (levels || 6) && cur; i++) {
      parts.push(
        String(cur.className || '') + ' ' +
        (cur.getAttribute ? (cur.getAttribute('data-name') || '') + ' ' + (cur.getAttribute('role') || '') + ' ' + (cur.getAttribute('aria-label') || '') : ''),
      );
      cur = parentOf(cur);
    }
    return parts.join(' ');
  }
  function session() {
    if (!global.__qutaiSession || typeof global.__qutaiSession !== 'object') {
      global.__qutaiSession = {
        startEquity: null, trades: 0, wins: 0, losses: 0, consecutiveLosses: 0,
        sessionPnlUsd: 0, peakPnlPct: 0, entryTs: null, entrySide: null, entryPrice: null,
        entryEquity: null, lastCloseTs: null, lastOutcome: null, lastPrice: null,
        lastPriceChangeTs: null, lastAction: 'INIT', lastPnlPct: null, stoppedReason: null,
      };
    }
    return global.__qutaiSession;
  }
  function equityNum(snap) {
    return snap && snap.paperEquity ? parseNum(String(snap.paperEquity).replace(/[$€£]/g, '')) : null;
  }

  /* ---------- HUD heartbeat (pointer-events:none, excluded from parsers) ---------- */
  function fmtSigned(v, digits) {
    if (v === null || v === undefined || !isFinite(v)) return '--';
    return (v >= 0 ? '+' : '') + v.toFixed(digits === undefined ? 2 : digits);
  }
  function clockStr(ts) {
    var d = new Date(ts || Date.now());
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function updateHud(snap, state) {
    try {
      var d = doc();
      if (!d || !d.createElement || !d.body || !d.body.appendChild) return null;
      var hud = d.getElementById ? d.getElementById(HUD_ID) : null;
      if (!hud) {
        hud = d.createElement('div');
        hud.id = HUD_ID;
        if (hud.setAttribute) hud.setAttribute('aria-hidden', 'true');
        d.body.appendChild(hud);
      }
      var s = session();
      var pos = snap && snap.positionState ? snap.positionState : 'UNKNOWN';
      var line1;
      var color = '#FFFFFF';
      if (s.stoppedReason) {
        line1 = '[' + clockStr() + '] STOPPED: ' + s.stoppedReason;
        color = '#FF7A7A';
      } else if (pos === 'OPEN') {
        line1 = '[' + clockStr() + '] OPEN ' + (s.entrySide || '') + ' ' + fmtSigned(state && state.pnlPct) + '% | PEAK ' + fmtSigned(s.peakPnlPct) + '%';
        color = state && state.pnlPct !== null && state.pnlPct < 0 ? '#FFC857' : '#7CFC9A';
      } else {
        line1 = '[' + clockStr() + '] SCANNING | ' + pos + ' | W:' + s.wins + ' L:' + s.losses +
          ' ($' + fmtSigned(s.sessionPnlUsd) + ')';
        color = snap && snap.signal && snap.signal !== 'WAIT' ? '#7CFC9A' : '#FFC857';
      }
      var brk = state && state.hasNativeBrackets ? 'OK' : pos === 'OPEN' ? 'AUTO' : 'NONE';
      var tail = s.lastAction || 'SCAN';
      if (state && state.cooldownSec > 0) tail = 'COOLDOWN ' + Math.ceil(state.cooldownSec) + 's';
      if (s.stoppedReason) tail = 'STOPPED: ' + s.stoppedReason;
      var line2 =
        'E9:' + (snap && snap.ema9 !== null && snap.ema9 !== undefined ? Math.round(snap.ema9) : '--') +
        ' E21:' + (snap && snap.ema21 !== null && snap.ema21 !== undefined ? Math.round(snap.ema21) : '--') +
        ' | BRK:' + brk + ' | LAST: ' + tail;
      hud.style.cssText =
        'position:fixed;top:52px;right:12px;z-index:2147483640;pointer-events:none;' +
        'background:rgba(10,12,16,0.85);color:' + color + ';font:600 12px/1.45 -apple-system,Helvetica,Arial,sans-serif;' +
        'padding:6px 10px;border-radius:12px;max-width:280px;white-space:pre-line;overflow:hidden;' +
        'box-shadow:0 2px 10px rgba(0,0,0,0.35);text-align:center;';
      hud.textContent = line1 + '\n' + line2;
      return hud;
    } catch (e) { return null; }
  }

  /* ---------- Workspace maintenance (never collapses open paper panel) ---------- */
  function paperPanelOpen() {
    var nodes = textNodesIn(null);
    for (var i = 0; i < nodes.length; i++) {
      var t = nodes[i].text;
      if (!/^(positions|account margin|unrealized pnl|close all positions)\b/i.test(t)) continue;
      var r = nodes[i].parent ? rectOf(nodes[i].parent) : { height: 0, top: 0 };
      if (r.height > 0 && inLower(nodes[i].parent, 0.4)) return true;
    }
    return false;
  }
  function dismissClutter() {
    var acted = false;
    var els = all(null, 'div, span, button');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!visible(el) || !inUpper(el, 0.5)) continue;
      var t = spacedText(el);
      if (t.length > 90 || !/VWAP/i.test(t)) continue;
      var selected = /(^|[\s_-])(selected|active|highlighted)([\s_-]|$)/i.test(String(el.className || '')) ||
        (el.getAttribute && el.getAttribute('aria-selected') === 'true');
      if (selected) { if (dispatchEscape()) acted = true; break; }
    }
    var buttons = all(null, 'button, [role="button"]');
    for (var j = 0; j < buttons.length; j++) {
      var b = buttons[j];
      if (!visible(b)) continue;
      var label = clean(
        (b.getAttribute ? (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.getAttribute('data-name') || '') : '') +
        ' ' + clean(b.textContent || ''),
      );
      if (/close[\s-]*position/i.test(label)) continue;
      var isClose = /^[×✕✖xX]$/.test(clean(b.textContent || '')) || /\bclose\b/i.test(label);
      if (!isClose) continue;
      var info = ancestorInfo(b, 7);
      if (/order|position|ticket|trade-panel|trading-panel/i.test(info)) continue;
      var modalish = /modal|dialog|popup|promo|upsell|cookie|banner|overlay|paywall|offer/i.test(info);
      if (!modalish) {
        var anc = parentOf(b);
        var ancText = anc ? spacedText(anc) : '';
        var grand = anc ? parentOf(anc) : null;
        if (grand) ancText += ' ' + spacedText(grand);
        if (/close position|close all|order ticket/i.test(ancText)) continue;
        modalish = /cookie|promo|upgrade|upsell|subscribe|special offer|welcome|go premium|try (pro|premium)/i.test(ancText);
      }
      if (modalish && realisticClick(b)) acted = true;
    }
    return acted;
  }
  function autoScaleButton() {
    var named = all(null, '[data-name="auto-scale"], [aria-label*="auto" i][aria-label*="scale" i]');
    for (var i = 0; i < named.length; i++) if (visible(named[i])) return named[i];
    var h = viewportH();
    var w = global.innerWidth || 0;
    var buttons = all(null, 'button, [role="button"], div');
    var best = null;
    for (var j = 0; j < buttons.length; j++) {
      var el = buttons[j];
      if (!visible(el)) continue;
      var t = clean(el.textContent || '');
      if (t !== 'A' && !/^auto$/i.test(t)) continue;
      var r = rectOf(el);
      if (r.width > 64 || r.height > 48) continue;
      if (h && r.top < h * 0.55) continue;
      if (w && r.left < w * 0.5) continue;
      if (!best || r.width * r.height < rectOf(best).width * rectOf(best).height) best = el;
    }
    return best;
  }
  function isActiveToggle(el) {
    if (!el) return false;
    try {
      if (el.getAttribute && el.getAttribute('aria-pressed') === 'true') return true;
      if (el.getAttribute && el.getAttribute('aria-selected') === 'true') return true;
      return /(^|[\s_-])(active|selected|isActive|is-active)([\s_-]|$)/i.test(String(el.className || ''));
    } catch (e) { return false; }
  }
  function realtimeButton() {
    var named = all(null,
      '[data-name*="scroll-to-realtime"], [data-name*="go-to-realtime"], [data-name*="realtime"], ' +
      '[aria-label*="realtime" i], [aria-label*="latest bar" i], [title*="realtime" i], [title*="latest" i]');
    for (var i = 0; i < named.length; i++) if (visible(named[i])) return named[i];
    return null;
  }
  /* Expand paper drawer ONLY if no panel content is visible; never collapse it. */
  async function ensurePaperPanel(opts) {
    if (opts.autoExpandPaperPanel === false) return false;
    if (paperPanelOpen()) {
      var tab = positionsTab();
      if (tab && !tabActive(tab)) { clickEl(tab); await delay(300); return true; }
      return false;
    }
    var toggle = paperToggle();
    if (toggle && clickEl(toggle)) {
      await delay(600);
      var tab2 = positionsTab();
      if (tab2 && !tabActive(tab2)) clickEl(tab2);
      return true;
    }
    return false;
  }
  async function prepareWorkspace(opts, run) {
    try { dismissClutter(); } catch (e) {}
    try {
      if (!maRibbonTextNode() && run && !run.legendExpandTried) {
        run.legendExpandTried = true;
        var chevron = legendExpandButton();
        if (chevron && clickEl(chevron)) await delay(400);
      }
    } catch (e2) {}
    try {
      var scale = autoScaleButton();
      if (scale && !isActiveToggle(scale)) realisticClick(scale);
    } catch (e3) {}
    try {
      var now = Date.now();
      if (now - (Number(global.__qutaiLastRealtimeClickTs) || 0) >= 30000) {
        var rt = realtimeButton();
        if (rt) { global.__qutaiLastRealtimeClickTs = now; realisticClick(rt); }
      }
    } catch (e4) {}
    try { await ensurePaperPanel(opts); } catch (e5) {}
  }

  /* ---------- Open position parsing / adoption ---------- */
  function positionRowEl(symbol) {
    var sym = String(symbol || 'BTCUSDT').toUpperCase();
    var els = all(null, 'div, span, td, tr, li, [role="row"]');
    var best = null;
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!visible(el) || !inLower(el, 0.4)) continue;
      var t = spacedText(el);
      if (t.length > 340) continue;
      if (t.toUpperCase().indexOf(sym) === -1) continue;
      if (!/\b(long|short)\b/i.test(t)) continue;
      if (!best || t.length < spacedText(best).length) best = el;
    }
    return best;
  }
  function parseOpenPosition(snap, opts) {
    var pos = readPosition(opts.symbol);
    var row = positionRowEl(opts.symbol);
    var side = null;
    var avgFill = null;
    var hasNativeBrackets = false;
    if (row) {
      var t = spacedText(row);
      if (/\bshort\b/i.test(t)) side = 'SHORT';
      else if (/\blong\b/i.test(t)) side = 'LONG';
      var c = snap && snap.c;
      var prices = decimalsIn(t).filter(function (v) {
        return c && c > 0 ? v >= 0.5 * c && v <= 1.5 * c : v > 100;
      });
      if (prices.length) avgFill = prices[0];
      // Row columns: Symbol Side Qty AvgFill TP SL Last PnL — TP/SL present means
      // >=4 price-range decimals (avg, TP, SL, last); dashes leave only avg+last.
      if (prices.length >= 4) hasNativeBrackets = true;
      if (/\b(take profit|stop loss)\b/i.test(t) && prices.length >= 3) hasNativeBrackets = true;
    }
    if (!hasNativeBrackets && pos.positionState === 'OPEN') {
      try { hasNativeBrackets = bracketsVisible(); } catch (e) {}
    }
    return {
      isPaperTrading: pos.isPaperTrading,
      positionState: pos.positionState,
      paperEquity: pos.paperEquity,
      collapsed: pos.collapsed,
      bottomSample: pos.bottomSample,
      accountMargin: pos.accountMargin,
      unrealizedPnl: pos.unrealizedPnl,
      marginBuffer: pos.marginBuffer,
      side: side,
      avgFill: avgFill,
      hasNativeBrackets: hasNativeBrackets,
      row: row,
    };
  }
  function chartSnapshot(opts) {
    opts = opts || {};
    var ohlc = readOhlc();
    var ema = readEma(ohlc.c);
    var pos = readPosition(opts.symbol);
    var signal = 'WAIT';
    if (ohlc.o !== null && ohlc.c !== null && ema.ema9 !== null && ema.ema21 !== null) {
      if (ema.ema9 > ema.ema21 && ohlc.c > ema.ema9 && ohlc.c > ohlc.o) signal = 'LONG';
      else if (ema.ema9 < ema.ema21 && ohlc.c < ema.ema9 && ohlc.c < ohlc.o) signal = 'SHORT';
    }
    var snap = {
      o: ohlc.o, h: ohlc.h, l: ohlc.l, c: ohlc.c,
      ema9: ema.ema9, ema21: ema.ema21, signal: signal,
      isPaperTrading: pos.isPaperTrading, positionState: pos.positionState,
      paperEquity: pos.paperEquity, at: new Date().toISOString(),
    };
    if (ema.ema9 === null || ema.ema21 === null || pos.positionState === 'COLLAPSED' || pos.positionState === 'UNKNOWN') {
      snap.debug = {
        maLeafTexts: String(ema.maLeafTexts || '').slice(0, 260),
        bottomSample: String(pos.bottomSample || '').slice(0, 180),
      };
    }
    return snap;
  }
  function payload(mode, triggered, snap, reason, debugText) {
    var out = {
      triggered: triggered === true,
      mode: mode,
      o: snap ? snap.o : null, h: snap ? snap.h : null, l: snap ? snap.l : null, c: snap ? snap.c : null,
      ema9: snap ? snap.ema9 : null, ema21: snap ? snap.ema21 : null,
      signal: snap ? snap.signal : 'WAIT',
      isPaperTrading: snap ? snap.isPaperTrading === true : false,
      positionState: snap ? snap.positionState : 'UNKNOWN',
      paperEquity: snap ? snap.paperEquity : null,
      at: new Date().toISOString(),
    };
    if (reason === 'timeout') out.reason = 'timeout';
    if (debugText) {
      out.debug = {
        maLeafTexts: String(debugText).slice(0, 180),
        bottomSample: String((snap && snap.debug && snap.debug.bottomSample) || debugText).slice(0, 180),
      };
    } else if (snap && snap.debug) {
      out.debug = snap.debug;
    }
    return out;
  }

  /* ---------- DOM entry / exit ---------- */
  function findTopLeftTradeButtons() {
    var cands = all(null, 'button, [role="button"], div');
    var buy = null;
    var sell = null;
    for (var i = 0; i < cands.length; i++) {
      var el = cands[i];
      if (!visible(el)) continue;
      var r = rectOf(el);
      if (!(r.top >= 40 && r.top <= 260 && r.left <= 520)) continue;
      if (!(r.width >= 48 && r.width <= 220 && r.height >= 26 && r.height <= 80)) continue;
      var t = spacedText(el);
      if (/VWAP/i.test(t)) continue;
      if (!/\d[\d,]*\.\d+/.test(t)) continue;
      var hasBuy = /\bBUY\b/i.test(t);
      var hasSell = /\bSELL\b/i.test(t);
      var area = r.width * r.height;
      if (hasSell && !hasBuy && (!sell || area < rectOf(sell).width * rectOf(sell).height)) sell = el;
      if (hasBuy && !hasSell && (!buy || area < rectOf(buy).width * rectOf(buy).height)) buy = el;
    }
    return { buy: buy, sell: sell };
  }
  function findOrderPanel() {
    var cands = all(null, '[role="dialog"], div');
    var best = null;
    for (var i = 0; i < cands.length; i++) {
      var el = cands[i];
      if (!visible(el)) continue;
      var r = rectOf(el);
      if (r.width < 180 || r.height < 120) continue;
      var info = ancestorInfo(el, 2);
      var t = spacedText(el);
      var looksPanel = /order/i.test(info) ||
        (/order/i.test(t) && /\b(buy|sell)\b/i.test(t) && /(quantity|qty|market|limit|take profit|stop loss)/i.test(t));
      if (!looksPanel || t.length > 4000) continue;
      if (!best || t.length < spacedText(best).length) best = el;
    }
    return best;
  }
  function smallestClickableIn(root, textRe, excludeRe) {
    var cands = all(root, 'button, [role="button"], div, span');
    var best = null;
    for (var i = 0; i < cands.length; i++) {
      var el = cands[i];
      if (!visible(el)) continue;
      var t = spacedText(el);
      if (!textRe.test(t)) continue;
      if (excludeRe && excludeRe.test(t)) continue;
      var r = rectOf(el);
      if (r.width < 24 || r.height < 18 || r.width > 420 || r.height > 90) continue;
      if (!best || r.width * r.height < rectOf(best).width * rectOf(best).height) best = el;
    }
    return best;
  }
  async function enterPositionDom(signal, snap, opts) {
    var s = session();
    var side = signal === 'LONG' ? 'buy' : 'sell';
    var buttons = findTopLeftTradeButtons();
    var target = side === 'buy' ? buttons.buy : buttons.sell;
    if (!target) { s.lastAction = 'ENTER FAIL NO BTN'; return false; }
    global.__qutaiLastDomOrderTs = Date.now(); // 20s click lock, stamped before clicking
    realisticClick(target);
    await delay(900);
    var panel = null;
    try { panel = findOrderPanel(); } catch (e) {}
    if (panel) {
      var panelText = spacedText(panel);
      if (!/paper/i.test(panelText)) { s.lastAction = 'ENTER BLOCKED NON-PAPER PANEL'; return false; }
      var marketBtn = smallestClickableIn(panel, /^\s*market\s*$/i, null);
      if (marketBtn && !isActiveToggle(marketBtn)) { realisticClick(marketBtn); await delay(300); }
      var preset = smallestClickableIn(panel, /scalp\s*035[\s-]*020/i, null);
      if (preset) { realisticClick(preset); await delay(200); }
      var submit = smallestClickableIn(panel, side === 'buy' ? /^\s*buy\b/i : /^\s*sell\b/i, /scalp/i);
      if (!submit) { s.lastAction = 'ENTER FAIL NO SUBMIT'; return false; }
      realisticClick(submit);
      await delay(1200);
      var panel2 = null;
      try { panel2 = findOrderPanel(); } catch (e2) {}
      if (panel2) {
        var closeBtn = smallestClickableIn(panel2, /^[×✕✖xX]$/, null) ||
          all(panel2, '[aria-label*="close" i], [data-name*="close"]').filter(visible)[0];
        if (closeBtn && !/close[\s-]*position/i.test(
          (closeBtn.getAttribute ? (closeBtn.getAttribute('aria-label') || '') : ''))) realisticClick(closeBtn);
      }
    }
    s.entryPrice = snap.c;
    s.entrySide = signal;
    s.entryTs = Date.now();
    s.peakPnlPct = 0;
    s.entryEquity = equityNum(snap);
    s.lastAction = 'ENTER ' + signal;
    return true;
  }
  function confirmModalClick() {
    var dialogs = all(null, '[role="dialog"], [role="alertdialog"], div');
    for (var i = 0; i < dialogs.length; i++) {
      var el = dialogs[i];
      if (!visible(el)) continue;
      var t = spacedText(el);
      if (t.length > 600) continue;
      if (!/close (position|all)|confirm/i.test(t)) continue;
      var btn = smallestClickableIn(el, /^\s*(confirm|yes|close position|close all( positions)?)\s*$/i, null) ||
        smallestClickableIn(el, /\b(confirm|yes)\b/i, /cancel|keep/i);
      if (btn) { realisticClick(btn); return true; }
    }
    return false;
  }
  function closeAllButton() {
    var cands = all(null, 'button, [role="button"], div, span');
    var best = null;
    for (var i = 0; i < cands.length; i++) {
      var el = cands[i];
      if (!visible(el) || !inLower(el, 0.4)) continue;
      var t = spacedText(el);
      if (!/^close all positions\b/i.test(t) || t.length > 40) continue;
      if (!best || t.length < spacedText(best).length) best = el;
    }
    return best;
  }
  async function closePositionDom(reason, snap, opts) {
    var s = session();
    s.lastAction = 'CLOSE ' + reason;
    await ensurePaperPanel(opts);
    var tab = positionsTab();
    if (tab && !tabActive(tab)) { clickEl(tab); await delay(300); }
    var row = positionRowEl(opts.symbol);
    var closeBtn = null;
    if (row) {
      closeBtn = all(row,
        '[data-name="close-position-button"], [data-name="position-close-button"], ' +
        '[aria-label*="Close position" i], [title*="Close position" i]').filter(visible)[0] || null;
      if (!closeBtn) {
        var clickables = all(row, 'button, [role="button"]').filter(function (el) {
          if (!visible(el)) return false;
          var label = clean((el.getAttribute ? (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '') : '') +
            ' ' + clean(el.textContent || ''));
          return !/edit|pencil|modify|✎|✏/i.test(label);
        });
        clickables.sort(function (a, b) { return rectOf(b).left - rectOf(a).left; });
        closeBtn = clickables[0] || null;
      }
    }
    if (!closeBtn) {
      closeBtn = all(null,
        '[data-name="close-position-button"], [data-name="position-close-button"], ' +
        '[aria-label*="Close position" i], [title*="Close position" i]').filter(visible)[0] || null;
    }
    if (closeBtn) {
      try { if (closeBtn.scrollIntoView) closeBtn.scrollIntoView({ block: 'nearest', inline: 'end' }); } catch (e) {}
      realisticClick(closeBtn);
      await delay(600);
      confirmModalClick();
      await delay(1200);
      var after = chartSnapshot(opts);
      if (after.positionState !== 'OPEN') return true;
    }
    var allBtn = closeAllButton();
    if (allBtn) {
      realisticClick(allBtn);
      await delay(600);
      confirmModalClick();
      await delay(1200);
      return chartSnapshot(opts).positionState !== 'OPEN';
    }
    return false;
  }

  /* ---------- Engine ---------- */
  function pnlPctFor(s, c) {
    if (!s.entryPrice || !c || !s.entrySide) return null;
    var raw = ((c - s.entryPrice) / s.entryPrice) * 100;
    return s.entrySide === 'SHORT' ? -raw : raw;
  }
  function cooldownRemainingSec(s, now) {
    if (!s.lastCloseTs || !s.lastOutcome) return 0;
    var wait = (s.lastOutcome === 'WIN' ? CONFIG.COOLDOWN_AFTER_WIN_SEC : CONFIG.COOLDOWN_AFTER_LOSS_SEC) * 1000;
    var left = s.lastCloseTs + wait - now;
    return left > 0 ? left / 1000 : 0;
  }
  async function accountClose(s, opts, run) {
    await delay(1200); // equity settle
    var snap = null;
    try { snap = chartSnapshot(opts); } catch (e) {}
    var eq = equityNum(snap);
    var delta = eq !== null && s.entryEquity !== null && s.entryEquity !== undefined ? eq - s.entryEquity : null;
    var pnl = s.lastPnlPct;
    var win;
    if (delta !== null && delta !== 0) win = delta > 0;
    else win = pnl !== null && pnl !== undefined ? pnl > 0 : false;
    s.trades += 1;
    if (win) { s.wins += 1; s.consecutiveLosses = 0; s.lastOutcome = 'WIN'; }
    else { s.losses += 1; s.consecutiveLosses += 1; s.lastOutcome = 'LOSS'; }
    if (delta !== null) s.sessionPnlUsd += delta;
    else if (pnl !== null && pnl !== undefined && s.entryPrice) s.sessionPnlUsd += (pnl / 100) * s.entryPrice * 0.01;
    s.lastCloseTs = Date.now();
    s.lastAction = 'CLOSED ' + s.lastOutcome + ' ' + fmtSigned(pnl) + '%';
    s.entryPrice = null; s.entrySide = null; s.entryTs = null; s.entryEquity = null; s.peakPnlPct = 0;
    run.wasOpen = false;
    return snap;
  }
  function hardStopReason(s, run) {
    if (run.paperLostStreak >= 3) return 'PAPER TRADING LOST';
    if (s.consecutiveLosses >= CONFIG.MAX_CONSECUTIVE_LOSSES) return 'RISK LIMIT CONSECUTIVE LOSSES';
    if (s.sessionPnlUsd <= -CONFIG.MAX_SESSION_LOSS_USD) return 'RISK LIMIT SESSION LOSS';
    if (run.badReadStreak >= CONFIG.MAX_BAD_READ_TICKS) return 'BAD DOM READS';
    return null;
  }

  async function watchChartSignal(opts) {
    opts = opts || {};
    var mode = opts.mode === 'exit_or_flat' || opts.mode === 'snapshot' ? opts.mode : 'entry';
    var timeoutSeconds = Math.min(3600, Math.max(1, Number(opts.timeoutSeconds) || 120));
    var pollMs = Math.min(5000, Math.max(50, Number(opts.pollMs) || 1000));
    var s = session();
    global.__qutaiRunId = (Number(global.__qutaiRunId) || 0) + 1;
    var myRunId = global.__qutaiRunId;
    var run = {
      legendExpandTried: false, badReadStreak: 0, paperLostStreak: 0,
      wasOpen: false, lastPrepareTs: 0, lastCloseAttemptTs: 0, adopted: false,
    };
    function superseded() { return myRunId !== global.__qutaiRunId; }

    if (mode === 'snapshot') {
      var snap0 = chartSnapshot(opts); // strictly read-only: no clicks
      var pos0 = parseOpenPosition(snap0, opts);
      if (pos0.positionState === 'OPEN' && pos0.avgFill && !s.entryPrice) {
        s.entryPrice = pos0.avgFill; s.entrySide = pos0.side; // adopt read-only
      }
      updateHud(snap0, { pnlPct: pnlPctFor(s, snap0.c), hasNativeBrackets: pos0.hasNativeBrackets, cooldownSec: 0 });
      return payload(mode, true, snap0, null, null);
    }

    s.stoppedReason = null;
    var deadline = Date.now() + timeoutSeconds * 1000;
    var latest = null;
    await prepareWorkspace(opts, run);
    run.lastPrepareTs = Date.now();

    while (!superseded()) {
      var snap = null;
      var pos = null;
      try {
        snap = chartSnapshot(opts);
        pos = parseOpenPosition(snap, opts);
        snap.positionState = pos.positionState;
        snap.isPaperTrading = pos.isPaperTrading;
        snap.paperEquity = pos.paperEquity;
      } catch (e) {
        run.badReadStreak += 1;
        snap = latest;
      }
      if (snap) latest = snap;
      var now = Date.now();

      if (snap && snap.c !== null && snap.c !== undefined) {
        if (s.lastPrice === null || snap.c !== s.lastPrice) {
          s.lastPrice = snap.c;
          s.lastPriceChangeTs = now;
        }
      }
      var badRead = !snap || snap.c === null || snap.c === undefined ||
        (pos && pos.positionState === 'FLAT' && (snap.ema9 === null || snap.ema21 === null));
      if (badRead) run.badReadStreak += 1; else run.badReadStreak = 0;
      if (pos && pos.isPaperTrading !== true) run.paperLostStreak += 1; else run.paperLostStreak = 0;
      if (s.startEquity === null && snap) s.startEquity = equityNum(snap);

      // Adopt / refresh open position identity.
      var pnlPct = null;
      if (pos && pos.positionState === 'OPEN') {
        if (!run.wasOpen && !s.entryPrice && pos.avgFill === null) {
          await ensurePaperPanel(opts); // drawer may hide avgFill; expand first
          try { pos = parseOpenPosition(snap, opts); } catch (e2) {}
        }
        if (pos.side) s.entrySide = pos.side;
        if (pos.avgFill) s.entryPrice = pos.avgFill;
        if (!s.entryTs) s.entryTs = now;
        if (s.entryEquity === null || s.entryEquity === undefined) s.entryEquity = equityNum(snap);
        pnlPct = pnlPctFor(s, snap && snap.c);
        if (pnlPct !== null) {
          s.lastPnlPct = pnlPct;
          if (pnlPct > s.peakPnlPct) s.peakPnlPct = pnlPct;
        }
        run.wasOpen = true;
      }

      // OPEN -> FLAT transition: accounting (native brackets or our close).
      if (pos && pos.positionState === 'FLAT' && run.wasOpen) {
        var settled = await accountClose(s, opts, run);
        if (settled) { latest = settled; snap = settled; }
        pos = parseOpenPosition(snap, opts);
      }

      var cdSec = cooldownRemainingSec(s, Date.now());
      updateHud(snap, {
        pnlPct: pnlPct,
        hasNativeBrackets: pos ? pos.hasNativeBrackets : false,
        cooldownSec: cdSec,
      });

      var stop = hardStopReason(s, run);
      if (stop) {
        s.stoppedReason = stop;
        s.lastAction = 'STOPPED: ' + stop;
        updateHud(snap, { pnlPct: pnlPct, hasNativeBrackets: pos ? pos.hasNativeBrackets : false, cooldownSec: 0 });
        return payload(mode, true, snap, null, 'STOPPED: ' + stop);
      }

      if (mode === 'exit_or_flat' && pos && pos.positionState === 'FLAT') {
        return payload(mode, true, snap, null, null);
      }

      // Manage open position exits (only when no native brackets).
      if (pos && pos.positionState === 'OPEN' && !pos.hasNativeBrackets && pnlPct !== null) {
        var holdSec = s.entryTs ? (now - s.entryTs) / 1000 : 0;
        var exitReason = null;
        if (pnlPct >= CONFIG.TP_PCT) exitReason = 'TP';
        else if (pnlPct <= -CONFIG.SL_PCT) exitReason = 'SL';
        else if (s.peakPnlPct >= CONFIG.TRAIL_ARM_PCT && pnlPct <= s.peakPnlPct - CONFIG.TRAIL_OFFSET_PCT) exitReason = 'TRAIL';
        else if (holdSec >= CONFIG.MAX_HOLD_SEC) exitReason = 'TIME';
        if (exitReason && now - run.lastCloseAttemptTs >= 5000) {
          run.lastCloseAttemptTs = now;
          await closePositionDom(exitReason, snap, opts);
          continue; // re-read immediately; accounting on FLAT transition
        }
      }

      // Entries (entry mode, FLAT, paper, fresh, spread/chase/cooldown guards).
      if (mode === 'entry' && pos && pos.positionState === 'FLAT' && pos.isPaperTrading === true &&
          snap && (snap.signal === 'LONG' || snap.signal === 'SHORT') &&
          snap.ema9 !== null && snap.ema21 !== null && snap.c) {
        var spreadPct = Math.abs(snap.ema9 - snap.ema21) / snap.c * 100;
        var chasePct = Math.abs(snap.c - snap.ema9) / snap.ema9 * 100;
        var stale = s.lastPriceChangeTs && now - s.lastPriceChangeTs >= CONFIG.STALE_FEED_SEC * 1000;
        var clickLock = now - (Number(global.__qutaiLastDomOrderTs) || 0) < 20000;
        if (spreadPct < CONFIG.MIN_EMA_SPREAD_PCT) s.lastAction = 'SKIP CHOP';
        else if (chasePct > CONFIG.MAX_CHASE_PCT) s.lastAction = 'SKIP CHASE';
        else if (stale) s.lastAction = 'SKIP STALE FEED';
        else if (cdSec > 0) s.lastAction = 'COOLDOWN';
        else if (!clickLock) {
          await enterPositionDom(snap.signal, snap, opts);
          continue;
        }
      }

      if (Date.now() >= deadline) break;
      if (Date.now() - run.lastPrepareTs >= 8000) {
        run.lastPrepareTs = Date.now();
        await prepareWorkspace(opts, run);
        if (Date.now() >= deadline) break;
      }
      await delay(Math.min(pollMs, Math.max(10, deadline - Date.now())));
    }
    // Normal chunk completion: healthy timeout, LLM starts next chunk.
    var finalSnap = latest;
    try { finalSnap = chartSnapshot(opts) || latest; } catch (e3) {}
    return payload(mode, false, finalSnap, 'timeout', null);
  }

  global.__qutaiWatchChartSignal = watchChartSignal;
  global.__qutaiWatchChartSnapshot = chartSnapshot;
  global.__qutaiWatcherConfig = CONFIG;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      watchChartSignal: watchChartSignal,
      chartSnapshot: chartSnapshot,
      prepareWorkspace: prepareWorkspace,
      findTopLeftTradeButtons: findTopLeftTradeButtons,
      parseOpenPosition: parseOpenPosition,
      updateHud: updateHud,
      bracketsVisible: bracketsVisible,
      CONFIG: CONFIG,
    };
  }
})(typeof window !== 'undefined' ? window : globalThis);
