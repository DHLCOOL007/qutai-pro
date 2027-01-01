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
 * Autonomous workspace manager + DOM executor: prepareWorkspace() frames the chart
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

  /* ---------- Screenshot HUD overlay (never blocks clicks) ---------- */
  function fmtHudNum(v) {
    return v === null || v === undefined || !isFinite(v) ? '--' : String(Math.round(v * 100) / 100);
  }
  function updateHud(snap, bracketOk) {
    try {
      var d = doc();
      if (!d || !d.createElement || !d.body || !d.body.appendChild) return null;
      var hud = d.getElementById ? d.getElementById(HUD_ID) : null;
      if (!hud) {
        hud = d.createElement('div');
        hud.id = HUD_ID;
        hud.setAttribute && hud.setAttribute('aria-hidden', 'true');
        d.body.appendChild(hud);
      }
      var pos = snap && snap.positionState ? snap.positionState : 'UNKNOWN';
      var sig = snap && snap.signal ? snap.signal : 'WAIT';
      var color = pos === 'OPEN' ? '#7CFC9A' : sig === 'WAIT' ? '#FFC857' : '#FFFFFF';
      hud.style.cssText =
        'position:fixed;top:52px;right:12px;z-index:2147483640;pointer-events:none;' +
        'background:rgba(10,12,16,0.82);color:' + color + ';font:600 12px/1.45 -apple-system,Helvetica,Arial,sans-serif;' +
        'padding:6px 10px;border-radius:999px;max-width:240px;white-space:pre-line;overflow:hidden;' +
        'box-shadow:0 2px 10px rgba(0,0,0,0.35);text-align:center;';
      hud.textContent =
        'AUTO-DOM | POS: ' + pos + ' | SIG: ' + sig + '\n' +
        'E9: ' + fmtHudNum(snap && snap.ema9) + ' E21: ' + fmtHudNum(snap && snap.ema21) +
        ' | LAST: ' + fmtHudNum(snap && snap.c) + ' | BRK: ' + (bracketOk ? 'OK' : 'NONE');
      return hud;
    } catch (e) {
      return null;
    }
  }

  /* ---------- Realistic DOM click ---------- */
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
      if (!d || !d.dispatchEvent) return false;
      var ev = null;
      try { ev = new global.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }); } catch (e) {}
      if (!ev) return false;
      d.dispatchEvent(ev);
      try { d.dispatchEvent(new global.KeyboardEvent('keyup', { key: 'Escape', code: 'Escape', bubbles: true })); } catch (e2) {}
      return true;
    } catch (e) {
      return false;
    }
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

  /* ---------- Autonomous workspace framing ---------- */
  function dismissClutter() {
    var acted = false;
    // Selected indicator toolbar (e.g. VWAP Session highlighted): Escape clears it.
    var els = all(null, 'div, span, button');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!visible(el) || !inUpper(el, 0.5)) continue;
      var t = spacedText(el);
      if (t.length > 90 || !/VWAP/i.test(t)) continue;
      var cls = String(el.className || '');
      var selected =
        /(^|[\s_-])(selected|active|highlighted)([\s_-]|$)/i.test(cls) ||
        (el.getAttribute && el.getAttribute('aria-selected') === 'true');
      if (selected) { if (dispatchEscape()) acted = true; break; }
    }
    // Promo / upsell / cookie modal close buttons only. NEVER order-panel or
    // positions close-position controls.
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
      if (h && r.top < h * 0.55) continue; // bottom area only
      if (w && r.left < w * 0.5) continue; // right side only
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
    } catch (e) {
      return false;
    }
  }
  function realtimeButton() {
    var named = all(
      null,
      '[data-name*="scroll-to-realtime"], [data-name*="go-to-realtime"], [data-name*="realtime"], ' +
        '[aria-label*="realtime" i], [aria-label*="latest bar" i], [title*="realtime" i], [title*="latest" i]',
    );
    for (var i = 0; i < named.length; i++) if (visible(named[i])) return named[i];
    return null;
  }
  /*
   * Safe, throttled workspace check. Returns a Promise resolving true if it
   * expanded the drawer (caller may re-scan after the built-in 600ms wait).
   */
  function prepareWorkspace(opts) {
    opts = opts || {};
    try { dismissClutter(); } catch (e) {}
    try {
      var scale = autoScaleButton();
      if (scale && !isActiveToggle(scale)) realisticClick(scale); // never toggle OFF
    } catch (e2) {}
    try {
      var now = Date.now();
      var lastRt = Number(global.__qutaiLastRealtimeClickTs) || 0;
      if (now - lastRt >= 30000) {
        var rt = realtimeButton();
        if (rt) { global.__qutaiLastRealtimeClickTs = now; realisticClick(rt); }
      }
    } catch (e3) {}
    var pos = null;
    try { pos = readPosition(opts.symbol); } catch (e4) {}
    if (pos && pos.collapsed && opts.autoExpandPaperPanel !== false) {
      if (clickEl(paperToggle())) {
        return delay(600).then(function () {
          var tab = positionsTab();
          if (tab && !tabActive(tab)) clickEl(tab);
          return true;
        });
      }
      return Promise.resolve(false);
    }
    try {
      var tab2 = positionsTab();
      if (tab2 && !tabActive(tab2)) clickEl(tab2);
    } catch (e5) {}
    return Promise.resolve(false);
  }

  /* ---------- Exact DOM order execution ---------- */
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
      var looksPanel =
        /order/i.test(info) ||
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
  /*
   * Click BUY/SELL for a triggered entry. Resolves { snap, failure } where
   * failure is a compact sanitized string (debug only) or null. Cooldown is
   * stamped BEFORE clicking so a double-fire is impossible.
   */
  function executeDomOrder(snap, opts) {
    var side = snap.signal === 'LONG' ? 'buy' : 'sell';
    var now = Date.now();
    var last = Number(global.__qutaiLastDomOrderTs) || 0;
    if (now - last < 20000) return Promise.resolve({ snap: snap, failure: 'dom-order cooldown', blocked: true });
    var buttons = findTopLeftTradeButtons();
    var target = side === 'buy' ? buttons.buy : buttons.sell;
    if (!target) return Promise.resolve({ snap: snap, failure: 'dom-order ' + side + ' button not found' });
    global.__qutaiLastDomOrderTs = now;
    realisticClick(target);
    return delay(1000).then(function () {
      var panel = null;
      try { panel = findOrderPanel(); } catch (e) {}
      if (!panel) return null;
      var panelText = spacedText(panel);
      var marketPaper = /\bmarket\b/i.test(panelText) && /paper/i.test(panelText);
      if (!marketPaper) return 'order panel not market+paper, not submitted';
      var preset = smallestClickableIn(panel, /scalp\s*035[\s-]*020/i, null);
      if (preset) realisticClick(preset);
      // Quantity is kept exactly as the panel shows it (preset/user-set).
      var submitRe = side === 'buy' ? /^\s*buy\b/i : /^\s*sell\b/i;
      var submit = smallestClickableIn(panel, submitRe, /scalp/i);
      if (!submit) return 'order panel submit not found';
      realisticClick(submit);
      return delay(1200).then(function () { return null; });
    }).then(function (panelFailure) {
      var after = snap;
      try { after = chartSnapshot(opts) || snap; } catch (e) {}
      var brk = false;
      try { brk = bracketsVisible(); } catch (e2) {}
      updateHud(after, brk);
      var failure = panelFailure || null;
      if (!failure && after.positionState !== 'OPEN') failure = 'dom-order clicked, position still ' + after.positionState;
      if (!failure && !brk) failure = 'dom-order open, brackets not visible';
      return { snap: after, failure: failure, bracketOk: brk };
    });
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
      var executing = false;
      var preparing = false;
      var lastPrepareTs = 0;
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
      function maybePrepare(force) {
        var now = Date.now();
        if (preparing || (!force && now - lastPrepareTs < 12000)) return Promise.resolve(false);
        preparing = true;
        lastPrepareTs = now;
        var p;
        try { p = prepareWorkspace(opts); } catch (e) { p = Promise.resolve(false); }
        return Promise.resolve(p).then(
          function (r) { preparing = false; return r; },
          function () { preparing = false; return false; },
        );
      }
      function finishEntry(snap) {
        // Exact DOM order execution: entry mode only, paper + FLAT only.
        if (snap.isPaperTrading !== true) {
          var bad = Object.assign({}, snap, {
            debug: {
              maLeafTexts: (snap.debug && snap.debug.maLeafTexts) || '',
              bottomSample: 'dom-order blocked: not paper trading',
            },
          });
          finish(Object.assign({ triggered: true, mode: mode }, bad));
          return;
        }
        executing = true;
        if (interval !== null) clearInterval(interval);
        if (timer !== null) clearTimeout(timer);
        executeDomOrder(snap, opts).then(function (res) {
          executing = false;
          if (res.blocked) {
            // 20s cooldown: keep watching, never double-fire; retry after it lapses.
            interval = setInterval(tick, pollMs);
            timer = setTimeout(onTimeout, timeoutSeconds * 1000);
            return;
          }
          var out = Object.assign({}, res.snap);
          if (res.failure) {
            out.debug = {
              maLeafTexts: (out.debug && out.debug.maLeafTexts) || '',
              bottomSample: String(res.failure).slice(0, 180),
            };
          } else {
            delete out.debug;
          }
          finish(Object.assign({ triggered: true, mode: mode }, out));
        }, function () {
          executing = false;
          finish(Object.assign({ triggered: true, mode: mode }, snap));
        });
      }
      function tick() {
        if (done || executing) return;
        var snap = null;
        try { snap = chartSnapshot(opts); } catch (e) { snap = latest; }
        if (snap) latest = snap;
        if (!latest) return;
        try { updateHud(latest, bracketsVisible()); } catch (e2) {}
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
        if (triggered(latest)) {
          if (mode === 'entry') finishEntry(latest);
          else finish(Object.assign({ triggered: true, mode: mode }, latest));
          return;
        }
        maybePrepare(false); // layout-drift recovery, throttled to 12s
      }
      function onTimeout() {
        if (executing) { timer = setTimeout(onTimeout, 1000); return; }
        var snap = latest;
        try { snap = chartSnapshot(opts) || latest; } catch (e) {}
        finish(Object.assign({ triggered: false, reason: 'timeout', mode: mode }, snap || {}));
      }
      maybePrepare(true).then(function () {
        if (done) return;
        tick();
        if (done) return;
        interval = setInterval(tick, pollMs);
        timer = setTimeout(onTimeout, timeoutSeconds * 1000);
      });
    });
  }

  global.__qutaiWatchChartSignal = watchChartSignal;
  global.__qutaiWatchChartSnapshot = chartSnapshot;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      watchChartSignal: watchChartSignal,
      chartSnapshot: chartSnapshot,
      prepareWorkspace: prepareWorkspace,
      findTopLeftTradeButtons: findTopLeftTradeButtons,
      updateHud: updateHud,
      bracketsVisible: bracketsVisible,
    };
  }
})(typeof window !== 'undefined' ? window : globalThis);
