import React, { useRef, useState } from 'react';

import type { DesktopAppState, ViewProps } from '../../controller.ts';
import { accountGroupParticipation, accountGroupParticipationState, accountGroupTargets, accountRows, accountsOn,
  allParticipation, connectionTitle, type AccountRow } from '../../accounts-model.ts';
import { openWorkspace } from '../../app-shell-model.ts';
import { ConfirmDialog } from '../../components/confirm-dialog.tsx';
import { Fold } from '../../components/fold.tsx';
import { OverflowMenu, type MenuItem } from '../../components/overflow-menu.tsx';
import { Switch } from '../../components/switch.tsx';
import { TechnicalDetails } from '../../components/technical-details.tsx';
import { disconnectConfirmation } from '../../confirmations.ts';
import { exactTime } from '../../format.ts';
import { Glyph } from '../../icons.tsx';
import { connectionCardModel } from '../../provider-setup-model.ts';
import { AccountRowView } from './account-row.tsx';
import { AddAccountDialog } from './add-account-dialog.tsx';
import { UnsavedChangesBar } from '../settings/unsaved-changes-bar.tsx';
import { ExtensionStrip, NotInstalledFold } from './detection-notes.tsx';
import { PolicyTree } from './policy-tree.tsx';

type Connection = NonNullable<DesktopAppState['connections']>['connections'][number];

/**
 * Every account the app connects, in order of attention: each with its state, a reason and its fix in an amber band
 * where it needs sign-in, a switch for the open workspace, and what accounts may use one click away, saved through
 * the one save bar. The extension's state is one strip above them, and clients not installed and products not
 * supported yet fold at the end.
 */
export function AccountsView({ app, state }: ViewProps): React.JSX.Element {
  const [adding, setAdding] = useState(false);
  const [expanded, setExpanded] = useState<string>();
  const [disconnecting, setDisconnecting] = useState<Connection>();
  const [association, setAssociation] = useState<{ members: Connection[]; subscriptionAccountId?: string }>();
  const adder = useRef<HTMLButtonElement>(null);
  const workspace = openWorkspace(state);
  const rows = accountRows(state);
  const candidates = state.providerSetup?.candidates ?? [];
  const tally = accountsOn(state, rows);
  // Only with a folder open: an account is turned on for a folder.
  const someOff = workspace !== undefined && tally.on < tally.total;
  return <><div className="page-scroll"><div className="page">
    <header className="page-head">
      <h1 className="page-title">Accounts</h1>
      <div className="head-actions">
        <button className="ghost" disabled={state.detectingAccounts} onClick={() =>
          void app.connectDetectedAccounts().catch(() => {})} type="button"><Glyph name="refresh" />
          {state.detectingAccounts ? 'Checking for new accounts…' : 'Check for new accounts'}</button>
        {someOff && <button className="primary" disabled={state.busy} onClick={() =>
          void app.useAllAccounts(allParticipation(rows)).catch(() => {})} type="button">Turn on all accounts</button>}
        <button className={someOff ? 'ghost' : 'primary'} onClick={() => setAdding(true)} ref={adder} type="button">
          <Glyph name="plus" />Add account</button>
      </div>
    </header>
    <ExtensionStrip app={app} state={state} />
    {rows.length === 0 ? <p className="empty">No account is connected yet. Add one to start.</p> : <>
      {workspace && <div className="account-columns"><span>Use in {workspace.displayName}</span></div>}
      <div className="account-list">{rows.map((row) => <AccountsRow app={app} expanded={
        expanded === row.key} key={row.key} onDisconnect={setDisconnecting} onExpand={() => setExpanded((open) =>
        open === row.key ? undefined : row.key)} onAssociation={(members, subscriptionAccountId) =>
        setAssociation({ members, subscriptionAccountId })} row={row} state={state}
      workspace={workspace?.displayName} />)}</div>
    </>}
    <div className="page-folds">
      <NotInstalledFold state={state} />
      {candidates.length > 0 && <Fold count={candidates.length} label="Not supported yet"
        summary={candidates.map(({ displayName }) => displayName).join(', ')}>
        <ul className="quiet-list">{candidates.map(({ displayName, reason, nativeModeId }) =>
          <li key={`${displayName}:${nativeModeId}`}><strong>{displayName}</strong> {reason}</li>)}</ul>
      </Fold>}
    </div>
    {adding && <AddAccountDialog app={app} onClose={() => setAdding(false)} opener={adder} state={state} />}
    {disconnecting && <ConfirmDialog {...disconnectConfirmation(disconnecting, state)}
      onCancel={() => setDisconnecting(undefined)} onConfirm={() => {
        setDisconnecting(undefined);
        void app.disconnectConnection(disconnecting.connectionId).catch(() => {});
      }} />}
    {association && <ConfirmDialog title={association.subscriptionAccountId
      ? 'Separate these subscription entries?' : 'Do these connections use the same subscription?'}
    body={`${association.members.map((connection) => `${connectionTitle(state, connection)} (${connection.accountName
      ?? connection.connectionId})`).join(' and ')}${association.subscriptionAccountId
      ? ' will be shown separately.' : ' will share their declared product allowances.'} Their permissions and workspace choices stay as they are.`}
    confirmLabel={association.subscriptionAccountId ? 'Separate entries' : 'Use same subscription'}
    onCancel={() => setAssociation(undefined)} onConfirm={() => {
      setAssociation(undefined);
      void (association.subscriptionAccountId ? app.unlinkSubscriptionAccount(association.subscriptionAccountId)
        : app.linkSubscriptionAccounts(association.members.map(({ connectionId }) => connectionId))).catch(() => {});
    }} />}
  </div></div>
  <UnsavedChangesBar app={app} state={state} /></>;
}

