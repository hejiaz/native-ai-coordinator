import React from 'react';

import type { DesktopAppController } from '../../controller.ts';
import type { DesktopViewId } from '../../navigation.ts';

/** The settings sections, in the order the section switcher lists them. */
export const SETTINGS_VIEWS: readonly DesktopViewId[] = ['planner', 'general', 'phone', 'data', 'advanced'];

const TITLES: Readonly<Partial<Record<DesktopViewId, string>>> = {
  planner: 'Planner', general: 'General', phone: 'Phone', data: 'Data', advanced: 'Advanced',
};

/** The switcher over the settings sections, under the page's title. */
export function SettingsSections({ app, current }: { app: DesktopAppController; current: DesktopViewId }):
  React.JSX.Element {
  return <nav aria-label="Settings sections" className="settings-sections">
    {SETTINGS_VIEWS.map((view) => <button aria-current={view === current ? 'page' : undefined} key={view}
      onClick={() => app.selectView(view)} type="button">{TITLES[view]}</button>)}
  </nav>;
}
