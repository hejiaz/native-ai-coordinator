// What the worker takes from its content script's answer. The content script is this extension's own code, so its
// answer is relayed as it came; the app reads it once, by the result table (bridge-results.js). One field is the
// worker's own: the file a report's export downloaded.
import { ACCOUNT_OPERATION } from './account-identify.js';

/** The content operation each bridge operation sends to its page; releasing a turn and closing touch no page. */
export const CONTENT_OPERATIONS = Object.freeze({
  identify: ACCOUNT_OPERATION,
  discover: 'identify',
  open_session: 'create_or_attach',
  prepare_turn: 'prepare',
  send_turn: 'submit',
  observe: 'observe',
  collect: 'collect',
  reopen: 'reopen',
});

/**
 * `response`, a page's answer, as the worker relays it. A file the browser downloaded is named by the worker, which sees
 * the download (see exportedFile in dispatcher.js), so a page that names one is refused; a page says only that it
 * pressed its reply's document download (`downloadsDocument`), which the worker takes out of the answer.
 */
export function assertContentOperationResponse(response) {
  if (response?.value?.exportedFile !== undefined) throw new Error('a page names no exported file');
  return response;
}
