/**
 * @file Browser-Injected Shadow DOM & Editable Root Helper Init Script
 *
 * **Purpose:**
 * Defines `DOM_HELPERS_INIT_SCRIPT`, an idempotent IIFE injected via `context.addInitScript` on every page
 * to expose `window.__sentinelDom` utilities capable of piercing open Shadow DOM boundaries.
 *
 * **Key Contents:**
 * - `DOM_HELPERS_INIT_SCRIPT`: Registers `window.__sentinelDom` with:
 *   - `queryDeep(root, selector)`: Breadth-first selector query traversing light DOM and nested `shadowRoot` trees.
 *   - `deepElementFromPoint(x, y)`: Recursively resolves `elementFromPoint` through nested shadow roots (up to 16 hops).
 *   - `isEditableRoot(el)`: Checks whether `el` is a top-level `contentEditable` host rather than a nested editable child.
 *
 * **How It Works:**
 * `launchSession` injects `DOM_HELPERS_INIT_SCRIPT` before page scripts execute so `observe.ts` can inspect
 * shadow-encapsulated web components and occlusion hit-tests uniformly across frameworks.
 */

/** IIFE string injected into Playwright contexts via `addInitScript` to register `window.__sentinelDom`. */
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
    return Boolean(el && el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable));
  }

  window.__sentinelDom = {
    queryDeep: queryDeep,
    deepElementFromPoint: deepElementFromPoint,
    isEditableRoot: isEditableRoot
  };
})();`
