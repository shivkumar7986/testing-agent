// Browser init script exposing window.__sentinelDom helpers for piercing open Shadow DOM trees.
// Edit this file when changing shadow-root querying, deep hit-testing, or contentEditable root checks.

// --- Constants ---

/** Idempotent IIFE injected via `context.addInitScript` to register `window.__sentinelDom`. */
export const DOM_HELPERS_INIT_SCRIPT = `(function(){
  if (typeof window === 'undefined' || window.__sentinelDom) return;

  function queryDeep(root, selector) {
    var out = [];
    if (!root || typeof root.querySelectorAll !== 'function') return out;
    var stack = [root];
    while (stack.length > 0) {
      var cur = stack.shift();
      if (!cur || typeof cur.querySelectorAll !== 'function') continue;
      try {
        var matches = cur.querySelectorAll(selector);
        for (var i = 0; i < matches.length; i++) {
          out.push(matches[i]);
        }
      } catch (e) {}
      try {
        var all = cur.querySelectorAll('*');
        for (var j = 0; j < all.length; j++) {
          if (all[j].shadowRoot) {
            stack.push(all[j].shadowRoot);
          }
        }
      } catch (e) {}
    }
    return out;
  }

  function deepElementFromPoint(x, y) {
    var hit = document.elementFromPoint(x, y);
    var hops = 0;
    while (hit && hit.shadowRoot && hops < 16) {
      var next = hit.shadowRoot.elementFromPoint(x, y);
      if (!next || next === hit) break;
      hit = next;
      hops++;
    }
    return hit;
  }

  function isEditableRoot(el) {
    if (!el) return false;
    var doc = el.ownerDocument;
    if (doc && el === doc.body) {
      return Boolean(el.isContentEditable || String(doc.designMode || '').toLowerCase() === 'on');
    }
    if (!el.isContentEditable) return false;
    var parent = el.parentElement;
    if (!parent || (doc && parent === doc.documentElement)) return true;
    return !parent.isContentEditable;
  }

  window.__sentinelDom = {
    queryDeep: queryDeep,
    deepElementFromPoint: deepElementFromPoint,
    isEditableRoot: isEditableRoot
  };
})();`
