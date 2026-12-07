import React, { useEffect, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';

import { AppShell } from './app-shell.tsx';
import { createDesktopAppController } from './controller.ts';
import { createEventRefreshScheduler } from './controller/event-refresh-model.ts';
import './styles.css';

const fixtureModule = import.meta.env.DEV && new URLSearchParams(window.location.search).has('fixture')
  ? await import('./development/visual-fixture.ts')
  : undefined;
const fixture = fixtureModule?.createVisualFixture(window.location.search);
if (fixture) document.documentElement.dataset.visualFixture = 'true';
const theme = new URLSearchParams(window.location.search).get('theme');
if (fixture && (theme === 'light' || theme === 'dark')) {
  document.documentElement.dataset.theme = theme;
}
const api = fixture?.api ?? window.nativeAI;
const controller = createDesktopAppController(api);
if (fixture) controller.selectView(fixture.initialView);

export function App(): React.JSX.Element {
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  useEffect(() => {
    const refresh = createEventRefreshScheduler(controller);
    const unsubscribe = [
      api.subscribe('state_changed', refresh.request),
      api.subscribe('job_changed', refresh.request),
      // Main's account detection has its own revision, not the coordinator's change cursor, so it reads on its own.
      api.subscribe('detection_changed', () => { void controller.refreshDetection().catch(() => {}); }),
    ];
    void controller.start().catch(() => {});
    return () => {
      refresh.dispose();
      for (const remove of unsubscribe) remove();
    };
  }, []);
  return <AppShell app={controller} state={state} />;
}

const root = document.getElementById('root');
if (!root) throw new Error('renderer root is missing');
createRoot(root).render(<App />);
