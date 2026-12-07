import React from 'react';

import type { Tone } from './format.ts';
import { Glyph } from './icons.tsx';

/** The glyph drawn before a state word in place of its dot; a warning draws the warning glyph itself. */
export type StatusMark = 'check' | 'cross' | 'question' | 'ring' | 'square' | 'warn';

/** The one state chip: a dot (or its mark) and a word from its contract's word table, coloured by the word's tone. */
export function Status({ text, tone = 'neutral', mark }: {
  text: string | undefined;
  tone?: Tone;
  mark?: StatusMark | undefined;
}): React.JSX.Element | null {
  return text ? <span className={`status tone-${tone}${mark ? ` mark-${mark}` : ''}`}>
    {mark === 'warn' && <Glyph name="warn" small />}{text}</span> : null;
}

export function Empty({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <p className="empty">{children}</p>;
}
