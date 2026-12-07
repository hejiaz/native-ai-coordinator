import React from 'react';

import { Dialog } from './dialog.tsx';

/**
 * Asks before an irreversible or wide action, naming what will happen; where the action needs words from the owner
 * (the first message of a replacement session), it asks for them too and waits for them. It is the one dialog frame,
 * opening on Cancel; Escape, its close button or Cancel closes it and focus returns to where it was.
 */
export function ConfirmDialog({ title, body, confirmLabel, onConfirm, onCancel, field }: {
  title: string;
  body: string;
  confirmLabel: string;
  onConfirm(): void;
  onCancel(): void;
  field?: { label: string; value: string; onChange(value: string): void };
}): React.JSX.Element {
  return <Dialog className="confirm-dialog" foot={<>
    <button onClick={onCancel} type="button">Cancel</button>
    <button className="destructive" disabled={field !== undefined && !field.value.trim()} onClick={onConfirm}
      type="button">{confirmLabel}</button>
  </>} onClose={onCancel} title={title}>
    <p>{body}</p>
    {field && <label>{field.label}<textarea onChange={(event) => field.onChange(event.target.value)} rows={3}
      value={field.value} /></label>}
  </Dialog>;
}
