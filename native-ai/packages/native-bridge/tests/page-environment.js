/** A read-only page environment over real HTML, so profiles run against a parsed page offline. */
import { parseHTML } from 'linkedom';

import { withTrustedInput } from './trusted-input.js';

export function pageEnvironment(html, href) {
  const { document } = parseHTML(html);
  const environment = {
    href,
    visibilityState: 'visible',
    loadedAtMs: 0,
    documentElement: document.documentElement,
    queryAll: (selector) => [...document.querySelectorAll(selector)],
  };
  // The page's input goes through the worker as trusted input (see trusted-input.js); `trusted` records it.
  environment.trusted = withTrustedInput(environment);
  return environment;
}
