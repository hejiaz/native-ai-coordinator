import React from 'react';

import type { ViewProps } from '../../controller.ts';
import { AdvancedSection } from './advanced-section.tsx';
import { DataSection } from './data-section.tsx';
import { GeneralSection } from './general-section.tsx';
import { PhoneSection } from './phone-section.tsx';
import { PlannerSection } from './planner-section.tsx';
import { SettingsSections } from './settings-sections.tsx';
import { UnsavedChangesBar } from './unsaved-changes-bar.tsx';

/** Settings: one title over the five sections' switcher, the open section, and the one save bar docked below. */
export function SettingsPage({ app, state }: ViewProps): React.JSX.Element {
  return <>
    <div className="page-scroll"><div className="page">
      <h1 className="page-title">Settings</h1>
      <SettingsSections app={app} current={state.view} />
      {state.view === 'general' ? <GeneralSection app={app} state={state} />
        : state.view === 'phone' ? <PhoneSection app={app} state={state} />
        : state.view === 'data' ? <DataSection app={app} state={state} />
        : state.view === 'advanced' ? <AdvancedSection app={app} state={state} />
        : <PlannerSection app={app} state={state} />}
    </div></div>
    <UnsavedChangesBar app={app} state={state} />
  </>;
}
