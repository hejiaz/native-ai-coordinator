import { plural } from '../../renderer/format.ts';
import type { QuitImpact } from './electron-lifecycle.ts';

const MESSAGE = 'Quit Native AI Coordinator?';

/**
 * What the quit dialog says: what quitting stops and what keeps running in the products' own apps while this app is
 * closed, each count with its noun; or, with no answer from the coordinator, that it cannot tell.
 */
export function quitConfirmationWords(impact: QuitImpact | undefined): { message: string; detail: string } {
  if (impact === undefined) {
    return { message: MESSAGE, detail: 'The coordinator did not answer, so the app cannot tell what keeps running. '
      + 'Quitting stops the coordinator without waiting for it.' };
  }
  const commands = impact.localJobIds.length;
  const chats = impact.unobservedSessionIds.length;
  if (commands === 0 && chats === 0) {
    return { message: MESSAGE,
      detail: 'No local command is running, and nothing keeps running while this app is closed.' };
  }
  return { message: MESSAGE, detail: [
    commands === 0 ? 'No local command is running.' : `${plural(commands, 'local command')} will stop.`,
    chats === 0 ? 'Nothing keeps running while this app is closed.'
      : `${plural(chats, 'chat')} may keep running in ${chats === 1 ? 'its app' : 'their apps'} `
        + 'while this app is closed.',
  ].join('\n') };
}
