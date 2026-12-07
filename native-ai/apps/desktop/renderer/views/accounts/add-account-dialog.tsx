import React from 'react';

import type { ViewProps } from '../../controller.ts';
import { Dialog } from '../../components/dialog.tsx';
import { Fold } from '../../components/fold.tsx';
import { BROWSER_CONNECTION_INSTRUCTIONS, DETECTION_INSTRUCTIONS } from '../../provider-setup-model.ts';
import { SignInMethods } from './sign-in-methods.tsx';

/** The ways to add an account, each on the provider's own page or app, with how detection finds them folded. */
export function AddAccountDialog({ app, state, onClose, opener }: ViewProps & {
  onClose(): void;
  opener?: React.RefObject<HTMLElement | null>;
}): React.JSX.Element {
  return <Dialog onClose={onClose} opener={opener} title="Add account"
    subtitle="You sign in on the provider's own page or app; this app never sees your password.">
    <SignInMethods app={app} state={state} />
    <Fold label="Learn more"><p className="muted">{DETECTION_INSTRUCTIONS}</p>
      <p className="muted">{BROWSER_CONNECTION_INSTRUCTIONS}</p></Fold>
  </Dialog>;
}