/** One account on the page: its switch for the workspace, its tools, its fix when it needs sign-in, and its tree. */
function AccountsRow({ app, state, row, workspace, expanded, onExpand, onDisconnect, onAssociation }: ViewProps & {
  row: AccountRow;
  workspace: string | undefined;
  expanded: boolean;
  onExpand(): void;
  onDisconnect(connection: Connection): void;
  onAssociation(members: Connection[], subscriptionAccountId?: string): void;
}): React.JSX.Element {
  const participation = accountGroupParticipationState(state, row);
  const subscriptions = state.connections?.subscriptionAccounts ?? [];
  const allConnections = state.connections?.connections ?? [];
  const first = row.members[0]!.connection;
  const candidates = row.subscriptionAccountId ? [] : allConnections.filter((candidate) =>
    candidate.providerId === row.providerId && candidate.method !== first.method &&
    !subscriptions.some(({ accountBindingIds }) => accountBindingIds.includes(candidate.connectionId)));
  return <AccountRowView row={row} aside={<>
    <span className="account-use">{workspace && <Switch checked={participation === 'all'} disabled={state.busy}
      label={`Use ${row.title} in ${workspace}`} onChange={(enabled) =>
        void app.setWorkspaceAccountParticipation(accountGroupParticipation(row), enabled).catch(() => {})} />}</span>
    <span className="account-tools">
      <button aria-expanded={expanded} aria-label={`What this account may use with ${row.title}`}
        className="icon-button ghost" onClick={onExpand} type="button">
        <Glyph name={expanded ? 'chevron-up' : 'chevron-down'} /></button>
    </span>
  </>}>
    {row.members.filter(({ connection }) => connection.status === 'not_connected').map(({ connection }) =>
      <ConnectionAttention app={app} state={state} connection={connection} key={connection.connectionId} />)}
    {expanded && <div className="account-expand">
      {participation === 'some' && <p className="help">Some connections are in use in this workspace.</p>}
      <PolicyTree app={app} providerId={row.providerId} state={state} targets={accountGroupTargets(state, row)} />
      <Fold label="Connections" count={row.members.length} defaultOpen={row.members.length > 1 || row.state !== 'connected'}>
        {row.members.map(({ connection, nativeModeIds }) => <AccountConnection app={app} connection={connection}
          key={connection.connectionId} nativeModeIds={nativeModeIds} onDisconnect={() => onDisconnect(connection)}
          state={state} workspace={workspace} accountGroupId={row.accountGroup.id} />)}
      </Fold>
      {row.subscriptionAccountId ? <button className="link-button" disabled={state.busy} onClick={() => {
        const subscription = subscriptions.find(({ subscriptionAccountId }) => subscriptionAccountId === row.subscriptionAccountId)!;
        onAssociation(allConnections.filter(({ connectionId }) => subscription.accountBindingIds.includes(connectionId)),
          row.subscriptionAccountId);
      }} type="button">Separate subscription entries…</button>
        : candidates.map((candidate) => <button className="link-button" disabled={state.busy}
          key={candidate.connectionId} onClick={() => onAssociation([first, candidate])} type="button">
          Use same subscription with {candidate.accountName ?? connectionTitle(state, candidate)}…</button>)}
    </div>}
  </AccountRowView>;
}

