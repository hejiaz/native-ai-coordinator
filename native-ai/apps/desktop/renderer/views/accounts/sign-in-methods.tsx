import React from 'react';

import type { ViewProps } from '../../controller.ts';
import { labelProduct, providerProducts } from '../../accounts-model.ts';
import { Monogram } from '../../components/monogram.tsx';
import { OverflowMenu } from '../../components/overflow-menu.tsx';
import { Glyph } from '../../icons.tsx';

/**
 * The ways to connect an account, each on the provider's own page or app: every browser account through one menu of
 * the providers that sign in in Chrome, and each official client in its own app, marked with its product's badge.
 */
export function SignInMethods({ app, state }: ViewProps): React.JSX.Element {
  const methods = state.providerSetup?.methods ?? [];
  const browser = methods.filter(({ method }) => method === 'browser');
  const clients = methods.filter(({ method }) => method === 'official_client');
  const begin = (providerId: string, method: 'browser' | 'official_client') =>
    void app.beginConnection(providerId, method).catch(() => {});
  if (methods.length === 0) return <p className="empty">No way to sign in is packaged in this build.</p>;
  return <div className="sign-in-methods">
    {browser.length > 0 && <div className="sign-in-method">
      <span aria-hidden="true" className="method-mark"><Glyph name="globe" /></span>
      <span className="method-words"><OverflowMenu className="method-menu" items={browser.map((method) => ({
        label: method.label, disabled: state.busy, onSelect: () => begin(method.providerId, 'browser'),
      }))} label="In Chrome" named />
      <small>{browser.map(({ label }) => label).join(', ')}</small></span>
    </div>}
    {clients.map((method) => <div className="sign-in-method" key={`${method.providerId}:${method.method}`}>
      <Monogram product={labelProduct(method.label, providerProducts(state, method.providerId))}
        providerId={method.providerId} />
      <span className="method-words"><button className="method-open" disabled={state.busy}
        onClick={() => begin(method.providerId, 'official_client')} type="button">{method.label}</button>
      <small>Sign in inside the app, then choose it here</small></span>
    </div>)}
  </div>;
}
