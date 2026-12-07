import React from 'react';

import { useDraft } from '../drafts.ts';
import { Glyph } from '../icons.tsx';

/**
 * The one-line composer under the thread. Send stays quiet until there is text; Enter sends and Shift+Enter starts a
 * new line. Unsent text is kept under `draftKey` while you are elsewhere, and goes once sent. When the planner asks,
 * it replies to the planner. Disabled, it says why in place of the prompt. On the phone Send is an icon button beside
 * the box (`iconSend`).
 */
export function Composer({ draftKey, disabled, replying = false, iconSend = false, canSend, onSend }: {
  /** Where its unsent text is kept: its task's. */
  draftKey: string;
  /** Why nothing can be sent now: replay, or a stop. */
  disabled?: string | undefined;
  replying?: boolean;
  iconSend?: boolean;
  /** Whether this text can be sent now: the one rule for an instruction. */
  canSend(text: string): boolean;
  onSend(text: string): Promise<unknown>;
}): React.JSX.Element {
  const draft = useDraft(draftKey);
  const ready = !disabled && canSend(draft.text);
  const send = () => {
    if (!ready) return;
    const text = draft.text;
    void onSend(text).then(() => draft.sent(text), () => {});
  };
  return <div className={`composer${replying ? ' reply' : ''}${disabled ? ' disabled' : ''}`}>
    {replying && !disabled && <span className="replying">Replying to the planner</span>}
    <textarea aria-label={replying ? 'Answer the planner' : 'Guide the next step'} data-composer
      disabled={Boolean(disabled)} onChange={(event) => draft.edit(event.target.value)}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
        event.preventDefault();
        send();
      }}
      placeholder={disabled ?? (replying ? 'Type your answer…' : 'Guide the next step…')} rows={1}
      value={draft.text} />
    <button aria-label={iconSend ? 'Send' : undefined} className={`composer-send ${ready ? 'primary' : 'ghost'}${
      iconSend ? ' icon-send' : ''}`} disabled={!ready} onClick={send} type="button">
      {iconSend ? <Glyph name="send" /> : 'Send'}</button>
  </div>;
}
