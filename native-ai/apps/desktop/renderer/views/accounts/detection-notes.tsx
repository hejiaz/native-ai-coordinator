import React from 'react';

import type { DesktopAppState, ViewProps } from '../../controller.ts';
import { extensionActions, extensionStrip, notInstalledClients } from '../../accounts-model.ts';
import { Fold } from '../../components/fold.tsx';
import { Glyph } from '../../icons.tsx';

/**
 * What the latest detection said of the Chrome extension, or that it is checking the pages now, as one amber strip;
 * nothing while it answered. While it says the extension is not connected, it offers Open Chrome, and under it the
 * three steps that add the extension to Chrome, where this desktop can do them: Copy installs it and copies its
 * folder's path, which Load unpacked takes through Go to Folder.
 */
export function ExtensionStrip({ app, state }: {
  app: Pick<ViewProps['app'], 'openChrome' | 'installChromeExtension' | 'openChromeExtensions'>;
  state: Pick<DesktopAppState, 'detectedAccounts' | 'chrome' | 'busy'>;
}): React.JSX.Element | null {
  const strip = extensionStrip(state);
  if (!strip) return null;
  const actions = extensionActions(state);
  return <>
    <div className="strip" role="status"><Glyph name="warn" /><p>{strip}</p>
      {actions.openChrome && <button disabled={state.busy}
        onClick={() => void app.openChrome().catch(() => {})} type="button">Open Chrome</button>}
    </div>
    {actions.extensionFolder && <ol aria-label="Add the extension to Chrome" className="extension-steps">
      <li>Copy this path: <code>{actions.extensionFolder}</code>{' '}
        <button className="link-button accent" disabled={state.busy}
          onClick={() => void app.installChromeExtension().catch(() => {})} type="button">Copy</button></li>
      <li><button className="link-button accent" disabled={state.busy}
        onClick={() => void app.openChromeExtensions().catch(() => {})} type="button">Open Chrome's extensions
        page</button> and turn on Developer mode, top right.</li>
      <li>Click Load unpacked, press ⌘⇧G, then ⌘V and Return, and click Select.</li>
    </ol>}
  </>;
}

/** The official clients the latest detection did not find, folded and named; nothing when none is missing. */
export function NotInstalledFold({ state }: { state: DesktopAppState }): React.JSX.Element | null {
  const missing = notInstalledClients(state);
  return missing.length > 0 ? <Fold count={missing.length} label="Not installed"
    summary={missing.map(({ label }) => label).join(', ')}>
    <ul className="quiet-list">{missing.map(({ label, detail }) => <li key={label}>{detail}</li>)}</ul>
  </Fold> : null;
}