/** Each native connection keeps its own identity, checks, executable and disconnection action. */
function AccountConnection({ app, state, connection, nativeModeIds, workspace, onDisconnect, accountGroupId }: ViewProps & {
  connection: Connection; nativeModeIds: string[]; workspace?: string; accountGroupId: string; onDisconnect(): void;
}): React.JSX.Element {
  const id = connection.connectionId;
  const title = connectionTitle(state, connection);
  const { bridgeCapable, participates, workspaceBridge } = connectionCardModel(state, connection, accountGroupId,
    nativeModeIds);
  const check = () => void app.checkConnection(id).catch(() => {});
  const items: MenuItem[] = [
    ...connection.status === 'not_connected' ? [] : [{ label: 'Check now', disabled: state.busy, onSelect: check }],
    ...connection.method === 'official_client' ? [{ label: 'Use a different app…', disabled: state.busy,
      onSelect: () => void app.configureOfficialClientConnection(id).catch(() => {}) }] : [],
    { label: 'Disconnect…', disabled: state.busy, onSelect: onDisconnect },
  ];
  return <div className="account-connection" data-connection-id={id}>
    <div className="list-row"><span><strong>{title}</strong>{connection.accountName && ` · ${connection.accountName}`}</span>
      <OverflowMenu items={items} label={`More for ${title}`} /></div>
      <div className="subfolds">
        {bridgeCapable && workspace && <Fold label={`Advanced: let ${title} read and write ${workspace} files`}>
          <Switch checked={workspaceBridge !== undefined} disabled={state.busy || !participates} onChange={(enabled) =>
            void app.configureWorkspaceBridge(id, enabled).catch(() => {})}>
            Let {title} read and write {workspace} files</Switch>
          {!participates && <p className="muted">Use this account in {workspace} first.</p>}
          {workspaceBridge && <p className="muted">Running on this Mac only.</p>}
          {workspaceBridge && <TechnicalDetails rows={[['Reachability', workspaceBridge.reachability],
            ['Provider attachment', workspaceBridge.providerAttachment]]} />}
        </Fold>}
        <TechnicalDetails rows={[['Account', id], ['Provider', connection.providerId], ['Method', connection.method],
          ['Billing', connection.billing],
          ['Checked', connection.checkedAt ? exactTime(connection.checkedAt) : 'never']]} />
      </div>
  </div>;
}

/** Sign-in failures remain actionable while the product's permission tree is folded. */
function ConnectionAttention({ app, state, connection }: ViewProps & { connection: Connection }): React.JSX.Element {
  return <div className="account-band"><p>{connection.detail
    ?? 'The last check found it signed out. Sign in, then check again.'}</p><div className="actions">
    {connection.method === 'browser' && <button disabled={state.busy} onClick={() =>
      void app.beginConnection(connection.providerId, 'browser').catch(() => {})} type="button">
      <Glyph name="external" small />Open {connectionTitle(state, connection)}</button>}
    <button disabled={state.busy} onClick={() => void app.checkConnection(connection.connectionId).catch(() => {})}
      type="button">Check again</button>
  </div></div>;
}
