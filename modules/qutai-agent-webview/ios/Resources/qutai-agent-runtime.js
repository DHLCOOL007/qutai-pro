/*
 * Qutai agent runtime (Checkpoint 2B). Bundled with the app and evaluated by
 * Swift only, inside the isolated WKContentWorld "com.dhl.qutai.agent".
 * It is never exported to React Native, never injected into the page world,
 * and page scripts cannot see it. Swift reaches it through one fixed
 * dispatch call with a typed payload; there is no code-string API.
 *
 * Level A: a semantic tree of visible controls with private, bounded,
 * expiring refs. Refs live only in this closure's map — no privileged id
 * or token is ever written into a DOM attribute. Acting revalidates the
 * exact node synchronously (epoch, route, observation, connection, role,
 * name, form destination, visibility, enabled, clipping, multi-point
 * occlusion) and then performs exactly one step on that node, or fails
 * with a structured code. It never substitutes another element and never
 * falls back to coordinates.
 */
(function () {
  'use strict';
  if (globalThis.__qutaiAgentRuntime) return;

  var MAX_REFS = 250;
  var MAX_NAME = 160;
  var MAX_VALUE = 500;
  var MAX_CELL = 500;
  var MAX_ROWS = 500;
  var MAX_TEXT = 20000;

  var refs = new Map(); // refId -> {el, role, name, epoch, observationId, formKey, opaque}
  var refCounter = 0;
  var identity = null; // last identity Swift synced: session/epoch/route/generation
  var observation = null; // {observationId, epoch, routeRevision, href}
  var noticeTimer = null;
  var observer = null;

  function clean(text, max) {
    if (text == null) return '';
    var out = String(text).replace(/\s+/g, ' ').trim();
    return out.length > max ? out.slice(0, max) : out;
  }

  function isElement(node) {
    return !!node && node.nodeType === 1;
  }

  function tagOf(el) {
    return (el.tagName || '').toLowerCase();
  }

  function attr(el, name) {
    try {
      var value = el.getAttribute ? el.getAttribute(name) : null;
      return value == null ? null : String(value);
    } catch (e) {
      return null;
    }
  }

  function styleOf(el) {
    try {
      if (typeof getComputedStyle === 'function') return getComputedStyle(el);
    } catch (e) { /* fall through */ }
    return el.style || {};
  }

  function rectOf(el) {
    try {
      var r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
    } catch (e) {
      return { x: 0, y: 0, width: 0, height: 0, right: 0, bottom: 0 };
    }
  }

  function viewport() {
    return {
      width: globalThis.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0,
      height: globalThis.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0,
    };
  }

  function isVisible(el) {
    var node = el;
    while (isElement(node)) {
      if (attr(node, 'aria-hidden') === 'true') return false;
      if (node.hidden) return false;
      var style = styleOf(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      if (style.opacity !== undefined && style.opacity !== '' && Number(style.opacity) === 0) return false;
      node = node.parentElement || node.parentNode;
    }
    var rect = rectOf(el);
    return rect.width > 0 && rect.height > 0;
  }

  function inViewport(rect) {
    var view = viewport();
    return rect.right > 0 && rect.bottom > 0 && rect.x < view.width && rect.y < view.height;
  }

  var IMPLICIT_ROLES = {
    a: 'link', button: 'button', select: 'combobox', textarea: 'textbox', summary: 'button',
    nav: 'navigation', main: 'main', form: 'form', table: 'table', ul: 'list', ol: 'list',
    li: 'listitem', img: 'img', dialog: 'dialog', progress: 'progressbar',
  };

  function roleOf(el) {
    var explicit = attr(el, 'role');
    if (explicit) return clean(explicit.split(/\s+/)[0], 40).toLowerCase();
    var tag = tagOf(el);
    if (tag === 'input') {
      var type = (attr(el, 'type') || 'text').toLowerCase();
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') return 'button';
      if (type === 'search') return 'searchbox';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'hidden') return 'none';
      return 'textbox';
    }
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (attr(el, 'contenteditable') === 'true' || el.isContentEditable) return 'textbox';
    return IMPLICIT_ROLES[tag] || 'generic';
  }

  function textOf(el, max) {
    return clean(el.innerText != null ? el.innerText : el.textContent, max || MAX_NAME);
  }

  function accessibleName(el) {
    var label = attr(el, 'aria-label');
    if (label) return clean(label, MAX_NAME);
    var labelledBy = attr(el, 'aria-labelledby');
    if (labelledBy) {
      var parts = labelledBy.split(/\s+/).map(function (id) {
        var node = document.getElementById(id);
        return node ? textOf(node) : '';
      }).filter(Boolean);
      if (parts.length) return clean(parts.join(' '), MAX_NAME);
    }
    var id = attr(el, 'id');
    if (id) {
      var labels = document.querySelectorAll('label');
      for (var i = 0; i < labels.length; i++) {
        if (attr(labels[i], 'for') === id) return textOf(labels[i]);
      }
    }
    var wrapping = el.closest ? el.closest('label') : null;
    if (wrapping) {
      var wrapped = textOf(wrapping);
      if (wrapped) return wrapped;
    }
    var tag = tagOf(el);
    if (tag === 'input') {
      var type = (attr(el, 'type') || '').toLowerCase();
      if ((type === 'submit' || type === 'button' || type === 'reset') && el.value) return clean(el.value, MAX_NAME);
      if (attr(el, 'placeholder')) return clean(attr(el, 'placeholder'), MAX_NAME);
    }
    if (tag === 'img' && attr(el, 'alt')) return clean(attr(el, 'alt'), MAX_NAME);
    var own = textOf(el);
    if (own) return own;
    if (attr(el, 'title')) return clean(attr(el, 'title'), MAX_NAME);
    if (attr(el, 'placeholder')) return clean(attr(el, 'placeholder'), MAX_NAME);
    return '';
  }

  function nearbyLabel(el) {
    var node = el;
    for (var depth = 0; depth < 4 && isElement(node); depth++) {
      var prev = node.previousElementSibling;
      while (prev) {
        var tag = tagOf(prev);
        if (/^h[1-6]$/.test(tag) || tag === 'label' || tag === 'legend') {
          var text = textOf(prev);
          if (text) return text;
        }
        prev = prev.previousElementSibling;
      }
      node = node.parentElement || node.parentNode;
    }
    return '';
  }

  function formOf(el) {
    if (el.form) return el.form;
    return el.closest ? el.closest('form') : null;
  }

  function formContext(el) {
    var form = formOf(el);
    if (!form) return null;
    var action = attr(form, 'action') || '';
    var destination = '';
    try {
      var url = new URL(action || globalThis.location.href, globalThis.location.href);
      destination = url.origin + url.pathname;
    } catch (e) {
      destination = clean(action, 200);
    }
    var autosaving =
      attr(form, 'data-autosave') != null || attr(el, 'data-autosave') != null ||
      attr(form, 'autosave') != null || attr(el, 'autosave') != null ||
      (attr(form, 'role') === 'search');
    var hasSubmit = false;
    try {
      hasSubmit = !!form.querySelector('input[type="submit"], button[type="submit"], button:not([type])');
    } catch (e) { /* keep false */ }
    return {
      destination: destination,
      method: (attr(form, 'method') || 'get').toLowerCase(),
      autosaving: !!autosaving,
      hasSubmit: hasSubmit,
      name: clean(attr(form, 'aria-label') || attr(form, 'name') || '', MAX_NAME),
    };
  }

  function stateOf(el, role) {
    var disabled = !!el.disabled || attr(el, 'aria-disabled') === 'true';
    var fieldset = el.closest ? el.closest('fieldset[disabled]') : null;
    if (fieldset) disabled = true;
    var type = (attr(el, 'type') || '').toLowerCase();
    var value = null;
    if (type === 'password') {
      value = el.value ? '••••' : '';
    } else if (el.value !== undefined && (tagOf(el) === 'input' || tagOf(el) === 'textarea' || tagOf(el) === 'select')) {
      value = clean(el.value, MAX_VALUE);
    } else if (el.isContentEditable) {
      value = clean(el.textContent, MAX_VALUE);
    }
    return {
      disabled: disabled,
      checked: el.checked !== undefined ? !!el.checked : attr(el, 'aria-checked') === 'true' ? true : attr(el, 'aria-checked') === 'false' ? false : null,
      expanded: attr(el, 'aria-expanded') == null ? null : attr(el, 'aria-expanded') === 'true',
      selected: el.selected !== undefined ? !!el.selected : attr(el, 'aria-selected') === 'true' ? true : attr(el, 'aria-selected') === 'false' ? false : null,
      value: value,
      required: !!el.required || attr(el, 'aria-required') === 'true',
      readOnly: !!el.readOnly || attr(el, 'aria-readonly') === 'true',
    };
  }

  var INTERACTIVE_SELECTOR = [
    'a[href]', 'button', 'input:not([type="hidden"])', 'select', 'textarea', 'summary',
    '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]', '[role="switch"]',
    '[role="tab"]', '[role="menuitem"]', '[role="option"]', '[role="textbox"]', '[role="combobox"]',
    '[role="searchbox"]', '[role="slider"]', '[role="spinbutton"]', '[contenteditable="true"]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  function opaqueSurfaces() {
    var surfaces = [];
    var canvases = document.querySelectorAll('canvas');
    for (var i = 0; i < canvases.length && surfaces.length < 20; i++) {
      if (isVisible(canvases[i])) {
        surfaces.push({ kind: 'canvas', name: accessibleName(canvases[i]), bounds: boundsOf(canvases[i]) });
      }
    }
    var frames = document.querySelectorAll('iframe');
    for (var j = 0; j < frames.length && surfaces.length < 20; j++) {
      if (!isVisible(frames[j])) continue;
      var crossOrigin = false;
      try {
        crossOrigin = !frames[j].contentDocument;
      } catch (e) {
        crossOrigin = true;
      }
      if (crossOrigin) {
        surfaces.push({
          kind: 'crossOriginIframe',
          name: clean(attr(frames[j], 'title') || attr(frames[j], 'name') || '', MAX_NAME),
          bounds: boundsOf(frames[j]),
        });
      }
    }
    // A custom element with no open shadow root and no light-DOM controls
    // may hide a closed shadow tree; report it for manual handoff rather
    // than pretending the surface is understood.
    var all = document.querySelectorAll('*');
    for (var k = 0; k < all.length && surfaces.length < 20; k++) {
      var el = all[k];
      if (tagOf(el).indexOf('-') === -1) continue;
      if (el.shadowRoot) continue;
      if (!isVisible(el)) continue;
      var inner = null;
      try { inner = el.querySelector(INTERACTIVE_SELECTOR); } catch (e) { /* ignore */ }
      if (!inner && !textOf(el)) {
        surfaces.push({ kind: 'possibleClosedShadow', name: tagOf(el), bounds: boundsOf(el) });
      }
    }
    return surfaces;
  }

  function boundsOf(el) {
    var r = rectOf(el);
    return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
  }

  function loadingState() {
    var busy = 0;
    try {
      busy = document.querySelectorAll('[aria-busy="true"], [role="progressbar"]').length;
    } catch (e) { /* ignore */ }
    return { readyState: document.readyState || 'complete', busyCount: busy };
  }

  function syncIdentity(next) {
    if (!next) return;
    if (identity && next.documentEpoch !== identity.documentEpoch) {
      // A new document kills every ref from the old one.
      refs.clear();
      observation = null;
    }
    identity = next;
    startObserver();
  }

  function observe(payload) {
    syncIdentity(payload.identity);
    var maxRefs = Math.min(MAX_REFS, Math.max(1, payload.maxRefs || MAX_REFS));
    refs.clear();
    var candidates = [];
    var nodes = document.querySelectorAll(INTERACTIVE_SELECTOR);
    var seen = new Set();
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (seen.has(el)) continue;
      seen.add(el);
      var role = roleOf(el);
      if (role === 'none' || role === 'generic') continue;
      if (!isVisible(el)) continue;
      var rect = rectOf(el);
      candidates.push({ el: el, role: role, rect: rect, onScreen: inViewport(rect) });
    }
    // On-screen controls first, then reading order; the cap is a hard bound.
    candidates.sort(function (a, b) {
      if (a.onScreen !== b.onScreen) return a.onScreen ? -1 : 1;
      return a.rect.y - b.rect.y || a.rect.x - b.rect.x;
    });
    var observationId = payload.observationId;
    observation = {
      observationId: observationId,
      epoch: identity ? identity.documentEpoch : 0,
      routeRevision: identity ? identity.routeRevision : 0,
      href: globalThis.location.href,
    };
    var tree = [];
    var chosen = candidates.slice(0, maxRefs);
    for (var c = 0; c < chosen.length; c++) {
      var item = chosen[c];
      refCounter += 1;
      var refId = 'r' + refCounter;
      var name = accessibleName(item.el);
      var form = formContext(item.el);
      refs.set(refId, {
        el: item.el,
        role: item.role,
        name: name,
        epoch: observation.epoch,
        observationId: observationId,
        formDestination: form ? form.destination : null,
        opaque: tagOf(item.el) === 'canvas' || tagOf(item.el) === 'iframe',
      });
      tree.push({
        refId: refId,
        role: item.role,
        name: name,
        state: stateOf(item.el, item.role),
        bounds: boundsOf(item.el),
        inViewport: item.onScreen,
        form: form,
        nearbyLabel: nearbyLabel(item.el),
        href: tagOf(item.el) === 'a' ? clean(item.el.href || attr(item.el, 'href') || '', 500) : null,
      });
    }
    return {
      ok: true,
      kind: 'levelA',
      observationId: observationId,
      href: globalThis.location.href,
      title: clean(document.title, MAX_NAME),
      routeRevision: observation.routeRevision,
      refs: tree,
      truncated: candidates.length > chosen.length,
      totalVisible: candidates.length,
      opaqueSurfaces: opaqueSurfaces(),
      loading: loadingState(),
      capturedAt: new Date().toISOString(),
    };
  }

  function fail(code, detail) {
    return { ok: false, code: code, detail: detail || '', href: globalThis.location.href };
  }

  function occlusionCheck(el, rect) {
    // Multi-point: centre plus four inset points. The target (or a
    // descendant, e.g. a span inside the button) must be on top at the
    // centre and at a majority of the points inside the viewport.
    var points = [
      [rect.x + rect.width / 2, rect.y + rect.height / 2],
      [rect.x + rect.width * 0.25, rect.y + rect.height * 0.25],
      [rect.x + rect.width * 0.75, rect.y + rect.height * 0.25],
      [rect.x + rect.width * 0.25, rect.y + rect.height * 0.75],
      [rect.x + rect.width * 0.75, rect.y + rect.height * 0.75],
    ];
    var view = viewport();
    var checked = 0;
    var passed = 0;
    var centrePassed = false;
    for (var i = 0; i < points.length; i++) {
      var x = points[i][0];
      var y = points[i][1];
      if (x < 0 || y < 0 || x >= view.width || y >= view.height) continue;
      var stack = null;
      if (document.elementsFromPoint) stack = document.elementsFromPoint(x, y);
      else if (document.elementFromPoint) {
        var single = document.elementFromPoint(x, y);
        stack = single ? [single] : [];
      }
      if (!stack || !stack.length) continue;
      checked += 1;
      var top = stack[0];
      var hit = top === el || (el.contains && el.contains(top));
      if (hit) passed += 1;
      if (i === 0) centrePassed = hit;
    }
    if (checked === 0) return { ok: false, detail: 'outside-viewport' };
    if (!centrePassed || passed * 2 <= checked) return { ok: false, detail: 'covered' };
    return { ok: true };
  }

  function clippedCheck(el, rect) {
    // Walk clipping ancestors: if the element's centre is cut off by an
    // overflow-hidden/clip ancestor, acting would hit something else.
    var cx = rect.x + rect.width / 2;
    var cy = rect.y + rect.height / 2;
    var node = el.parentElement || el.parentNode;
    while (isElement(node)) {
      var style = styleOf(node);
      var clips = /hidden|clip|scroll|auto/.test(
        (style.overflow || '') + ' ' + (style.overflowX || '') + ' ' + (style.overflowY || '')
      );
      if (clips) {
        var box = rectOf(node);
        if (cx < box.x || cx > box.right || cy < box.y || cy > box.bottom) return false;
      }
      node = node.parentElement || node.parentNode;
    }
    return true;
  }

  function dispatch(el, type, init) {
    try {
      var event;
      if (typeof Event === 'function') event = new Event(type, Object.assign({ bubbles: true, cancelable: true }, init || {}));
      else event = { type: type, bubbles: true };
      el.dispatchEvent(event);
    } catch (e) { /* a page handler throwing must not fake success */ }
  }

  function setNativeValue(el, value) {
    var proto = tagOf(el) === 'textarea'
      ? globalThis.HTMLTextAreaElement && globalThis.HTMLTextAreaElement.prototype
      : globalThis.HTMLInputElement && globalThis.HTMLInputElement.prototype;
    var descriptor = proto && Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) descriptor.set.call(el, value);
    else el.value = value;
  }

  function act(payload) {
    var observedEpoch = observation ? observation.epoch : null;
    syncIdentity(payload.identity);
    var expected = payload.expected || {};
    if (observedEpoch !== null && payload.identity.documentEpoch !== observedEpoch) {
      return fail('ERR_STALE_EPOCH', 'document changed since observation');
    }
    if (!observation || payload.observationId !== observation.observationId ||
        payload.identity.routeRevision !== observation.routeRevision ||
        globalThis.location.href !== observation.href) {
      return fail('ERR_STALE_OBSERVATION', 'route or observation changed');
    }
    var entry = refs.get(payload.refId);
    if (!entry || entry.observationId !== payload.observationId || entry.epoch !== observation.epoch) {
      return fail('ERR_UNRESOLVED_TARGET', 'unknown or expired ref');
    }
    var el = entry.el;
    if (!el.isConnected) return fail('ERR_NODE_DETACHED', 'node left the document');
    if (entry.opaque) return fail('ERR_OPAQUE_SURFACE', 'canvas or frame surface needs the owner');
    var role = roleOf(el);
    var name = accessibleName(el);
    if (expected.role && role !== expected.role) return fail('ERR_UNRESOLVED_TARGET', 'role changed');
    if (expected.name != null && name !== expected.name) return fail('ERR_UNRESOLVED_TARGET', 'name changed');
    if (role !== entry.role || name !== entry.name) return fail('ERR_UNRESOLVED_TARGET', 'target changed');
    var form = formContext(el);
    if (expected.formDestination != null && (form ? form.destination : null) !== expected.formDestination) {
      return fail('ERR_UNRESOLVED_TARGET', 'form destination changed');
    }
    if ((form ? form.destination : null) !== entry.formDestination) {
      return fail('ERR_UNRESOLVED_TARGET', 'form destination changed');
    }
    var action = payload.action || {};
    if (action.kind === 'reveal') {
      if (el.scrollIntoView) el.scrollIntoView({ block: 'center' });
      return { ok: true, kind: 'reveal', href: globalThis.location.href, bounds: boundsOf(el) };
    }
    if (!isVisible(el)) return fail('ERR_OCCLUDED', 'not visible');
    var state = stateOf(el, role);
    if (state.disabled) return fail('ERR_DISABLED', 'control is disabled');
    if (action.kind === 'setValue' && form && form.autosaving && !payload.allowAutosave) {
      return fail('ERR_AUTOSAVE_GATE', 'autosaving form needs owner approval before typing');
    }
    var rect = rectOf(el);
    if (!inViewport(rect)) return fail('ERR_OCCLUDED', 'outside-viewport');
    if (!clippedCheck(el, rect)) return fail('ERR_OCCLUDED', 'clipped');
    var occlusion = occlusionCheck(el, rect);
    if (!occlusion.ok) return fail('ERR_OCCLUDED', occlusion.detail);

    // Revalidation passed in this same synchronous step; act on this node only.
    var result = { ok: true, kind: action.kind, href: globalThis.location.href };
    try {
      if (action.kind === 'click' || action.kind === 'toggle') {
        if (el.focus) el.focus();
        dispatch(el, 'pointerdown');
        dispatch(el, 'mousedown');
        dispatch(el, 'pointerup');
        dispatch(el, 'mouseup');
        el.click();
      } else if (action.kind === 'setValue') {
        if (el.focus) el.focus();
        if (el.isContentEditable) {
          el.textContent = action.text || '';
          dispatch(el, 'input');
        } else {
          setNativeValue(el, action.text || '');
          dispatch(el, 'input');
          dispatch(el, 'change');
        }
        result.valueAfter = stateOf(el, role).value;
      } else if (action.kind === 'selectOption') {
        if (el.focus) el.focus();
        el.value = action.value || '';
        dispatch(el, 'input');
        dispatch(el, 'change');
        result.valueAfter = stateOf(el, role).value;
      } else if (action.kind === 'submit') {
        var owner = formOf(el);
        if (!owner) return fail('ERR_UNRESOLVED_TARGET', 'no form to submit');
        if (owner.requestSubmit) owner.requestSubmit(tagOf(el) === 'button' || tagOf(el) === 'input' ? el : undefined);
        else if (owner.submit) owner.submit();
      } else {
        return fail('ERR_UNRESOLVED_TARGET', 'unknown action');
      }
    } catch (e) {
      return fail('ERR_UNRESOLVED_TARGET', 'action threw: ' + clean(e && e.message, 120));
    }
    result.href = globalThis.location.href;
    result.expandedAfter = attr(el, 'aria-expanded') == null ? null : attr(el, 'aria-expanded') === 'true';
    result.checkedAfter = el.checked !== undefined ? !!el.checked : null;
    result.stillConnected = !!el.isConnected;
    return result;
  }

  function hashRows(rows) {
    var text = JSON.stringify(rows);
    var hash = 5381;
    for (var i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
    return 'h' + hash.toString(36) + ':' + rows.length;
  }

  function tableData(table, maxRows) {
    var rows = [];
    var headers = [];
    var trs = table.querySelectorAll('tr');
    for (var i = 0; i < trs.length && rows.length < maxRows; i++) {
      var cells = trs[i].querySelectorAll('th, td');
      var row = [];
      var isHeader = cells.length > 0;
      for (var j = 0; j < cells.length; j++) {
        row.push(clean(cells[j].innerText != null ? cells[j].innerText : cells[j].textContent, MAX_CELL));
        if (tagOf(cells[j]) !== 'th') isHeader = false;
      }
      if (!row.length || row.every(function (c) { return c === ''; })) continue;
      if (isHeader && !headers.length && !rows.length) headers = row;
      else rows.push(row);
    }
    return { headers: headers, rows: rows };
  }

  function extract(payload) {
    syncIdentity(payload.identity);
    var kind = payload.kind || 'auto';
    var maxRows = Math.min(MAX_ROWS, Math.max(1, payload.maxRows || MAX_ROWS));
    var base = {
      ok: true, href: globalThis.location.href, title: clean(document.title, MAX_NAME),
      capturedAt: new Date().toISOString(),
    };
    function tableResult(table, index) {
      var data = tableData(table, maxRows);
      return Object.assign(base, {
        kind: 'table', sourceIndex: index, headers: data.headers, rows: data.rows,
        rowHash: hashRows([data.headers].concat(data.rows)),
      });
    }
    if (kind === 'table' || kind === 'auto') {
      var tables = document.querySelectorAll('table');
      var best = null;
      for (var i = 0; i < tables.length; i++) {
        if (!isVisible(tables[i])) continue;
        if (payload.sourceIndex != null && i !== payload.sourceIndex) continue;
        var data = tableData(tables[i], maxRows);
        if (data.rows.length && (!best || data.rows.length > best.data.rows.length)) {
          best = { table: tables[i], index: i, data: data };
        }
        if (payload.sourceIndex != null) break;
      }
      if (best) return tableResult(best.table, best.index);
      if (kind === 'table') return fail('ERR_UNRESOLVED_TARGET', 'no visible table with rows');
    }
    if (kind === 'list' || kind === 'auto') {
      var lists = document.querySelectorAll('ul, ol');
      var bestList = null;
      for (var l = 0; l < lists.length; l++) {
        if (!isVisible(lists[l])) continue;
        var items = [];
        var lis = lists[l].querySelectorAll(':scope > li');
        if (!lis.length) lis = lists[l].querySelectorAll('li');
        for (var m = 0; m < lis.length && items.length < maxRows; m++) {
          var text = clean(lis[m].innerText != null ? lis[m].innerText : lis[m].textContent, MAX_CELL);
          if (text) items.push([text]);
        }
        if (items.length >= 2 && (!bestList || items.length > bestList.rows.length)) {
          bestList = { index: l, rows: items };
        }
      }
      if (bestList) {
        return Object.assign(base, {
          kind: 'list', sourceIndex: bestList.index, headers: ['Item'], rows: bestList.rows,
          rowHash: hashRows(bestList.rows),
        });
      }
      if (kind === 'list') return fail('ERR_UNRESOLVED_TARGET', 'no visible list');
    }
    var root = document.querySelector('article') || document.querySelector('main') || document.body;
    if (!root) return fail('ERR_UNRESOLVED_TARGET', 'nothing to extract');
    var paragraphs = [];
    var blocks = root.querySelectorAll('h1, h2, h3, p, li, blockquote');
    for (var b = 0; b < blocks.length && paragraphs.length < maxRows; b++) {
      if (!isVisible(blocks[b])) continue;
      var blockText = clean(blocks[b].innerText != null ? blocks[b].innerText : blocks[b].textContent, 2000);
      if (blockText) paragraphs.push([blockText]);
    }
    if (!paragraphs.length) {
      var whole = clean(root.innerText != null ? root.innerText : root.textContent, MAX_TEXT);
      if (whole) paragraphs = [[whole]];
    }
    return Object.assign(base, {
      kind: 'article', sourceIndex: 0, headers: ['Text'], rows: paragraphs,
      rowHash: hashRows(paragraphs),
    });
  }

  function verify(payload) {
    syncIdentity(payload.identity);
    var check = payload.check || {};
    var base = { ok: true, href: globalThis.location.href, loading: loadingState() };
    function done(satisfied, detail) {
      return Object.assign(base, { satisfied: !!satisfied, detail: detail || '' });
    }
    if (check.kind === 'hrefChangedFrom') return done(globalThis.location.href !== check.href, globalThis.location.href);
    if (check.kind === 'hrefEquals') return done(globalThis.location.href === check.href, globalThis.location.href);
    if (check.kind === 'textPresent') {
      var bodyText = document.body ? (document.body.innerText != null ? document.body.innerText : document.body.textContent) : '';
      return done(clean(bodyText, MAX_TEXT * 5).toLowerCase().indexOf(clean(check.text, 200).toLowerCase()) !== -1);
    }
    if (check.kind === 'emptyStatePresent') {
      var statuses = document.querySelectorAll('[role="status"], [role="alert"], [aria-live]');
      for (var i = 0; i < statuses.length; i++) {
        if (isVisible(statuses[i]) && textOf(statuses[i], 300)) return done(true, textOf(statuses[i], 300));
      }
      return done(false);
    }
    if (check.kind === 'resultsPresent') {
      var count = 0;
      var nodes = document.querySelectorAll('a[href], [role="listitem"], li, tr');
      for (var n = 0; n < nodes.length; n++) if (isVisible(nodes[n])) count += 1;
      return done(count >= (check.minCount || 1), String(count));
    }
    var entry = check.refId ? refs.get(check.refId) : null;
    if (check.kind === 'refValueEquals') {
      if (!entry || !entry.el.isConnected) return done(false, 'detached');
      return done(stateOf(entry.el, entry.role).value === check.value, String(stateOf(entry.el, entry.role).value));
    }
    if (check.kind === 'refVisible') {
      return done(!!entry && entry.el.isConnected && isVisible(entry.el) && inViewport(rectOf(entry.el)));
    }
    if (check.kind === 'refExpanded') {
      return done(!!entry && entry.el.isConnected && attr(entry.el, 'aria-expanded') === 'true');
    }
    if (check.kind === 'refChecked') {
      return done(!!entry && entry.el.isConnected && !!entry.el.checked === (check.value === true || check.value === 'true'));
    }
    if (check.kind === 'anyVisible') {
      var candidates = document.querySelectorAll(INTERACTIVE_SELECTOR);
      for (var c = 0; c < candidates.length; c++) {
        var el = candidates[c];
        if (!isVisible(el)) continue;
        if (check.role && roleOf(el) !== check.role) continue;
        if (check.nameIncludes && accessibleName(el).toLowerCase().indexOf(String(check.nameIncludes).toLowerCase()) === -1) continue;
        if (check.expanded && attr(el, 'aria-expanded') !== 'true') continue;
        return done(true, accessibleName(el));
      }
      return done(false);
    }
    return done(false, 'unknown check');
  }

  function scroll(payload) {
    syncIdentity(payload.identity);
    var delta = Math.max(-5000, Math.min(5000, payload.deltaY || 0));
    if (globalThis.scrollBy) globalThis.scrollBy(0, delta);
    return { ok: true, kind: 'scroll', href: globalThis.location.href, scrollY: globalThis.scrollY || 0 };
  }

  function pressKey(payload) {
    syncIdentity(payload.identity);
    var key = payload.key;
    if (key !== 'Enter' && key !== 'Escape' && key !== 'Tab') return fail('ERR_UNRESOLVED_TARGET', 'unknown key');
    var el = document.activeElement || document.body;
    if (!el) return fail('ERR_UNRESOLVED_TARGET', 'no focused element');
    dispatch(el, 'keydown', { key: key });
    dispatch(el, 'keyup', { key: key });
    if (key === 'Enter') {
      var form = formOf(el);
      if (form && (tagOf(el) === 'input' || tagOf(el) === 'textarea')) {
        if (form.requestSubmit) form.requestSubmit();
        else if (form.submit) form.submit();
      }
    }
    return { ok: true, kind: 'pressKey', key: key, href: globalThis.location.href };
  }

  // Relevant-mutation notices only: interactive nodes arriving/leaving, or
  // expanded/hidden/disabled flips on controls. Text-only churn (clocks,
  // counters, tickers) never notifies, so it cannot invalidate a task.
  function startObserver() {
    if (observer || typeof MutationObserver !== 'function' || !document.documentElement) return;
    observer = new MutationObserver(function (mutations) {
      var relevant = false;
      for (var i = 0; i < mutations.length && !relevant; i++) {
        var mutation = mutations[i];
        if (mutation.type === 'attributes') {
          if (['aria-expanded', 'hidden', 'disabled', 'aria-hidden'].indexOf(mutation.attributeName) !== -1) relevant = true;
        } else if (mutation.type === 'childList') {
          var nodes = [];
          mutation.addedNodes.forEach(function (n) { nodes.push(n); });
          mutation.removedNodes.forEach(function (n) { nodes.push(n); });
          for (var j = 0; j < nodes.length; j++) {
            var node = nodes[j];
            if (!isElement(node)) continue;
            if (node.matches && node.matches(INTERACTIVE_SELECTOR)) { relevant = true; break; }
            if (node.querySelector && node.querySelector(INTERACTIVE_SELECTOR)) { relevant = true; break; }
          }
        }
      }
      if (!relevant || !identity) return;
      if (noticeTimer) clearTimeout(noticeTimer);
      noticeTimer = setTimeout(function () {
        try {
          var bridge = globalThis.webkit && globalThis.webkit.messageHandlers &&
            globalThis.webkit.messageHandlers.qutaiAgentBridge;
          if (bridge) {
            bridge.postMessage({
              kind: 'mutationNotice',
              sessionId: identity.sessionId,
              documentEpoch: identity.documentEpoch,
              activeGeneration: identity.activeGeneration,
            });
          }
        } catch (e) { /* bridge gone: the next dispatch re-syncs */ }
      }, 300);
    });
    observer.observe(document.documentElement, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ['aria-expanded', 'hidden', 'disabled', 'aria-hidden'],
    });
  }

  function dispatchOp(payload) {
    if (!payload || typeof payload !== 'object') return fail('ERR_UNRESOLVED_TARGET', 'malformed payload');
    switch (payload.op) {
      case 'sync':
        syncIdentity(payload.identity);
        return { ok: true, kind: 'sync', href: globalThis.location.href };
      case 'observe': return observe(payload);
      case 'act': return act(payload);
      case 'extract': return extract(payload);
      case 'verify': return verify(payload);
      case 'scroll': return scroll(payload);
      case 'pressKey': return pressKey(payload);
      default: return fail('ERR_UNRESOLVED_TARGET', 'unknown op');
    }
  }

  globalThis.__qutaiAgentRuntime = {
    version: 1,
    dispatch: dispatchOp,
    // Test introspection only (Node fixture tests); not reachable from the page.
    _refCount: function () { return refs.size; },
  };
})();
