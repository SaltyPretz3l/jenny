'use strict';

// jsdom resolves an UNSET custom property (`--name`) by asking every ancestor's
// computed declaration for it, and each of those asks its own ancestors again,
// so one read costs milliseconds on a page a dozen elements deep and nothing is
// cached for an empty result. The sprite morph reads three custom properties per
// transition, which made streaming chat cases spend close to half their time
// there. With no stylesheet in the document the only place a custom property can
// come from is an inline `style` attribute on the element or an ancestor, so
// that case is answered by a direct walk. Anything else (a stylesheet present, a
// value found inline, any other property) goes to jsdom unchanged, so the answer
// is the one jsdom would give.

function inlineCustomValue(element, name) {
  for (let node = element; node; node = node.parentElement) {
    if (node.style && node.style.getPropertyValue(name) !== '') return true;
  }
  return false;
}

function installFastComputedStyle(window) {
  const nativeGetComputedStyle = window.getComputedStyle.bind(window);
  window.getComputedStyle = (element, ...rest) => {
    const computed = nativeGetComputedStyle(element, ...rest);
    if (!element || rest.length > 0) return computed;
    return new Proxy(computed, {
      get(target, prop) {
        if (prop === 'getPropertyValue') {
          return (name) => {
            if (typeof name === 'string' && name.startsWith('--')
              && window.document.styleSheets.length === 0
              && !inlineCustomValue(element, name)) {
              return '';
            }
            return target.getPropertyValue(name);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
      set(target, prop, value) {
        return Reflect.set(target, prop, value, target);
      },
    });
  };
}

module.exports = { installFastComputedStyle };
