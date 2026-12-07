import React from 'react';

import type { AccountRow } from '../../accounts-model.ts';
import { Monogram } from '../../components/monogram.tsx';
import { ACCOUNT_TONES, ACCOUNT_WORDS, CANT_CHECK_WORD, toneOf } from '../../format.ts';
import { Status } from '../../view-primitives.tsx';

/**
 * One account as Accounts and getting started list it: its badge, its name with its address under it and a line more
 * only when something is not as usual, its state in a column of its own, then whatever the page offers beside it. A
 * reason and its fix, or what the planner may use, follow under the name.
 */
export function AccountRowView({ row, aside, children }: {
  row: AccountRow;
  aside?: React.ReactNode;
  children?: React.ReactNode;
}): React.JSX.Element {
  const { note } = row;
  const status = row.state === 'needs_sign_in' ? 'not_connected' : 'connected';
  return <div className="account-row" data-state={row.state}>
    <Monogram product={row.product} providerId={row.providerId} />
    <div className="account-who">
      <span className="account-name">{row.title}</span>
      <span className="account-address">{row.address}</span>
      {note && <span className={note.tone === 'attention' ? 'account-note tone-attention' : 'account-note'}>
        {note.text}</span>}
      {row.expectations.map((expectation) => <span key={expectation} className="account-note">{expectation}</span>)}
    </div>
    <span className="account-state">{row.state === 'cant_check' ? <Status text={CANT_CHECK_WORD} />
      : <Status mark={row.state === 'needs_sign_in' ? 'warn' : undefined} text={ACCOUNT_WORDS[status]}
        tone={toneOf(ACCOUNT_TONES, status)} />}</span>
    {aside}
    {children}
  </div>;
}
