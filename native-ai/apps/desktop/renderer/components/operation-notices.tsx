import React from 'react';

/**
 * What the last operation reported: a failure as an alert, and its notice where no rail is there to say it, such as
 * what to do once a provider's sign-in page has opened.
 */
export function OperationNotices({ error, notice }: { error?: string | undefined; notice?: string | undefined }):
  React.JSX.Element {
  return <>
    {error && <p className="banner error" role="alert">{error}</p>}
    {notice && <p aria-live="polite" className="banner notice">{notice}</p>}
  </>;
}
