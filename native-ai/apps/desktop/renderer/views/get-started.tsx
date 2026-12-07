import React, { useRef, useState } from 'react';

import type { ViewProps } from '../controller.ts';
import { accountRows, accountsOn, allParticipation } from '../accounts-model.ts';
import { openWorkspace } from '../app-shell-model.ts';
import { OperationNotices } from '../components/operation-notices.tsx';
import { ProviderTermsList } from '../components/provider-terms.tsx';
import { plural } from '../format.ts';
import { Glyph } from '../icons.tsx';
import { AppMark } from '../launch-states.tsx';
import { AccountRowView } from './accounts/account-row.tsx';
import { AddAccountDialog } from './accounts/add-account-dialog.tsx';
import { ExtensionStrip, NotInstalledFold } from './accounts/detection-notes.tsx';
import { SignInMethods } from './accounts/sign-in-methods.tsx';

/**
 * The first run, with no rail, in four steps: the folder, the accounts, setting up the planner (choose the refresh
 * chat, run a refresh, choose the task planner), then the first task. Each finished step keeps a check and a way to
 * change it; nothing runs until a task starts. A failure shows at once, a notice once the owner acts here.
 */
export function GetStarted({ app, state }: ViewProps): React.JSX.Element {
  const workspace = openWorkspace(state);
  // A notice answers what the owner did here; what launch's own detection found is the accounts step itself.
  const [acted, setActed] = useState(false);
  return <div className="onboard">
    <AppMark />
    <main aria-label="Get started" className={workspace ? 'onboard-body tall' : 'onboard-body'}
      onClickCapture={() => setActed(true)}>
      <h1 className="page-title">Get started</h1>
      {!workspace && <p className="lede">Nothing runs until you start a task.</p>}
      <OperationNotices error={state.error} notice={acted ? state.notice : undefined} />
      <ol className="steps">
        {workspace ? <li className="step done"><span aria-hidden="true" className="step-mark">
          <Glyph name="check" small /></span><div><h2>Folder <b>{workspace.displayName}</b>{' '}
            <button className="link-button accent" disabled={state.busy}
              onClick={() => void app.chooseWorkspace().catch(() => {})} type="button">Change</button>
          </h2></div></li> : <FolderStep app={app} state={state} />}
        {workspace ? <AccountsStep app={app} state={state} /> : <li className="step later">
          <span aria-hidden="true" className="step-mark">2</span><div><h2>Connect your accounts</h2>
            <p className="help">Finds the accounts you're already signed in to, in Chrome and in the apps on this Mac.
            </p></div></li>}
        <li className="step later"><span aria-hidden="true" className="step-mark">3</span><div>
          <h2>Set up the planner</h2><p className="help">In Settings › Planner: choose the refresh chat, run a refresh
            so the planner knows each model, then choose the task planner.</p>
        </div></li>
        <li className="step later"><span aria-hidden="true" className="step-mark">4</span><div>
          <h2>Start your first task</h2><p className="help">Describe the goal. The planner chooses who works on it.</p>
        </div></li>
      </ol>
    </main>
  </div>;
}

function FolderStep({ app, state }: ViewProps): React.JSX.Element {
  return <li aria-current="step" className="step current"><span aria-hidden="true" className="step-mark">1</span><div>
    <h2>Choose the folder the team works in</h2>
    <p className="help">The team reads and writes files only inside this folder. You can add more folders later.</p>
    <div className="actions">
      <button className="primary large" disabled={state.busy} onClick={() => void app.chooseWorkspace().catch(() => {})}
        type="button"><Glyph name="folder" />Choose a folder…</button>
      <button className="link-button accent" disabled={state.busy} onClick={() =>
        void app.createTemporaryWorkspace().catch(() => {})} type="button">Use a temporary folder</button>
    </div>
  </div></li>;
}

/**
 * The accounts found, each with Check again, the extension's state, clients not installed and the terms read once;
 * or, with none found, the ways to sign in, open, and Check again.
 */
function AccountsStep({ app, state }: ViewProps): React.JSX.Element {
  const [termsRead, setTermsRead] = useState(false);
  const [reading, setReading] = useState(false);
  const [adding, setAdding] = useState(false);
  const adder = useRef<HTMLButtonElement>(null);
  const rows = accountRows(state);
  const disclosures = state.providerSetup?.termsDisclosures ?? [];
  const conflicting = disclosures.filter(({ label }) => label === 'incompatible').length;
  const detect = () => void app.connectDetectedAccounts().catch(() => {});
  if (rows.length === 0) {
    return <li aria-current="step" className="step current"><span aria-hidden="true" className="step-mark">2</span>
      <div>
        <h2>Connect your first account</h2>
        <p className="help">No signed-in accounts were found. Sign in on the provider's own page or app, then check
          again.</p>
        <ExtensionStrip app={app} state={state} />
        <SignInMethods app={app} state={state} />
        <div className="actions">
          <button className="primary large" disabled={state.detectingAccounts} onClick={detect} type="button">
            <Glyph name="refresh" />Check again</button>
          <small className="caption">This app never sees your password.</small>
        </div>
      </div></li>;
  }
  const { on, total } = accountsOn(state, rows);
  const allOn = on === total;
  return <li aria-current="step" className="step current"><span aria-hidden="true" className="step-mark">2</span><div>
    <h2>Connect and turn on your accounts</h2>
    <p className="help">Accounts you're signed in to on this Mac. The team uses an account only once it is on. Each one
      stays yours; this app never sees a password.</p>
    <ExtensionStrip app={app} state={state} />
    <div className="account-list found">{rows.map((row) => <AccountRowView key={row.key} row={row}
      aside={<button disabled={state.busy} onClick={() =>
        void Promise.all(row.members.map(({ connection }) => app.checkConnection(connection.connectionId)))
          .catch(() => {})} type="button">Check again</button>} />)}
    </div>
    <div className="page-folds"><NotInstalledFold state={state} /></div>
    {conflicting > 0 && !termsRead && <div className="terms-card"><Glyph name="info" />
      <p>{conflicting === 1 ? 'One product\'s terms conflict'
        : `${plural(conflicting, 'product')}' terms conflict`} with personal automation. You decide which to use.</p>
      <button aria-expanded={reading} className="link-button accent" onClick={() => setReading(!reading)}
        type="button">Read</button>
      <button onClick={() => setTermsRead(true)} type="button">Got it</button>
      {reading && <div className="terms-card-list"><ProviderTermsList disclosures={disclosures} /></div>}
    </div>}
    <p aria-live="polite" className="accounts-on">{allOn ? 'Every account is on.' : on === 0 ? 'No account is on yet.'
      : `${on} of ${total} accounts are on.`}</p>
    <div className="actions">
      {!allOn && <button className="primary large" disabled={state.busy} onClick={() =>
        void app.useAllAccounts(allParticipation(rows)).catch(() => {})} type="button">Turn on all accounts</button>}
      <button className={allOn ? 'primary large' : 'ghost'} disabled={state.busy}
        onClick={() => app.selectView('planner')} type="button">Continue</button>
      <button className="ghost" disabled={state.detectingAccounts} onClick={detect} type="button">
        Check for new accounts</button>
      <button className="link-button accent" onClick={() => setAdding(true)} ref={adder} type="button">
        Add another account</button>
    </div>
    {adding && <AddAccountDialog app={app} onClose={() => setAdding(false)} opener={adder} state={state} />}
  </div></li>;
}
