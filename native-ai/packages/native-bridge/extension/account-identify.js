// The page side of an identify: which account a provider's new-chat page shows, and the models its model menu offers.
import { readModelMenu, revealPageAccount, untilShown } from './page-open.js';
import { messageView, renderedMatches } from './page-reading.js';
import { NO_ACCOUNT, outcomeDetail, stageOfError } from './protocol-contract.js';

/** The content operation the worker sends to the tab it opened for an identify alone. */
export const ACCOUNT_OPERATION = 'account';

/** Why an identify answers no account: the page shows that it is signed out. */
const SIGNED_OUT = 'the page asks to sign in';

/**
 * Reads the account the page shows, pressing the page's own account button where it shows the account only in its
 * menu, and the models its model menu offers in the mode the page shows, by the mode; nothing is chosen, submitted or
 * stored, and no cookie or token is read. Every wait ends by the deadline the worker set. A page that shows it is
 * signed out answers no account, and why; any other page that shows no account is unread, and answers why it was not
 * read, stopped at the stage its step named or at `auth`, having sent nothing.
 */
export async function readAccountAnswer(request, profile, page, deadlineMs) {
  const environment = messageView(page, deadlineMs);
  const answer = { requestId: request.requestId, operation: ACCOUNT_OPERATION };
  let accountId;
  try {
    await untilShown(environment);
    if (showsSignedOut(profile, environment)) {
      return { ...answer, status: 'ok', value: { accountId: null, reason: SIGNED_OUT } };
    }
    ({ accountId } = await revealPageAccount(profile, environment));
  } catch (error) {
    return {
      ...answer, status: 'unknown', detail: outcomeDetail(NO_ACCOUNT, error), stage: stageOfError(error) ?? 'auth',
      sent: false,
    };
  }
  return { ...answer, status: 'ok', value: { accountId, models: await readModelMenu(profile, environment) } };
}

/**
 * Whether the provider's own page, shown, says it is signed out: it draws the marker its contract declares only a
 * signed-out page draws (`identity.account.signedOut`), and holds nothing of its account, neither the account's marker
 * nor the button that shows it. A provider with no such marker never reads signed out. Nothing is pressed. Like the
 * account reads, what the page holds of its account is read from its whole DOM, rendered or not.
 */
function showsSignedOut(profile, environment) {
  const { selector, reveal, signedOut } = profile.identity.account;
  if (!signedOut || new URL(environment.href).origin !== profile.providerOrigin) return false;
  const holds = (marker) => environment.queryAll(marker).length > 0;
  return renderedMatches(environment, signedOut).length > 0 && !holds(selector) && !(reveal && holds(reveal));
}
