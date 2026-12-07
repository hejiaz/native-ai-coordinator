import React from 'react';

import { ANOTHER_BUILD_DATABASE } from '../shared/contracts/runtime.ts';
import type { ViewProps } from './controller.ts';
import { TechnicalDetails } from './components/technical-details.tsx';
import { Glyph } from './icons.tsx';

/** The app's own mark and name, at the top of a screen that has no rail. */
export function AppMark(): React.JSX.Element {
  return <header className="app-mark"><span aria-hidden="true" className="workspace-mark" data-letter="N" />
    Native AI Coordinator</header>;
}

/** While launch reads the coordinator: the app's mark saying it is starting, over a skeleton of the screen. */
export function StartingView(): React.JSX.Element {
  return <div aria-busy="true" className="app-shell skeleton">
    <div aria-hidden="true" className="rail skeleton-rail">
      <span className="bone wide" /><span className="bone wide" /><span className="bone" /><span className="bone" />
      <span className="bone short" />
    </div>
    <main aria-label="Native AI Coordinator" className="app-main skeleton-main">
      <div className="starting"><span aria-hidden="true" className="workspace-mark" data-letter="N" />
        <p role="status">Starting…</p></div>
      <span aria-hidden="true" className="bone title" />
      <span aria-hidden="true" className="bone block" />
    </main>
  </div>;
}

/**
 * When launch cannot read the coordinator at all: a full state that says nothing is lost and reconnects, with the
 * coordinator's own words in technical details. A database another build wrote never comes back by itself, so its
 * state says where it stands and what ends it instead.
 */
export function CoordinatorUnreachable({ app, state }: ViewProps): React.JSX.Element {
  if (state.error?.includes(ANOTHER_BUILD_DATABASE)) return <div className="onboard">
    <AppMark />
    <main aria-label="Data from another build" className="onboard-body launch-state">
      <h1 className="page-title">This app's data is from another build</h1>
      <p className="lede">The coordinator database in the app's data folder was left unmodified. Move it aside, then
        quit and reopen the app to start fresh.</p>
      <TechnicalDetails rows={[['What the app saw', state.error]]} />
    </main>
  </div>;
  return <div className="onboard">
    <AppMark />
    <main aria-label="Can't reach the coordinator" className="onboard-body launch-state">
      <h1 className="page-title">Can't reach the coordinator</h1>
      <p className="lede">Nothing is lost; tasks continue when it's back.</p>
      <div className="actions"><button className="primary large" disabled={state.busy}
        onClick={() => void app.start().catch(() => {})} type="button"><Glyph name="restart" />Reconnect</button></div>
      {state.error && <TechnicalDetails rows={[['What the app saw', state.error]]} />}
    </main>
  </div>;
}
