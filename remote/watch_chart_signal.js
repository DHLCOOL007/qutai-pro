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
 * ema9/ema21 is null or positionState is COLLAPSED/UNKNOWN.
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
  function visible(el) {
    if (!el) return false;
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
          if (t) parts.push(t);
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
      o: ohlc.o,
      h: ohlc.h,
      l: ohlc.l,
      c: ohlc.c,
      ema9: ema.ema9,
      ema21: ema.ema21,
      signal: signal,
      isPaperTrading: pos.isPaperTrading,
      positionState: pos.positionState,
      paperEquity: pos.paperEquity,
      at: new Date().toISOString(),
    };
    if (ema.ema9 === null || ema.ema21 === null || pos.positionState === 'COLLAPSED' || pos.positionState === 'UNKNOWN') {
      snap.debug = {
        maLeafTexts: String(ema.maLeafTexts || '').slice(0, 260),
        bottomSample: String(pos.bottomSample || '').slice(0, 180),
      };
    }
    return snap;
  }

  function clickEl(el) {
    if (!el) return false;
    try {
      el.click();
      return true;
    } catch (e) {
      return false;
    }
  }
  function delay(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }
  /* Expand a collapsed Paper Trading drawer once, then re-check after 600ms. */
  function autoExpand(opts) {
    var pos = readPosition(opts.symbol);
    if (!pos.collapsed) return Promise.resolve(false);
    if (!clickEl(paperToggle())) return Promise.resolve(false);
    return delay(600).then(function () {
      var tab = positionsTab();
      if (tab && !tabActive(tab)) clickEl(tab);
      return true;
    });
  }

  function watchChartSignal(opts) {
    opts = opts || {};
    var mode = opts.mode === 'exit_or_flat' || opts.mode === 'snapshot' ? opts.mode : 'entry';
    var timeoutSeconds = Math.min(3600, Math.max(5, Number(opts.timeoutSeconds) || 120));
    var pollMs = Math.min(5000, Math.max(500, Number(opts.pollMs) || 1000));
    var expand = opts.autoExpandPaperPanel !== false;
    return new Promise(function (resolve) {
      var latest = null;
      var done = false;
      var interval = null;
      var timer = null;
      var expandTried = false;
      var legendExpandTried = false;
      function finish(payload) {
        if (done) return;
        done = true;
        if (interval !== null) clearInterval(interval);
        if (timer !== null) clearTimeout(timer);
        resolve(payload);
      }
      function triggered(snap) {
        if (mode === 'snapshot') return true;
        if (mode === 'exit_or_flat') return snap.positionState === 'FLAT';
        return snap.positionState === 'FLAT' && (snap.signal === 'LONG' || snap.signal === 'SHORT');
      }
      function tick() {
        var snap = null;
        try { snap = chartSnapshot(opts); } catch (e) { snap = latest; }
        if (snap) latest = snap;
        if (!latest) return;
        if (
          (latest.ema9 === null || latest.ema21 === null) &&
          !legendExpandTried &&
          !maRibbonTextNode()
        ) {
          // Collapsed legend: click the expand chevron ONCE, wait 400ms, re-scan.
          legendExpandTried = true;
          var chevron = legendExpandButton();
          if (chevron && clickEl(chevron)) {
            delay(400).then(function () { if (!done) tick(); });
            return;
          }
        }
        if (latest.positionState === 'COLLAPSED' && expand && !expandTried) {
          expandTried = true;
          autoExpand(opts).then(function () { if (!done) tick(); });
          return;
        }
        if (triggered(latest)) finish(Object.assign({ triggered: true, mode: mode }, latest));
      }
      tick();
      if (done) return;
      interval = setInterval(tick, pollMs);
      timer = setTimeout(function () {
        var snap = latest;
        try { snap = chartSnapshot(opts) || latest; } catch (e) {}
        finish(Object.assign({ triggered: false, reason: 'timeout', mode: mode }, snap || {}));
      }, timeoutSeconds * 1000);
    });
  }

  global.__qutaiWatchChartSignal = watchChartSignal;
  global.__qutaiWatchChartSnapshot = chartSnapshot;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { watchChartSignal: watchChartSignal, chartSnapshot: chartSnapshot };
  }
})(typeof window !== 'undefined' ? window : globalThis);
