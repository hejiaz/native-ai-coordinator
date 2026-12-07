import { useSyncExternalStore } from 'react';

/**
 * What the owner has typed or chosen and not yet sent, the one place it lives while the window is open, so a field that
 * leaves the screen finds it again: the composer's text under its task, the New task's goal and the choices made for it
 * under its workspace. Only in memory. Every field showing a key reads it here, so a send made from a field since gone
 * still clears the one on screen.
 */
interface Draft { text?: string; choices?: object }
const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
const NONE = Object.freeze({});

/** Changes part of the draft under `key`; empty text or no choices takes that part away. */
function keep(key: string, part: Draft): void {
  const { text, choices } = { ...drafts.get(key), ...part };
  if (text || choices) drafts.set(key, { ...text ? { text } : {}, ...choices ? { choices } : {} });
  else drafts.delete(key);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Where a field's unsent text is kept: its workspace and its task, `new` for New task. */
export function draftKey(workspaceId: string | undefined, taskId: string): string {
  return `${workspaceId ?? ''}\u0000${taskId}`;
}

/**
 * A field's text, kept under `key` as it is typed. `sent` takes the text away once the coordinator took it, unless it
 * was edited meanwhile.
 */
export function useDraft(key: string): { text: string; edit(text: string): void; sent(text: string): void } {
  const read = () => drafts.get(key)?.text ?? '';
  const text = useSyncExternalStore(subscribe, read, read);
  return {
    text,
    edit: (next) => keep(key, { text: next }),
    sent(taken) {
      if (read() === taken) keep(key, { text: '' });
    },
  };
}

/**
 * The choices the owner made beside the text under `key`, only those made; what was never chosen is the caller's to
 * derive. `sent` takes them away once the coordinator took them, unless one was changed meanwhile.
 */
export function useDraftChoices<T extends object>(key: string):
  { chosen: Partial<T>; choose(next: Partial<T>): void; sent(taken: Partial<T>): void } {
  const read = () => (drafts.get(key)?.choices ?? NONE) as Partial<T>;
  const chosen = useSyncExternalStore(subscribe, read, read);
  return {
    chosen,
    choose: (next) => keep(key, { choices: { ...read(), ...next } }),
    sent(taken) {
      if (read() === taken) keep(key, { choices: undefined });
    },
  };
}
